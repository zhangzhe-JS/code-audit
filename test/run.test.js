import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createRepo } from './helpers/repo.js'
import { inferRepoName } from '../src/core/repo.js'
import { displayWidth, estimateRemainingMs, fitTerminalWidth, formatDuration, formatSummaryTable, loadTimings, renderBar, timingKey } from '../src/core/progress.js'
import { buildTimeline, createRefsContext } from '../src/history/refs.js'
import { loadWorkspace, parseConcurrency, parseTasks, run } from '../src/commands/run.js'
import { run as runQuery } from '../src/commands/query.js'
import { resultFiles } from '../src/mcp/server.js'

test('parseConcurrency：默认上限 4，非法值报错', () => {
  assert.equal(parseConcurrency(undefined, 1), 1)
  assert.equal(parseConcurrency(2, 4), 2)
  assert.equal(parseConcurrency(10, 3), 3)
  assert.throws(() => parseConcurrency(0, 2), /正整数/)
  assert.throws(() => parseConcurrency('abc', 2), /正整数/)
})

test('progress 工具：耗时格式化、进度条、终端宽度截断与汇总表', () => {
  assert.equal(formatDuration(850), '0.9s')
  assert.equal(formatDuration(12400), '12s')
  assert.equal(formatDuration(135000), '2m 15s')
  assert.equal(renderBar(2, 5, 10), '[████░░░░░░ 40%]')
  assert.equal(estimateRemainingMs(20000, 2, 5), 30000)
  assert.equal(estimateRemainingMs(20000, 5, 5), null)
  assert.equal(displayWidth('abc中文'), 7)
  const truncated = fitTerminalWidth('[已完成 7/12] 进行中：finicr-web·文件 1/58 | finicr-ml-web·导出 101/119', 30)
  assert.ok(truncated.endsWith('…'))
  assert.ok(displayWidth(truncated) <= 29)
  const table = formatSummaryTable(
    [
      { task: 'files', project: 'app-a', mode: 'scan', detail: '2 个候选文件', durationMs: 4000 },
      { task: 'api', project: 'app-b', mode: 'scan', detail: '5 个接口', durationMs: 4000 }
    ],
    4000
  )
  assert.match(table, /最终耗时 4\.0s/)
  assert.match(table, /并发提速 2\.0×/)
  assert.match(table, /分维度小计/)
})

test('createRefsContext：共享上下文与独立查时间线结果完全一致', (t) => {
  const repo = createRepo()
  t.after(() => repo.cleanup())

  repo.write('src/util.js', 'export const a = 1\n')
  repo.write('src/caller.js', "import { a } from './util.js'\nconsole.log(a)\n")
  repo.commit('init')

  execFileSync('git', ['mv', 'src/caller.js', 'src/caller2.js'], { cwd: repo.root, stdio: 'ignore' })
  repo.commit('rename caller')

  repo.write('src/caller2.js', 'console.log(0)\n')
  repo.commit('remove ref')

  const withoutCtx = buildTimeline(repo.root, 'util', { exclude: ['src/util.js'] })
  const ctx = createRefsContext(repo.root, 'HEAD')
  const withCtx = buildTimeline(repo.root, 'util', { exclude: ['src/util.js'], ctx })
  assert.deepEqual(withCtx, withoutCtx)
  assert.equal(withCtx.some((e) => e.change === 'rename'), true)
})

test('inferRepoName：能从 SSH、HTTPS 和本地路径推断项目名', () => {
  assert.equal(inferRepoName('git@gitlab.example.com:team/findip-mec-web.git'), 'findip-mec-web')
  assert.equal(inferRepoName('https://github.com/org/my-app.git/'), 'my-app')
  assert.equal(inferRepoName('/tmp/repos/demo-web.git'), 'demo-web')
})

test('parseTasks：支持单维度、组合和 all', () => {
  assert.deepEqual(parseTasks('api'), ['api'])
  assert.deepEqual(parseTasks('api,exports'), ['api', 'exports'])
  assert.deepEqual(parseTasks('all'), ['files', 'exports', 'api'])
  assert.throws(() => parseTasks('unknown-task'), /不认识的维度/)
})

