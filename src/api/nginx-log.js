/**
 * Nginx access.log 离线比对：将接口排查报告与 Nginx 访问日志交叉核对
 *
 * - 支持传入单个或多个文件/目录，自动读取 .log 和 .log.gz
 * - 跨多份重叠日志快照自动去重（同一 IP + 时间 + 方法 + URI + 状态码只计一次）
 * - 匹配规则：精确路径优先于参数模板（{}），参数模板按通配段越少越优先，避免静态路径与参数路径撞车
 * - 忽略 404 请求（防扫描器噪音）
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { gunzipSync } from 'node:zlib'

const LOG_LINE_RE = /^(\S+) \S+ \S+ \[([^\]]+)\] "([A-Z]+) ([^"\s]+) [^"]+" (\d{3})/
const MONTHS = { Jan: '01', Feb: '02', Mar: '03', Apr: '04', May: '05', Jun: '06', Jul: '07', Aug: '08', Sep: '09', Oct: '10', Nov: '11', Dec: '12' }

/**
 * 收集日志文件列表：支持文件或目录（目录只读顶层 .log 和 .log.gz）
 * @param {string[]} inputs
 * @returns {string[]}
 */
export function collectLogFiles(inputs) {
  const out = []
  for (const input of inputs) {
    if (!existsSync(input)) throw new Error(`找不到日志文件或目录：${input}`)
    const st = statSync(input)
    if (st.isDirectory()) {
      const entries = readdirSync(input)
        .filter((f) => f.endsWith('.log') || f.endsWith('.log.gz'))
        .sort()
        .map((f) => join(input, f))
      out.push(...entries)
    } else if (st.isFile()) {
      out.push(input)
    }
  }
  const unique = [...new Set(out)]
  if (unique.length === 0) throw new Error(`没有找到 .log 或 .log.gz 文件：${inputs.join('、')}`)
  return unique
}

/**
 * 解析 Nginx 默认时间格式（如 09/Dec/2026:15:06:27 +0800）→ { ms, date: 'YYYY-MM-DD', iso: 'YYYY-MM-DD HH:mm:ss' }
 * @param {string} raw
 */
