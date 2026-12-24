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
import { readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { DEFAULT_CONFIG, isQuarantinedPath } from '../core/config.js'
import { createSnapshot } from '../collect/snapshot.js'
import { resolveConvergeConfig } from './config.js'
import { extractAstImports } from './ast-imports.js'
import { createFeatureOwner } from './feature-ownership.js'
import { analyzeCrossFeature } from './cross-feature.js'
import { analyzeOverFragmentation } from './over-fragmentation.js'
import { analyzeDuplicateFunctions } from './duplicate-functions.js'
import { analyzeCochange } from './cochange.js'
import { loadAuditEvidence } from './audit-evidence.js'
import { correlateEvidence } from './correlate.js'

const globs = (list) => (list ?? []).map((p) => `:(glob)${p}`)

/**
 * @param {object} opts
 * @param {string} opts.root     仓库根目录（绝对路径）
 * @param {string} [opts.project] 项目名
 * @param {Readonly<import('../core/config.js').Config>} [opts.config]
 * @param {string} [opts.rev]    目标提交，默认 HEAD
 * @param {object} [opts.converge] CLI 级 converge 参数覆盖
 * @param {string|null} [opts.auditDir] 可选：已有 code-audit 产物目录（复用 files/verified/api JSON）
 */
export function scanConverge({ root, project, config = DEFAULT_CONFIG, rev = 'HEAD', converge = null, auditDir = null }) {
  const projectName = project || basename(root)
  const convergeConfig = resolveConvergeConfig(config.converge ?? null, converge)
  const byExt = (f) => config.extensions.some((e) => f.endsWith(e))

  const snap = createSnapshot(root, rev)
  try {
    const allSources = snap.list(config.sourceRoots).filter(byExt)
    const testFiles = new Set(snap.list(globs(config.testEntries)))
    const ignored = new Set(snap.list(globs(config.scanIgnore)))

    const activeSources = allSources.filter((f) => {
      if (f.endsWith('.d.ts')) return false
      if (testFiles.has(f) || ignored.has(f)) return false
      if (isQuarantinedPath(f, config)) return false
      return true
    })

    snap.extract(activeSources)
    const fileContents = activeSources.map((path) => ({
      path,
      content: readFileSync(join(snap.dir, path), 'utf8')
    }))

    // 1. AST 静态依赖提取（仅解析一次，同时供跨业务域与多源印证复用）
    const astImports = extractAstImports({
      files: fileContents,
      aliases: config.aliases,
      auditSampleSize: convergeConfig.auditSampleSize
    })

    // 2. 通用业务域归属
    const { ownerOf, summarize } = createFeatureOwner({
      files: activeSources,
      fileContents,
      astImports,
      config,
      sharedSegments: convergeConfig.sharedSegments
    })
    const ownership = summarize(activeSources)

    // 2.5 加载已有 code-audit 产物（供过度拆分、重复函数与多源证据分级共用，过滤死代码噪音）
    const auditEvidence = loadAuditEvidence({ auditDir, project: projectName })

    // 3. 跨业务域私有引用
    const crossFeature = analyzeCrossFeature({
      files: fileContents,
      aliases: config.aliases,
      ownerOf,
      hotTargetMinFeatures: convergeConfig.hotTargetMinFeatures,
      auditSampleSize: convergeConfig.auditSampleSize,
      astImports
    })

    // 4. 过度拆分 / 一次性碎文件 / 空壳转发层（P0-b）
    const overFragmentation = analyzeOverFragmentation({
      files: fileContents,
      refsByTarget: astImports.refsByTarget,
      outgoing: astImports.outgoing,
      ownerOf,
      config,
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

    // 6. Git 共变耦合
    const cochangeResult = analyzeCochange({
      root,
      rev: snap.commit,
      activeFiles: activeSources,
      ownerOf,
      convergeConfig
    })

    // 7. 多源交叉印证（A / B / C 分级）
    const evidence = correlateEvidence({
      crossFeature,
      cochange: cochangeResult,
      outgoing: astImports.outgoing,
      auditEvidence
    })

    return {
      version: 5,
      tool: 'code-converge',
      stage: 'P0-abc',
      project: projectName,
      commit: snap.commit,
      shortCommit: snap.commit.slice(0, config.shortHashLength ?? 8),
      generatedAt: new Date().toISOString(),
      engines: {
        ast: astImports.engine,
        auditSources: evidence.auditSources
      },
      summary: {
        activeSourceFiles: activeSources.length,
        featureCount: ownership.features.length,
        ownershipCounts: ownership.counts,
        crossFeatureEdges: crossFeature.summary.edgeCount,
        crossFeatureHotTargets: crossFeature.summary.hotTargetCount,
        singleUseFiles: overFragmentation.summary.singleUseCount,
        fragmentedParents: overFragmentation.summary.fragmentedParentCount,
        thinWrappers: overFragmentation.summary.thinWrapperCount,
        duplicateFunctionClusters: duplicateFunctions.summary.clusterCount,
        exactCloneGroups: duplicateFunctions.summary.exactCloneGroups,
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
      overFragmentation,
      duplicateFunctions,
      cochange: cochangeResult,
      evidence
    }
  } finally {
    snap.cleanup()
  }
}
