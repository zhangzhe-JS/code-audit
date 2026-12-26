/**
 * MCP 的 code-converge 工具实现（P1-b：写前查归属/查重 + 改后实时自检）
 *
 * 严格只读，复用 P0/P1-a 引擎，只允许对启动服务时已登记的项目执行：
 * - converge_check_boundary：写代码/加 import 前查业务域归属与跨模块私有引用风险（支持尚未新建的虚拟路径）
 * - converge_find_similar：写新函数前按关键词查仓内已有工具函数（优先公共目录与导出函数），防重复造轮子
 * - converge_check_change：改完代码后（默认对比 HEAD → WORKTREE）秒级自检净新增架构债
 */
import { basename, resolve } from 'node:path'
import { loadProfile } from '../core/config.js'
import { globToRegExp } from '../collect/glob-imports.js'
import { resolveConvergeConfig } from '../converge/config.js'
import { createFeatureOwner } from '../converge/feature-ownership.js'
import { nameWords } from '../converge/duplicate-functions.js'
import { scanConverge, WORKTREE_REV } from '../converge/index.js'
import { checkConverge, formatConvergeCheckMarkdown } from '../converge/check.js'
import { buildConvergePlan, formatConvergePlanMarkdown } from '../converge/plan.js'

function normalizeRelPath(p) {
  return String(p ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '')
}

/**
 * 查文件路径（含计划新建路径）的业务域归属，以及引入 target 时是否构成跨业务域私有引用
 */
export async function runConvergeCheckBoundary({ root, profile, project, file, target = null }) {
  const absRoot = resolve(root)
  const projectName = project || basename(absRoot)
  const config = await loadProfile(profile)
  const convergeConfig = resolveConvergeConfig(config.converge ?? null)

  const scan = scanConverge({
    root: absRoot,
    project: projectName,
    config,
    rev: WORKTREE_REV,
    skipCochange: true,
    includeActiveFiles: true
  })

  const relFile = normalizeRelPath(file)
  const relTarget = target ? normalizeRelPath(target) : null

  // 基于仓内全部活源码 + 查询路径重建归属函数，确保尚未新建的文件路径也能准确归域（且保留容器目录判定精度）
  const existingFiles = new Set(scan.activeFiles ?? [])
  existingFiles.add(relFile)
  if (relTarget) existingFiles.add(relTarget)

  const { ownerOf } = createFeatureOwner({
    files: [...existingFiles],
    config,
    sharedSegments: convergeConfig.sharedSegments,
    featureContainers: convergeConfig.featureContainers
  })

  const fileOwner = ownerOf(relFile)
  const targetOwner = relTarget ? ownerOf(relTarget) : null

  const fileInCycles = scan.circularDeps.cycles
    .filter((c) => c.files.includes(relFile))
    .map((c) => ({ id: c.id, size: c.size, sampleCycle: c.sampleCycle }))
  const fileFragmentedParent = scan.overFragmentation.fragmentedParents.find((p) => p.parent === relFile) ?? null
  const targetHotInfo = relTarget
    ? (scan.crossFeature.hotTargets.find((t) => t.target === relTarget) ?? null)
    : null

  let importCheck = null
  if (relTarget && targetOwner) {
    const isCrossFeaturePrivate =
      fileOwner.scope === 'feature' &&
      targetOwner.scope === 'feature' &&
      Boolean(fileOwner.feature) &&
      Boolean(targetOwner.feature) &&
      fileOwner.feature !== targetOwner.feature

    let matchedIgnore = null
    if (isCrossFeaturePrivate) {
      for (const rule of convergeConfig.ignore.crossFeature) {
        if (globToRegExp(rule.from).test(relFile) && globToRegExp(rule.target).test(relTarget)) {
          matchedIgnore = rule
          break
        }
      }
    }

    let verdict = 'allowed'
    let advice = '符合模块边界，可直接引用。'
    if (isCrossFeaturePrivate && matchedIgnore) {
      verdict = 'ignored'
      advice = `跨业务域私有引用，但已命中 profile.converge.ignore.crossFeature 豁免（理由：${matchedIgnore.reason}）。`
    } else if (isCrossFeaturePrivate) {
      verdict = 'cross-feature-private'
      advice = targetHotInfo
        ? `禁止直接跨模块引用：\`${relTarget}\` 属于「${targetOwner.feature}」私有文件且已被 ${targetHotInfo.externalFeatureCount} 个外部模块借用，建议先将其下沉至公共目录（如 src/components 或 src/utils）后再复用。`
        : `不建议直接跨模块引用：\`${relFile}\`（${fileOwner.feature}）→ \`${relTarget}\`（${targetOwner.feature}）属于跨业务域私有引用；请优先复用到公共目录或抽离共享能力。`
    }

    importCheck = {
      from: relFile,
      target: relTarget,
      fromOwner: fileOwner,
      targetOwner,
      isCrossFeaturePrivate,
      verdict,
      ignored: Boolean(matchedIgnore),
      ignoreReason: matchedIgnore?.reason ?? null,
      targetAlreadyHot: Boolean(targetHotInfo),
      advice
    }
  }

  return {
    project: projectName,
    file: relFile,
    owner: fileOwner,
    existingIssues: {
      inCircularDeps: fileInCycles,
      isFragmentedParent: Boolean(fileFragmentedParent),
      fragmentedChildCount: fileFragmentedParent?.childCount ?? 0
    },
    importCheck
  }
}

/**
 * 写新函数前按名称/关键词查仓内已有相似工具函数（公共目录与导出函数优先）
 */
