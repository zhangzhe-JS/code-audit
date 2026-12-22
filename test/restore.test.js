import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRepo } from './helpers/repo.js'
import {
  parseOriginalPath,
  stripQuarantineHeader,
  inferOriginalPath,
  appendRestoredToReadme
} from '../src/quarantine/restore.js'
import { run as runRestore } from '../src/commands/restore.js'
import { run as runQuarantine } from '../src/commands/quarantine.js'
import { resolveConfig } from '../src/core/config.js'

test('parseOriginalPath & stripQuarantineHeader：识别隔离头注释且不误删普通 JSDoc', () => {
  const withHeader = `/** [DEPRECATED] 已隔离：全项目零引用，观察期后统一删除
 * 原路径：src/utils/helper.js
 * 移入：2026-11-05
 */
/** 普通函数说明 */
export function foo() { return 1 }
`
  assert.equal(parseOriginalPath(withHeader), 'src/utils/helper.js')
  const stripped = stripQuarantineHeader(withHeader)
  assert.equal(stripped.stripped, true)
  assert.equal(stripped.content, '/** 普通函数说明 */\nexport function foo() { return 1 }\n')

  const normalJsDoc = '/** 普通函数说明 */\nexport function bar() {}\n'
  assert.equal(parseOriginalPath(normalJsDoc), null)
  const kept = stripQuarantineHeader(normalJsDoc)
  assert.equal(kept.stripped, false)
  assert.equal(kept.content, normalJsDoc)

  const vueHeader = `<!--
  [code-audit] 文件排查记录
  原路径：src/views/Old.vue
-->
<template><div /></template>
`
  assert.equal(parseOriginalPath(vueHeader), 'src/views/Old.vue')
  assert.equal(stripQuarantineHeader(vueHeader).content, '<template><div /></template>\n')
})

test('inferOriginalPath：支持 nearby 与 central 两种隔离布局', () => {
  const nearby = resolveConfig()
  assert.equal(inferOriginalPath('src/utils/_deprecated/old.js', nearby), 'src/utils/old.js')
  assert.equal(inferOriginalPath('src/utils/_deprecated/canvas/Rect.js', nearby), 'src/utils/canvas/Rect.js')

  const central = resolveConfig({ quarantine: { layout: 'central', dir: 'src/_deprecated', base: 'src', dirName: '_deprecated' } })
  assert.equal(inferOriginalPath('src/_deprecated/utils/old.js', central), 'src/utils/old.js')
})

test('appendRestoredToReadme：替换「（暂无）」或追加到「## 已恢复」', () => {
  const initial = '# _deprecated\n\n## 已恢复\n\n（暂无）\n'
  const after1 = appendRestoredToReadme(initial, [{ from: 'src/utils/_deprecated/a.js', to: 'src/utils/a.js' }], '2026-12-22')
  assert.match(after1, /## 已恢复\n\n- 2026-12-22：`src\/utils\/_deprecated\/a\.js` → `src\/utils\/a\.js`\n/)
  assert.doesNotMatch(after1, /（暂无）/)

  const after2 = appendRestoredToReadme(after1, [{ from: 'src/utils/_deprecated/b.js', to: 'src/utils/b.js' }], '2026-12-23')
  assert.match(after2, /a\.js/)
  assert.match(after2, /2026-12-23：`src\/utils\/_deprecated\/b\.js` → `src\/utils\/b\.js`/)
})

test('restore 命令：通过 --project 演练与 --apply 恢复文件、去头注释、修正相对路径并更新 README', async (t) => {
  const repo = createRepo()
  const work = mkdtempSync(join(tmpdir(), 'code-audit-restore-'))
  t.after(() => {
    repo.cleanup()
    rmSync(work, { recursive: true, force: true })
  })

  repo.write('src/utils/shared.js', 'export const x = 1\n')
  repo.write(
    'src/utils/_deprecated/old.js',
    `/** [DEPRECATED] 已隔离
 * 原路径：src/utils/old.js
 */
import { x } from '../shared.js'
export const y = x + 1
`
  )
  repo.write('src/utils/_deprecated/README.md', '# src/utils/_deprecated（隔离区）\n\n## 已恢复\n\n（暂无）\n')
  repo.commit('init quarantined file')

  const profilePath = join(work, 'demo.profile.js')
  writeFileSync(profilePath, `export default { entries: ['src/utils/shared.js'], aliases: {} }\n`)
  const wsPath = join(work, 'workspace.js')
  writeFileSync(wsPath, `export default {
    projects: [{ name: 'demo', root: ${JSON.stringify(repo.root)}, profile: ${JSON.stringify(profilePath)} }],
    cacheDir: ${JSON.stringify(join(work, 'cache'))}
  }\n`)

  // 1. 不带 --apply 仅演练，不改动文件
  process.exitCode = 0
  await runRestore(['--config', wsPath, '--project', 'demo', '--file', 'src/utils/_deprecated/old.js'])
  assert.equal(process.exitCode, 0)
  assert.ok(existsSync(join(repo.root, 'src/utils/_deprecated/old.js')))
  assert.ok(!existsSync(join(repo.root, 'src/utils/old.js')))

  // 2. 带 --apply 实际恢复
  process.exitCode = 0
  await runRestore(['--config', wsPath, '--project', 'demo', '--file', 'src/utils/_deprecated/old.js', '--restored-at', '2026-12-22', '--apply'])
  assert.equal(process.exitCode, 0)
  assert.ok(!existsSync(join(repo.root, 'src/utils/_deprecated/old.js')))
  assert.ok(existsSync(join(repo.root, 'src/utils/old.js')))

  const restoredContent = readFileSync(join(repo.root, 'src/utils/old.js'), 'utf8')
  assert.doesNotMatch(restoredContent, /\[DEPRECATED\]/)
  assert.match(restoredContent, /import \{ x \} from '\.\/shared\.js'/)

  const readme = readFileSync(join(repo.root, 'src/utils/_deprecated/README.md'), 'utf8')
  assert.match(readme, /2026-12-22：`src\/utils\/_deprecated\/old\.js` → `src\/utils\/old\.js`/)
  assert.doesNotMatch(readme, /（暂无）/)

  // 3. quarantine --project 缺少 verified.json 时给出明确提示
  process.exitCode = 0
  await runQuarantine(['--config', wsPath, '--project', 'demo'])
  assert.equal(process.exitCode, 1)
  process.exitCode = 0
})
