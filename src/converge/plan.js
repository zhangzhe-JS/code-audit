/**
 * P2：存量受控收敛行动任务包生成器（code-converge plan）
 *
 * 将 P0 确定性扫描结果转化为按“低风险高收益”排序、可直接交给人或编码 AI 小步执行的收敛清单：
 * - cycle：解同步循环依赖（Barrel 伪环风险最低，优先零成本破环）
 * - wrapper：消除纯透传空壳层（改上游引用直连目标文件）
 * - hoist：将多模块共用的热点私有文件下沉至公共目录
 * - clone：合并 100% 精确克隆函数（强制附带逻辑等价边界核对清单）
 * - fragment：将独占过多微型子文件的父文件做适度反向内联
 *
 * 工程纪律：只产出证据与可执行方案，绝不自动篡改业务代码；活代码合并必须结合人工核对与 verify 验收。
 */
import { posix } from 'node:path'

export const VALID_PLAN_KINDS = Object.freeze(['cycle', 'wrapper', 'hoist', 'clone', 'fragment'])
const RISK_ORDER = Object.freeze({ low: 0, medium: 1, high: 2 })
const KIND_ORDER = Object.freeze({ cycle: 0, wrapper: 1, hoist: 2, clone: 3, fragment: 4 })
const KIND_LABELS = Object.freeze({
  cycle: '解同步循环依赖',
  wrapper: '移除纯透传空壳',
  hoist: '热点文件下沉公共目录',
  clone: '合并 100% 精确克隆函数',
  fragment: '反向内联过度拆分碎片'
})
const RISK_LABELS = Object.freeze({
  low: '低风险（推荐首批试点）',
  medium: '中风险（需核对状态与边界）',
  high: '高风险（需模块 Owner 评审）'
})

export function parsePlanKinds(raw) {
  if (raw === undefined || raw === null || raw === '') return [...VALID_PLAN_KINDS]
  const list = Array.isArray(raw)
    ? raw
    : String(raw).split(',').map((s) => s.trim()).filter(Boolean)
  if (list.length === 0) return [...VALID_PLAN_KINDS]
  const out = []
  for (const k of list) {
    if (!VALID_PLAN_KINDS.includes(k)) {
      throw new Error(`不认识的收敛任务类型：${k}（可选：${VALID_PLAN_KINDS.join('、')}）`)
    }
    if (!out.includes(k)) out.push(k)
  }
  return out
}

const COMPOSABLE_OR_MIXIN_RE = /(?:^|\/)(?:composables?|hooks?|mixins?)\/|(?:^|\/)use[A-Z][^/]*\.[mc]?[jt]sx?$|mixin/i

function isStatefulModuleFile(filePath) {
  return /\.(?:vue|svelte)$/i.test(filePath) || COMPOSABLE_OR_MIXIN_RE.test(filePath)
}

function suggestHoistDir(filePath, sourceRoot = 'src') {
  const root = String(sourceRoot || 'src').replace(/\/+$/, '')
  if (/\.(?:vue|svelte|[jt]sx)$/i.test(filePath)) return `${root}/components/`
  if (COMPOSABLE_OR_MIXIN_RE.test(filePath)) return `${root}/composables/`
  return `${root}/utils/`
}