export function parseNginxTime(raw) {
  const m = /^(\d{2})\/([A-Za-z]{3})\/(\d{4}):(\d{2}:\d{2}:\d{2})\s*([+-]\d{4})?$/.exec(raw.trim())
  if (!m) return null
  const month = MONTHS[m[2]]
  if (!month) return null
  const date = `${m[3]}-${month}-${m[1]}`
  const tz = m[5] ? `${m[5].slice(0, 3)}:${m[5].slice(3)}` : 'Z'
  const ms = Date.parse(`${date}T${m[4]}${tz}`)
  return Number.isNaN(ms) ? null : { ms, date, iso: `${date} ${m[4]}` }
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function buildMatcher(rows) {
  const exact = new Map()
  const parameterized = new Map()
  for (const row of rows) {
    const parts = row.path.split('{}')
    if (parts.length === 1) {
      exact.set(`${row.method} ${row.path}`, row)
    } else {
      const list = parameterized.get(row.method) ?? []
      list.push({ row, wildcards: parts.length - 1, re: new RegExp(`^${parts.map(escapeRe).join('[^/]+')}$`) })
      parameterized.set(row.method, list)
    }
  }
  for (const list of parameterized.values()) {
    list.sort((a, b) => a.wildcards - b.wildcards || b.row.path.length - a.row.path.length)
  }
  return (method, cleanPath) => {
    const hit = exact.get(`${method} ${cleanPath}`)
    if (hit) return hit
    for (const item of parameterized.get(method) ?? []) {
      if (item.re.test(cleanPath)) return item.row
    }
    return null
  }
}

function normalizePrefixes(prefixes) {
  return [...new Set(prefixes.map((p) => `/${String(p).replace(/^\/+|\/+$/g, '')}`).filter((p) => p !== '/'))]
    .sort((a, b) => b.length - a.length)
}

function stripPrefix(uri, prefixes) {
  for (const p of prefixes) {
    if (uri === p) return { stripped: '/', matched: true }
    if (uri.startsWith(`${p}/`)) return { stripped: uri.slice(p.length), matched: true }
  }
  return { stripped: uri, matched: false }
}

function readLogText(file) {
  const buf = readFileSync(file)
  return file.endsWith('.gz') ? gunzipSync(buf).toString('utf8') : buf.toString('utf8')
}

/**
 * 读取并比对 Nginx 日志
 * @param {object} opts
 * @param {object[]} opts.rows  buildApiReport().rows
 * @param {string[]} opts.files 日志文件路径列表
 * @param {string[]} [opts.prefixes] 要剥离的网关前缀（默认 ['/api']）
 */
export function matchNginxLogs({ rows, files, prefixes = ['/api'] }) {
  const normPrefixes = normalizePrefixes(prefixes)
  const match = buildMatcher(rows)
  const seen = new Set()
  const hits = new Map()
  const fileSummaries = []
  let totalLines = 0
  let dedupedLines = 0
  let apiLines = 0
  let ignored404 = 0
  let minMs = Infinity
  let maxMs = -Infinity
  let minDate = null
  let maxDate = null

  for (const file of files) {
    const name = basename(file)
    const lines = readLogText(file).split('\n')
    let fileLines = 0
    let fileApiLines = 0
    for (const line of lines) {
      if (!line) continue
      totalLines++
      fileLines++
      const m = LOG_LINE_RE.exec(line)
      if (!m) continue
      const [, ip, rawTime, method, rawUri, statusStr] = m
      const status = Number(statusStr)
      const dedupeKey = `${ip}\t${rawTime}\t${method}\t${rawUri}\t${statusStr}`
      if (seen.has(dedupeKey)) {
        dedupedLines++
        continue
      }
      seen.add(dedupeKey)
      const t = parseNginxTime(rawTime)
      if (t) {
        if (t.ms < minMs) { minMs = t.ms; minDate = t.date }
        if (t.ms > maxMs) { maxMs = t.ms; maxDate = t.date }
      }
      const uriNoQuery = rawUri.split('?')[0]
      const { stripped, matched: hasPrefix } = stripPrefix(uriNoQuery, normPrefixes)
      const cleanPath = stripped.replace(/\/+$/, '') || '/'
      if (status === 404) {
        if (hasPrefix) ignored404++
        continue
      }
      const row = match(method, cleanPath) ?? (hasPrefix ? null : match(method, uriNoQuery.replace(/\/+$/, '') || '/'))
      if (hasPrefix || row) {
        apiLines++
        fileApiLines++
      }
      if (!row) continue
      const cur = hits.get(row.key) ?? { count: 0, lastSeenMs: -Infinity, lastSeen: null, sources: new Set() }
      cur.count++
      if (t && t.ms >= cur.lastSeenMs) {
        cur.lastSeenMs = t.ms
        cur.lastSeen = t.date
      }
      cur.sources.add(name)
      hits.set(row.key, cur)
    }
    fileSummaries.push({ name, path: file, lines: fileLines, apiLines: fileApiLines })
  }

  const days = minMs <= maxMs ? Math.max(1, Math.round((maxMs - minMs) / 86400000) + 1) : 0
  const cleanHits = new Map([...hits].map(([k, v]) => [k, { count: v.count, lastSeen: v.lastSeen, sources: [...v.sources].sort() }]))
  return {
    files: fileSummaries,
    prefixes: normPrefixes,
    window: { from: minDate, to: maxDate, days },
    totalLines,
    dedupedLines,
    apiLines,
    ignored404,
    matchedEndpoints: cleanHits.size,
    hits: cleanHits
  }
}

/**
 * 将 Nginx 日志比对结果合并进 buildApiReport 的返回值（不修改原对象）
 */
export function applyNginxLogs(report, logResult) {
  const caughtNonLive = []
  const rows = report.rows.map((r) => {
    const h = logResult.hits.get(r.key) ?? { count: 0, lastSeen: null, sources: [] }
    if (h.count > 0 && r.verdict !== '在用') {
      caughtNonLive.push({ key: r.key, verdict: r.verdict, count: h.count, lastSeen: h.lastSeen, sources: h.sources })
    }
    return { ...r, nginxLog: h }
  })
  caughtNonLive.sort((a, b) => b.count - a.count || a.key.localeCompare(b.key))
  return {
    ...report,
    rows,
    nginxLogs: {
      files: logResult.files,
      prefixes: logResult.prefixes,
      window: logResult.window,
      totalLines: logResult.totalLines,
      dedupedLines: logResult.dedupedLines,
      apiLines: logResult.apiLines,
      ignored404: logResult.ignored404,
      matchedEndpoints: logResult.matchedEndpoints,
      caughtNonLive
    }
  }
}