test('code-audit run：一键扫描、缓存复用与 Nginx 日志合并', async (t) => {
  const repo = createRepo()
  const work = mkdtempSync(join(tmpdir(), 'code-audit-run-'))
  t.after(() => {
    repo.cleanup()
    rmSync(work, { recursive: true, force: true })
  })

  repo.write('package.json', JSON.stringify({ name: 'demo-app' }))
  repo.write('src/main.js', "import { getUser } from './api.js'\ngetUser()\n")
  repo.write('src/api.js', "export const getUser = () => request('/api/user')\nexport const oldApi = () => request('/api/old')\n")
  repo.commit('init')

  const profilePath = join(work, 'demo.profile.js')
  writeFileSync(profilePath, `export default {
    entries: ['src/main.js'],
    aliases: {},
    api: { version: 1, calls: [{ call: 'request(url)', method: 'GET' }], prefixes: ['/api'] }
  }\n`)

  const logDir = join(work, 'logs')
  mkdirSync(logDir)
  writeFileSync(join(logDir, 'day1.log'), '10.0.0.1 - - [21/Dec/2026:10:00:00 +0800] "GET /api/user HTTP/1.1" 200 12 "-" "Mozilla"\n')

  const cacheDir = join(work, 'cache')
  const outBase = join(work, 'out')
  const wsPath = join(work, 'workspace.js')
  writeFileSync(wsPath, `export default {
    projects: [{ name: 'demo-app', root: ${JSON.stringify(repo.root)}, profile: ${JSON.stringify(profilePath)} }],
    cacheDir: ${JSON.stringify(cacheDir)},
    nginxLog: ${JSON.stringify(logDir)},
    outDir: ${JSON.stringify(outBase)},
    history: true
  }\n`)

  const out1 = join(outBase, 'r1')
  process.exitCode = 0
  await run(['--config', wsPath, '--out', out1])
  assert.equal(process.exitCode, 0)
  assert.ok(existsSync(join(cacheDir, 'demo-app.json')))
  assert.ok(existsSync(join(out1, 'report.md')))
  assert.ok(existsSync(join(out1, 'endpoints.csv')))
  const md1 = readFileSync(join(out1, 'report.md'), 'utf8')
  assert.match(md1, /## Nginx 日志比对概况/)
  assert.match(md1, /命中清单接口 \*\*1\*\* 个/)

  // 第二次跑应复用缓存并照常生成新目录
  const out2 = join(outBase, 'r2')
  await run(['--config', wsPath, '--out', out2])
  assert.equal(process.exitCode, 0)
  assert.ok(existsSync(join(out2, 'report.md')))
})

test('code-audit run：支持通过 repo 链接自动克隆/同步，并跑 --only all 多维度', async (t) => {
  const upstream = createRepo()
  const work = mkdtempSync(join(tmpdir(), 'code-audit-run-repo-'))
  const bareRemote = join(work, 'demo-remote.git')
  t.after(() => {
    upstream.cleanup()
    rmSync(work, { recursive: true, force: true })
  })

  upstream.write('package.json', JSON.stringify({ name: 'demo-remote' }))
  upstream.write('src/main.js', "import { getUser } from './api.js'\ngetUser()\n")
  upstream.write('src/api.js', "export const getUser = () => request('/api/user')\nexport const unusedExport = () => request('/api/old')\n")
  upstream.write('src/orphan.js', 'export const dead = 1\n')
  upstream.commit('init')

  // 建一个本地裸仓库模拟远端 Git 仓库链接
  execFileSync('git', ['clone', '--bare', upstream.root, bareRemote], { stdio: 'ignore' })
  execFileSync('git', ['remote', 'add', 'origin', bareRemote], { cwd: upstream.root, stdio: 'ignore' })

  const profilePath = join(work, 'demo.profile.js')
  writeFileSync(profilePath, `export default {
    entries: ['src/main.js'],
    aliases: {},
    api: { version: 1, calls: [{ call: 'request(url)', method: 'GET' }], prefixes: ['/api'] }
  }\n`)

  const reposDir = join(work, 'repos')
  const cacheDir = join(work, 'cache')
  const outBase = join(work, 'out')
  const wsPath = join(work, 'workspace.js')
  writeFileSync(wsPath, `export default {
    projects: [{ repo: ${JSON.stringify(bareRemote)}, profile: ${JSON.stringify(profilePath)} }],
    reposDir: ${JSON.stringify(reposDir)},
    cacheDir: ${JSON.stringify(cacheDir)},
    outDir: ${JSON.stringify(outBase)},
    history: true
  }\n`)

  // 1. 首次通过 repo 链接跑 --only all，自动克隆并输出 files/exports/api 三类报告
  const out1 = join(outBase, 'all-1')
  process.exitCode = 0
  await run(['--config', wsPath, '--only', 'all', '--out', out1])
  assert.equal(process.exitCode, 0)
  assert.ok(existsSync(join(reposDir, 'demo-remote', '.git')))
  // --no-checkout 不会检出工作区文件
  assert.equal(existsSync(join(reposDir, 'demo-remote', 'src', 'main.js')), false)
  assert.ok(existsSync(join(out1, 'files', 'demo-remote', 'report.md')))
  assert.ok(existsSync(join(out1, 'exports', 'demo-remote', 'report.md')))
  assert.ok(existsSync(join(out1, 'exports', 'demo-remote', 'exports.csv')))
  assert.ok(existsSync(join(out1, 'api', 'report.md')))
  assert.ok(existsSync(join(out1, 'api', 'endpoints.csv')))

  // 2. 远端推入新提交：--no-sync 应继续看到旧提交；正常同步应拉到新接口
  upstream.write('src/api.js', "export const getUser = () => request('/api/user')\nexport const newApi = () => request('/api/v2/items')\n")
  upstream.commit('add v2 api')
  execFileSync('git', ['push', 'origin', 'HEAD'], { cwd: upstream.root, stdio: 'ignore' })

  const outNoSync = join(outBase, 'api-nosync')
  await run(['--config', wsPath, '--only', 'api', '--no-sync', '--out', outNoSync])
  assert.equal(process.exitCode, 0)
  const csvNoSync = readFileSync(join(outNoSync, 'endpoints.csv'), 'utf8')
  assert.doesNotMatch(csvNoSync, /\/v2\/items/)

  const outSynced = join(outBase, 'api-synced')
  await run(['--config', wsPath, '--only', 'api', '--out', outSynced])
  assert.equal(process.exitCode, 0)
  const csvSynced = readFileSync(join(outSynced, 'endpoints.csv'), 'utf8')
  assert.match(csvSynced, /\/v2\/items/)
  assert.match(csvSynced, /新增提交/)
  // 对比上次缓存自动产出 changes.md，列出新增与移除的接口
  assert.ok(existsSync(join(outSynced, 'changes.md')))
  const changesMd = readFileSync(join(outSynced, 'changes.md'), 'utf8')
  assert.match(changesMd, /### 新增/)
  assert.match(changesMd, /\/v2\/items/)
  assert.match(changesMd, /### 移除 \/ 已清理/)
  assert.match(changesMd, /\/old/)

  // 3. 验证 .timings.json 记录了各维度的历史耗时
  const timings = loadTimings(cacheDir)
  assert.equal(typeof timings[timingKey('files', 'demo-remote')]?.durationMs, 'number')
  assert.equal(typeof timings[timingKey('exports', 'demo-remote')]?.durationMs, 'number')
  assert.equal(typeof timings[timingKey('api', 'demo-remote')]?.durationMs, 'number')

  // 4. 验证 files 维度支持 --no-history（跳过 git 历史，history 为 null）
  const outFast = join(outBase, 'files-fast')
  await run(['--config', wsPath, '--only', 'files', '--no-history', '--fresh', '--no-sync', '--out', outFast])
  assert.equal(process.exitCode, 0)
  const fastCache = JSON.parse(readFileSync(join(cacheDir, 'demo-remote.files.json'), 'utf8'))
  assert.ok(fastCache.items.length > 0)
  assert.ok(fastCache.items.every((item) => item.history === null))
})

test('loadWorkspace：同时配置或都未配置 root 与 repo 时报错', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'code-audit-ws-err-'))
  t.after(() => rmSync(work, { recursive: true, force: true }))

  const bothPath = join(work, 'both.js')
  writeFileSync(bothPath, `export default { projects: [{ root: '.', repo: 'https://x/a.git', profile: 'p.js' }] }\n`)
  await assert.rejects(() => loadWorkspace(bothPath), /二选一配置 root/)

  const neitherPath = join(work, 'neither.js')
  writeFileSync(neitherPath, `export default { projects: [{ name: 'a', profile: 'p.js' }] }\n`)
  await assert.rejects(() => loadWorkspace(neitherPath), /二选一配置 root/)
})