function esc(s) {
  return String(s ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}

/**
 * 基于 scanConverge 结果生成 P2 受控收敛行动任务包
 * @param {object} scanResult scanConverge 的完整结果
 * @param {{ kinds?: string[]|string, maxRisk?: 'low'|'medium'|'high', top?: number }} [opts]
 */
export function buildConvergePlan(scanResult, { kinds = null, maxRisk = 'high', top = 15 } = {}) {
  const allowedKinds = new Set(parsePlanKinds(kinds))
  if (!(maxRisk in RISK_ORDER)) {
    throw new Error(`--risk 只支持 low、medium 或 high：${maxRisk}`)
  }
  const maxRiskRank = RISK_ORDER[maxRisk]
  const project = scanResult.project
  const sourceRoot = String(scanResult.sourceRoot || 'src').replace(/\/+$/, '')
  const verifyCmd = `npm run converge:verify -- --project ${project}`
  const tasks = []

  // 1. cycle：解同步循环依赖
  if (allowedKinds.has('cycle')) {
    for (const c of scanResult.circularDeps?.cycles ?? []) {
      const risk = c.likelyBarrelCycle ? 'low' : 'medium'
      const chain = (c.sampleCycle ?? c.files).join(' → ')
      const cut = c.suggestedCut
      const steps = cut
        ? [
            `打开 \`${cut.from}\`，定位对 \`${cut.to}\` 的同步引用`,
            c.likelyBarrelCycle
              ? `将经由聚合入口 \`${cut.to}\` 的 import 改为直连具体子文件（零逻辑改动）`
              : `将两者共用的纯类型/常量/工具抽到独立底层文件，或反转 \`${cut.from}\` → \`${cut.to}\` 依赖方向`,
            `运行 \`${verifyCmd}\` 确认该循环依赖进入 resolved 消除清单且无新增告警`
          ]
        : [
            `检查闭环 \`${chain}\` 中最薄的依赖边，将共用逻辑下沉至独立文件`,
            `运行 \`${verifyCmd}\` 确认循环依赖清零`
          ]
      tasks.push({
        id: '',
        kind: 'cycle',
        risk,
        impactScore: (c.crossFeature ? 40 : 25) + c.size * 3,
        title: c.likelyBarrelCycle
          ? `破除 Barrel 伪环（${c.size} 个文件）：${posix.basename(cut?.to ?? c.files[0])}`
          : `解开${c.crossFeature ? '跨模块' : ''}同步循环依赖（${c.size} 个文件）`,
        summary: `最短环：\`${chain}\`${cut ? `；建议切口：\`${cut.from}\` → \`${cut.to}\`` : ''}`,
        affectedFiles: c.files,
        meta: { cycleId: c.id, crossFeature: c.crossFeature, likelyBarrelCycle: c.likelyBarrelCycle, suggestedCut: cut ?? null },
        steps,
        checkList: [
          '确认模块初始化顺序未依赖旧的隐式加载副作用（如顶层立即执行代码）',
          '确认构建产物与路由/权限初始化流程正常运行'
        ],
        verifyCommand: verifyCmd
      })
    }
  }

  // 2. wrapper：消除纯透传空壳转发层
  if (allowedKinds.has('wrapper')) {
    for (const w of scanResult.overFragmentation?.thinWrappers ?? []) {
      const target = w.targets?.[0] ?? null
      const importers = w.importers ?? []
      const steps = importers.length === 0
        ? [
            `当前静态引用方为 0，请先用 \`code-audit\` 核实 \`${w.file}\` 是否已废弃为死代码（或仅被路由/动态注册引用）`,
            `确认无引用后可直接删除 \`${w.file}\`（若属路由约定占位页，则改写进 profile.converge.ignore.thinWrappers 明确豁免）`,
            `运行 \`${verifyCmd}\` 确认空壳消除且构建通过`
          ]
        : [
            target
              ? `将 ${importers.map((f) => `\`${f}\``).join('、')} 对 \`${w.file}\` 的引用改指 \`${target}\``
              : `核对 \`${w.file}\` 是否存在外部隐式引用`,
            `删除空壳文件 \`${w.file}\`（若属路由约定占位页，则改写进 profile.converge.ignore.thinWrappers 明确豁免）`,
            `运行 \`${verifyCmd}\` 确认空壳消除且构建通过`
          ]
      tasks.push({
        id: '',
        kind: 'wrapper',
        risk: 'low',
        impactScore: 20 + Math.min(importers.length, 10),
        title: `移除纯透传空壳层：${w.file}`,
        summary: `${w.reason}${target ? `，唯一转发目标为 \`${target}\`` : ''}（当前 ${importers.length} 个引用方）`,
        affectedFiles: [...new Set([w.file, ...(target ? [target] : []), ...importers])],
        meta: { file: w.file, target, importers, effectiveLines: w.effectiveLines },
        steps,
        checkList: [
          '确认路由表、动态组件名或全局注册未按该文件路径硬编码引用',
          '确认空壳组件没有隐式透传特定 class / style 作用域依赖'
        ],
        verifyCommand: verifyCmd
      })
    }
  }

  // 3. hoist：热点私有文件下沉公共目录
  if (allowedKinds.has('hoist')) {
    for (const t of scanResult.crossFeature?.hotTargets ?? []) {
      const destDir = suggestHoistDir(t.target, sourceRoot)
      const isCodeUtil = !/\.(?:vue|svelte|[jt]sx)$/i.test(t.target)
      const risk = isCodeUtil ? 'low' : 'medium'
      tasks.push({
        id: '',
        kind: 'hoist',
        risk,
        impactScore: 15 + t.externalFeatureCount * 10 + t.edgeCount,
        title: `下沉跨模块热点文件至 ${destDir}：${posix.basename(t.target)}`,
        summary: `\`${t.target}\` 藏在「${t.targetFeature}」内部，已被 ${t.externalFeatureCount} 个外部模块（${t.externalFeatures.join('、')}）直接借用 ${t.edgeCount} 次`,
        affectedFiles: [...new Set([t.target, ...t.importers.map((x) => x.replace(/:\d+$/, ''))])],
        meta: { target: t.target, targetFeature: t.targetFeature, externalFeatures: t.externalFeatures, edgeCount: t.edgeCount, suggestedDir: destDir },
        steps: [
          `检查 \`${t.target}\` 内部是否引用了「${t.targetFeature}」的私有 store/状态；若有，改为通过参数/props 注入`,
          `将 \`${t.target}\` 移动至 \`${destDir}\` 下合适路径，并同步更新原模块及 ${t.importers.length} 处外部引用路径`,
          `运行 \`${verifyCmd}\` 确认对应跨业务域引用边全部消除`
        ],
        checkList: [
          '确认移至公共目录后不再反向依赖原业务模块的私有文件（避免反向引入循环依赖）',
          '确认样式资源/相对路径 import 在移动目录后仍正确解析'
        ],
        verifyCommand: verifyCmd
      })
    }
  }

  // 4. clone：合并 100% 精确克隆函数（直接消费未截断的 exactCloneClusters，不漏大仓第 31+ 组精确克隆；不把 twin-candidate 纳入自动改造计划）
  // 当同一组文件共享 >= 3 个 100% 精确克隆函数时，自动聚合成 1 条“整文件 / Composable 复用收敛”任务，避免拆成多条刷屏
  if (allowedKinds.has('clone')) {
    const exactClusters = Array.isArray(scanResult.duplicateFunctions?.exactCloneClusters)
      ? scanResult.duplicateFunctions.exactCloneClusters
      : (scanResult.duplicateFunctions?.clusters ?? []).filter((c) => c.kind === 'exact-clone')
    const byFileGroup = new Map()
    for (const c of exactClusters) {
      const uniqueFiles = [...new Set(c.members.map((m) => m.file))].sort()
      const groupKey = uniqueFiles.join('\0')
      const list = byFileGroup.get(groupKey) ?? { files: uniqueFiles, clusters: [] }
      list.clusters.push(c)
      byFileGroup.set(groupKey, list)
    }

    const handledClusterIds = new Set()
    for (const { files: groupFiles, clusters: groupClusters } of byFileGroup.values()) {
      if (groupFiles.length < 2 || groupClusters.length < 3) continue
      for (const c of groupClusters) handledClusterIds.add(c.id)

      const hasStateful = groupFiles.some(isStatefulModuleFile)
      const baseNames = [...new Set(groupFiles.map((f) => posix.basename(f)))]
      const label = baseNames.length === 1 ? baseNames[0] : baseNames.slice(0, 2).join(' / ')
      const targetDir = hasStateful ? `${sourceRoot}/composables/` : `${sourceRoot}/utils/`
      const fnNames = [...new Set(groupClusters.flatMap((c) => c.members.map((m) => m.name)))].slice(0, 8)
      const crossFeature = groupClusters.some((c) => c.crossFeature)

      tasks.push({
        id: '',
        kind: 'clone',
        risk: hasStateful ? 'medium' : 'low',
        impactScore: 18 + groupFiles.length * 8 + groupClusters.length * 4 + (crossFeature ? 6 : 0),
        title: `整文件级重复收敛（${groupFiles.length} 个文件共享 ${groupClusters.length} 处精确克隆）：${label}`,
        summary: `文件 ${groupFiles.map((f) => `\`${f}\``).join(' / ')} 存在 ${groupClusters.length} 个 100% 结构一致函数（${fnNames.map((n) => `\`${n}\``).join('、')}${groupClusters.length > fnNames.length ? ' 等' : ''}），疑似整文件拷贝`,
        affectedFiles: groupFiles,
        meta: {
          aggregatedFileGroup: true,
          clusterIds: groupClusters.map((c) => c.id),
          functionCount: groupClusters.length,
          functionNames: fnNames,
          hasStateful,
          crossFeature
        },
        steps: [
          `对比 ${groupFiles.map((f) => `\`${f}\``).join('、')} 的差异部分，将差异参数化（如 props / options / callback）`,
          `抽取统一的共享${hasStateful ? ' Composable / Hook' : '工具模块'}至 \`${targetDir}\`，由上述 ${groupFiles.length} 个文件共同复用`,
          `运行 \`${verifyCmd}\` 确认这 ${groupClusters.length} 组精确克隆一并进入 resolved 消除清单`
        ],
        checkList: [
          '⚠️ 重要：build/类型检查不能证明逻辑等价——必须逐行比对整份文件里状态初始化、事件监听清理与业务特化分支',
          hasStateful
            ? '确认抽取共享 Composable 时，响应式 ref / 生命周期钩子与外部 store 依赖均通过入参清晰解耦'
            : '确认抽至公共目录后不再反向依赖原业务模块私有文件'
        ],
        verifyCommand: verifyCmd
      })
    }

    for (const c of exactClusters) {
      if (handledClusterIds.has(c.id)) continue
      const sharedMember = c.members.find((m) => m.feature === 'shared') ?? null
      const hasStateful = c.members.some((m) => isStatefulModuleFile(m.file))
      // 仅当存在公共目录现成导出真源，或全部为非状态模块中的独立工具函数时，才定为 low；Composable/Mixin 内部闭包子函数定为 medium
      const allNonStateful = !hasStateful
      const sharedExported = Boolean(sharedMember && sharedMember.exported !== false)
      const risk = (!hasStateful && (sharedExported || allNonStateful)) ? 'low' : 'medium'
      const canonical = sharedMember ?? c.members[0]
      const others = c.members.filter((m) => m !== canonical)
      const targetDir = hasStateful ? `${sourceRoot}/composables/` : `${sourceRoot}/utils/`
      tasks.push({
        id: '',
        kind: 'clone',
        risk,
        impactScore: 12 + c.members.length * 8 + (c.crossFeature ? 6 : 0),
        title: `合并 ${c.members.length} 处 100% 精确克隆函数：${canonical.name}`,
        summary: `涉及 ${c.members.map((m) => `\`${m.file}:${m.line} ${m.name}\``).join(' / ')}`,
        affectedFiles: [...new Set(c.members.map((m) => m.file))],
        meta: { clusterId: c.id, canonical, others, hasStateful, crossFeature: c.crossFeature },
        steps: [
          sharedMember
            ? `以公共目录已有实现 \`${canonical.file}:${canonical.line} ${canonical.name}\` 为唯一真源（确认已 export）`
            : `将 \`${canonical.file}:${canonical.line} ${canonical.name}\` 提取至 \`${targetDir}\` 并 export`,
          `逐一核对并替换其余 ${others.length} 处副本：${others.map((m) => `\`${m.file}:${m.line} ${m.name}\``).join('、')}`,
          `运行 \`${verifyCmd}\` 确认该精确克隆组进入 resolved 消除清单`
        ],
        checkList: [
          '⚠️ 重要：build/类型检查不能证明逻辑等价——必须逐行核对各副本的常量默认值、null/undefined 边界、异常抛出与返回值类型',
          hasStateful
            ? '⚠️ 该函数位于组件/Composable/Mixin 内，请核对其是否依赖外层闭包变量、ref 或 this 上下文，切勿盲目抽离'
            : '确认若两个副本属于不同业务域且未来注定分叉，宁可保留独立实现并记录原因，不做错误抽象'
        ],
        verifyCommand: verifyCmd
      })
    }
  }

  // 5. fragment：收敛过度拆分父文件
  if (allowedKinds.has('fragment')) {
    for (const p of scanResult.overFragmentation?.fragmentedParents ?? []) {
      const tinySameDir = p.children.filter((c) => c.sameDir && c.effectiveLines <= 35)
      const risk = tinySameDir.length >= 2 ? 'low' : 'medium'
      const targetChildren = tinySameDir.length > 0 ? tinySameDir : p.children.slice(0, 3)
      tasks.push({
        id: '',
        kind: 'fragment',
        risk,
        impactScore: 10 + p.childCount * 4,
        title: `反向内联过度拆分父文件：${posix.basename(p.parent)}（独占 ${p.childCount} 个碎片）`,
        summary: `\`${p.parent}\` 独占 ${p.childCount} 个全仓仅用一次的子文件（共 ${p.totalChildLines} 行）`,
        affectedFiles: [p.parent, ...p.children.map((c) => c.file)],
        meta: { parent: p.parent, childCount: p.childCount, totalChildLines: p.totalChildLines, recommendedInline: targetChildren.map((c) => c.file) },
        steps: [
          `优先将最薄且同目录的一次性碎片内联回 \`${p.parent}\`：${targetChildren.map((c) => `\`${c.file}\`(${c.effectiveLines}行)`).join('、')}`,
          `删除已被内联的子文件（若某个子文件确需保留为独立文件，可写入 profile.converge.ignore.singleUseFiles）`,
          `运行 \`${verifyCmd}\` 确认碎片数下降且功能无回归`
        ],
        checkList: [
          '确认内联后父文件仍保持清晰可读（不把父文件撑成千行巨石组件）',
          '确认未破坏子组件独立的 scoped 样式或单元测试直接引用'
        ],
        verifyCommand: verifyCmd
      })
    }
  }

  const filtered = tasks
    .filter((t) => RISK_ORDER[t.risk] <= maxRiskRank)
    .sort((a, b) =>
      RISK_ORDER[a.risk] - RISK_ORDER[b.risk] ||
      KIND_ORDER[a.kind] - KIND_ORDER[b.kind] ||
      b.impactScore - a.impactScore ||
      a.title.localeCompare(b.title)
    )

  const selected = filtered.slice(0, top).map((t, idx) => ({
    ...t,
    id: `P2-${idx + 1}`
  }))

  const byKind = {}
  const byRisk = { low: 0, medium: 0, high: 0 }
  for (const t of selected) {
    byKind[t.kind] = (byKind[t.kind] ?? 0) + 1
    byRisk[t.risk]++
  }

  return {
    project,
    commit: scanResult.commit,
    shortCommit: scanResult.shortCommit,
    generatedAt: new Date().toISOString(),
    filters: { kinds: [...allowedKinds], maxRisk, top },
    summary: {
      totalMatched: filtered.length,
      selectedCount: selected.length,
      byRisk,
      byKind
    },
    tasks: selected
  }
}

