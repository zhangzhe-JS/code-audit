/**
 * P1-a：code-converge 增量架构门禁（CI / MR Soft Gate & 编码 AI 改后自检）
 *
 * 对比 base 与 head（支持 head = 'WORKTREE' 扫描未提交改动），只报告本次变更净新增的架构债：
 * - 新增同步循环依赖（risk）
 * - 新增语法解析报错（risk）
 * - 新增跨业务域私有引用（默认 warn，可配置为 risk）
 * - 新增 100% 精确克隆函数（warn）
 * - 新增 / 恶化被拆碎父文件（warn / info）
 * - 新增纯透传空壳转发层（info）
 *
 * 防误报纪律：
 * - 全部使用“无行号稳定键”做差集，文件顶部增删注释不会导致历史旧债误报为新增
 * - 自动尊重 profile.converge.ignore 白名单（已在 scanConverge 前置过滤）
 * - 默认 Soft Gate（不因发现项退出码为 1），传入 --fail-on risk|warn 才作为 CI 硬门禁
 */
import { git } from '../history/git.js'
import { scanConverge, WORKTREE_REV } from './index.js'

const LEVEL_ORDER = Object.freeze({ risk: 0, warn: 1, info: 2 })
const LEVEL_LABELS = Object.freeze({
  risk: '需处理（risk）',
  warn: '需确认（warn）',
  info: '提示（info）'
})

function isWorktree(rev) {
  return typeof rev === 'string' && rev.trim().toUpperCase() === WORKTREE_REV
}

function memberKey(m) {
  return `${m.file}#${m.name}`
}

function pairSig(a, b) {
  return a < b ? `${a}\0${b}` : `${b}\0${a}`
}

function getExactCloneClusters(result) {
  if (Array.isArray(result?.duplicateFunctions?.exactCloneClusters)) {
    return result.duplicateFunctions.exactCloneClusters
  }
  return (result?.duplicateFunctions?.clusters ?? []).filter((c) => c.kind === 'exact-clone')
}

function collectExactClonePairs(result) {
  const pairSet = new Set()
  for (const c of getExactCloneClusters(result)) {
    const keys = c.members.map(memberKey)
    for (let i = 0; i < keys.length; i++) {
      for (let j = i + 1; j < keys.length; j++) {
        pairSet.add(pairSig(keys[i], keys[j]))
      }
    }
  }
  return pairSet
}

function collectChangedFiles(root, base, head) {
  const files = new Set()
  const addLines = (raw) => {
    for (const line of String(raw ?? '').split(/\r?\n/)) {
      const f = line.trim()
      if (f) files.add(f)
    }
  }
  try {
    if (isWorktree(head)) {
      addLines(git(root, ['diff', '--name-only', '--relative', base]))
      addLines(git(root, ['ls-files', '--others', '--exclude-standard']))
    } else {
      addLines(git(root, ['diff', '--name-only', '--relative', base, head]))
    }
  } catch {
    return null
  }
  return files
}

/**
 * 纯函数对比两份 scanConverge 结果，计算本次变更净新增的架构问题与消除项
 * @param {object} opts
 * @param {object} opts.before
 * @param {object} opts.after
 * @param {Set<string>|string[]|null} [opts.changedFiles]
 * @param {{ crossFeatureLevel?: 'warn'|'risk' }} [opts.options]
 */