test('code-audit run：多项目并发（worker_threads）+ 同项目复用 knip 扫描', async (t) => {
  const repoA = createRepo()
  const repoB = createRepo()
  const work = mkdtempSync(join(tmpdir(), 'code-audit-run-parallel-'))
  t.after(() => {
    repoA.cleanup()
    repoB.cleanup()
    rmSync(work, { recursive: true, force: true })
  })

  repoA.write('package.json', JSON.stringify({ name: 'app-a' }))
  repoA.write('src/main.js', "import { aLive } from './api.js'\naLive()\n")
  repoA.write('src/api.js', "export const aLive = () => request('/api/a/live')\nexport const aDead = () => request('/api/a/dead')\n")
  repoA.write('src/unused-a.js', 'export const x = 1\n')
  repoA.commit('init a')

  repoB.write('package.json', JSON.stringify({ name: 'app-b' }))
  repoB.write('src/main.js', "import { bLive } from './api.js'\nbLive()\n")
  repoB.write('src/api.js', "export const bLive = () => request('/api/b/live')\nexport const bDead = () => request('/api/b/dead')\n")
  repoB.write('src/unused-b.js', 'export const y = 2\n')
  repoB.commit('init b')

  const profilePath = join(work, 'common.profile.js')
  writeFileSync(profilePath, `export default {
    entries: ['src/main.js'],
    aliases: {},
    api: { version: 1, calls: [{ call: 'request(url)', method: 'GET' }], prefixes: ['/api'] }
  }\n`)

  const cacheDir = join(work, 'cache')
  const outDir = join(work, 'out-parallel')
  const wsPath = join(work, 'workspace.js')
  writeFileSync(wsPath, `export default {
    projects: [
      { name: 'app-a', root: ${JSON.stringify(repoA.root)}, profile: ${JSON.stringify(profilePath)} },
      { name: 'app-b', root: ${JSON.stringify(repoB.root)}, profile: ${JSON.stringify(profilePath)} }
    ],
    cacheDir: ${JSON.stringify(cacheDir)},
    outDir: ${JSON.stringify(work)},
    history: true
  }\n`)

  process.exitCode = 0
  await run(['--config', wsPath, '--only', 'all', '--concurrency', '2', '--out', outDir])
  assert.equal(process.exitCode, 0)

  for (const name of ['app-a', 'app-b']) {
    assert.ok(existsSync(join(outDir, 'files', name, 'report.md')))
    assert.ok(existsSync(join(outDir, 'exports', name, 'report.md')))
    assert.ok(existsSync(join(cacheDir, `${name}.files.json`)))
    assert.ok(existsSync(join(cacheDir, `${name}.exports.json`)))
    assert.ok(existsSync(join(cacheDir, `${name}.json`)))
  }
  const csv = readFileSync(join(outDir, 'api', 'endpoints.csv'), 'utf8')
  assert.match(csv, /\/a\/live/)
  assert.match(csv, /\/b\/live/)

  // 验证 run 产出的 cacheDir（含 .timings.json 与 *.files.json）可直接供 query / mcp 检索回溯
  const mcpFiles = resultFiles(cacheDir)
  assert.ok(mcpFiles.every((f) => !f.endsWith('.files.json') && !f.includes('.timings.json')))
  assert.equal(mcpFiles.length, 4) // 2 个项目的 api.json + exports.json
  process.exitCode = 0
  await runQuery(['--dir', cacheDir, '--api', 'GET /a/live', '--json'])
  assert.equal(process.exitCode, 0)
})

