/**
 * 将 scanConverge 结果渲染为大白话、可直接行动的 Markdown 体检报告
 *
 * 设计原则：
 * - 人话优先：去术语（不堆砌 Jaccard / P90 / 两跳依赖 / 置信度等统计黑话），直接说清「哪里乱、为什么、建议怎么做」
 * - 结论前置：顶部 3 行总结 + 3 类最值得先处理的问题；底层统计、共变簇、自检明细全部折叠在附录里
 * - 机器数据无损：完整的 A/B/C 分级、弱信号、P90、Jaccard 等仍完整保留在 converge.json 中
 */

function esc(text) {
  return String(text ?? '').replace(/\|/g, '\\|')
}

function relationText(p) {
  const pct = Math.round(p.confidence * 100)
  if (p.staticRelation === 'direct') return `代码直接互相引用，且一起改过 ${p.cochanges} 次（同改率 ${pct}%）`
  if (p.staticRelation === 'two-hop') return `代码间接关联，且一起改过 ${p.cochanges} 次（同改率 ${pct}%）`
  if (p.sharedEndpointsCount > 0) return `共用 ${p.sharedEndpointsCount} 个后端接口，且一起改过 ${p.cochanges} 次`
  return `没有直接引用，但近半年一起改过 ${p.cochanges} 次（同改率 ${pct}%）`
}

function promoteSuggestion(target) {
  if (/\.(?:vue|jsx|tsx|svelte)$/i.test(target)) {
    return '建议评估移至 `src/components/`，统一对外提供公共组件'
  }
  if (/adapter|codec|mapper/i.test(target)) {
    return '建议评估移至 `src/shared/` 或 `src/utils/`，沉淀为公共数据适配层'
  }
  return '建议评估移至 `src/utils/` 或 `src/shared/`，避免其他模块深入内部路径引用'
}

function crossPairSuggestion(g, hasReverse) {
  if (hasReverse) return '⚠️ **双向互引**，建议优先抽出公共子模块，或梳理为单向依赖'
  if (g.edgeCount >= 5) return `引用较集中（${g.edgeCount}处），建议把共用部分抽到公共目录，或收口成单一出口`
  return '少量跨模块引用，评估将目标文件下沉公共目录或解耦'
}

function couplingSuggestion(p) {
  const bothComponents = /\.(?:vue|jsx|tsx)$/i.test(p.fileA) && /\.(?:vue|jsx|tsx)$/i.test(p.fileB)
  const hasHelperPair = /(?:mixin|adapter|constants|fields|payload|codec|use[A-Z])/i.test(`${p.fileA} ${p.fileB}`)
  if (p.crossFeature && p.staticRelation !== 'none') {
    return '跨模块强绑定：抽公共模块或理清调用方向，避免改 A 顺手改坏 B'
  }
  if (p.crossFeature) {
    return '跨模块老是一起改：核对是不是两处写了重复逻辑，评估合并复用'
  }
  if (bothComponents) {
    return '两个组件高频一起改：核对是否为“双胞胎变体”或拆太碎，考虑抽公共组件/内联'
  }
  if (hasHelperPair) {
    return '主文件与配套 mixin/adapter 高频同改：核对是否过度拆分，若仅单处使用可考虑内联简化'
  }
  return '高频捆绑修改：核对职责边界是否清晰，减少单次需求的波及面'
}

function buildTrendSentence(monthlyTrend, overallAvg) {
  if (monthlyTrend.length === 0) return ''
  let peak = monthlyTrend[0]
  for (const m of monthlyTrend) if (m.avgFiles > peak.avgFiles) peak = m
  const latest = monthlyTrend[monthlyTrend.length - 1]
  return `近半年每次正常提交平均改 **${overallAvg}** 个文件；其中 **${peak.month}** 改动最散（平均 ${peak.avgFiles} 个），最近一个月（${latest.month}）为平均 ${latest.avgFiles} 个。`
}

