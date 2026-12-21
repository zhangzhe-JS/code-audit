/**
 * 终端进度条、预计剩余时间（ETA）与耗时汇总工具。
 *
 * - TTY 终端下使用单行覆盖（\r\x1b[K），不刷屏
 * - 非 TTY（CI / 日志重定向）下按里程碑输出普通换行，不产生乱码
 * - 通过 <cacheDir>/.timings.json 记忆各项目各维度上次扫描耗时，
 *   下次启动时可直接给出「预计总耗时」
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const TIMINGS_FILE = '.timings.json'

/** 格式化毫秒耗时：如 0.4s / 18s / 2m 15s */
export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '0s'
  if (ms < 10000) return `${(Math.round(ms / 100) / 10).toFixed(1)}s`
  const totalSec = Math.round(ms / 1000)
  if (totalSec < 60) return `${totalSec}s`
  const min = Math.floor(totalSec / 60)
  const sec = totalSec % 60
  return sec > 0 ? `${min}m ${sec}s` : `${min}m`
}

/** 渲染紧凑进度条：[████░░░░░░ 40%] */
export function renderBar(done, total, width = 10) {
  if (total <= 0) return `[${'█'.repeat(width)} 100%]`
  const ratio = Math.max(0, Math.min(1, done / total))
  const filled = Math.round(ratio * width)
  const pct = Math.round(ratio * 100)
  return `[${'█'.repeat(filled)}${'░'.repeat(width - filled)} ${pct}%]`
}

/** 按当前平均速度推算剩余毫秒数 */
export function estimateRemainingMs(elapsedMs, done, total) {
  if (done <= 0 || total <= done || elapsedMs <= 0) return null
  return Math.round((elapsedMs / done) * (total - done))
}

/** 读取上次记录的各项目各维度耗时 */
export function loadTimings(cacheDir) {
  const file = resolve(cacheDir, TIMINGS_FILE)
  if (!existsSync(file)) return {}
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'))
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {}
  } catch {
    return {}
  }
}

/** 保存耗时记录（写入失败不影响主流程） */
export function saveTimings(cacheDir, timings) {
  try {
    mkdirSync(cacheDir, { recursive: true })
    writeFileSync(resolve(cacheDir, TIMINGS_FILE), `${JSON.stringify(timings, null, 2)}\n`)
  } catch {
    // 忽略非关键缓存写入错误
  }
}

/** 生成耗时键 */
export function timingKey(task, projectName) {
  return `${task}:${projectName}`
}

/** 估算字符在终端里的显示列宽（CJK 全角占 2 列，其余占 1 列） */
export function displayWidth(str) {
  let w = 0
  for (const ch of str) {
    const code = ch.codePointAt(0)
    w += isWideCodePoint(code) ? 2 : 1
  }
  return w
}

function isWideCodePoint(code) {
  return (
    code >= 0x1100 &&
    (code <= 0x115f ||
      code === 0x2329 ||
      code === 0x232a ||
      (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe10 && code <= 0xfe19) ||
      (code >= 0xfe30 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6) ||
      (code >= 0x20000 && code <= 0x3fffd))
  )
}

/** 按终端列宽截断文本，防止单行覆写时自动折行导致刷屏 */
export function fitTerminalWidth(text, maxCols) {
  if (!Number.isFinite(maxCols) || maxCols <= 4) return text
  const limit = maxCols - 1
  if (displayWidth(text) <= limit) return text
  let out = ''
  let w = 0
  for (const ch of text) {
    const cw = isWideCodePoint(ch.codePointAt(0)) ? 2 : 1
    if (w + cw > limit - 1) break
    out += ch
    w += cw
  }
  return `${out}…`
}

