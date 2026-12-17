import { test } from 'node:test'
import assert from 'node:assert/strict'
import { API_FRONTEND_CANDIDATE, assessFile, assessExport, assessApiRow } from '../src/core/evidence-grade.js'
import { compare } from '../src/verify/signals.js'

const commit = { hash: 'a'.repeat(40), date: '2026-01-01', author: 'a', subject: 's' }

test('证据等级：文件删除要静态、历史和实删验证才为 S', () => {
  const success = { ok: true, output: '' }
  const both = { build: success, test: success }
  const item = { status: 'dead', history: { introduced: commit, lostRef: null, timeline: [] }, verify: compare(both, both, ''), evidence: [] }
  assert.equal(assessFile(item).grade, 'S')
  assert.equal(assessFile({ ...item, verify: null }).grade, 'A')
  assert.equal(assessFile({ ...item, history: null, verify: null }).grade, 'B')
  assert.equal(assessFile({ ...item, verify: { passed: false } }).grade, 'D')
  assert.equal(assessFile({ ...item, history: {} }).grade, 'B')
  const legacy = assessFile({ ...item, verify: { passed: true } })
  assert.equal(legacy.grade, 'A')
  assert.match(legacy.blockers.join(), /未记录实际执行的步骤/)
  const buildOnly = { build: success }
  const partial = assessFile({ ...item, verify: compare(buildOnly, buildOnly, '') })
  assert.equal(partial.grade, 'A')
  assert.match(partial.blockers.join(), /未执行测试/)
  const failingTests = { build: success, test: { ok: false, output: 'Tests: 1 failed, 2 passed', exitCode: 1 } }
  const comparison = compare(failingTests, failingTests, '')
  assert.equal(comparison.passed, true)
  const existingFailure = assessFile({ ...item, verify: comparison })
  assert.equal(existingFailure.grade, 'A')
  assert.match(existingFailure.blockers.join(), /测试在基线或实删后未成功/)
})

test('证据等级：导出需要 tree-shaking 和实删验证才为 S，保留构成冲突', () => {
  const item = { status: 'dead', history: { type: 'lost', commit, from: 'x' }, verify: { passed: true }, evidence: [{ rule: 'bundler-removed', detail: 'd' }] }
  assert.equal(assessExport(item).grade, 'S')
  assert.equal(assessExport({ ...item, verify: null }).grade, 'A')
  assert.equal(assessExport({ ...item, evidence: [{ rule: 'bundler-rendered', detail: 'd' }] }).grade, 'D')
})

test('证据等级：接口前端停用候选最高 A，明确要求生产访问日志', () => {
  const entries = [{ status: 'dead', historyTraced: true, history: { type: 'lost', commit, from: 'x' } }]
  const a = assessApiRow({ verdict: API_FRONTEND_CANDIDATE, entries, coverageIssues: [] })
  assert.equal(a.grade, 'A')
  assert.match(a.blockers.join(), /生产访问日志/)
  assert.equal(assessApiRow({ verdict: 'B 需审核', entries, coverageIssues: ['覆盖数据不完整'] }).grade, 'B')
  assert.equal(assessApiRow({ verdict: 'C 高风险', entries: [{ status: 'pending' }], coverageIssues: [] }).grade, 'D')
})
