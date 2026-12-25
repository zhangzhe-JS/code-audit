/**
 * 多源证据交叉印证与 A / B / C 证据分级引擎
 *
 * 将 4 路独立证据交叉融合：
 * - 证据 1：oxc-parser AST 静态依赖（直接引用 / 2 跳依赖）
 * - 证据 2：Git 共变历史（高置信 / 观察区 / 弱信号）
 * - 证据 3：code-audit 死代码状态（过滤死代码噪音）
 * - 证据 4：code-audit 接口同源与线上流量（可选 --audit-dir）
 *
 * 输出：
 * - A 级（多源实锤）：>= 2 路独立硬证据且为活代码
 * - B 级（单一硬信号）：单路强静态结构或强跨业务域历史信号
 * - C 级（弱信号 / 死代码 / 纯历史巧合）：保留备查，不干扰主视线
 * - aiReviewQueue：精挑 Top 10 A 级候选，直接供编码 AI 或架构师精读做语义裁决
 */

function staticRelation(fileA, fileB, outgoing) {
  const outA = outgoing.get(fileA)
  const outB = outgoing.get(fileB)
  if (outA?.has(fileB) || outB?.has(fileA)) return 'direct'
  if (outA) {
    for (const mid of outA) {
      if (outgoing.get(mid)?.has(fileB)) return 'two-hop'
    }
  }
  if (outB) {
    for (const mid of outB) {
      if (outgoing.get(mid)?.has(fileA)) return 'two-hop'
    }
  }
  return 'none'
}

function sharedEndpointsOf(fileA, fileB, fileToEndpoints) {
  const epsA = fileToEndpoints.get(fileA)
  const epsB = fileToEndpoints.get(fileB)
  if (!epsA || !epsB) return []
  const shared = []
  for (const ep of epsA) if (epsB.has(ep)) shared.push(ep)
  return shared.sort()
}

function pairKey(a, b) {
  return a < b ? `${a}\0${b}` : `${b}\0${a}`
}

/**
 * 执行多源交叉印证与证据分级
 * @param {object} opts
 * @param {object} opts.crossFeature
 * @param {object|null} [opts.circularDeps]
 * @param {object|null} [opts.overFragmentation]
 * @param {object|null} [opts.duplicateFunctions]
 * @param {object} opts.cochange
 * @param {Map<string, Set<string>>} opts.outgoing
 * @param {object} opts.auditEvidence
 */