export async function runConvergeFindSimilar({ root, profile, project, query, limit = 10 }) {
  const absRoot = resolve(root)
  const projectName = project || basename(absRoot)
  const config = await loadProfile(profile)

  const scan = scanConverge({
    root: absRoot,
    project: projectName,
    config,
    rev: WORKTREE_REV,
    skipCochange: true,
    includeFunctionCatalog: true
  })

  const rawQuery = String(query ?? '').trim()
  const lowerQuery = rawQuery.toLowerCase()
  const queryWords = new Set(nameWords(rawQuery))
  for (const token of lowerQuery.split(/[^a-z0-9\u4e00-\u9fa5]+/).filter((w) => w.length >= 2)) {
    queryWords.add(token)
  }

  const catalog = scan.functionCatalog ?? []
  const stripLeadingUnderscore = (s) => s.replace(/^_+/, '')
  const normQuery = stripLeadingUnderscore(lowerQuery)
  const scored = []
  for (const fn of catalog) {
    const lowerName = fn.name.toLowerCase()
    const normName = stripLeadingUnderscore(lowerName)
    const lowerFile = fn.file.toLowerCase()
    let score = 0
    const reasons = []

    if (lowerName === lowerQuery || (normQuery.length >= 2 && normName === normQuery)) {
      score += 12
      reasons.push('同名函数')
    } else if (lowerQuery.length >= 2 && lowerName.includes(lowerQuery)) {
      score += 7
      reasons.push('函数名包含关键词')
    } else if (lowerName.length >= 3 && lowerQuery.includes(lowerName)) {
      score += 5
      reasons.push('关键词包含函数名')
    }

    if (queryWords.size > 0 && fn.words.length > 0) {
      let overlap = 0
      const fnWordSet = new Set(fn.words)
      for (const w of queryWords) {
        if (fnWordSet.has(w)) overlap++
      }
      if (overlap > 0) {
        const union = new Set([...queryWords, ...fnWordSet]).size
        score += (overlap / union) * 6 + overlap * 1.2
        reasons.push(`分词重合(${overlap})`)
      }
    }

    if (lowerQuery.length >= 2 && lowerFile.includes(lowerQuery)) {
      score += 2
      reasons.push('文件路径匹配')
    }

    if (score <= 0) continue

    if (fn.scope === 'shared') score += 3
    if (fn.exported) score += 4

    scored.push({
      file: fn.file,
      name: fn.name,
      line: fn.line,
      lineCount: fn.lineCount,
      exported: fn.exported,
      paramCount: fn.paramCount,
      scope: fn.scope,
      feature: fn.feature,
      score: Number(score.toFixed(2)),
      reasons
    })
  }

  scored.sort((a, b) =>
    b.score - a.score ||
    Number(b.scope === 'shared') - Number(a.scope === 'shared') ||
    Number(b.exported) - Number(a.exported) ||
    a.file.localeCompare(b.file)
  )

  const topMatches = scored.slice(0, limit)
  const matchedFiles = new Set(topMatches.map((m) => `${m.file}#${m.name}`))
  const relatedExactClones = (scan.duplicateFunctions?.clusters ?? [])
    .filter((c) => c.kind === 'exact-clone' && c.members.some((m) => matchedFiles.has(`${m.file}#${m.name}`)))
    .slice(0, 5)
    .map((c) => ({
      id: c.id,
      members: c.members.map((m) => `${m.file}:${m.line} ${m.name}`)
    }))

  return {
    project: projectName,
    query: rawQuery,
    scannedFunctions: catalog.length,
    matches: topMatches,
    relatedExactClones,
    tip: topMatches.length > 0
      ? '请优先复用 scope 为 shared 的已有导出函数，避免在业务目录重复造轮子。'
      : '未找到明显相似的已有函数；若该能力通用，建议直接放到公共目录（如 src/utils/）。'
  }
}

/**
 * 改完代码后增量自检（默认对比 HEAD → WORKTREE，秒级发现本次引入的架构债）
 */
export async function runConvergeCheckChange({
  root,
  profile,
  project,
  base = 'HEAD',
  head = WORKTREE_REV,
  dir = null,
  crossFeatureRisk = false
}) {
  const absRoot = resolve(root)
  const projectName = project || basename(absRoot)
  const config = await loadProfile(profile)
  const result = checkConverge({
    root: absRoot,
    project: projectName,
    config,
    base,
    head,
    auditDir: dir,
    options: { crossFeatureLevel: crossFeatureRisk ? 'risk' : 'warn' }
  })
  return {
    project: result.project,
    base: result.base,
    head: result.head,
    changedFiles: result.changedFiles,
    summary: result.summary,
    findings: result.findings,
    resolved: result.resolved,
    markdown: formatConvergeCheckMarkdown(result)
  }
}

/**
 * 获取 P2 存量受控收敛任务包（按低风险高收益排序，供编码 AI 小步执行重构）
 */
export async function runConvergeRefactorPlan({
  root,
  profile,
  project,
  kinds = null,
  maxRisk = 'low',
  top = 5,
  dir = null
}) {
  const absRoot = resolve(root)
  const projectName = project || basename(absRoot)
  const config = await loadProfile(profile)
  const scan = scanConverge({
    root: absRoot,
    project: projectName,
    config,
    rev: WORKTREE_REV,
    auditDir: dir,
    skipCochange: true
  })
  const plan = buildConvergePlan(scan, { kinds, maxRisk, top })
  return {
    ...plan,
    markdown: formatConvergePlanMarkdown(plan)
  }
}
