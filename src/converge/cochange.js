/**
 * 维度一：Git 共变耦合（Co-change）与月度改动扩散趋势
 *
 * 设计原则（宽进、分级、严出、过滤透明）：
 * 1. 所有阈值来自 resolveConvergeConfig，禁止散落魔法数字
 * 2. maxFilesPerCommit 支持 'auto'（按仓库自身 P95 自适应并夹在保底区间内）
 * 3. 低活跃仓（有效提交 < lowActivityCommitThreshold）自动放宽共变次数档位
 * 4. 宽采集底线（默认 >= 2 次且 >= 30%）全量进 JSON，贴 high / watch / weak 三档标签
 * 5. 每次过滤输出“账单”及最接近截断线的临界样本，杜绝静默遗漏
 */
import { git } from '../history/git.js'
import { resolveConvergeConfig } from './config.js'

const COMMIT_MARKER = '__CONVERGE_COMMIT__\x1f'

const TIER_RANK = Object.freeze({ high: 3, watch: 2, weak: 1 })

function isNoiseSubject(subject, patterns) {
  return patterns.some((re) => re.test(subject))
}

function percentile(sortedNums, p) {
  if (sortedNums.length === 0) return 0
  const idx = Math.min(sortedNums.length - 1, Math.max(0, Math.ceil(sortedNums.length * p) - 1))
  return sortedNums[idx]
}

function summarizeSpread(counts) {
  if (counts.length === 0) return { commits: 0, avgFiles: 0, medianFiles: 0, p90Files: 0 }
  const sorted = [...counts].sort((a, b) => a - b)
  const sum = sorted.reduce((acc, n) => acc + n, 0)
  return {
    commits: sorted.length,
    avgFiles: Number((sum / sorted.length).toFixed(2)),
    medianFiles: percentile(sorted, 0.5),
    p90Files: percentile(sorted, 0.9)
  }
}

/** 解析 git log --pretty=format:... --name-status -M（兼容 --name-only）输出 */
export function parseGitLogCommits(rawOutput) {
  const commits = []
  let current = null
  for (const line of rawOutput.split(/\r?\n/)) {
    if (line.startsWith(COMMIT_MARKER)) {
      if (current) commits.push(current)
      const rest = line.slice(COMMIT_MARKER.length)
      const [hash, date, author, subject] = rest.split('\x1f')
      current = { hash, date, author, subject: subject ?? '', files: [], changes: [] }
    } else if (current && line.trim() !== '') {
      const parts = line.split('\t')
      if (parts.length >= 3 && /^[RC]\d*$/.test(parts[0])) {
        const status = parts[0][0]
        const from = parts[1].trim()
        const to = parts[2].trim()
        current.changes.push({ status, from, to })
        current.files.push(to)
      } else if (parts.length >= 2 && /^[AMDTUXB]\d*$/.test(parts[0])) {
        const status = parts[0][0]
        const path = parts[1].trim()
        current.changes.push({ status, path })
        current.files.push(path)
      } else {
        const path = line.trim()
        current.changes.push({ status: 'M', path })
        current.files.push(path)
      }
    }
  }
  if (current) commits.push(current)
  return commits
}

/** 计算当前仓库实际生效的分级门槛（低活跃仓自动降 1 档，不低于宽采集底线） */
function resolveEffectiveTiers(cfg, analyzedCommits) {
  const lowActivityRelaxed = cfg.lowActivityCommitThreshold > 0 && analyzedCommits < cfg.lowActivityCommitThreshold
  const delta = lowActivityRelaxed ? 1 : 0
  const floor = cfg.captureMinCochanges
  const relax = (t) => ({
    minCochanges: Math.max(floor, t.minCochanges - delta),
    minConfidence: t.minConfidence,
    crossFeatureMinCochanges: Math.max(floor, t.crossFeatureMinCochanges - delta),
    crossFeatureMinConfidence: t.crossFeatureMinConfidence
  })
  return {
    lowActivityRelaxed,
    tiers: {
      high: relax(cfg.tiers.high),
      watch: relax(cfg.tiers.watch)
    }
  }
}

function classifyPairTier({ cochanges, confidence, jaccard, crossFeature }, effectiveTiers) {
  const hit = (t) => (
    crossFeature
      ? cochanges >= t.crossFeatureMinCochanges && confidence >= t.crossFeatureMinConfidence
      : cochanges >= t.minCochanges && confidence >= t.minConfidence
  )
  // 防止「极少修改的新文件 × 高频核心文件」凭 100% 单向置信度误升 high 级并粘连共变簇
  if (hit(effectiveTiers.high) && jaccard >= 0.15) return 'high'
  if (hit(effectiveTiers.watch)) return 'watch'
  return 'weak'
}