export function formatConvergePlanMarkdown(plan) {
  const lines = []
  lines.push(`# P2 存量受控收敛任务包：${plan.project}`)
  lines.push('')
  lines.push(`- **基线提交**：\`${plan.shortCommit}\` ｜ **筛选条件**：类型 \`${plan.filters.kinds.join(',')}\` / 风险上限 \`${plan.filters.maxRisk}\` / Top ${plan.filters.top}`)
  lines.push(`- **命中候选**：${plan.summary.totalMatched} 项（本包精选 **${plan.summary.selectedCount}** 项：低风险 ${plan.summary.byRisk.low} / 中风险 ${plan.summary.byRisk.medium} / 高风险 ${plan.summary.byRisk.high}）`)
  lines.push('')

  if (plan.tasks.length === 0) {
    lines.push('✅ 当前筛选条件下没有待收敛的存量任务。')
    lines.push('')
    return lines.join('\n')
  }

  lines.push('## 任务总览（按低风险高收益排序）')
  lines.push('')
  lines.push('| 编号 | 类型 | 风险 | 标题 | 涉及文件数 |')
  lines.push('|---|---|---|---|---:|')
  for (const t of plan.tasks) {
    lines.push(`| ${t.id} | ${KIND_LABELS[t.kind]} | ${t.risk} | ${esc(t.title)} | ${t.affectedFiles.length} |`)
  }
  lines.push('')

  lines.push('## 逐项执行指南')
  lines.push('')
  for (const t of plan.tasks) {
    lines.push(`### ${t.id}｜${t.title}`)
    lines.push('')
    lines.push(`- **类型**：${KIND_LABELS[t.kind]} ｜ **风险**：${RISK_LABELS[t.risk]}`)
    lines.push(`- **现状**：${t.summary}`)
    lines.push(`- **涉及文件**：${t.affectedFiles.slice(0, 8).map((f) => `\`${f}\``).join('、')}${t.affectedFiles.length > 8 ? ` 等共 ${t.affectedFiles.length} 个` : ''}`)
    lines.push('- **推荐步骤**：')
    t.steps.forEach((s, i) => lines.push(`  ${i + 1}. ${s}`))
    lines.push('- **人工边界核对清单**：')
    for (const c of t.checkList) lines.push(`  - [ ] ${c}`)
    lines.push(`- **验收命令**：\`${t.verifyCommand}\``)
    lines.push('')
  }

  return lines.join('\n')
}