export function correlateEvidence({
  crossFeature,
  circularDeps = null,
  overFragmentation = null,
  duplicateFunctions = null,
  cochange,
  outgoing,
  auditEvidence
}) {
  const { deadFiles, fileToEndpoints, featureApiStats } = auditEvidence

  const cochangeByPair = new Map()
  for (const p of cochange.pairs) {
    cochangeByPair.set(pairKey(p.fileA, p.fileB), p)
  }

  const hotTargetSet = new Set(crossFeature.hotTargets.map((t) => t.target))

  // 1. 为跨业务域私有引用边打证据等级（A / B / C）
  // 仅在该具体文件对存在直接共变、共用接口或目标已被多个活业务域共用时才升为 A 级，不用宽泛的“同业务域其他文件共变”连坐升级
  const gradedEdges = crossFeature.edges.map((e) => {
    const deadFrom = deadFiles.get(e.from)
    const deadTarget = deadFiles.get(e.target)
    const directCochange = cochangeByPair.get(pairKey(e.from, e.target)) ?? null
    const isHotTarget = hotTargetSet.has(e.target)
    const sharedApis = sharedEndpointsOf(e.from, e.target, fileToEndpoints)

    const evidenceTags = ['AST静态引用']
    if (directCochange && directCochange.tier !== 'weak') evidenceTags.push(`Git共变(${directCochange.cochanges}次)`)
    if (isHotTarget) evidenceTags.push('被多业务域共享引用')
    if (sharedApis.length > 0) evidenceTags.push(`共用接口(${sharedApis.length})`)
    if (deadFrom?.confirmedDead) evidenceTags.push(`引用方为死代码(${deadFrom.status})`)
    if (deadTarget?.confirmedDead) evidenceTags.push(`目标为死代码(${deadTarget.status})`)

    let grade = 'B'
    if (deadFrom?.confirmedDead || deadTarget?.confirmedDead) {
      grade = 'C'
    } else if (
      (directCochange && directCochange.tier !== 'weak') ||
      isHotTarget ||
      sharedApis.length > 0
    ) {
      grade = 'A'
    }

    const trafficHits = (featureApiStats.get(e.fromFeature)?.totalHits ?? 0) + (featureApiStats.get(e.targetFeature)?.totalHits ?? 0)
    return {
      ...e,
      grade,
      evidenceTags,
      deadFrom: deadFrom?.confirmedDead ?? false,
      deadTarget: deadTarget?.confirmedDead ?? false,
      trafficHits
    }
  })

  // 2. 为共变对打证据等级（区分“有静态/接口印证的真耦合”与“纯历史巧合”）
  const gradedPairs = cochange.pairs.map((p) => {
    const deadA = deadFiles.get(p.fileA)
    const deadB = deadFiles.get(p.fileB)
    const rel = staticRelation(p.fileA, p.fileB, outgoing)
    const sharedApis = sharedEndpointsOf(p.fileA, p.fileB, fileToEndpoints)

    const evidenceTags = [`Git共变(${p.cochanges}次/${Math.round(p.confidence * 100)}%)`]
    if (rel === 'direct') evidenceTags.push('AST直接引用')
    else if (rel === 'two-hop') evidenceTags.push('AST两跳间接依赖')
    if (sharedApis.length > 0) evidenceTags.push(`共用接口(${sharedApis.length})`)
    if (deadA?.confirmedDead || deadB?.confirmedDead) evidenceTags.push('含死代码')

    let grade = 'C'
    if (deadA?.confirmedDead || deadB?.confirmedDead) {
      grade = 'C'
    } else if (p.tier !== 'weak' && (rel !== 'none' || sharedApis.length > 0)) {
      grade = 'A'
    } else if (p.tier === 'high') {
      grade = 'B'
    } else {
      grade = 'C'
    }

    return {
      ...p,
      grade,
      staticRelation: rel,
      sharedEndpointsCount: sharedApis.length,
      evidenceTags
    }
  })

  const GRADE_ORDER = { A: 3, B: 2, C: 1 }
  gradedPairs.sort((a, b) =>
    GRADE_ORDER[b.grade] - GRADE_ORDER[a.grade] ||
    Number(b.crossFeature) - Number(a.crossFeature) ||
    b.cochanges - a.cochanges ||
    b.confidence - a.confidence ||
    a.fileA.localeCompare(b.fileA)
  )

  // 3. 浓缩 Top 10 A 级候选，覆盖全部核心维度，作为「优先行动 / AI 语义裁决队列」
  const aiReviewQueue = []
  const seenTargets = new Set()
  const pushQueue = (item, dedupeKey) => {
    if (aiReviewQueue.length >= 10) return false
    if (dedupeKey && seenTargets.has(dedupeKey)) return false
    if (dedupeKey) seenTargets.add(dedupeKey)
    aiReviewQueue.push({ id: `R${aiReviewQueue.length + 1}`, grade: 'A', ...item })
    return true
  }

  // 3.1 优先放：运行时循环依赖（最多先占 3 席，跨业务域优先）
  let cycleSlots = 0
  for (const c of circularDeps?.cycles ?? []) {
    if (cycleSlots >= 3 || aiReviewQueue.length >= 10) break
    const pushed = pushQueue({
      kind: 'circular-dependency',
      title: `${c.crossFeature ? '跨业务域' : '模块内'}循环依赖（${c.size} 个文件成环）`,
      files: c.sampleCycle,
      features: c.features,
      evidence: [`AST循环依赖(${c.size}文件/${c.internalEdgeCount}边)`, c.crossFeature ? `涉及${c.features.length}个业务域` : '同域闭环'],
      reviewQuestion: `查看最短闭环 ${c.sampleCycle.join(' → ')}，评估将共用契约/工具下沉或反转依赖方向以破环。`
    }, `cycle:${c.id}`)
    if (pushed) cycleSlots++
  }

  // 3.2 多业务域偷调的热点私有文件（最多先占 3 席）
  let hotSlots = 0
  for (const t of crossFeature.hotTargets) {
    if (hotSlots >= 3 || aiReviewQueue.length >= 10) break
    if (deadFiles.get(t.target)?.confirmedDead) continue
    const pushed = pushQueue({
      kind: 'promote-to-shared',
      title: `私有文件被 ${t.externalFeatureCount} 个外部业务域引用，评估下沉公共目录`,
      files: [t.target, ...t.importers.slice(0, 3).map((s) => s.split(':')[0])],
      features: [t.targetFeature, ...t.externalFeatures],
      evidence: [`AST跨业务域引用(${t.edgeCount}次)`, `涉及${t.externalFeatureCount}个外部域`],
      reviewQuestion: `确认 ${t.target} 是否已具备通用能力、无强绑定 ${t.targetFeature} 内部状态，若可解耦则下沉至公共目录。`
    }, t.target)
    if (pushed) hotSlots++
  }

  // 3.3 结构完全一致的跨文件克隆函数（最多先占 2 席；按文件集合去重，避免同一对文件的多个克隆方法霸占全部名额）
  let cloneSlots = 0
  for (const c of duplicateFunctions?.clusters ?? []) {
    if (cloneSlots >= 2 || aiReviewQueue.length >= 10) break
    if (c.kind !== 'exact-clone') continue
    const fileSetKey = [...new Set(c.members.map((m) => m.file))].sort().join('\0')
    const pushed = pushQueue({
      kind: 'exact-clone',
      title: `跨文件结构完全一致的克隆函数（${c.members.length} 处）`,
      files: c.members.slice(0, 4).map((m) => `${m.file}:${m.line}`),
      features: c.features,
      evidence: [`AST结构一致(100%)`, `共${c.members.length}处克隆`],
      reviewQuestion: `对比这 ${c.members.length} 处函数的空值/边界条件，若语义一致则抽取 1 份公共函数复用。`
    }, `dup-files:${fileSetKey}`)
    if (pushed) cloneSlots++
  }

  // 3.4 被拆得最碎的父文件（最多先占 2 席）
  let fragSlots = 0
  for (const p of overFragmentation?.fragmentedParents ?? []) {
    if (fragSlots >= 2 || aiReviewQueue.length >= 10) break
    const pushed = pushQueue({
      kind: 'fragmented-parent',
      title: `父文件独占 ${p.childCount} 个一次性子文件（共 ${p.totalChildLines} 行）`,
      files: [p.parent, ...p.children.slice(0, 3).map((c) => c.file)],
      features: [p.feature].filter(Boolean),
      evidence: [`独占${p.childCount}个一次性子文件`, `总计${p.totalChildLines}行`],
      reviewQuestion: `评估将 ${p.parent} 下过薄的一次性子文件/Mixin 内联回收，降低改动跳转成本。`
    }, `frag:${p.parent}`)
    if (pushed) fragSlots++
  }

  // 3.5 A 级跨业务域共变对（有静态引用或接口印证）
  for (const p of gradedPairs) {
    if (aiReviewQueue.length >= 10) break
    if (p.grade !== 'A' || !p.crossFeature) continue
    pushQueue({
      kind: 'cross-feature-coupling',
      title: `跨业务域多源耦合（${p.featureA} ↔ ${p.featureB}）`,
      files: [p.fileA, p.fileB],
      features: [p.featureA, p.featureB],
      evidence: p.evidenceTags,
      reviewQuestion: `精读这两个文件：是公共逻辑未抽离导致双边同步修改，还是存在不当的跨业务域依赖？`
    }, pairKey(p.fileA, p.fileB))
  }

  // 3.6 再补：高共变且有静态/接口印证的同域高频联动对（Top 剩余名额）
  for (const p of gradedPairs) {
    if (aiReviewQueue.length >= 10) break
    if (p.grade !== 'A' || p.crossFeature) continue
    pushQueue({
      kind: 'high-cohesion-or-fragment',
      title: `同域高频强绑定（共变 ${p.cochanges} 次，${p.staticRelation === 'direct' ? '直接引用' : '间接/接口关联'}）`,
      files: [p.fileA, p.fileB],
      features: [p.featureA, p.featureB].filter(Boolean),
      evidence: p.evidenceTags,
      reviewQuestion: `精读这两个文件：属于合理分层，还是过度拆分/双胞胎变体导致每次需求都要同步改两边？`
    }, pairKey(p.fileA, p.fileB))
  }

  const countGrades = (arr) => ({
    A: arr.filter((x) => x.grade === 'A').length,
    B: arr.filter((x) => x.grade === 'B').length,
    C: arr.filter((x) => x.grade === 'C').length
  })

  return {
    auditSources: auditEvidence.loadedSources,
    edgeGrades: countGrades(gradedEdges),
    pairGrades: countGrades(gradedPairs),
    gradedEdges,
    gradedPairs,
    aiReviewQueue
  }
}
