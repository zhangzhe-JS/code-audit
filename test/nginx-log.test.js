import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { gzipSync } from 'node:zlib'
import { applyNginxLogs, collectLogFiles, matchNginxLogs, parseNginxTime } from '../src/api/nginx-log.js'
import { buildApiReport, toCsv, toMarkdown } from '../src/api/report.js'

const makeApiResult = () => ({
  version: 1,
  kind: 'api',
  project: { name: 'demo', root: '/tmp/demo', rev: 'a'.repeat(40), entries: ['src/main.js'] },
  rules: { version: 1 },
  historyTraced: true,
  summary: { endpoints: 3, byStatus: { live: 1, dead: 2 }, files: 1 },
  coverage: { suspects: [], dynamic: [], wrappers: [], unknownMethod: [], parseErrors: [] },
  endpoints: [
    {
      key: 'GET /user/export',
      method: 'GET',
      path: '/user/export',
      status: 'live',
      evidence: [{ rule: 'def-live', detail: 'ok' }],
      definitions: [{ file: 'src/api.js', line: 1, fn: 'exportUsers', state: 'live', reason: 'ok' }],
      callers: [{ from: 'src/page.vue', name: 'exportUsers' }],
      menus: ['用户管理']
    },
    {
      key: 'GET /user/{}',
      method: 'GET',
      path: '/user/{}',
      status: 'dead',
      evidence: [{ rule: 'def-dead', detail: 'dead' }],
      definitions: [{ file: 'src/api.js', line: 2, fn: 'getUser', state: 'dead', reason: 'dead' }],
      callers: [],
      history: { type: 'never', introduced: { hash: 'b'.repeat(40), date: '2026-01-01', author: 'a', subject: 'init' } }
    },
    {
      key: 'POST /order/create',
      method: 'POST',
      path: '/order/create',
      status: 'dead',
      evidence: [{ rule: 'def-dead', detail: 'dead' }],
      definitions: [{ file: 'src/api.js', line: 3, fn: 'createOrder', state: 'dead', reason: 'dead' }],
      callers: [],
      history: { type: 'never', introduced: { hash: 'b'.repeat(40), date: '2026-01-01', author: 'a', subject: 'init' } }
    }
  ]
})

test('parseNginxTime 解析标准 Nginx 时间戳', () => {
  const t = parseNginxTime('09/Dec/2026:15:06:27 +0800')
  assert.equal(t.date, '2026-12-09')
  assert.equal(t.iso, '2026-12-09 15:06:27')
  assert.equal(parseNginxTime('invalid'), null)
})

test('matchNginxLogs：精确路径优先于参数模板、支持 .log.gz、跨文件去重、过滤 404', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'code-audit-nginx-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const lineExport = '10.0.0.1 - - [09/Dec/2026:10:00:00 +0800] "GET /api/user/export?type=csv HTTP/1.1" 200 100 "-" "Mozilla"'
  const lineOrder = '10.0.0.2 - - [12/Dec/2026:11:00:00 +0800] "POST /gw-api/order/create HTTP/1.1" 200 50 "-" "okhttp"'
  const line404 = '10.0.0.3 - - [13/Dec/2026:12:00:00 +0800] "GET /api/user/999 HTTP/1.1" 404 10 "-" "bot"'
  writeFileSync(join(dir, 'day1.log'), `${lineExport}\n${line404}\n`)
  // day2.log.gz 故意包含一条和 day1.log 重复的记录，验证去重
  writeFileSync(join(dir, 'day2.log.gz'), gzipSync(`${lineExport}\n${lineOrder}\n`))

  const baseReport = buildApiReport([makeApiResult()])
  const files = collectLogFiles([dir])
  assert.equal(files.length, 2)

  const matched = matchNginxLogs({ rows: baseReport.rows, files, prefixes: ['/api', '/gw-api'] })
  assert.equal(matched.dedupedLines, 1)
  assert.equal(matched.ignored404, 1)
  assert.equal(matched.window.from, '2026-12-09')
  assert.equal(matched.window.to, '2026-12-13')

  // GET /user/export 命中精确路径，不会误命中 GET /user/{}
  assert.equal(matched.hits.get('GET /user/export')?.count, 1)
  assert.equal(matched.hits.has('GET /user/{}'), false)
  // POST /order/create 虽被判为 A 前端停用候选，但日志里命中了 1 次
  assert.equal(matched.hits.get('POST /order/create')?.count, 1)

  const report = applyNginxLogs(baseReport, matched)
  assert.equal(report.nginxLogs.caughtNonLive.length, 1)
  assert.equal(report.nginxLogs.caughtNonLive[0].key, 'POST /order/create')

  const md = toMarkdown(report)
  assert.match(md, /## Nginx 日志比对概况/)
  assert.match(md, /⚠️ 警告：有 1 个非「在用」候选在日志中被真实调用/)
  assert.match(md, /POST \/order\/create/)

  const csv = toCsv(report)
  assert.match(csv, /日志调用次数,日志最后调用日期,日志来源/)
  assert.match(csv, /1,2026-12-12,day2\.log\.gz/)
})

test('matchNginxLogs：支持企业 JSON 格式网关日志与 ISO-8601 时间戳及分块读取', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'code-audit-nginx-json-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const jsonLines = [
    JSON.stringify({
      remote_addr: '10.1.0.1',
      time_iso8601: '2026-12-20T09:30:00+08:00',
      request_method: 'get',
      request_uri: '/api/user/export?format=xlsx',
      status: 200
    }),
    JSON.stringify({
      client_ip: '10.1.0.2',
      '@timestamp': '2026-12-22T18:15:00Z',
      request: 'POST /api/order/create HTTP/1.1',
      http_status: '200'
    }),
    JSON.stringify({
      remote_addr: '10.1.0.3',
      time_iso8601: '2026-12-22T19:00:00+08:00',
      request: 'GET /api/user/404 HTTP/1.1',
      status: 404
    })
  ].join('\n') + '\n'

  writeFileSync(join(dir, 'gateway.log'), jsonLines)
  const baseReport = buildApiReport([makeApiResult()])
  const matched = matchNginxLogs({ rows: baseReport.rows, files: collectLogFiles([dir]), prefixes: ['/api'] })

  assert.equal(matched.hits.get('GET /user/export')?.count, 1)
  assert.equal(matched.hits.get('POST /order/create')?.count, 1)
  assert.equal(matched.ignored404, 1)
  assert.equal(matched.window.from, '2026-12-20')
  assert.equal(matched.window.to, '2026-12-22')
})
