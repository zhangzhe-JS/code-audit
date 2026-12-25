/**
 * 循环依赖检测（基于 Tarjan 强连通分量 SCC + 最短代表环提取）
 *
 * 仅消费同步模块加载边（syncOutgoing：import / reexport / require / auto-import）：
 * - 已自动排除 TS `import type` 伪环，以及 `() => import('./x')` 异步懒加载（常用于主动破环）与全局组件模板标签
 * - 按强连通分量（节点数 >= 2）聚合互相依赖的循环团，避免稠密依赖网输出上百条重叠环刷屏
 * - 每个循环团提取一条最短代表环（A → B → ... → A），识别 `index.*` barrel 汇总导出伪环，并给出优先剪切边建议
 * - 自动过滤全员为已确认死代码的循环团，并区分跨业务域循环与同模块循环
 */
import { posix } from 'node:path'

const BARREL_JS_INDEX_RE = /^index\.[mc]?[jt]sx?$/i

/**
 * 判断文件在当前强连通分量中是否真的是“re-export 聚合桶（Barrel）”：
 * 1. 必须是 JS/TS 的 index 文件（排除 index.vue / index.svelte 等真实业务页面组件）
 * 2. 若提供了 refsByTarget，要求该文件在环内确实存在 export ... from '...'（kind === 'reexport'）转发边
 */
function isTrueBarrelInScc(filePath, sccSet, outgoing, refsByTarget) {
  if (!BARREL_JS_INDEX_RE.test(posix.basename(filePath))) return false
  if (!refsByTarget) return true
  for (const target of outgoing.get(filePath) ?? []) {
    if (!sccSet.has(target)) continue
    const refs = refsByTarget.get(target) ?? []
    if (refs.some((r) => r.from === filePath && r.kind === 'reexport')) return true
  }
  return false
}

/** 在循环团内挑出最值得优先剪断的 1 条环上边：优先绕开真 barrel 聚合入口，其次剪跨业务域边 */
function pickSuggestedCut(sampleCycle, sccSet, barrelSet, outgoing, ownerOf) {
  const cycleEdges = []
  for (let i = 0; i + 1 < sampleCycle.length; i++) {
    cycleEdges.push({ from: sampleCycle[i], to: sampleCycle[i + 1] })
  }
  const internalEdges = []
  for (const from of [...sccSet].sort()) {
    for (const to of [...(outgoing.get(from) ?? [])].filter((t) => sccSet.has(t)).sort()) {
      internalEdges.push({ from, to })
    }
  }
  const barrelEdge = cycleEdges.find((e) => barrelSet.has(e.to)) ?? internalEdges.find((e) => barrelSet.has(e.to))
  if (barrelEdge) {
    return {
      from: barrelEdge.from,
      to: barrelEdge.to,
      reason: `疑似经由聚合入口 \`${barrelEdge.to}\` 引发的 barrel 伪环，改为直连具体子文件即可零成本破环`
    }
  }
  const isCross = (e) => {
    const oA = ownerOf(e.from)
    const oB = ownerOf(e.to)
    return oA.scope === 'feature' && oB.scope === 'feature' && oA.feature && oB.feature && oA.feature !== oB.feature
  }
  const crossEdge = cycleEdges.find(isCross) ?? internalEdges.find(isCross)
  if (crossEdge) {
    return {
      from: crossEdge.from,
      to: crossEdge.to,
      reason: '优先剪断这条跨业务域依赖边（将共用逻辑下沉至公共目录或反转依赖方向）'
    }
  }
  if (cycleEdges.length >= 1) {
    return {
      from: cycleEdges[0].from,
      to: cycleEdges[0].to,
      reason: '抽离共用契约/工具函数，打破同模块闭环'
    }
  }
  return null
}

/** 在单个强连通分量内，从字典序最小节点出发用 BFS 找一条最短闭环 */
function findShortestCycle(sccSet, outgoing) {
  const start = [...sccSet].sort()[0]
  const queue = [start]
  const parent = new Map([[start, null]])

  while (queue.length > 0) {
    const cur = queue.shift()
    const neighbors = [...(outgoing.get(cur) ?? [])].filter((n) => sccSet.has(n)).sort()
    for (const next of neighbors) {
      if (next === start) {
        const path = [start]
        let p = cur
        while (p !== null) {
          path.push(p)
          p = parent.get(p)
        }
        path.reverse()
        return path
      }
      if (!parent.has(next)) {
        parent.set(next, cur)
        queue.push(next)
      }
    }
  }
  return [...sccSet].sort()
}

