/**
 * code-converge P0-a 主入口
 *
 * 只读扫描指定提交的源码快照与 Git 历史，并支持通过 auditDir 复用 code-audit 已有产物：
 * 1. oxc-parser AST 级静态依赖提取（区分运行时引用与 import type，附带解析盲区）
 * 2. 业务域归属（profile.menus + 壳入口穿透 + 目录约定）
 * 3. 跨业务域私有文件偷调（Cross-feature Import）
 * 4. Git 共变耦合（宽采集 + 三档分级 + 自适应阈值 + 过滤账单）
 * 5. 多源交叉印证 + A / B / C 证据分级 + AI 语义裁决队列（Top 10）
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { basename, join, posix } from 'node:path'
import { DEFAULT_CONFIG, isQuarantinedPath } from '../core/config.js'
import { createSnapshot } from '../collect/snapshot.js'
import { stripComments } from '../collect/strip-comments.js'
import { git, resolveCommit } from '../history/git.js'
import { resolveConvergeConfig } from './config.js'
import { extractAstImports } from './ast-imports.js'
import { createFeatureOwner } from './feature-ownership.js'
import { analyzeCrossFeature } from './cross-feature.js'
import { analyzeCircularDeps } from './circular-deps.js'
import { analyzeOverFragmentation } from './over-fragmentation.js'
import { analyzeDuplicateFunctions, collectFunctionCatalog } from './duplicate-functions.js'
import { analyzeCochange } from './cochange.js'
import { loadAuditEvidence } from './audit-evidence.js'
import { correlateEvidence } from './correlate.js'

const globs = (list) => (list ?? []).map((p) => `:(glob)${p}`)
const TSCONFIG_CANDIDATES = ['tsconfig.json', 'tsconfig.app.json', 'jsconfig.json']
export const WORKTREE_REV = 'WORKTREE'

function isWorktreeRev(rev) {
  return typeof rev === 'string' && rev.trim().toUpperCase() === WORKTREE_REV
}

/**
 * 工作区只读快照：直接读取磁盘上已跟踪（含未提交改动）与未跟踪的非忽略源码文件，
 * 供增量自检与编码 AI 写前/改后实时扫描使用（零改动仓库、零临时目录复制）。
 */
function createWorktreeSnapshot(root) {
  let commit = 'worktree'
  try {
    commit = resolveCommit(root, 'HEAD')
  } catch {
    // 允许尚无初始提交的新仓库也能做静态扫描
  }
  return {
    commit,
    isWorktree: true,
    dir: root,
    list(pathspecs) {
      if (pathspecs.length === 0) return []
      const out = git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...pathspecs], { raw: true })
      const unique = new Set()
      for (const f of out.split('\0')) {
        if (!f) continue
        const full = join(root, f)
        if (!existsSync(full)) continue
        try {
          if (statSync(full).isFile()) unique.add(f)
        } catch {
          // 跳过失效软链等不可读项
        }
      }
      return [...unique].sort()
    },
    extract() {},
    readFile(relPath) {
      return readFileSync(join(root, relPath), 'utf8')
    },
    cleanup() {}
  }
}

function emptyCochangeResult(convergeConfig) {
  return {
    options: {
      days: convergeConfig.days,
      maxCommits: convergeConfig.maxCommits,
      configuredMaxFiles: convergeConfig.maxFilesPerCommit,
      effectiveMaxFiles: typeof convergeConfig.maxFilesPerCommit === 'number' ? convergeConfig.maxFilesPerCommit : convergeConfig.autoMaxFilesMin,
      lowActivityAdjusted: false,
      captureMinCochanges: convergeConfig.captureMinCochanges,
      captureMinConfidence: convergeConfig.captureMinConfidence,
      tiers: convergeConfig.tiers
    },
    cleaning: {
      totalRawCommits: 0,
      filteredNoiseSubject: 0,
      filteredNoActiveFiles: 0,
      filteredMegaCommits: 0,
      analyzedCommits: 0,
      resolvedRenames: 0
    },
    overallSpread: { avgFiles: 0, p50Files: 0, p95Files: 0 },
    monthlyTrend: [],
    summary: {
      pairCount: 0,
      crossFeaturePairCount: 0,
      tierCounts: { high: 0, watch: 0, weak: 0 },
      clusterCount: 0
    },
    audit: {
      megaCommitBoundarySamples: [],
      noiseSubjectSamples: []
    },
    clusters: [],
    pairs: []
  }
}

