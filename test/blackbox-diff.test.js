import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveConfig } from '../src/core/config.js'
import { runSteps } from '../src/verify/baseline.js'
import { runQuarantineBlackboxCheck } from '../src/verify/index.js'

test('verify.build 支持多客户/多环境构建命令数组并校验', async () => {
  const cfg = resolveConfig({ verify: { build: ['pnpm build:a', 'pnpm build:b'], bundler: 'vite' } })
  assert.deepEqual(cfg.verify.build, ['pnpm build:a', 'pnpm build:b'])
  assert.throws(() => resolveConfig({ verify: { build: [] } }), /verify\.build 写数组时必须是非空/)
  assert.throws(() => resolveConfig({ verify: { build: [''] } }), /verify\.build 写数组时必须是非空/)

  // 正常跑完全部变体
  const ran = []
  const okRun = async (cmd) => {
    ran.push(cmd)
    return { ok: true, exitCode: 0, timedOut: false, durationMs: 10, output: `ok:${cmd}`, signals: '' }
  }
  const r1 = await runSteps({ cwd: process.cwd(), verify: cfg.verify, run: okRun })
  assert.deepEqual(ran, ['pnpm build:a', 'pnpm build:b'])
  assert.equal(r1.build.ok, true)
  assert.match(r1.build.output, /\[build 1\/2\] pnpm build:a/)
  assert.match(r1.build.output, /\[build 2\/2\] pnpm build:b/)

  // 第 1 个变体失败时立即停止，不跑第 2 个
  const ran2 = []
  const failRun = async (cmd) => {
    ran2.push(cmd)
    return { ok: false, exitCode: 1, timedOut: false, durationMs: 10, output: `err:${cmd}`, signals: `err:${cmd}` }
  }
  const r2 = await runSteps({ cwd: process.cwd(), verify: cfg.verify, run: failRun })
  assert.deepEqual(ran2, ['pnpm build:a'])
  assert.equal(r2.build.ok, false)
})

test('runQuarantineBlackboxCheck：通过、拦截 _deprecated 反扫、拦截基线模块缺失', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'code-audit-bb-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const wsDir = join(root, 'tree')
  const outDir = join(root, 'bundler-modules')
  mkdirSync(join(wsDir, 'src/utils'), { recursive: true })
  writeFileSync(join(wsDir, 'src/main.js'), 'export const app = 1\n')
  writeFileSync(join(wsDir, 'src/utils/dead.js'), 'export const old = 1\n')

  const ws = { dir: wsDir, setRemoved: () => {} }
  const config = resolveConfig({ verify: { build: 'vite build', bundler: 'vite' } })
  const base = {
    modules: new Set(['src/main.js']),
    bundlerEnv: { CODE_AUDIT_BUNDLER_OUT: outDir },
    bundlerOutDir: outDir
  }

  const writeModuleRecord = (ids) => {
    mkdirSync(outDir, { recursive: true })
    writeFileSync(join(outDir, 'build-1.json'), JSON.stringify({ ids, exports: {} }))
  }

  // 1. 模块集合完全一致 → passed
  const resPass = await runQuarantineBlackboxCheck({
    ws,
    base,
    config,
    goodFiles: ['src/utils/dead.js'],
    run: async () => {
      writeModuleRecord([join(wsDir, 'src/main.js')])
      return { ok: true, exitCode: 0, timedOut: false, durationMs: 5, output: '', signals: '' }
    },
    log: () => {}
  })
  assert.equal(resPass.passed, true)
  assert.deepEqual(resPass.missingModules, [])
  assert.deepEqual(resPass.leakedDeprecated, [])

  // 2. 模拟移入 _deprecated 后被反扫进构建 → 拦截并定位原文件
  const resLeak = await runQuarantineBlackboxCheck({
    ws,
    base,
    config,
    goodFiles: ['src/utils/dead.js'],
    run: async () => {
      writeModuleRecord([join(wsDir, 'src/main.js'), join(wsDir, 'src/utils/_deprecated/dead.js')])
      return { ok: true, exitCode: 0, timedOut: false, durationMs: 5, output: '', signals: '' }
    },
    log: () => {}
  })
  assert.equal(resLeak.passed, false)
  assert.deepEqual(resLeak.leakedDeprecated, ['src/utils/_deprecated/dead.js'])
  assert.deepEqual(resLeak.leakedOriginals, ['src/utils/dead.js'])

  // 3. 基线业务模块消失 → 拦截
  const resMissing = await runQuarantineBlackboxCheck({
    ws,
    base,
    config,
    goodFiles: ['src/utils/dead.js'],
    run: async () => {
      writeModuleRecord([])
      return { ok: true, exitCode: 0, timedOut: false, durationMs: 5, output: '', signals: '' }
    },
    log: () => {}
  })
  assert.equal(resMissing.passed, false)
  assert.deepEqual(resMissing.missingModules, ['src/main.js'])

  // 4. 构建成功但打包器记录插件未生效（builds = 0）→ 不能静默通过，必须拦截
  const resNoBuilds = await runQuarantineBlackboxCheck({
    ws,
    base,
    config,
    goodFiles: ['src/utils/dead.js'],
    run: async () => {
      return { ok: true, exitCode: 0, timedOut: false, durationMs: 5, output: '', signals: '' }
    },
    log: () => {}
  })
  assert.equal(resNoBuilds.builds, 0)
  assert.equal(resNoBuilds.passed, false)
})