export function compareConverge({ before, after, changedFiles = null, options = {} }) {
  const crossFeatureLevel = options.crossFeatureLevel === 'risk' ? 'risk' : 'warn'
  const changedSet = changedFiles ? new Set(changedFiles) : null
  const findings = []
  const resolved = []

  const add = (level, kind, key, detail, extra = {}) => {
    findings.push({ level, kind, key, detail, ...extra })
  }

  // 1. 新增解析失败文件（risk：语法坏了会导致静默漏报；优先消费全量 parseErrors，回退兼容 parseErrorSamples）
  const beforeParseErrList = before.crossFeature?.blindSpots?.parseErrors ?? before.crossFeature?.blindSpots?.parseErrorSamples ?? []
  const afterParseErrList = after.crossFeature?.blindSpots?.parseErrors ?? after.crossFeature?.blindSpots?.parseErrorSamples ?? []
  const beforeParseErrFiles = new Set(beforeParseErrList.map((x) => x.file))
  for (const err of afterParseErrList) {
    if (!beforeParseErrFiles.has(err.file)) {
      add('risk', 'parse-error', err.file, `文件 \`${err.file}\` 解析失败（${err.message ?? '语法错误'}），增量检查结果可能不完整`, { file: err.file })
    }
  }
  if (
    afterParseErrList.length === 0 &&
    (after.crossFeature?.blindSpots?.parseErrorsCount ?? 0) > (before.crossFeature?.blindSpots?.parseErrorsCount ?? 0)
  ) {
    add('risk', 'parse-error', 'parse-errors', `解析报错文件数由 ${before.crossFeature.blindSpots.parseErrorsCount} 增加到 ${after.crossFeature.blindSpots.parseErrorsCount}`)
  }

  // 2. 新增同步循环依赖（risk）
  const beforeCycles = before.circularDeps?.cycles ?? []
  const afterCycles = after.circularDeps?.cycles ?? []
  const beforeCycleSets = beforeCycles.map((c) => new Set(c.files))
  const afterCycleSets = afterCycles.map((c) => new Set(c.files))

  for (const c of afterCycles) {
    const coveredByBefore = beforeCycleSets.some((bSet) => c.files.every((f) => bSet.has(f)))
    if (!coveredByBefore) {
      const chain = (c.sampleCycle ?? c.files).join(' → ')
      const cutHint = c.suggestedCut ? `；建议破环：切断 \`${c.suggestedCut.from}\` → \`${c.suggestedCut.to}\`` : ''
      add(
        'risk',
        'new-circular-dep',
        c.files.slice().sort().join(' | '),
        `新增${c.crossFeature ? '跨模块' : ''}同步循环依赖（${c.size} 个文件）：\`${chain}\`${cutHint}`,
        { files: c.files, crossFeature: c.crossFeature, sampleCycle: c.sampleCycle, suggestedCut: c.suggestedCut }
      )
    }
  }
  for (const c of beforeCycles) {
    const stillPresent = afterCycleSets.some((aSet) => c.files.every((f) => aSet.has(f)))
    if (!stillPresent) {
      resolved.push({
        kind: 'circular-dep',
        key: c.files.slice().sort().join(' | '),
        detail: `消除了同步循环依赖（${c.size} 个文件）：\`${(c.sampleCycle ?? c.files).join(' → ')}\``
      })
    }
  }

  // 3. 新增跨业务域私有引用（无行号稳定键 from -> target）
  const beforeEdgeKeys = new Set((before.crossFeature?.edges ?? []).map((e) => `${e.from}\0${e.target}`))
  const afterEdgeByKey = new Map()
  for (const e of after.crossFeature?.edges ?? []) {
    const k = `${e.from}\0${e.target}`
    if (!afterEdgeByKey.has(k)) afterEdgeByKey.set(k, e)
  }
  for (const [k, e] of afterEdgeByKey) {
    if (!beforeEdgeKeys.has(k)) {
      add(
        crossFeatureLevel,
        'new-cross-feature',
        `${e.from} -> ${e.target}`,
        `新增跨业务域私有引用：\`${e.from}:${e.line}\`（${e.fromFeature}）直接引用了 \`${e.target}\`（${e.targetFeature}）；若需共享请下沉至公共目录，或在 profile.converge.ignore.crossFeature 写明豁免理由`,
        { from: e.from, line: e.line, target: e.target, fromFeature: e.fromFeature, targetFeature: e.targetFeature }
      )
    }
  }
  for (const k of beforeEdgeKeys) {
    if (!afterEdgeByKey.has(k)) {
      const [from, target] = k.split('\0')
      resolved.push({
        kind: 'cross-feature',
        key: `${from} -> ${target}`,
        detail: `消除了跨业务域私有引用：\`${from}\` → \`${target}\``
      })
    }
  }

  // 4. 新增 100% 精确克隆函数（warn，直接消费未截断的 exactCloneClusters，防止大仓 >30 组时漏报或假消除）
  const beforeClonePairs = collectExactClonePairs(before)
  const afterClonePairs = collectExactClonePairs(after)
  for (const c of getExactCloneClusters(after)) {
    const keys = c.members.map(memberKey)
    let hasNewPair = false
    let touchesChanged = changedSet === null || changedSet.size === 0
    for (let i = 0; i < keys.length; i++) {
      for (let j = i + 1; j < keys.length; j++) {
        if (!beforeClonePairs.has(pairSig(keys[i], keys[j]))) {
          hasNewPair = true
          if (changedSet && (changedSet.has(c.members[i].file) || changedSet.has(c.members[j].file))) {
            touchesChanged = true
          }
        }
      }
    }
    if (hasNewPair && touchesChanged) {
      const memberText = c.members.map((m) => `\`${m.file}:${m.line} ${m.name}\``).join(' / ')
      add(
        'warn',
        'new-exact-clone',
        keys.slice().sort().join(' | '),
        `新增 100% 结构一致的重复函数（${c.members.length} 处，已忽略变量名与字面量差异）：${memberText}；合并前请核对常量/边界条件，建议复用已有函数或抽至公共工具`,
        { members: c.members, crossFeature: c.crossFeature }
      )
    }
  }
  for (const c of getExactCloneClusters(before)) {
    const keys = c.members.map(memberKey)
    let anyRemain = false
    for (let i = 0; i < keys.length; i++) {
      for (let j = i + 1; j < keys.length; j++) {
        if (afterClonePairs.has(pairSig(keys[i], keys[j]))) anyRemain = true
      }
    }
    if (!anyRemain) {
      resolved.push({
        kind: 'exact-clone',
        key: keys.slice().sort().join(' | '),
        detail: `消除了 100% 精确克隆函数组：${c.members.map((m) => `\`${m.file} ${m.name}\``).join(' / ')}`
      })
    }
  }

  // 5. 新增纯透传空壳转发层（info）
  const beforeWrappers = new Set((before.overFragmentation?.thinWrappers ?? []).map((w) => w.file))
  const afterWrappers = new Set((after.overFragmentation?.thinWrappers ?? []).map((w) => w.file))
  for (const w of after.overFragmentation?.thinWrappers ?? []) {
    if (!beforeWrappers.has(w.file)) {
      add(
        'info',
        'new-thin-wrapper',
        w.file,
        `新增纯透传空壳文件 \`${w.file}\`（${w.reason}）；若非约定路由/占位文件建议直接移除或内联`,
        { file: w.file, targets: w.targets }
      )
    }
  }
  for (const f of beforeWrappers) {
    if (!afterWrappers.has(f)) {
      resolved.push({
        kind: 'thin-wrapper',
        key: f,
        detail: `消除了纯透传空壳文件：\`${f}\``
      })
    }
  }

  // 6. 新增或恶化碎片父文件（warn / info）
  const beforeParents = new Map((before.overFragmentation?.fragmentedParents ?? []).map((p) => [p.parent, p]))
  const afterParents = new Map((after.overFragmentation?.fragmentedParents ?? []).map((p) => [p.parent, p]))
  for (const [parent, p] of afterParents) {
    const prev = beforeParents.get(parent)
    if (!prev) {
      const childText = p.children.slice(0, 5).map((c) => `\`${c.file}\`(${c.effectiveLines}行)`).join('、')
      add(
        'warn',
        'new-fragmented-parent',
        parent,
        `新增过度拆分父文件 \`${parent}\`（独占 ${p.childCount} 个一次性子文件：${childText}${p.children.length > 5 ? '…' : ''}）；建议评估把过薄子文件反向内联`,
        { parent, childCount: p.childCount, children: p.children.map((c) => c.file) }
      )
    } else if (p.childCount > prev.childCount) {
      const prevChildSet = new Set(prev.children.map((c) => c.file))
      const addedChildren = p.children.filter((c) => !prevChildSet.has(c.file))
      if (addedChildren.length > 0) {
        add(
          'info',
          'worsened-fragmented-parent',
          parent,
          `碎片父文件 \`${parent}\` 的独占一次性子文件由 ${prev.childCount} 个增至 ${p.childCount} 个（新增：${addedChildren.map((c) => `\`${c.file}\``).join('、')}）`,
          { parent, beforeChildCount: prev.childCount, childCount: p.childCount, addedChildren: addedChildren.map((c) => c.file) }
        )
      }
    }
  }
  for (const [parent, prev] of beforeParents) {
    if (!afterParents.has(parent)) {
      resolved.push({
        kind: 'fragmented-parent',
        key: parent,
        detail: `消除了碎片父文件：\`${parent}\`（原独占 ${prev.childCount} 个一次性子文件）`
      })
    }
  }

  findings.sort((a, b) =>
    LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level] ||
    a.kind.localeCompare(b.kind) ||
    a.key.localeCompare(b.key)
  )

  const summary = {
    risk: findings.filter((f) => f.level === 'risk').length,
    warn: findings.filter((f) => f.level === 'warn').length,
    info: findings.filter((f) => f.level === 'info').length,
    total: findings.length,
    resolvedCount: resolved.length
  }

  return {
    project: after.project,
    base: { rev: before.commit, shortCommit: before.shortCommit },
    head: { rev: after.commit, shortCommit: after.shortCommit, worktree: Boolean(after.worktree) },
    changedFiles: changedSet ? [...changedSet].sort() : null,
    summary,
    findings,
    resolved
  }
}