/**
 * 未显式配置 aliases 时，从 tsconfig / jsconfig（支持相对路径 extends 链与 references 子配置）
 * 以及 package.json#imports 兜底提取单目标路径别名
 */
function inferAliasesFromTsconfig(snap, readSnapFile) {
  const allConfigLikes = new Set(snap.list([':(glob)**/*config*.json', 'package.json']))
  if (allConfigLikes.size === 0) return {}

  const extracted = new Set()
  const readJsonClean = (relFile) => {
    if (!allConfigLikes.has(relFile)) return null
    if (!extracted.has(relFile)) {
      snap.extract([relFile])
      extracted.add(relFile)
    }
    try {
      const raw = readSnapFile(relFile)
      const cleaned = stripComments(raw).replace(/,\s*([}\]])/g, '$1')
      return JSON.parse(cleaned)
    } catch {
      return null
    }
  }

  const resolveRelTsconfig = (fromFile, refPath) => {
    if (typeof refPath !== 'string' || (!refPath.startsWith('./') && !refPath.startsWith('../'))) return null
    const baseDir = posix.dirname(fromFile)
    const norm = posix.normalize(posix.join(baseDir === '.' ? '' : baseDir, refPath)).replace(/^\.\//, '')
    if (!norm || norm.startsWith('..') || norm.startsWith('/')) return null
    for (const cand of [norm, `${norm}.json`, `${norm}/tsconfig.json`]) {
      if (allConfigLikes.has(cand)) return cand
    }
    return null
  }

  const visited = new Set()
  const loadEffectiveCompilerOptions = (file) => {
    if (!file || visited.has(file)) return { baseDir: '.', pathsEntries: [] }
    visited.add(file)
    const json = readJsonClean(file)
    if (!json || typeof json !== 'object') return { baseDir: '.', pathsEntries: [] }

    const fileDir = posix.dirname(file)
    const mergedEntries = []

    // 1. 先合入 extends 父配置（支持字符串与 TS 5.0+ 数组）
    const extList = Array.isArray(json.extends) ? json.extends : (typeof json.extends === 'string' ? [json.extends] : [])
    for (const ext of extList) {
      const parentFile = resolveRelTsconfig(file, ext)
      if (parentFile) {
        const parentRes = loadEffectiveCompilerOptions(parentFile)
        mergedEntries.push(...parentRes.pathsEntries)
      }
    }

    // 2. 当前文件的 compilerOptions.paths（按声明该 paths/baseUrl 的配置文件所在目录解析）
    const co = json.compilerOptions
    const localBaseUrl = typeof co?.baseUrl === 'string'
      ? posix.normalize(posix.join(fileDir, co.baseUrl))
      : fileDir
    if (co?.paths && typeof co.paths === 'object') {
      mergedEntries.push({ baseDir: localBaseUrl, paths: co.paths })
    }

    // 3. Solution-style tsconfig 的 references（如 tsconfig.json -> ./tsconfig.app.json）
    if (Array.isArray(json.references)) {
      for (const ref of json.references) {
        const refFile = resolveRelTsconfig(file, ref?.path)
        if (refFile) {
          const refRes = loadEffectiveCompilerOptions(refFile)
          mergedEntries.push(...refRes.pathsEntries)
        }
      }
    }

    return { baseDir: localBaseUrl, pathsEntries: mergedEntries }
  }

  const inferred = {}
  const applyPatternMap = (baseDir, mapObj) => {
    for (const [pat, rawTarget] of Object.entries(mapObj)) {
      const targetStr = Array.isArray(rawTarget) ? rawTarget[0] : rawTarget
      if (typeof targetStr !== 'string') continue
      if (!pat.endsWith('/*') && !pat.endsWith('*')) continue
      if (!targetStr.endsWith('/*') && !targetStr.endsWith('*')) continue
      const key = pat.endsWith('/*') ? pat.slice(0, -2) : pat.slice(0, -1)
      const valStem = targetStr.endsWith('/*') ? targetStr.slice(0, -2) : targetStr.slice(0, -1)
      if (!key || key.includes('*')) continue
      const targetDir = posix.normalize(posix.join(baseDir, valStem)).replace(/\/+$/, '').replace(/^\.\//, '')
      if (targetDir && targetDir !== '.' && !targetDir.startsWith('..') && !targetDir.startsWith('/')) {
        inferred[key] = targetDir
      }
    }
  }

  for (const cand of TSCONFIG_CANDIDATES) {
    if (!allConfigLikes.has(cand)) continue
    const { pathsEntries } = loadEffectiveCompilerOptions(cand)
    // 后声明（子配置）覆盖先声明（父 extends 配置）
    for (const entry of pathsEntries) {
      applyPatternMap(entry.baseDir, entry.paths)
    }
  }

  // 兜底识别 package.json 的 Node 子路径导入（如 "imports": { "#*": "./src/*" } 或 { "#utils/*": "./src/utils/*" }）
  const pkgJson = readJsonClean('package.json')
  if (pkgJson?.imports && typeof pkgJson.imports === 'object') {
    applyPatternMap('.', pkgJson.imports)
  }

  return inferred
}

/**
 * @param {object} opts
 * @param {string} opts.root     仓库根目录（绝对路径）
 * @param {string} [opts.project] 项目名
 * @param {Readonly<import('../core/config.js').Config>} [opts.config]
 * @param {string} [opts.rev]    目标提交，默认 HEAD；传 'WORKTREE' 时直接只读扫描当前工作区（含未提交改动）
 * @param {object} [opts.converge] CLI 级 converge 参数覆盖
 * @param {string|null} [opts.auditDir] 可选：已有 code-audit 产物目录（复用 files/verified/api JSON）
 * @param {boolean} [opts.skipCochange] 可选：跳过 Git 共变统计（供增量 check 与实时自检提速）
 * @param {boolean} [opts.includeFunctionCatalog] 可选：附带全仓函数目录（供 MCP 写前查重使用）
 */
export function scanConverge({
  root,
  project,
  config = DEFAULT_CONFIG,
  rev = 'HEAD',
  converge = null,
  auditDir = null,
  skipCochange = false,
  includeFunctionCatalog = false,
  includeActiveFiles = false
}) {
  const projectName = project || basename(root)
  const convergeConfig = resolveConvergeConfig(config.converge ?? null, converge)
  const byExt = (f) => config.extensions.some((e) => f.endsWith(e))

  const worktreeMode = isWorktreeRev(rev)
  // 兼容 Monorepo 子目录运行：git checkout-index 按 Git 顶层路径写入临时目录，需拼上子目录前缀；工作区模式直接按 root 相对路径读取
  const repoPrefix = worktreeMode ? '' : git(root, ['rev-parse', '--show-prefix'])
  const snap = worktreeMode ? createWorktreeSnapshot(root) : createSnapshot(root, rev)
  const readSnapFile = worktreeMode
    ? (relPath) => snap.readFile(relPath)
    : (relPath) => readFileSync(join(snap.dir, repoPrefix, relPath), 'utf8')
  try {
    const allSources = snap.list(config.sourceRoots).filter(byExt)
    const testFiles = new Set(snap.list(globs(config.testEntries)))
    const ignored = new Set(snap.list(globs(config.scanIgnore)))

    // unplugin-vue-components / unplugin-auto-import 默认将 .d.ts 生成在项目根目录或 types/ 下，不能只扫 sourceRoots
    const dtsSpecs = [
      ':(glob)*.d.ts',
      ':(glob)types/**/*.d.ts',
      ':(glob)typings/**/*.d.ts',
      ...config.sourceRoots.map((r) => `:(glob)${r}/**/*.d.ts`)
    ]
    const declarationPaths = [...new Set(snap.list(dtsSpecs))]
      .filter((f) => !ignored.has(f) && !isQuarantinedPath(f, config))

    const activeSources = allSources.filter((f) => {
      if (f.endsWith('.d.ts')) return false
      if (testFiles.has(f) || ignored.has(f)) return false
      if (isQuarantinedPath(f, config)) return false
      return true
    })

    const effectiveAliases = Object.keys(config.aliases ?? {}).length > 0
      ? config.aliases
      : inferAliasesFromTsconfig(snap, readSnapFile)
    const effectiveConfig = effectiveAliases === config.aliases
      ? config
      : { ...config, aliases: effectiveAliases }

    snap.extract([...activeSources, ...declarationPaths])
    const fileContents = activeSources.map((path) => ({
      path,
      content: readSnapFile(path)
    }))
    const declarationFiles = declarationPaths.map((path) => ({
      path,
      content: readSnapFile(path)
    }))

    // 1. AST 静态依赖提取（含全局组件、自动导入、import.meta.glob 与 <script src>，供全维度复用）
    const astImports = extractAstImports({
      files: fileContents,
      declarationFiles,
      extensions: effectiveConfig.extensions,
      aliases: effectiveAliases,
      auditSampleSize: convergeConfig.auditSampleSize
    })

    // 2. 通用业务域归属
    const { ownerOf, summarize } = createFeatureOwner({
      files: activeSources,
      fileContents,
      astImports,
      config: effectiveConfig,
      sharedSegments: convergeConfig.sharedSegments,
      featureContainers: convergeConfig.featureContainers
    })
    const ownership = summarize(activeSources)

    // 2.5 加载已有 code-audit 产物（校验提交号一致性，避免过期死代码结论误导当前扫描）
    const auditEvidence = loadAuditEvidence({
      auditDir,
      project: projectName,
      expectedCommit: snap.commit
    })

    // 3. 跨业务域私有引用（热点统计自动排除已确认死代码，支持 profile.converge.ignore.crossFeature 豁免）
    const crossFeature = analyzeCrossFeature({
      files: fileContents,
      aliases: effectiveAliases,
      ownerOf,
      hotTargetMinFeatures: convergeConfig.hotTargetMinFeatures,
      auditSampleSize: convergeConfig.auditSampleSize,
      astImports,
      deadFiles: auditEvidence.deadFiles,
      ignoreRules: convergeConfig.ignore.crossFeature
    })

    // 3.5 循环依赖检测（Tarjan SCC + 最短代表环，仅走同步静态加载边，真 re-export barrel 判定）
    const circularDeps = analyzeCircularDeps({
      outgoing: astImports.syncOutgoing ?? astImports.outgoing,
      refsByTarget: astImports.refsByTarget,
      ownerOf,
      deadFiles: auditEvidence.deadFiles
    })

    // 4. 过度拆分 / 一次性碎文件 / 空壳转发层（P0-b）
    const overFragmentation = analyzeOverFragmentation({
      files: fileContents,
      refsByTarget: astImports.refsByTarget,
      outgoing: astImports.outgoing,
      parsedPrograms: astImports.engine === 'oxc-parser' ? astImports.parsedPrograms : null,
      ownerOf,
      config: effectiveConfig,
      convergeConfig,
      deadFiles: auditEvidence.deadFiles
    })

    // 5. 跨目录重复造轮子 / 双胞胎函数探测（P0-c，复用 AST 解析结果避免重复解析）
    const duplicateFunctions = analyzeDuplicateFunctions({
      files: fileContents,
      ownerOf,
      convergeConfig,
      parsedPrograms: astImports.engine === 'oxc-parser' ? astImports.parsedPrograms : null,
      deadFiles: auditEvidence.deadFiles
    })

    // 6. Git 共变耦合（增量检查或实时自检时可通过 skipCochange 跳过以提速）
    const cochangeResult = skipCochange
      ? emptyCochangeResult(convergeConfig)
      : analyzeCochange({
          root,
          rev: snap.commit,
          activeFiles: activeSources,
          ownerOf,
          convergeConfig
        })

    const functionCatalog = includeFunctionCatalog
      ? collectFunctionCatalog({
          files: fileContents,
          ownerOf,
          parsedPrograms: astImports.engine === 'oxc-parser' ? astImports.parsedPrograms : null,
          deadFiles: auditEvidence.deadFiles
        })
      : undefined

    // 7. 多源交叉印证（A / B / C 分级 + 跨维度 Top 10 优先行动队列）
    const evidence = correlateEvidence({
      crossFeature,
      circularDeps,
      overFragmentation,
      duplicateFunctions,
      cochange: cochangeResult,
      outgoing: astImports.outgoing,
      auditEvidence
    })

    const ignoredItems = {
      thinWrappers: overFragmentation.ignored?.thinWrappers ?? [],
      singleUseFiles: overFragmentation.ignored?.singleUseFiles ?? [],
      crossFeature: crossFeature.ignoredEdges ?? []
    }
    const ignoredCount =
      ignoredItems.thinWrappers.length +
      ignoredItems.singleUseFiles.length +
      ignoredItems.crossFeature.length

    return {
      version: 6,
      tool: 'code-converge',
      stage: 'P1-precision',
      project: projectName,
      sourceRoot: config.sourceRoots?.[0] ?? 'src',
      healthThresholds: convergeConfig.healthThresholds,
      commit: snap.commit,
      shortCommit: worktreeMode ? `${snap.commit.slice(0, config.shortHashLength ?? 8)}+wt` : snap.commit.slice(0, config.shortHashLength ?? 8),
      worktree: worktreeMode,
      generatedAt: new Date().toISOString(),
      engines: {
        ast: astImports.engine,
        implicitRefs: astImports.implicitStats,
        auditSources: evidence.auditSources,
        staleAuditSources: auditEvidence.staleSources
      },
      summary: {
        activeSourceFiles: activeSources.length,
        featureCount: ownership.features.length,
        ownershipCounts: ownership.counts,
        crossFeatureEdges: crossFeature.summary.edgeCount,
        crossFeatureHotTargets: crossFeature.summary.hotTargetCount,
        circularCycles: circularDeps.summary.cycleCount,
        crossFeatureCircularCycles: circularDeps.summary.crossFeatureCycleCount,
        singleUseFiles: overFragmentation.summary.singleUseCount,
        fragmentedParents: overFragmentation.summary.fragmentedParentCount,
        thinWrappers: overFragmentation.summary.thinWrapperCount,
        duplicateFunctionClusters: duplicateFunctions.summary.clusterCount,
        exactCloneGroups: duplicateFunctions.summary.exactCloneGroups,
        ignoredCount,
        cochangeAnalyzedCommits: cochangeResult.cleaning.analyzedCommits,
        avgFilesPerCommit: cochangeResult.overallSpread.avgFiles,
        cochangeTierCounts: cochangeResult.summary.tierCounts,
        cochangeClusters: cochangeResult.summary.clusterCount,
        crossFeatureCochangePairs: cochangeResult.summary.crossFeaturePairCount,
        evidenceGrades: {
          crossFeatureEdges: evidence.edgeGrades,
          cochangePairs: evidence.pairGrades,
          aiReviewQueueCount: evidence.aiReviewQueue.length
        },
        blindSpots: {
          unassignedFiles: ownership.unassignedFiles.length,
          parseErrors: crossFeature.blindSpots.parseErrorsCount,
          unresolvedCodeImports: crossFeature.blindSpots.unresolvedCodeImportsCount,
          dynamicImports: crossFeature.blindSpots.dynamicImportsCount
        }
      },
      ownership,
      crossFeature,
      circularDeps,
      overFragmentation,
      duplicateFunctions,
      cochange: cochangeResult,
      evidence,
      ignored: {
        total: ignoredCount,
        ...ignoredItems
      },
      ...(functionCatalog ? { functionCatalog } : {}),
      ...(includeActiveFiles ? { activeFiles: activeSources } : {})
    }
  } finally {
    snap.cleanup()
  }
}