/** 仅用高置信共变对按连通分量聚合成共变簇（避免观察区/弱信号把全仓粘成巨型团） */
function buildClusters(pairs, ownerOf) {
  const clusterable = pairs.filter((p) => p.tier === 'high')
  const adj = new Map()
  for (const p of clusterable) {
    const listA = adj.get(p.fileA) ?? []
    listA.push(p)
    adj.set(p.fileA, listA)
    const listB = adj.get(p.fileB) ?? []
    listB.push(p)
    adj.set(p.fileB, listB)
  }

  const visited = new Set()
  const clusters = []

  for (const file of adj.keys()) {
    if (visited.has(file)) continue
    const queue = [file]
    const nodes = new Set([file])
    const edgeSet = new Set()
    visited.add(file)

    while (queue.length > 0) {
      const cur = queue.shift()
      for (const p of adj.get(cur) ?? []) {
        edgeSet.add(p)
        const next = p.fileA === cur ? p.fileB : p.fileA
        if (!visited.has(next)) {
          visited.add(next)
          nodes.add(next)
          queue.push(next)
        }
      }
    }

    const clusterFiles = [...nodes].sort()
    const clusterEdges = [...edgeSet]
    const featureSet = new Set()
    for (const f of clusterFiles) {
      const o = ownerOf(f)
      if (o.scope === 'feature' && o.feature) featureSet.add(o.feature)
    }
    const tier = clusterEdges.some((e) => e.tier === 'high') ? 'high' : 'watch'
    const maxCochanges = Math.max(...clusterEdges.map((e) => e.cochanges))
    const avgConfidence = Number((clusterEdges.reduce((s, e) => s + e.confidence, 0) / clusterEdges.length).toFixed(2))

    clusters.push({
      id: '',
      tier,
      files: clusterFiles,
      features: [...featureSet].sort(),
      crossFeature: featureSet.size >= 2,
      pairCount: clusterEdges.length,
      maxCochanges,
      avgConfidence
    })
  }

  clusters.sort((a, b) =>
    TIER_RANK[b.tier] - TIER_RANK[a.tier] ||
    Number(b.crossFeature) - Number(a.crossFeature) ||
    b.maxCochanges - a.maxCochanges ||
    b.files.length - a.files.length ||
    a.files[0].localeCompare(b.files[0])
  )
  clusters.forEach((c, i) => {
    c.id = `C${i + 1}`
  })
  return clusters
}

/**
 * 执行 Git 共变耦合分析
 * @param {object} opts
 * @param {string} opts.root
 * @param {string} [opts.rev]
 * @param {string[]} opts.activeFiles   当前提交中的有效源码文件列表
 * @param {(file: string) => {scope: string, feature: string|null}} opts.ownerOf
 * @param {object} [opts.convergeConfig] 已通过 resolveConvergeConfig 校验的配置
 */
