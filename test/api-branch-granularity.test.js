import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRepo } from './helpers/repo.js'
import { findBranchRefs } from '../src/collect/branch-refs.js'
import { collectBranchEvidence, refinePendingDefinitions } from '../src/api/scan.js'
import { findKnip } from '../src/collect/knip.js'
import { extractFile, loadParser } from '../src/api/extract.js'
import { compileCalls } from '../src/api/rules.js'
import { resolveConfig } from '../src/core/config.js'

const BASE_API = "export const kept = () => request('/kept')\nexport const gone = () => request('/gone')\n"
const endpoint = (key, fn) => ({ key, definitions: [{ file: 'src/api.js', fn, state: 'pending' }] })
const endpoints = () => new Map([
  ['GET /kept', endpoint('GET /kept', 'kept')],
  ['GET /gone', endpoint('GET /gone', 'gone')]
])
const config = resolveConfig({ entries: ['src/main.js'], testEntries: ['scripts/*.mjs'], api: { version: 1, calls: [{ call: 'request(url)', method: 'GET' }] } })
const parser = loadParser(findKnip().dir)
const calls = compileCalls(config.api)
const baseByPath = () => new Map([['src/api.js', extractFile({ parser, path: 'src/api.js', content: BASE_API, calls })]])
const scan = (repo, rev, entries = endpoints(), unreachable = new Map()) => {
  const branchScan = findBranchRefs({ root: repo.root, rev, targets: ['src/api.js'], extensions: config.extensions, aliases: config.aliases, testEntries: config.testEntries, branches: config.branches })
  const evidence = collectBranchEvidence({ branchScan, endpoints: entries, parser, calls, config, byPath: baseByPath() })
  refinePendingDefinitions(entries, evidence, unreachable)
  return { entries, evidence, branchScan }
}
const repoWithApi = () => {
  const repo = createRepo()
  repo.write('src/main.js', '')
  repo.write('src/api.js', BASE_API)
  const rev = repo.commit('base')
  return { repo, rev }
}

test('分支扫描保留改动源码，供接口定义级核对', () => {
  const root = process.cwd()
  const r = findBranchRefs({ root, rev: 'HEAD', targets: ['src/api/scan.js'], extensions: ['.js'], aliases: {}, branches: { ignore: ['*'], maxAgeDays: null } })
  assert.ok(Array.isArray(r.files))
})

test('接口定义级分支核对：同一文件只在分支使用一个接口时，其余 pending 定义解除', () => {
  const endpoints = new Map([
    ['GET /kept', { key: 'GET /kept', definitions: [{ file: 'src/api.js', state: 'pending' }] }],
    ['GET /gone', { key: 'GET /gone', definitions: [{ file: 'src/api.js', state: 'pending' }] }]
  ])
  refinePendingDefinitions(endpoints, new Map([['src/api.js', { complete: true, keys: new Set(['GET /kept']) }]]))
  assert.equal(endpoints.get('GET /kept').definitions[0].state, 'pending')
  assert.equal(endpoints.get('GET /gone').definitions[0].state, 'dead')
  assert.equal(endpoints.get('GET /gone').definitions[0].branchGranular, true)
})

test('接口定义级分支核对：分支 import 方只调用其中一个导出', () => {
  const endpoints = new Map([
    ['GET /kept', { key: 'GET /kept', definitions: [{ file: 'src/api.js', fn: 'kept', state: 'pending' }] }],
    ['GET /gone', { key: 'GET /gone', definitions: [{ file: 'src/api.js', fn: 'gone', state: 'pending' }] }]
  ])
  refinePendingDefinitions(endpoints, new Map([['src/api.js', { complete: true, keys: new Set(['GET /kept']) }]]))
  assert.equal(endpoints.get('GET /gone').definitions[0].state, 'dead')
})

test('分支文件解析失败时不解除 pending', (t) => {
  const { repo, rev } = repoWithApi()
  t.after(() => repo.cleanup())
  repo.run(['checkout', '-q', '-b', 'broken'])
  repo.write('src/page.js', "import { gone } from './api.js'\nconst value = (\n")
  repo.commit('broken importer')
  const r = scan(repo, rev)
  assert.equal(r.evidence.get('src/api.js').complete, false)
  assert.equal(r.entries.get('GET /gone').definitions[0].state, 'pending')
})

test('两个保护分支改同一路径时分别解析，任一分支实际调用就保留', (t) => {
  const { repo, rev } = repoWithApi()
  t.after(() => repo.cleanup())
  repo.run(['checkout', '-q', '-b', 'uses-kept'])
  repo.write('src/page.js', "import { kept } from './api.js'\nkept()\n")
  repo.commit('use kept')
  repo.run(['checkout', '-q', '-b', 'imports-only', rev])
  repo.write('src/page.js', "import { gone } from './api.js'\n")
  repo.commit('unused import')
  const r = scan(repo, rev)
  assert.equal(r.branchScan.files.filter((f) => f.path === 'src/page.js').length, 2)
  assert.equal(r.entries.get('GET /kept').definitions[0].state, 'pending')
  assert.equal(r.entries.get('GET /gone').definitions[0].state, 'dead')
})

test('测试脚本的调用不产生保护分支业务引用', (t) => {
  const { repo, rev } = repoWithApi()
  t.after(() => repo.cleanup())
  repo.run(['checkout', '-q', '-b', 'tests-only'])
  repo.write('scripts/check.mjs', "import { gone } from '../src/api.js'\ngone()\n")
  repo.commit('add check')
  const r = scan(repo, rev)
  assert.equal(r.branchScan.refs.has('src/api.js'), false)
  assert.equal(r.branchScan.files.some((f) => f.path === 'scripts/check.mjs'), false)
})

test('分支只加注释未改接口函数体、也没有实际调用时解除 pending', (t) => {
  const { repo, rev } = repoWithApi()
  t.after(() => repo.cleanup())
  repo.run(['checkout', '-q', '-b', 'comment-only'])
  repo.write('src/api.js', `${BASE_API}// changed without touching any endpoint\n`)
  repo.commit('comment only')
  const r = scan(repo, rev)
  assert.deepEqual([...r.entries.values()].map((e) => e.definitions[0].state), ['dead', 'dead'])
})

test('分支改动了其中一个接口的函数体时保留该接口 pending，未改动的解除', (t) => {
  const { repo, rev } = repoWithApi()
  t.after(() => repo.cleanup())
  repo.run(['checkout', '-q', '-b', 'edit-one-endpoint'])
  repo.write('src/api.js', "export const kept = (id) => request('/kept', { id })\nexport const gone = () => request('/gone')\n")
  repo.commit('modify kept body')
  const r = scan(repo, rev)
  assert.equal(r.entries.get('GET /kept').definitions[0].state, 'pending')
  assert.equal(r.entries.get('GET /gone').definitions[0].state, 'dead')
})

test('解除 pending 时恢复原文件的静态状态（如 dormant / test-only），不硬编码覆盖为 dead', () => {
  const dormantEps = endpoints()
  const unreachable = new Map([['src/api.js', { status: 'pending', evidence: [{ rule: 'comment-ref', detail: 'src/main.js:1 注释引用' }], refs: [] }]])
  refinePendingDefinitions(dormantEps, new Map([['src/api.js', { complete: true, keys: new Set(['GET /kept']) }]]), unreachable)
  assert.equal(dormantEps.get('GET /kept').definitions[0].state, 'pending')
  assert.equal(dormantEps.get('GET /gone').definitions[0].state, 'dormant')
})
