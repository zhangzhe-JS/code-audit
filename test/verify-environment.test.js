import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { inspectEnvironment } from '../src/verify/environment.js'

test('运行时预检读取提交声明、CI/Docker 证据并记录实际版本', () => {
  const dir = mkdtempSync(join(tmpdir(), 'code-audit-env-'))
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ engines: { node: '>=99' }, packageManager: 'pnpm@0.0.0' }))
  writeFileSync(join(dir, '.nvmrc'), `${process.versions.node.split('.')[0]}\n`)
  writeFileSync(join(dir, 'Dockerfile'), 'FROM node:20\n')
  mkdirSync(join(dir, '.github/workflows'), { recursive: true })
  const r = inspectEnvironment(dir)
  assert.equal(r.declared.node, process.versions.node.split('.')[0])
  assert.equal(r.declared.packageManager, 'pnpm@0.0.0')
  assert.deepEqual(r.declared.ci, ['.github/workflows'])
  assert.deepEqual(r.declared.docker, ['Dockerfile'])
  assert.match(r.actual.node, /^\d+\.\d+\.\d+$/)
  assert.equal(r.match.node, 'match')
  assert.equal(r.match.packageManager, 'mismatch')
})

test('运行时预检正确匹配 >=、^、~ 和 || 版本范围', () => {
  const [major, minor] = process.versions.node.split('.').map(Number)
  const check = (nodeRange) => {
    const dir = mkdtempSync(join(tmpdir(), 'code-audit-env-range-'))
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ engines: { node: nodeRange } }))
    return inspectEnvironment(dir).match.node
  }
  assert.equal(check(`>=${major - 1}`), 'match')
  assert.equal(check(`>=${major + 1}`), 'mismatch')
  assert.equal(check(`^${major}.0.0`), 'match')
  assert.equal(check(`~${major}.${minor}.0`), 'match')
  assert.equal(check(`>=${major - 1} <${major + 1}`), 'match')
  assert.equal(check(`>=${major - 2} <${major}`), 'mismatch')
  assert.equal(check(`>=99 || >=${major}.0.0`), 'match')
})
