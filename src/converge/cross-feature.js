/**
 * 维度二：跨业务域私有文件偷调检测（Cross-feature Import）
 *
 * 消费 ast-imports.js（oxc-parser AST 提取）的 refsByTarget：
 * - 当业务域 A 的文件直接 import 业务域 B 的私有文件（非 shared / global）时，全量记为跨业务域引用
 * - 汇总被 >= hotTargetMinFeatures 个外部业务域引用的热点私有文件，作为“下沉至公共目录”置顶候选
 */
import { globToRegExp } from '../collect/glob-imports.js'
import { extractAstImports } from './ast-imports.js'

/**
 * @param {object} opts
 * @param {{path: string, content: string}[]} opts.files
 * @param {Record<string, string>} [opts.aliases]
 * @param {(file: string) => {scope: string, feature: string|null}} opts.ownerOf
 * @param {number} [opts.hotTargetMinFeatures]
 * @param {number} [opts.auditSampleSize]
 * @param {ReturnType<typeof extractAstImports>} [opts.astImports] 可传入已算好的 AST 依赖结果避免重复解析
 */
export function analyzeCrossFeature({
  files,
  aliases = {},
  ownerOf,
  hotTargetMinFeatures = 2,
  auditSampleSize = 5,
  astImports = null,
  deadFiles = null,
  ignoreRules = []
}) {
  const ast = astImports ?? extractAstImports({ files, aliases, auditSampleSize })
  const importRefs = ast.refsByTarget
  const compiledIgnores = (ignoreRules ?? []).map((rule) => ({
    ...rule,
    fromRe: globToRegExp(rule.from),
    targetRe: globToRegExp(rule.target)
  }))

  const edges = []
  const ignoredEdges = []
  for (const [target, refs] of importRefs) {
    const targetOwner = ownerOf(target)
    if (targetOwner.scope !== 'feature' || !targetOwner.feature) continue
    for (const { from, line, kind } of refs) {
      const fromOwner = ownerOf(from)
      if (fromOwner.scope !== 'feature' || !fromOwner.feature) continue
      if (fromOwner.feature === targetOwner.feature) continue
      const edge = {
        from,
        line,
        kind: kind ?? 'import',
        fromFeature: fromOwner.feature,
        target,
        targetFeature: targetOwner.feature
      }
      const matchedRule = compiledIgnores.find((r) => r.fromRe.test(from) && r.targetRe.test(target))
      if (matchedRule) {
        ignoredEdges.push({
          ...edge,
          rule: { from: matchedRule.from, target: matchedRule.target },
          reason: matchedRule.reason
        })
      } else {
        edges.push(edge)
      }
    }
  }

  const sortEdges = (list) => list.sort((a, b) =>
    a.fromFeature.localeCompare(b.fromFeature) ||
    a.targetFeature.localeCompare(b.targetFeature) ||
    a.from.localeCompare(b.from) ||
    a.line - b.line
  )
  sortEdges(edges)
  sortEdges(ignoredEdges)

  // edges 全量保留供 correlate.js 打 C 级死代码标签（宽进），但模块对与热点目标聚合只统计活代码边（严出），防止死代码把普通文件捧成热点
  const isDeadEdge = (e) => Boolean(deadFiles && (deadFiles.get(e.from)?.confirmedDead || deadFiles.get(e.target)?.confirmedDead))
  const liveEdges = edges.filter((e) => !isDeadEdge(e))

  const pairMap = new Map()
  for (const e of liveEdges) {
    const key = `${e.fromFeature} -> ${e.targetFeature}`
    const group = pairMap.get(key) ?? {
      fromFeature: e.fromFeature,
      targetFeature: e.targetFeature,
      edgeCount: 0,
      uniqueTargets: new Set(),
      edges: []
    }
    group.edgeCount++
    group.uniqueTargets.add(e.target)
    group.edges.push(e)
    pairMap.set(key, group)
  }
  const byPair = [...pairMap.values()]
    .map((g) => ({
      fromFeature: g.fromFeature,
      targetFeature: g.targetFeature,
      edgeCount: g.edgeCount,
      uniqueTargetCount: g.uniqueTargets.size,
      edges: g.edges
    }))
    .sort((a, b) => b.edgeCount - a.edgeCount || a.fromFeature.localeCompare(b.fromFeature))

  const targetMap = new Map()
  for (const e of liveEdges) {
    const item = targetMap.get(e.target) ?? {
      target: e.target,
      targetFeature: e.targetFeature,
      externalFeatures: new Set(),
      importers: new Set(),
      edgeCount: 0
    }
    item.externalFeatures.add(e.fromFeature)
    item.importers.add(`${e.from}:${e.line}`)
    item.edgeCount++
    targetMap.set(e.target, item)
  }
  const targetsRanked = [...targetMap.values()]
    .map((t) => ({
      target: t.target,
      targetFeature: t.targetFeature,
      externalFeatureCount: t.externalFeatures.size,
      externalFeatures: [...t.externalFeatures].sort(),
      edgeCount: t.edgeCount,
      importers: [...t.importers].sort()
    }))
    .sort((a, b) => b.externalFeatureCount - a.externalFeatureCount || b.edgeCount - a.edgeCount || a.target.localeCompare(b.target))

  const hotTargets = targetsRanked.filter((t) => t.externalFeatureCount >= hotTargetMinFeatures)

  return {
    engine: ast.engine,
    options: { hotTargetMinFeatures },
    summary: {
      edgeCount: edges.length,
      ignoredEdgeCount: ignoredEdges.length,
      uniqueFromFiles: new Set(edges.map((e) => e.from)).size,
      uniqueTargets: targetMap.size,
      featurePairs: byPair.length,
      hotTargetCount: hotTargets.length
    },
    blindSpots: ast.blindSpots,
    hotTargets,
    topTargets: targetsRanked.slice(0, 30),
    byPair,
    edges,
    ignoredEdges
  }
}