/**
 * 端到端执行增量架构检查：分别对 base 和 head（支持 'WORKTREE'）做轻量静态扫描再做净新增差集
 * @param {object} opts
 * @param {string} opts.root
 * @param {string} [opts.project]
 * @param {object} [opts.config]
 * @param {string} opts.base
 * @param {string} [opts.head]
 * @param {object|null} [opts.converge]
 * @param {string|null} [opts.auditDir]
 * @param {{ crossFeatureLevel?: 'warn'|'risk' }} [opts.options]
 */
export function checkConverge({
  root,
  project,
  config,
  base,
  head = 'HEAD',
  converge = null,
  auditDir = null,
  options = {}
}) {
  const changedFiles = collectChangedFiles(root, base, head)
  const before = scanConverge({
    root,
    project,
    config,
    rev: base,
    converge,
    auditDir,
    skipCochange: true
  })
  const after = scanConverge({
    root,
    project,
    config,
    rev: head,
    converge,
    auditDir: isWorktree(head) ? null : auditDir,
    skipCochange: true
  })
  return compareConverge({ before, after, changedFiles, options })
}

/**
 * 根据 --fail-on 门禁等级判断是否应返回非零退出码（默认 Soft Gate 返回 false）
 * @param {{ summary: { risk: number, warn: number } }} result
 * @param {'risk'|'warn'|null|undefined} failOn
 */