/** 创建进度输出器 */
export function createReporter({ stream = process.stderr, isTTY = Boolean(stream?.isTTY) } = {}) {
  let hasInline = false
  let lastDrawAt = 0
  let lastMilestone = -1

  function clearInline() {
    if (isTTY && hasInline) {
      stream.write('\r\x1b[K')
      hasInline = false
    }
  }

  function writeInline(text) {
    const cols = Number.isFinite(stream?.columns) ? stream.columns : 80
    stream.write(`\r\x1b[K${fitTerminalWidth(text, cols)}`)
    hasInline = true
  }

  return {
    isTTY,

    line(msg) {
      clearInline()
      stream.write(`${msg}\n`)
    },

    inline(text) {
      if (!isTTY) return
      const now = Date.now()
      if (hasInline && now - lastDrawAt < 80) return
      lastDrawAt = now
      writeInline(text)
    },

    stage(prefix, text) {
      lastDrawAt = Date.now()
      lastMilestone = -1
      const line = `${prefix} ▸ ${text}`
      if (isTTY) {
        writeInline(line)
      } else {
        stream.write(`${line}\n`)
      }
    },

    progress(prefix, label, done, total, startedAt) {
      if (total <= 0) return
      const now = Date.now()
      const elapsed = now - startedAt
      const eta = estimateRemainingMs(elapsed, done, total)
      const etaPart = eta !== null ? ` · 预计剩余 ~${formatDuration(eta)}` : ''
      const line = `${prefix} ▸ ${label} ${done}/${total} ${renderBar(done, total)} 已用 ${formatDuration(elapsed)}${etaPart}`

      if (isTTY) {
        if (done < total && done > 1 && now - lastDrawAt < 80) return
        lastDrawAt = now
        writeInline(line)
      } else {
        // 非 TTY：每 25% 或每 5 秒或完成时打印一行，避免日志爆炸
        const bucket = Math.floor((done / total) * 4)
        if (done === total || bucket > lastMilestone || now - lastDrawAt >= 5000) {
          lastMilestone = bucket
          lastDrawAt = now
          stream.write(`${line}\n`)
        }
      }
    },

    done(msg) {
      clearInline()
      stream.write(`${msg}\n`)
    }
  }
}

/** 格式化结束时的耗时汇总表 */
export function formatSummaryTable(rows, totalMs) {
  const sumMs = rows.reduce((acc, r) => acc + (r.durationMs || 0), 0)
  const speedup = totalMs > 0 && sumMs > totalMs * 1.15 ? `，累计任务耗时 ${formatDuration(sumMs)}，并发提速 ${(sumMs / totalMs).toFixed(1)}×` : ''
  const lines = [`\n本次执行耗时汇总（最终耗时 ${formatDuration(totalMs)}${speedup}）：`]
  if (rows.length === 0) return lines.join('\n')
  const nameWidth = Math.max(8, ...rows.map((r) => r.project.length)) + 2
  const taskLabels = { files: '文件', exports: '导出', api: '接口' }
  for (const r of rows) {
    const task = (taskLabels[r.task] ?? r.task).padEnd(3)
    const proj = r.project.padEnd(nameWidth)
    const mode = r.mode === 'cache' ? '复用缓存' : r.mode === 'skip' ? '已跳过  ' : '扫描    '
    lines.push(`  ${task}  ${proj} ${mode}  ${r.detail.padEnd(16)} ${formatDuration(r.durationMs)}`)
  }
  const byTask = new Map()
  for (const r of rows) {
    const cur = byTask.get(r.task) ?? { ms: 0, scan: 0, cache: 0 }
    cur.ms += r.durationMs || 0
    if (r.mode === 'scan') cur.scan++
    else if (r.mode === 'cache') cur.cache++
    byTask.set(r.task, cur)
  }
  if (byTask.size > 1) {
    const parts = [...byTask.entries()].map(([t, s]) => `${taskLabels[t] ?? t} ${formatDuration(s.ms)}（扫描 ${s.scan}/缓存 ${s.cache}）`)
    lines.push(`  分维度小计：${parts.join(' | ')}`)
  }
  return lines.join('\n')
}