export function analyzeCochange({
  root,
  rev = 'HEAD',
  activeFiles,
  ownerOf,
  convergeConfig = resolveConvergeConfig()
}) {
  const cfg = convergeConfig
  const args = [
    'log',
    rev,
    '--no-merges',
    `--max-count=${cfg.maxCommits}`,
    `--pretty=format:${COMMIT_MARKER}%H%x1f%cs%x1f%an%x1f%s`,
    '--relative',
    '--name-status',
    '-M'
  ]
  if (cfg.days > 0) args.splice(3, 0, `--since=${cfg.days} days ago`)

  const rawOutput = git(root, args, { raw: true })
  const rawCommits = parseGitLogCommits(rawOutput)

  const ignoredByCochange = []
  const keptFiles = []
  for (const f of activeFiles) {
    if (cfg.cochangeIgnorePatterns.some((re) => re.test(f))) ignoredByCochange.push(f)
    else keptFiles.push(f)
  }
  const activeSet = new Set(keptFiles)

  const cleaning = {
    totalRawCommits: rawCommits.length,
    truncatedByMaxCommits: rawCommits.length >= cfg.maxCommits,
    resolvedRenames: 0,
    filteredNoiseSubject: 0,
    filteredNoActiveFiles: 0,
    filteredMegaCommits: 0,
    analyzedCommits: 0,
    pairEligibleCommits: 0,
    ignoredFilesCount: ignoredByCochange.length
  }

  const noiseSubjectSamples = []
  const candidateCommits = []
  // git log 按时间倒序（新 → 旧），维护 oldPath → 当前路径 的重命名映射，防止重命名前的历史共变断链
  const renameMap = new Map()
  const resolveCanonical = (p) => renameMap.get(p) ?? p

  // 第一遍：先更新重命名映射，再过滤噪音提交与无源码提交，收集每条候选提交触达的当前有效源码文件
  // 注意：同一提交内先用快照映射解析所有路径，再统一应用重命名与新建清理（A 状态表示文件在此提交新建，清理同名旧映射防止嫁接更早被删的同名旧文件）
  for (const commit of rawCommits) {
    const resolvedPaths = []
    const nextUpdates = []
    const nextDeletes = []
    for (const ch of commit.changes) {
      if (ch.status === 'R') {
        const canonical = resolveCanonical(ch.to)
        if (ch.from !== ch.to) nextDeletes.push(ch.to)
        nextUpdates.push([ch.from, canonical])
        if (activeSet.has(canonical)) cleaning.resolvedRenames++
        resolvedPaths.push(canonical)
      } else if (ch.status === 'C') {
        resolvedPaths.push(resolveCanonical(ch.to))
      } else {
        const canonical = resolveCanonical(ch.path)
        if (ch.status === 'A') nextDeletes.push(ch.path)
        resolvedPaths.push(canonical)
      }
    }
    for (const p of nextDeletes) renameMap.delete(p)
    for (const [from, canonical] of nextUpdates) renameMap.set(from, canonical)

    if (isNoiseSubject(commit.subject, cfg.noiseSubjectPatterns)) {
      cleaning.filteredNoiseSubject++
      if (noiseSubjectSamples.length < cfg.auditSampleSize) {
        noiseSubjectSamples.push({
          hash: commit.hash.slice(0, 8),
          date: commit.date,
          subject: commit.subject
        })
      }
      continue
    }
    const touched = [...new Set(resolvedPaths)].filter((f) => activeSet.has(f)).sort()
    if (touched.length === 0) {
      cleaning.filteredNoActiveFiles++
      continue
    }
    candidateCommits.push({ commit, touched })
  }

  // 计算大重构截断线：'auto' 按候选提交文件数 P95 自适应并夹在 [autoMaxFilesMin, autoMaxFilesMax]
  const rawFileCounts = candidateCommits.map((c) => c.touched.length).sort((a, b) => a - b)
  const rawP95 = percentile(rawFileCounts, 0.95)
  const maxFilesMode = cfg.maxFilesPerCommit === 'auto' ? 'auto' : 'manual'
  const effectiveMaxFiles = maxFilesMode === 'auto'
    ? Math.min(cfg.autoMaxFilesMax, Math.max(cfg.autoMaxFilesMin, rawP95 || cfg.autoMaxFilesMin))
    : cfg.maxFilesPerCommit

  const allCounts = []
  const monthlyCounts = new Map()
  const monthlyRawCounts = new Map()
  const monthlyMegaCounts = new Map()
  const fileCommitCount = new Map()
  const pairCount = new Map()
  const megaCommits = []

  // 第二遍：按 effectiveMaxFiles 截断大重构并统计共变，同时保留截断前的月度原始分布防止“幸存者偏差”
  for (const { commit, touched } of candidateCommits) {
    const month = (commit.date || '').slice(0, 7)
    if (month) {
      const rawList = monthlyRawCounts.get(month) ?? []
      rawList.push(touched.length)
      monthlyRawCounts.set(month, rawList)
    }

    if (touched.length > effectiveMaxFiles) {
      cleaning.filteredMegaCommits++
      if (month) monthlyMegaCounts.set(month, (monthlyMegaCounts.get(month) ?? 0) + 1)
      megaCommits.push({
        hash: commit.hash.slice(0, 8),
        date: commit.date,
        fileCount: touched.length,
        subject: commit.subject
      })
      continue
    }

    cleaning.analyzedCommits++
    allCounts.push(touched.length)
    if (month) {
      const list = monthlyCounts.get(month) ?? []
      list.push(touched.length)
      monthlyCounts.set(month, list)
    }

    for (const f of touched) fileCommitCount.set(f, (fileCommitCount.get(f) ?? 0) + 1)

    if (touched.length >= 2) {
      cleaning.pairEligibleCommits++
      for (let i = 0; i < touched.length; i++) {
        for (let j = i + 1; j < touched.length; j++) {
          const key = `${touched[i]}\0${touched[j]}`
          pairCount.set(key, (pairCount.get(key) ?? 0) + 1)
        }
      }
    }
  }

  // 最接近截断线的临界大重构样本（fileCount 从小到大排），便于人工核对是否误杀正常需求
  const megaCommitBoundarySamples = megaCommits
    .sort((a, b) => a.fileCount - b.fileCount || b.date.localeCompare(a.date))
    .slice(0, cfg.auditSampleSize)

  const { lowActivityRelaxed, tiers: effectiveTiers } = resolveEffectiveTiers(cfg, cleaning.analyzedCommits)
  const effectiveCaptureCochanges = Math.min(
    cfg.captureMinCochanges,
    effectiveTiers.high.minCochanges,
    effectiveTiers.watch.minCochanges,
    effectiveTiers.high.crossFeatureMinCochanges,
    effectiveTiers.watch.crossFeatureMinCochanges
  )
  const effectiveCaptureConfidence = Math.min(
    cfg.captureMinConfidence,
    effectiveTiers.high.minConfidence,
    effectiveTiers.watch.minConfidence,
    effectiveTiers.high.crossFeatureMinConfidence,
    effectiveTiers.watch.crossFeatureMinConfidence
  )

  const pairs = []
  for (const [key, cochanges] of pairCount) {
    if (cochanges < effectiveCaptureCochanges) continue
    const [fileA, fileB] = key.split('\0')
    const commitsA = fileCommitCount.get(fileA) ?? cochanges
    const commitsB = fileCommitCount.get(fileB) ?? cochanges
    const minCommits = Math.min(commitsA, commitsB)
    const confidence = cochanges / minCommits
    if (confidence < effectiveCaptureConfidence) continue

    const jaccard = cochanges / (commitsA + commitsB - cochanges)
    const ownerA = ownerOf(fileA)
    const ownerB = ownerOf(fileB)
    const crossFeature = Boolean(
      ownerA.scope === 'feature' &&
      ownerB.scope === 'feature' &&
      ownerA.feature &&
      ownerB.feature &&
      ownerA.feature !== ownerB.feature
    )
    const tier = classifyPairTier({ cochanges, confidence, jaccard, crossFeature }, effectiveTiers)

    pairs.push({
      fileA,
      fileB,
      tier,
      cochanges,
      commitsA,
      commitsB,
      confidence: Number(confidence.toFixed(2)),
      jaccard: Number(jaccard.toFixed(2)),
      scopeA: ownerA.scope,
      scopeB: ownerB.scope,
      featureA: ownerA.feature,
      featureB: ownerB.feature,
      crossFeature
    })
  }

  pairs.sort((a, b) =>
    TIER_RANK[b.tier] - TIER_RANK[a.tier] ||
    Number(b.crossFeature) - Number(a.crossFeature) ||
    b.cochanges - a.cochanges ||
    b.confidence - a.confidence ||
    a.fileA.localeCompare(b.fileA)
  )

  const clusters = buildClusters(pairs, ownerOf)
  const allMonths = [...new Set([...monthlyCounts.keys(), ...monthlyRawCounts.keys()])].sort()
  const monthlyTrend = allMonths.map((month) => {
    const normal = summarizeSpread(monthlyCounts.get(month) ?? [])
    const raw = summarizeSpread(monthlyRawCounts.get(month) ?? [])
    return {
      month,
      ...normal,
      megaCommits: monthlyMegaCounts.get(month) ?? 0,
      rawCommits: raw.commits,
      rawAvgFiles: raw.avgFiles
    }
  })

  const tierCounts = {
    high: pairs.filter((p) => p.tier === 'high').length,
    watch: pairs.filter((p) => p.tier === 'watch').length,
    weak: pairs.filter((p) => p.tier === 'weak').length
  }

  return {
    options: {
      days: cfg.days,
      maxCommits: cfg.maxCommits,
      maxFilesMode,
      effectiveMaxFiles,
      rawP95,
      lowActivityRelaxed,
      captureMinCochanges: cfg.captureMinCochanges,
      captureMinConfidence: cfg.captureMinConfidence,
      effectiveTiers
    },
    cleaning,
    audit: {
      megaCommitBoundarySamples,
      noiseSubjectSamples
    },
    overallSpread: summarizeSpread(allCounts),
    monthlyTrend,
    summary: {
      pairCount: pairs.length,
      tierCounts,
      crossFeaturePairCount: pairs.filter((p) => p.crossFeature && p.tier !== 'weak').length,
      crossFeatureWeakCount: pairs.filter((p) => p.crossFeature && p.tier === 'weak').length,
      clusterCount: clusters.length,
      highClusterCount: clusters.filter((c) => c.tier === 'high').length,
      crossFeatureClusterCount: clusters.filter((c) => c.crossFeature).length
    },
    clusters,
    pairs
  }
}