export function formatConvergeMarkdown(result, { showAll = false } = {}) {
  const { project, shortCommit, generatedAt, engines, summary, ownership, crossFeature, circularDeps, overFragmentation, duplicateFunctions, cochange, evidence } = result
  const opts = cochange.options
  const lines = []

  // 一句话自检结论
  const totalFiles = Math.max(1, summary.activeSourceFiles)
  const coveragePct = (((totalFiles - summary.blindSpots.unassignedFiles) / totalFiles) * 100).toFixed(1)
  const clippedFeats = cochange.audit.megaCommitBoundarySamples.filter((s) => /^feat(?:\([^)]*\))?:/i.test(s.subject)).length
  const warnings = []
  if (summary.blindSpots.parseErrors > 0) warnings.push(`有 ${summary.blindSpots.parseErrors} 个文件代码解析失败`)
  if (summary.blindSpots.unassignedFiles > Math.max(5, totalFiles * 0.05)) warnings.push(`有 ${summary.blindSpots.unassignedFiles} 个文件没能分进业务模块`)
  if (summary.blindSpots.unresolvedCodeImports > 0) {
    const hint = summary.blindSpots.unresolvedCodeImports > 10 ? '，建议核对 profile.aliases 或 tsconfig paths 配置' : ''
    if (summary.blindSpots.unresolvedCodeImports > 10 || summary.blindSpots.unresolvedCodeImports >= Math.ceil(totalFiles * 0.2)) {
      warnings.push(`有 ${summary.blindSpots.unresolvedCodeImports} 处本地/别名路径未解析成功${hint}`)
    }
  }
  if (clippedFeats >= 3) warnings.push(`有 ${clippedFeats} 条大功能提交因改文件超过 ${opts.effectiveMaxFiles} 个被跳过，如想纳入可调大 --max-files`)
  if (cochange.cleaning.truncatedByMaxCommits) warnings.push(`原始提交数已触达上限（${opts.maxCommits} 条），${opts.days > 0 ? `近 ${opts.days} 天` : '历史'}窗口可能未完整覆盖`)
  if (engines.staleAuditSources?.length > 0) {
    warnings.push(`外挂的 ${engines.staleAuditSources.map((s) => s.name).join('、')} 提交号与当前不一致，已跳过过期死代码结论`)
  }

  const selfCheckLine = warnings.length === 0
    ? `✅ **扫描可信**：覆盖 ${coveragePct}% 的代码文件，0 解析报错，结论可直接参考。`
    : `⚠️ **扫描基本可信（覆盖 ${coveragePct}%，${summary.blindSpots.parseErrors} 解析报错）**，小提示：${warnings.join('；')}。`

  const topCoupledPairs = evidence.gradedPairs
    .filter((p) => p.grade === 'A' || (p.grade === 'B' && p.crossFeature))
    .slice(0, 12)

  lines.push(`# 代码架构体检报告：${project}`)
  lines.push('')
  lines.push(`> ${selfCheckLine}`)
  lines.push('')
  lines.push(`**一句话看全局**（基于提交 \`${shortCommit}\`，共扫 **${summary.activeSourceFiles}** 个活代码文件、近 ${opts.days === 0 ? '全部' : `${opts.days} 天`} **${summary.cochangeAnalyzedCommits}** 次正常提交）：`)
  lines.push(`- **运行时循环依赖**：**${summary.circularCycles ?? 0}** 组（其中 **${summary.crossFeatureCircularCycles ?? 0}** 组跨业务模块成环）`)
  lines.push(`- **建议搬到公共目录的私有文件**：**${summary.crossFeatureHotTargets}** 个（被多个其他业务模块借用）`)
  lines.push(`- **跨目录重复造轮子（疑似双胞胎函数）**：**${summary.duplicateFunctionClusters ?? 0}** 组（其中 **${summary.exactCloneGroups ?? 0}** 组结构完全一致，疑似直接复制粘贴/换变量名）`)
  lines.push(`- **疑似拆得过碎的一次性文件**：**${summary.singleUseFiles ?? 0}** 个（全仓只被 1 处引用；其中 **${summary.fragmentedParents ?? 0}** 个父文件独占 >= ${overFragmentation?.options?.fragmentedParentMinChildren ?? 3} 个一次性子文件，另有 **${summary.thinWrappers ?? 0}** 个空壳转发层）`)
  lines.push(`- **跨模块私下引用**：**${summary.crossFeatureEdges}** 处（涉及 ${crossFeature.summary.featurePairs} 对业务模块）`)
  lines.push(`- **老是绑在一起改的文件对**：重点关注 **${topCoupledPairs.length}** 组（已自动过滤掉格式化、合并分支和多语言噪音）`)
  lines.push(`- **平均每次改需求动几个文件**：**${summary.avgFilesPerCommit}** 个`)
  lines.push('')

  // 优先行动清单（跨维度融合 Top 10）
  if (evidence.aiReviewQueue.length > 0) {
    lines.push(`## 优先行动清单（Top ${evidence.aiReviewQueue.length}，最值得先处理）`)
    lines.push('')
    lines.push('| 编号 | 问题描述 | 涉及文件 | 依据 |')
    lines.push('|---|---|---|---|')
    for (const item of evidence.aiReviewQueue) {
      const filesText = item.files.slice(0, 3).map((f) => `\`${esc(f)}\``).join('<br>') + (item.files.length > 3 ? `<br>…共 ${item.files.length} 个` : '')
      lines.push(`| ${item.id} | ${esc(item.title)} | ${filesText} | ${esc(item.evidence.join('、'))} |`)
    }
    lines.push('')
  }

  // 运行时循环依赖（有环时高亮展示）
  if (circularDeps && circularDeps.cycles.length > 0) {
    lines.push('## 零、运行时循环依赖（建议优先破环）')
    lines.push('')
    lines.push(`共发现 **${circularDeps.summary.cycleCount}** 组运行时循环依赖（共涉及 ${circularDeps.summary.totalFilesInCycles} 个文件，已自动排除 TS \`import type\` 与异步 \`import()\` 懒加载）。循环依赖容易引发打包初始化顺序异常或模块强耦合：`)
    lines.push('')
    lines.push('| 编号 | 是否跨模块 | 文件数 | 最短闭环路径 | 建议破环切口 |')
    lines.push('|---|---|---:|---|---|')
    for (const c of circularDeps.cycles.slice(0, 15)) {
      const tag = c.crossFeature ? `**是**（${esc(c.features.join(' / '))}）` : '否（同模块）'
      const cycleText = c.sampleCycle.map((f) => `\`${esc(f)}\``).join(' → ')
      const cutText = c.suggestedCut
        ? `\`${esc(c.suggestedCut.from)}\` → \`${esc(c.suggestedCut.to)}\`（${esc(c.suggestedCut.reason)}）`
        : '—'
      lines.push(`| ${c.id} | ${tag} | ${c.size} | ${cycleText} | ${cutText} |`)
    }
    lines.push('')
  }

  // 一、建议搬到公共目录的文件
  lines.push('## 一、这些私有文件大家都在用，建议搬到公共目录')
  lines.push('')
  if (crossFeature.hotTargets.length === 0) {
    lines.push('暂无被多个外部模块重复借用的私有文件。')
    lines.push('')
  } else {
    lines.push('下面这些文件目前藏在某个业务模块内部，但已经被 **2 个以上其他业务模块**直接拿去用了；如果里面没有绑死原业务状态，建议直接搬到 `src/components` 或 `src/utils`：')
    lines.push('')
    lines.push('| 文件路径 | 现在藏在哪个模块 | 被哪些外部门借用 | 借用次数 | 具体建议 |')
    lines.push('|---|---|---|---:|---|')
    for (const t of crossFeature.hotTargets.slice(0, 15)) {
      lines.push(`| \`${esc(t.target)}\` | ${esc(t.targetFeature)} | ${esc(t.externalFeatures.join('、'))} | ${t.edgeCount} | ${promoteSuggestion(t.target)} |`)
    }
    lines.push('')
  }

  // 二、跨目录重复造轮子（P0-c，直击 AI 重复写同功能函数痛点）
  if (duplicateFunctions) {
    lines.push('## 二、疑似重复造轮子？（跨文件相似/克隆函数候选）')
    lines.push('')
    if (duplicateFunctions.clusters.length === 0) {
      lines.push(`共扫描 ${duplicateFunctions.summary.scannedFunctions} 个非空函数，未发现明显的跨文件重复函数。`)
      lines.push('')
    } else {
      lines.push(`从全仓 **${duplicateFunctions.summary.scannedFunctions}** 个函数中，筛出 **${duplicateFunctions.summary.clusterCount}** 组高度相似的跨文件函数（**${duplicateFunctions.summary.exactCloneGroups}** 组结构完全一致 + **${duplicateFunctions.summary.twinCandidateGroups}** 组疑似双胞胎候选）。`)
      lines.push('> 注意：这里输出的是**“待核对候选簇”**，合并前请结合人或 AI 核对空值/权限/业务边界条件是否一致。')
      lines.push('')
      lines.push('| 编号 | 类型 | 相似度 | 涉及函数（文件:行号 · 行数） | 建议 |')
      lines.push('|---|---|---:|---|---|')
      // 将同一组文件间连续/同类型的多个克隆方法折叠为一行展示，避免一对双胞胎文件刷屏占满表格
      const grouped = []
      const groupByKey = new Map()
      for (const c of duplicateFunctions.clusters) {
        const files = [...new Set(c.members.map((m) => m.file))].sort()
        const key = `${c.kind}\0${files.join('\0')}`
        const existing = groupByKey.get(key)
        if (existing) {
          existing.clusters.push(c)
        } else {
          const entry = { kind: c.kind, files, clusters: [c] }
          groupByKey.set(key, entry)
          grouped.push(entry)
        }
      }
      for (const g of grouped.slice(0, 20)) {
        const first = g.clusters[0]
        const last = g.clusters[g.clusters.length - 1]
        const idLabel = g.clusters.length === 1 ? first.id : `${first.id}–${last.id}`
        const typeLabel = g.kind === 'exact-clone' ? '**换皮/精确克隆**' : '疑似双胞胎'
        const maxSim = Math.max(...g.clusters.map((c) => c.maxStructSim))
        let memberText
        if (g.clusters.length === 1) {
          memberText = first.members
            .slice(0, 4)
            .map((m) => `\`${m.name}\`（\`${m.file}:${m.line}\`，${m.lineCount}行）`)
            .join('<br>') + (first.members.length > 4 ? `<br>…共 ${first.members.length} 处` : '')
        } else {
          const fnNames = [...new Set(g.clusters.map((c) => c.members[0]?.name).filter(Boolean))]
          const fnSummary = fnNames.slice(0, 4).map((n) => `\`${n}\``).join('、') + (fnNames.length > 4 ? ` 等 ${g.clusters.length} 个方法` : `（共 ${g.clusters.length} 个方法）`)
          const fileList = g.files.slice(0, 4).map((f) => `\`${f}\``).join('<br>') + (g.files.length > 4 ? `<br>…共 ${g.files.length} 个文件` : '')
          memberText = `${fnSummary}<br>${fileList}`
        }
        const suggestion = g.kind === 'exact-clone'
          ? (g.clusters.length > 1 ? `这 ${g.files.length} 个文件共有 ${g.clusters.length} 组结构完全一致的方法，优先整体抽成公共模块/Mixin 复用` : '结构完全一致，优先抽成 1 份公共函数并复用')
          : '算法骨架高度重合，交给 AI 对比边界条件后评估合并'
        lines.push(`| ${idLabel} | ${typeLabel} | ${Math.round(maxSim * 100)}% | ${memberText} | ${suggestion} |`)
      }
      lines.push('')
    }
  }

  // 三、过度拆分与一次性碎文件（P0-b，直击 AI 拆碎代码痛点）
  if (overFragmentation) {
    lines.push('## 三、哪些页面/模块被拆得太碎了？（过度封装与空壳层）')
    lines.push('')
    const roleSummary = Object.entries(overFragmentation.summary.byRole ?? {})
      .sort((a, b) => b[1] - a[1])
      .map(([k, v]) => `${k} ${v} 个`)
      .join('、')
    if (overFragmentation.summary.singleUseCount === 0 && overFragmentation.summary.thinWrapperCount === 0) {
      lines.push('未发现明显的过度拆分或空壳转发文件。')
      lines.push('')
    } else {
      lines.push(`全仓共扫出 **${overFragmentation.summary.singleUseCount}** 个“全仓只用一次”的碎文件或一次性抽象（${roleSummary || '无'}），以及 **${overFragmentation.summary.thinWrapperCount}** 个纯转发空壳层。下面挑最值得合并简化的给你看：`)
      lines.push('')

      if (overFragmentation.fragmentedParents.length > 0) {
        lines.push(`### 3.1 被拆得最碎的父文件（独占 >= ${overFragmentation.options.fragmentedParentMinChildren} 个一次性子文件）`)
        lines.push('')
        lines.push('这些父文件下面挂了一堆全仓只有它自己在用的小组件 / Mixin / Adapter，改一个需求经常要在好几个文件间反复跳转，建议评估把太薄的子文件**反向内联**合并回去：')
        lines.push('')
        lines.push('| 父文件 | 所属模块 | 独占一次性子文件 | 子文件总行数 | 包含哪些碎片（前 5 个） |')
        lines.push('|---|---|---:|---:|---|')
        for (const p of overFragmentation.fragmentedParents.slice(0, 15)) {
          const childText = p.children
            .slice(0, 5)
            .map((c) => `\`${c.file.split('/').pop()}\`（${c.role}，${c.effectiveLines}行）`)
            .join('<br>') + (p.children.length > 5 ? `<br>…共 ${p.children.length} 个` : '')
          lines.push(`| \`${esc(p.parent)}\` | ${esc(p.feature)} | ${p.childCount} 个 | ${p.totalChildLines} 行 | ${childText} |`)
        }
        lines.push('')
      }

      if (overFragmentation.thinWrappers.length > 0) {
        lines.push('### 3.2 纯透传 / 空壳转发层（几乎没逻辑，只包了一层）')
        lines.push('')
        lines.push('| 空壳文件 | 类型 | 行数 | 转发指向 | 建议 |')
        lines.push('|---|---|---:|---|---|')
        for (const w of overFragmentation.thinWrappers.slice(0, 15)) {
          const targetText = w.targets.map((t) => `\`${t}\``).join('、') || '—'
          lines.push(`| \`${esc(w.file)}\` | ${esc(w.role)} | ${w.effectiveLines} | ${targetText} | ${esc(w.reason)}；评估直接引用目标文件，消掉中间壳 |`)
        }
        lines.push('')
      }

      const topMicro = overFragmentation.singleUseFiles.slice(0, 15)
      if (topMicro.length > 0) {
        lines.push(`### 3.3 最薄的一次性文件（Top ${topMicro.length} / 共 ${overFragmentation.summary.singleUseCount} 个）`)
        lines.push('')
        lines.push('| 文件路径 | 类型 | 有效行数 | 唯一引用方 | 建议 |')
        lines.push('|---|---|---:|---|---|')
        for (const f of topMicro) {
          lines.push(`| \`${esc(f.file)}\` | ${esc(f.role)} | ${f.effectiveLines} | \`${esc(f.parent)}\` | 全仓仅此一处使用，评估合并回引用方减少跳转 |`)
        }
        lines.push('')
      }
    }
  }

  // 四、跨模块私下调用
  lines.push('## 四、哪些业务模块在互相“串门”？（跨模块引用）')
  lines.push('')
  if (crossFeature.byPair.length === 0) {
    lines.push('各业务模块边界清晰，未发现直接引用其他模块私有文件的情况。')
    lines.push('')
  } else {
    const pairKeySet = new Set(crossFeature.byPair.map((g) => `${g.fromFeature}\0${g.targetFeature}`))
    lines.push('A 模块直接引用了 B 模块的内部文件，以后改 B 模块时容易顺带把 A 改出 Bug：')
    lines.push('')
    lines.push('| 谁在引用 | 引用了谁家的私有文件 | 引用几处 | 典型例子 | 建议处理方式 |')
    lines.push('|---|---|---:|---|---|')
    for (const g of crossFeature.byPair.slice(0, 20)) {
      const sample = g.edges.slice(0, 2).map((e) => `\`${e.from}:${e.line}\` → \`${e.target}\``).join('<br>')
      const hasReverse = pairKeySet.has(`${g.targetFeature}\0${g.fromFeature}`)
      lines.push(`| ${esc(g.fromFeature)} | ${esc(g.targetFeature)} | ${g.edgeCount} | ${sample} | ${crossPairSuggestion(g, hasReverse)} |`)
    }
    lines.push('')
  }

  // 五、老是绑在一起改的文件
  lines.push('## 五、哪些文件老是绑在一起改？（改一个就得改另一个）')
  lines.push('')
  if (topCoupledPairs.length === 0) {
    lines.push('近期提交里未发现明显的高频捆绑修改。')
    lines.push('')
  } else {
    lines.push('下面优先列出**既有代码关联、又在 Git 历史里反复一起改**的文件对（已经筛掉了碰巧同期改的噪音），适合交给自己或 AI 精读判断是否该合并、抽公共层或解耦：')
    lines.push('')
    lines.push('| 是否跨模块 | 绑在一起的两个文件 | 为什么值得看 | 建议核对方向 |')
    lines.push('|---|---|---|---|')
    for (const p of topCoupledPairs) {
      const tag = p.crossFeature ? '**是（跨模块）**' : '否（同模块）'
      lines.push(`| ${tag} | \`${esc(p.fileA)}\`<br>\`${esc(p.fileB)}\` | ${esc(relationText(p))} | ${esc(couplingSuggestion(p))} |`)
    }
    lines.push('')
  }

  // 六、改动扩散趋势
  if (cochange.monthlyTrend.length > 0) {
    const hasMega = cochange.monthlyTrend.some((m) => (m.megaCommits ?? 0) > 0)
    lines.push('## 六、代码是不是越改越散？（月度趋势）')
    lines.push('')
    lines.push(buildTrendSentence(cochange.monthlyTrend, summary.avgFilesPerCommit))
    lines.push('')
    if (hasMega) {
      lines.push(`| 月份 | 正常提交次数 | 正常提交平均改动文件 | 超限大提交（>${opts.effectiveMaxFiles}文件） | 含大提交整体均值 |`)
      lines.push('|---|---:|---:|---:|---:|')
      for (const m of cochange.monthlyTrend) {
        lines.push(`| ${m.month} | ${m.commits} | ${m.avgFiles} | ${m.megaCommits ?? 0} | ${m.rawAvgFiles ?? m.avgFiles} |`)
      }
    } else {
      lines.push('| 月份 | 正常提交次数 | 平均每次改几个文件 |')
      lines.push('|---|---:|---:|')
      for (const m of cochange.monthlyTrend) {
        lines.push(`| ${m.month} | ${m.commits} | ${m.avgFiles} |`)
      }
    }
    lines.push('')
  }

  // 七、这份数据接下来怎么用
  lines.push('## 七、这份数据接下来怎么用？')
  lines.push('')
  lines.push('1. **做精准重构清单**：优先处理「一」里被多模块借用的文件、「二」里结构完全一致的克隆函数，以及「四」里标出**双向互引**的模块，投入最小、收益最大。')
  lines.push('2. **直接喂给编码 AI 做代码精读**：把「一」「二」「三」「五」里的具体文件路径直接交给 Cursor / Antigravity / Claude，让 AI 只读这几个文件判断“能不能安全搬到公共目录 / 能不能合并简化”。')
  lines.push('3. **做增量门禁（P1 方向）**：把「四」里已经理清边界的模块写进 CI / MR 检查，防止以后人和 AI 再次跨模块偷调。')
  lines.push('4. **按月追踪架构健康度**：每月跑一次对比「六」的“平均每次改几个文件”和跨模块引用数，看重构有没有真的把代码改清爽。')
  lines.push('')

  // 以下全部折叠为附录，不干扰主阅读
  lines.push('---')
  lines.push('')
  lines.push('<details>')
  lines.push(`<summary><strong>附录 A：常成团一起改的文件组（共 ${cochange.clusters.length} 组，想看全貌时展开）</strong></summary>`)
  lines.push('')
  if (cochange.clusters.length === 0) {
    lines.push('当前未发现成团高频共变文件组。')
    lines.push('')
  } else {
    lines.push('| 编号 | 跨模块 | 文件数 | 最高一起改几次 | 涉及文件（前 6 个） |')
    lines.push('|---|---|---:|---:|---|')
    for (const c of cochange.clusters.slice(0, 15)) {
      const fileText = c.files.slice(0, 6).map((f) => `\`${f}\``).join('<br>') + (c.files.length > 6 ? `<br>…共 ${c.files.length} 个` : '')
      lines.push(`| ${c.id} | ${c.crossFeature ? '是' : '否'} | ${c.files.length} | ${c.maxCochanges} | ${fileText} |`)
    }
    lines.push('')
  }
  const weakCount = evidence.gradedPairs.filter((p) => p.tier === 'weak').length
  if (showAll && weakCount > 0) {
    lines.push(`### 弱信号记录（共 ${weakCount} 条，展示前 30 条）`)
    lines.push('')
    lines.push('| 跨模块 | 文件 A | 文件 B | 一起改几次 |')
    lines.push('|---|---|---|---:|')
    for (const p of evidence.gradedPairs.filter((x) => x.tier === 'weak').slice(0, 30)) {
      lines.push(`| ${p.crossFeature ? '是' : '否'} | \`${esc(p.fileA)}\` | \`${esc(p.fileB)}\` | ${p.cochanges} |`)
    }
    lines.push('')
  } else if (weakCount > 0) {
    lines.push(`> 另有 ${weakCount} 条低频弱信号已保存在 \`converge.json\` 中（加 \`--show-all\` 可展开）。`)
    lines.push('')
  }
  lines.push('</details>')
  lines.push('')

  lines.push('<details>')
  lines.push('<summary><strong>附录 B：扫描自检与盲区核对（怀疑结果不准或漏报时展开）</strong></summary>')
  lines.push('')
  const implicit = engines.implicitRefs ?? { globalComponentRefs: 0, autoImportRefs: 0, globImportRefs: 0 }
  lines.push(`- **生成时间**：${generatedAt} ｜ **解析引擎**：\`${engines.ast}\` ｜ **隐式引用补全**：全局组件 ${implicit.globalComponentRefs ?? 0} 处 / 自动导入 ${implicit.autoImportRefs ?? 0} 处 / Glob 批量导入 ${implicit.globImportRefs ?? 0} 处 ｜ **复用 code-audit 产物**：${engines.auditSources.length > 0 ? engines.auditSources.join('、') : '未外挂'}`)
  lines.push(`- **提交清洗**：原始 ${cochange.cleaning.totalRawCommits} 条（重命名衔接 ${cochange.cleaning.resolvedRenames ?? 0} 处）→ 跳过噪音 ${cochange.cleaning.filteredNoiseSubject} 条 / 无源码 ${cochange.cleaning.filteredNoActiveFiles} 条 / 大提交（>${opts.effectiveMaxFiles}个文件）${cochange.cleaning.filteredMegaCommits} 条 → 最终纳入 ${cochange.cleaning.analyzedCommits} 条`)
  lines.push(`- **未归属文件**：${ownership.unassignedFiles.length} 个${ownership.unassignedFiles.length > 0 ? `（${ownership.unassignedFiles.slice(0, 5).map((f) => `\`${f}\``).join('、')}${ownership.unassignedFiles.length > 5 ? '…' : ''}）` : ''}`)
  lines.push(`- **解析报错**：${crossFeature.blindSpots.parseErrorsCount} 个 ｜ **未解析本地路径**：${crossFeature.blindSpots.unresolvedCodeImportsCount} 处 ｜ **动态拼接 import**：${crossFeature.blindSpots.dynamicImportsCount} 处`)
  for (const s of crossFeature.blindSpots.unresolvedSamples) {
    lines.push(`  - 未解析：\`${s.from}:${s.line}\` → \`${s.spec}\``)
  }
  const ignored = result.ignored ?? {
    total: 0,
    thinWrappers: [],
    singleUseFiles: [],
    crossFeature: []
  }
  lines.push(`- **人工豁免（\`profile.converge.ignore\`）**：已人工豁免 **${ignored.total}** 项（空壳转发 ${ignored.thinWrappers.length} / 一次性碎文件 ${ignored.singleUseFiles.length} / 跨模块引用 ${ignored.crossFeature.length}）`)
  if (ignored.total > 0) {
    lines.push('')
    lines.push('**已人工豁免明细（防静默掩盖，供定期复核）**：')
    lines.push('')
    lines.push('| 维度 | 命中对象 | 匹配规则 / 豁免理由 |')
    lines.push('|---|---|---|')
    for (const item of ignored.thinWrappers) {
      lines.push(`| 空壳转发 | \`${esc(item.file)}\` | 匹配 \`${esc(item.matchedPattern)}\` |`)
    }
    for (const item of ignored.singleUseFiles) {
      lines.push(`| 一次性碎文件 | \`${esc(item.file)}\` | 匹配 \`${esc(item.matchedPattern)}\` |`)
    }
    for (const item of ignored.crossFeature) {
      lines.push(`| 跨模块引用 | \`${esc(item.from)}:${item.line}\` → \`${esc(item.target)}\` | ${esc(item.reason)} |`)
    }
  }
  if (cochange.audit.megaCommitBoundarySamples.length > 0) {
    lines.push('')
    lines.push('**最接近上限而被跳过的大提交样本**：')
    lines.push('')
    lines.push('| 提交 | 日期 | 改了几个源码文件 | 提交说明 |')
    lines.push('|---|---|---:|---|')
    for (const s of cochange.audit.megaCommitBoundarySamples) {
      lines.push(`| \`${s.hash}\` | ${s.date} | ${s.fileCount} | ${esc(s.subject)} |`)
    }
  }
  lines.push('')
  lines.push('</details>')
  lines.push('')

  lines.push('<details>')
  lines.push(`<summary><strong>附录 C：各业务模块文件数清单（共 ${ownership.features.length} 个模块，核对分错房间时展开）</strong></summary>`)
  lines.push('')
  if (ownership.features.length === 0) {
    lines.push('未识别到具体业务模块。')
  } else {
    lines.push('| 业务模块 | 文件数 | 识别方式 |')
    lines.push('|---|---:|---|')
    for (const f of ownership.features) {
      lines.push(`| ${esc(f.feature)} | ${f.fileCount} | ${f.source} |`)
    }
  }
  lines.push('')
  lines.push('</details>')
  lines.push('')

  return lines.join('\n')
}