export function shouldFailConvergeCheck(result, failOn = null) {
  if (!failOn) return false
  if (failOn === 'risk') return (result.summary?.risk ?? 0) > 0
  if (failOn === 'warn') return (result.summary?.risk ?? 0) + (result.summary?.warn ?? 0) > 0
  throw new Error(`--fail-on 只支持 risk 或 warn：${failOn}`)
}

/**
 * 渲染适合 MR 评论、CI 日志与终端查看的增量检查 Markdown
 */
export function formatConvergeCheckMarkdown(result) {
  const lines = []
  const headLabel = result.head.worktree ? `${result.head.shortCommit}（当前工作区）` : `\`${result.head.shortCommit}\``
  lines.push(`# 架构收敛增量检查：${result.project}`)
  lines.push('')
  lines.push(`- **对比区间**：\`${result.base.shortCommit}\` → ${headLabel}${result.changedFiles ? `（变更文件 ${result.changedFiles.length} 个）` : ''}`)
  lines.push(`- **净新增问题**：需处理（risk）**${result.summary.risk}** ｜ 需确认（warn）**${result.summary.warn}** ｜ 提示（info）**${result.summary.info}** ｜ 本次消除旧债 **${result.summary.resolvedCount}** 项`)
  lines.push('')

  if (result.findings.length === 0) {
    lines.push('✅ 本次改动未引入新的循环依赖、跨业务域私有引用、精确克隆函数或过度拆分问题。')
    lines.push('')
  } else {
    for (const level of ['risk', 'warn', 'info']) {
      const group = result.findings.filter((f) => f.level === level)
      if (group.length === 0) continue
      lines.push(`## ${LEVEL_LABELS[level]}（${group.length}）`)
      lines.push('')
      for (const item of group) {
        lines.push(`- ${item.detail}`)
      }
      lines.push('')
    }
  }

  if (result.resolved.length > 0) {
    lines.push(`## 🎉 本次顺手消除的存量架构债（${result.resolved.length}）`)
    lines.push('')
    for (const r of result.resolved.slice(0, 15)) {
      lines.push(`- ${r.detail}`)
    }
    if (result.resolved.length > 15) {
      lines.push(`- …另有 ${result.resolved.length - 15} 项`)
    }
    lines.push('')
  }

  return lines.join('\n')
}