/**
 * 检测静态运行时循环依赖
 * @param {object} opts
 * @param {Map<string, Set<string>>} opts.outgoing
 * @param {(file: string) => {scope: string, feature: string|null}} opts.ownerOf
 * @param {Map<string, {confirmedDead: boolean}>|null} [opts.deadFiles]
 */
export function analyzeCircularDeps({ outgoing, refsByTarget = null, ownerOf, deadFiles = null }) {
  // 收集全部参与图的节点
  const nodes = new Set()
  for (const [from, targets] of outgoing) {
    nodes.add(from)
    for (const t of targets) nodes.add(t)
  }

  let index = 0
  const indices = new Map()
  const lowlink = new Map()
  const onStack = new Set()
  const stack = []
  const sccs = []

  // 迭代版 Tarjan SCC（避免超深依赖图触发 JS 递归栈溢出）
  const strongConnect = (root) => {
    const callStack = [{ v: root, neighbors: [...(outgoing.get(root) ?? [])].sort(), i: 0 }]
    indices.set(root, index)
    lowlink.set(root, index)
    index++
    stack.push(root)
    onStack.add(root)

    while (callStack.length > 0) {
      const frame = callStack[callStack.length - 1]
      if (frame.i < frame.neighbors.length) {
        const w = frame.neighbors[frame.i++]
        if (!indices.has(w)) {
          indices.set(w, index)
          lowlink.set(w, index)
          index++
          stack.push(w)
          onStack.add(w)
          callStack.push({ v: w, neighbors: [...(outgoing.get(w) ?? [])].sort(), i: 0 })
        } else if (onStack.has(w)) {
          lowlink.set(frame.v, Math.min(lowlink.get(frame.v), indices.get(w)))
        }
      } else {
        callStack.pop()
        if (callStack.length > 0) {
          const parent = callStack[callStack.length - 1]
          lowlink.set(parent.v, Math.min(lowlink.get(parent.v), lowlink.get(frame.v)))
        }
        if (lowlink.get(frame.v) === indices.get(frame.v)) {
          const comp = []
          while (true) {
            const w = stack.pop()
            onStack.delete(w)
            comp.push(w)
            if (w === frame.v) break
          }
          if (comp.length >= 2) sccs.push(comp)
        }
      }
    }
  }

  for (const v of [...nodes].sort()) {
    if (!indices.has(v)) strongConnect(v)
  }

  const cycles = []
  for (const comp of sccs) {
    const files = comp.sort()
    const allDead = deadFiles && files.every((f) => deadFiles.get(f)?.confirmedDead)
    if (allDead) continue

    const sccSet = new Set(files)
    let internalEdgeCount = 0
    for (const f of files) {
      for (const t of outgoing.get(f) ?? []) {
        if (sccSet.has(t)) internalEdgeCount++
      }
    }

    const featureSet = new Set()
    for (const f of files) {
      const o = ownerOf(f)
      if (o.scope === 'feature' && o.feature) featureSet.add(o.feature)
    }

    const sampleCycle = findShortestCycle(sccSet, outgoing)
    const barrelFiles = files.filter((f) => isTrueBarrelInScc(f, sccSet, outgoing, refsByTarget))
    const barrelSet = new Set(barrelFiles)
    const suggestedCut = pickSuggestedCut(sampleCycle, sccSet, barrelSet, outgoing, ownerOf)
    cycles.push({
      id: '',
      size: files.length,
      internalEdgeCount,
      crossFeature: featureSet.size >= 2,
      features: [...featureSet].sort(),
      hasDeadFile: Boolean(deadFiles && files.some((f) => deadFiles.get(f)?.confirmedDead)),
      likelyBarrelCycle: barrelFiles.length > 0,
      barrelFiles,
      suggestedCut,
      sampleCycle,
      files
    })
  }

  cycles.sort((a, b) =>
    Number(b.crossFeature) - Number(a.crossFeature) ||
    b.size - a.size ||
    b.internalEdgeCount - a.internalEdgeCount ||
    a.files[0].localeCompare(b.files[0])
  )
  cycles.forEach((c, i) => {
    c.id = `L${i + 1}`
  })

  const totalFilesInCycles = new Set(cycles.flatMap((c) => c.files)).size

  return {
    summary: {
      cycleCount: cycles.length,
      crossFeatureCycleCount: cycles.filter((c) => c.crossFeature).length,
      barrelCycleCount: cycles.filter((c) => c.likelyBarrelCycle).length,
      totalFilesInCycles
    },
    cycles
  }
}
