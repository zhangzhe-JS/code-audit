/**
 * 对比本次与上次缓存结果的增删变化（纯内存集合对比，零额外 git 开销）。
 *
 * 用于定期运行 code-audit run 时快速跟踪：
 * - 新增了哪些候选文件 / 未使用导出 / 接口
 * - 清理掉了哪些候选文件 / 未使用导出 / 接口
 * - 哪些项的状态发生了变化（如 live → dead、pending → dead）
 */

const TASK_LABELS = { files: '文件', exports: '导出', api: '接口' }

/**
 * 从缓存 JSON 提取轻量快照：{ rev, entries: Map<key, status> }
 * @param {'files'|'exports'|'api'} task
 * @param {any} data
 */
export function snapshotCache(task, data) {
  if (!data || typeof data !== 'object' || typeof data.project?.rev !== 'string') return null
  const entries = new Map()
  if (task === 'files' && Array.isArray(data.items)) {
    for (const item of data.items) {
      if (item?.target) entries.set(item.target, item.status ?? 'unknown')
    }
  } else if (task === 'exports' && Array.isArray(data.items)) {
    for (const item of data.items) {
      if (item?.file && item?.name) entries.set(`${item.file}#${item.name}`, item.status ?? 'unknown')
    }
  } else if (task === 'api' && Array.isArray(data.endpoints)) {
    for (const ep of data.endpoints) {
      if (ep?.key) entries.set(ep.key, ep.status ?? 'unknown')
    }
  } else {
    return null
  }
  return { rev: data.project.rev, entries }
}

/**
 * 比较新旧两份快照，返回新增、删除与状态变化清单
 */
export function diffSnapshots(task, project, prev, next) {
  const added = []
  const removed = []
  const changed = []

  for (const [key, status] of next.entries) {
    if (!prev.entries.has(key)) {
      added.push({ key, status })
    } else {
      const oldStatus = prev.entries.get(key)
      if (oldStatus !== status) changed.push({ key, from: oldStatus, to: status })
    }
  }
  for (const [key, status] of prev.entries) {
    if (!next.entries.has(key)) {
      removed.push({ key, status })
    }
  }

  added.sort((a, b) => a.key.localeCompare(b.key))
  removed.sort((a, b) => a.key.localeCompare(b.key))
  changed.sort((a, b) => a.key.localeCompare(b.key))

  return {
    task,
    project,
    prevRev: prev.rev,
    nextRev: next.rev,
    added,
    removed,
    changed
  }
}

export function hasDiffChanges(d) {
  return d.added.length > 0 || d.removed.length > 0 || d.changed.length > 0
}

/** 终端简洁摘要 */
export function formatDiffTerminal(diffs) {
  if (diffs.length === 0) return ''
  const lines = ['\n本次变更概况（对比上次缓存）：']
  for (const d of diffs) {
    const label = TASK_LABELS[d.task] ?? d.task
    const revPart = `${d.prevRev.slice(0, 8)} → ${d.nextRev.slice(0, 8)}`
    if (!hasDiffChanges(d)) {
      lines.push(`  ${label}  ${d.project}（${revPart}）：无增删变化`)
    } else {
      lines.push(`  ${label}  ${d.project}（${revPart}）：新增 ${d.added.length}，移除 ${d.removed.length}，状态变化 ${d.changed.length}`)
    }
  }
  return lines.join('\n')
}

/** Markdown 详细变更清单（写入 changes.md） */
export function formatDiffMarkdown(diffs, { now = new Date() } = {}) {
  const out = ['# 本次变更清单（对比上次缓存）', '', `生成时间：${now.toISOString().slice(0, 10)}`, '']
  out.push('| 维度 | 项目 | 提交变化 | 新增 | 移除 | 状态变化 |', '| --- | --- | --- | --- | --- | --- |')
  for (const d of diffs) {
    const label = TASK_LABELS[d.task] ?? d.task
    out.push(`| ${label} | ${d.project} | \`${d.prevRev.slice(0, 8)}\` → \`${d.nextRev.slice(0, 8)}\` | ${d.added.length} | ${d.removed.length} | ${d.changed.length} |`)
  }
  out.push('')

  for (const d of diffs) {
    if (!hasDiffChanges(d)) continue
    const label = TASK_LABELS[d.task] ?? d.task
    out.push(`## ${d.project} · ${label}（\`${d.prevRev.slice(0, 8)}\` → \`${d.nextRev.slice(0, 8)}\`）`, '')
    if (d.added.length > 0) {
      out.push(`### 新增（${d.added.length}）`, '')
      for (const item of d.added) out.push(`- \`${item.key}\`（${item.status}）`)
      out.push('')
    }
    if (d.removed.length > 0) {
      out.push(`### 移除 / 已清理（${d.removed.length}）`, '')
      for (const item of d.removed) out.push(`- \`${item.key}\`（原状态：${item.status}）`)
      out.push('')
    }
    if (d.changed.length > 0) {
      out.push(`### 状态变化（${d.changed.length}）`, '')
      for (const item of d.changed) out.push(`- \`${item.key}\`：${item.from} → ${item.to}`)
      out.push('')
    }
  }
  return `${out.join('\n')}\n`
}