test('code-audit run：--skip-deprecated 与 --include-deprecated 在三维度生效并区分缓存', async (t) => {
  const repo = createRepo()
  const work = mkdtempSync(join(tmpdir(), 'code-audit-run-deprecated-'))
  t.after(() => {
    repo.cleanup()
    rmSync(work, { recursive: true, force: true })
  })

  repo.write('package.json', JSON.stringify({ name: 'dep-app' }))
  repo.write('src/main.js', "import { liveApi } from './api.js'\nliveApi()\n")
  repo.write('src/api.js', "export const liveApi = () => request('/api/live')\nexport const unusedExport = 1\n")
  repo.write('src/unused.js', 'export const normalDead = 1\n')
  repo.write('src/utils/_deprecated/old.js', "export const oldApi = () => request('/api/deprecated-old')\n")
  repo.commit('init with deprecated')

  const profilePath = join(work, 'dep.profile.js')
  writeFileSync(profilePath, `export default {
    entries: ['src/main.js'],
    aliases: {},
    api: { version: 1, calls: [{ call: 'request(url)', method: 'GET' }], prefixes: ['/api'] }
  }\n`)

  const cacheDir = join(work, 'cache')
  const wsPath = join(work, 'workspace.js')
  writeFileSync(wsPath, `export default {
    projects: [
      { name: 'dep-app', root: ${JSON.stringify(repo.root)}, profile: ${JSON.stringify(profilePath)} }
    ],
    cacheDir: ${JSON.stringify(cacheDir)},
    outDir: ${JSON.stringify(work)},
    history: false
  }\n`)

  // 1. 默认（包含 _deprecated）：files 和 api 都会看到 _deprecated/old.js
  const outWith = join(work, 'out-with')
  process.exitCode = 0
  await run(['--config', wsPath, '--only', 'all', '--out', outWith])
  assert.equal(process.exitCode, 0)
  const filesWith = JSON.parse(readFileSync(join(cacheDir, 'dep-app.files.json'), 'utf8'))
  const apiWith = JSON.parse(readFileSync(join(cacheDir, 'dep-app.json'), 'utf8'))
  assert.equal(filesWith.scanDeprecated, true)
  assert.ok(filesWith.items.some((i) => i.target === 'src/utils/_deprecated/old.js'))
  assert.ok(apiWith.endpoints.some((e) => e.path === '/deprecated-old'))

  // 2. --skip-deprecated：自动失效旧缓存并重扫，files 和 api 都不再包含 _deprecated/old.js，且不会误报 unknown
  const outSkip = join(work, 'out-skip')
  process.exitCode = 0
  await run(['--config', wsPath, '--only', 'all', '--skip-deprecated', '--out', outSkip])
  assert.equal(process.exitCode, 0)
  const filesSkip = JSON.parse(readFileSync(join(cacheDir, 'dep-app.files.json'), 'utf8'))
  const apiSkip = JSON.parse(readFileSync(join(cacheDir, 'dep-app.json'), 'utf8'))
  assert.equal(filesSkip.scanDeprecated, false)
  assert.ok(filesSkip.items.some((i) => i.target === 'src/unused.js'))
  assert.ok(!filesSkip.items.some((i) => i.target === 'src/utils/_deprecated/old.js'))
  assert.ok(apiSkip.endpoints.some((e) => e.path === '/live'))
  assert.ok(!apiSkip.endpoints.some((e) => e.path === '/deprecated-old'))
  assert.equal(apiSkip.endpoints.filter((e) => e.status === 'unknown').length, 0)

  // 3. --include-deprecated：切回扫描 _deprecated（同样自动失效缓存）
  const outInclude = join(work, 'out-include')
  process.exitCode = 0
  await run(['--config', wsPath, '--only', 'files,api', '--include-deprecated', '--out', outInclude])
  assert.equal(process.exitCode, 0)
  const filesInc = JSON.parse(readFileSync(join(cacheDir, 'dep-app.files.json'), 'utf8'))
  assert.equal(filesInc.scanDeprecated, true)
  assert.ok(filesInc.items.some((i) => i.target === 'src/utils/_deprecated/old.js'))
})
