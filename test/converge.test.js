import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { resolveConvergeConfig } from '../src/converge/config.js'
import { createFeatureOwner } from '../src/converge/feature-ownership.js'
import { analyzeCrossFeature } from '../src/converge/cross-feature.js'
import { loadAuditEvidence } from '../src/converge/audit-evidence.js'
import { scanConverge } from '../src/converge/index.js'
import { formatConvergeMarkdown } from '../src/converge/report.js'
import { defaultConvergeOutDir, runWorkspaceConverge } from '../src/converge/workspace.js'
import { checkConverge, formatConvergeCheckMarkdown, shouldFailConvergeCheck } from '../src/converge/check.js'
import { buildConvergePlan, formatConvergePlanMarkdown } from '../src/converge/plan.js'
import { verifyConverge, formatConvergeVerifyMarkdown } from '../src/converge/verify.js'
import { buildReviewPack, formatAiVerifyMarkdown, formatReviewPackMarkdown, redactSnippet, runAiVerify } from '../src/converge/ai-verify.js'
import { handle } from '../src/mcp/server.js'
import { runConvergeCli } from '../bin/code-converge.js'
import { resolveConfig } from '../src/core/config.js'

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content, 'utf8')
  }
}

function gitIn(root, args, env = {}) {
  execFileSync('git', args, {
    cwd: root,
    stdio: 'ignore',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      ...env
    }
  })
}

test('converge config: 支持三层覆盖链与非法配置报错', () => {
  const cfg = resolveConvergeConfig(
    { days: 365, maxFilesPerCommit: 25, tiers: { high: { minCochanges: 5 } } },
    { days: 90, tiers: { high: { minConfidence: 0.7 } } }
  )
  assert.equal(cfg.days, 90)
  assert.equal(cfg.maxFilesPerCommit, 25)
  assert.equal(cfg.tiers.high.minCochanges, 5)
  assert.equal(cfg.tiers.high.minConfidence, 0.7)
  assert.throws(() => resolveConvergeConfig({ unknownKey: 1 }), /不认识的配置项/)
  assert.throws(() => resolveConvergeConfig({ captureMinConfidence: 2 }), /0 到 1/)
})

test('feature-ownership: 支持 profile.menus 派生、同目录合并及 React 目录约定回退', () => {
  const files = [
    'src/main.js',
    'src/components/Button.vue',
    'src/views/admin/templateWrapper.vue',
    'src/views/admin/dataReflow/Index.vue',
    'src/views/admin/dataReflow/Dashboard.vue',
    'src/views/admin/dataReflow/components/Chart.vue',
    'src/views/admin/classifier/index.vue',
    'src/views/admin/classifier/helper.js',
    'src/features/orders/OrderPage.tsx',
    'src/features/billing/InvoicePage.tsx',
    'src/misc/orphan.js'
  ]
  const config = {
    sourceRoots: ['src'],
    menus: [
      { name: '配置中心 > 模板管理', files: ['src/views/admin/templateWrapper.vue'] },
      { name: '运营中心 > 数据回流监控', files: ['src/views/admin/dataReflow/Index.vue'] },
      { name: '运营中心 > 数据回流看板', files: ['src/views/admin/dataReflow/Dashboard.vue'] },
      { name: '配置中心 > 分类器', files: ['src/views/admin/classifier/index.vue'] },
      { name: '全局 · 框架', global: true, files: ['src/main.js'] }
    ]
  }
  const { ownerOf, summarize } = createFeatureOwner({ files, config })

  assert.equal(ownerOf('src/main.js').scope, 'global')
  assert.equal(ownerOf('src/components/Button.vue').scope, 'shared')
  assert.equal(ownerOf('src/views/admin/templateWrapper.vue').feature, '配置中心 > 模板管理')
  assert.equal(ownerOf('src/views/admin/dataReflow/Index.vue').feature, ownerOf('src/views/admin/dataReflow/components/Chart.vue').feature)
  assert.equal(ownerOf('src/views/admin/classifier/helper.js').feature, '配置中心 > 分类器')
  assert.equal(ownerOf('src/features/orders/OrderPage.tsx').feature, 'features/orders')
  assert.equal(ownerOf('src/features/billing/InvoicePage.tsx').feature, 'features/billing')
  assert.deepEqual(summarize(files).unassignedFiles, ['src/misc/orphan.js'])
})

test('feature-ownership: 壳入口文件自动穿透到自家模块目录，避免误报跨业务域', () => {
  const fileContents = [
    { path: 'src/views/admin/channelWrapper.vue', content: `<script>\nimport Channel from '@/modules/channelManagement/index.vue'\nexport default { components: { Channel } }\n</script>` },
    { path: 'src/modules/channelManagement/index.vue', content: '<script>export default {}</script>' },
    { path: 'src/modules/channelManagement/helper.js', content: 'export const x = 1' },
    { path: 'src/views/admin/a/index.vue', content: '' },
    { path: 'src/views/admin/b/index.vue', content: '' }
  ]
  const config = {
    sourceRoots: ['src'],
    aliases: { '@': 'src' },
    menus: [{ name: '配置中心 > 渠道管理', files: ['src/views/admin/channelWrapper.vue'] }]
  }
  const { ownerOf } = createFeatureOwner({
    files: fileContents.map((f) => f.path),
    fileContents,
    config
  })
  assert.equal(ownerOf('src/views/admin/channelWrapper.vue').feature, '配置中心 > 渠道管理')
  assert.equal(ownerOf('src/modules/channelManagement/index.vue').feature, '配置中心 > 渠道管理')
  assert.equal(ownerOf('src/modules/channelManagement/helper.js').feature, '配置中心 > 渠道管理')
  const cf = analyzeCrossFeature({ files: fileContents, aliases: config.aliases, ownerOf })
  assert.equal(cf.summary.edgeCount, 0)
})

test('cross-feature: 识别跨业务域偷调、热点目标，并显式暴露未解析与动态加载盲区', () => {
  const files = [
    { path: 'src/components/BaseBtn.js', content: 'export const BaseBtn = 1' },
    {
      path: 'src/features/a/index.js',
      content: [
        `import { BaseBtn } from '@/components/BaseBtn'`,
        `import { secret } from '@/features/b/secret'`,
        `import missing from '@/features/b/notExist'`,
        `const dyn = (name) => import(\`./views/\${name}.vue\`)`,
        `export const a = [BaseBtn, secret, missing, dyn]`
      ].join('\n')
    },
    { path: 'src/features/c/index.js', content: `import { secret } from '@/features/b/secret'\nexport const c = secret` },
    { path: 'src/features/b/index.js', content: `import { secret } from './secret'\nexport const b = secret` },
    { path: 'src/features/b/secret.js', content: 'export const secret = 42' }
  ]
  const { ownerOf } = createFeatureOwner({ files: files.map((f) => f.path) })
  const res = analyzeCrossFeature({ files, aliases: { '@': 'src' }, ownerOf })

  assert.equal(res.summary.edgeCount, 2)
  assert.equal(res.summary.hotTargetCount, 1)
  assert.equal(res.hotTargets[0].target, 'src/features/b/secret.js')
  assert.deepEqual(res.hotTargets[0].externalFeatures, ['features/a', 'features/c'])
  assert.equal(res.blindSpots.unresolvedCodeImportsCount, 1)
  assert.equal(res.blindSpots.unresolvedSamples[0].spec, '@/features/b/notExist')
  assert.equal(res.blindSpots.dynamicImportsCount, 1)
})

test('scanConverge: 端到端验证宽采集三档分级、低活跃自适应与过滤临界样本账单', () => {
  const repo = mkdtempSync(join(tmpdir(), 'code-converge-test-'))
  try {
    gitIn(repo, ['init', '-b', 'main'])
    writeFiles(repo, {
      'src/features/orders/a.js': `import { b } from '../billing/b'\nexport const a = b + 1\n`,
      'src/features/billing/b.js': 'export const b = 1\n',
      'src/features/other/c.js': 'export const c = 1\n',
      'src/features/other/d.js': 'export const d = 1\n',
      'src/features/other/e.js': 'export const e = 1\n'
    })
    gitIn(repo, ['add', '.'])
    gitIn(repo, ['commit', '-m', 'feat: init'], { GIT_AUTHOR_DATE: '2026-12-01T10:00:00+08:00', GIT_COMMITTER_DATE: '2026-12-01T10:00:00+08:00' })

    // 4 次高置信跨业务域共变（a.js + b.js）
    for (let i = 1; i <= 4; i++) {
      writeFiles(repo, {
        'src/features/orders/a.js': `import { b } from '../billing/b'\nexport const a = b + ${i + 1}\n`,
        'src/features/billing/b.js': `export const b = ${i + 1}\n`
      })
      gitIn(repo, ['add', '.'])
      gitIn(repo, ['commit', '-m', `feat: sync order and billing ${i}`], {
        GIT_AUTHOR_DATE: `2026-12-0${i + 1}T10:00:00+08:00`,
        GIT_COMMITTER_DATE: `2026-12-0${i + 1}T10:00:00+08:00`
      })
    }

    // 2 次同域弱/观察信号（c.js + d.js）
    for (let i = 1; i <= 2; i++) {
      writeFiles(repo, {
        'src/features/other/c.js': `export const c = ${i + 10}\n`,
        'src/features/other/d.js': `export const d = ${i + 10}\n`
      })
      gitIn(repo, ['add', '.'])
      gitIn(repo, ['commit', '-m', `feat: tweak other ${i}`], {
        GIT_AUTHOR_DATE: `2026-12-0${i + 6}T10:00:00+08:00`,
        GIT_COMMITTER_DATE: `2026-12-0${i + 6}T10:00:00+08:00`
      })
    }

    // 1 次格式化噪音提交（应被过滤并记入样本）
    writeFiles(repo, {
      'src/features/other/c.js': 'export const c = 20;\n',
      'src/features/other/d.js': 'export const d = 20;\n'
    })
    gitIn(repo, ['add', '.'])
    gitIn(repo, ['commit', '-m', 'style: prettier format all'], {
      GIT_AUTHOR_DATE: '2026-12-10T10:00:00+08:00',
      GIT_COMMITTER_DATE: '2026-12-10T10:00:00+08:00'
    })

    // 1 次超过 maxFilesPerCommit=3 的大提交（触达 5 个文件，应被过滤并记入临界样本）
    writeFiles(repo, {
      'src/features/orders/a.js': `import { b } from '../billing/b'\nexport const a = b + 99\n`,
      'src/features/billing/b.js': 'export const b = 99\n',
      'src/features/other/c.js': 'export const c = 99\n',
      'src/features/other/d.js': 'export const d = 99\n',
      'src/features/other/e.js': 'export const e = 99\n'
    })
    gitIn(repo, ['add', '.'])
    gitIn(repo, ['commit', '-m', 'refactor: touch everything'], {
      GIT_AUTHOR_DATE: '2026-12-11T10:00:00+08:00',
      GIT_COMMITTER_DATE: '2026-12-11T10:00:00+08:00'
    })

    const config = resolveConfig({
      aliases: { '@': 'src' },
      converge: { days: 0, maxFilesPerCommit: 3 }
    })
    const result = scanConverge({ root: repo, project: 'demo', config })

    assert.equal(result.crossFeature.summary.edgeCount, 1)
    assert.equal(result.cochange.cleaning.filteredNoiseSubject, 1)
    assert.equal(result.cochange.cleaning.filteredMegaCommits, 2)
    assert.equal(result.cochange.audit.megaCommitBoundarySamples.length, 2)
    assert.equal(result.cochange.options.lowActivityRelaxed, true)
    assert.equal(result.cochange.cleaning.analyzedCommits, 6)
    // 宽采集保留 2 对：a+b (high) 和 c+d (watch，因为低活跃仓自动放宽了 1 档)
    assert.equal(result.cochange.pairs.length, 2)
    assert.equal(result.cochange.pairs[0].tier, 'high')
    assert.equal(result.cochange.pairs[1].tier, 'watch')

    const md = formatConvergeMarkdown(result)
    assert.match(md, /代码架构体检报告：demo/)
    assert.match(md, /扫描自检与盲区核对/)
    assert.match(md, /refactor: touch everything/)
    assert.equal(result.engines.ast, 'oxc-parser')
    // a.js 与 b.js 既有 AST 直接引用又有 4 次 Git 共变 → A 级多源实锤
    assert.equal(result.evidence.gradedPairs[0].grade, 'A')
    assert.equal(result.evidence.gradedPairs[0].staticRelation, 'direct')
    assert.ok(result.evidence.aiReviewQueue.length >= 1)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('ast-imports + audit-evidence: 忽略 TS import type 与行内 type，并复用 code-audit dead 产物与 api.json callers', () => {
  const auditDir = mkdtempSync(join(tmpdir(), 'code-converge-audit-'))
  const repo = mkdtempSync(join(tmpdir(), 'code-converge-ts-'))
  try {
    gitIn(repo, ['init', '-b', 'main'])
    writeFiles(repo, {
      'src/features/a/typeOnly.ts': `import type { Foo } from '../b/types'\nimport { type Bar } from '../b/types'\nexport const x: Foo = 1\nexport const z: Bar = 'ok'\n`,
      'src/features/a/deadImporter.ts': `import { bar } from '../b/util'\nexport const y = bar\n`,
      'src/features/a/liveCaller.ts': `import { shared } from '../b/util'\nexport const liveVal = shared\n`,
      'src/features/b/types.ts': `export type Foo = number\nexport type Bar = string\n`,
      'src/features/b/types.d.ts': `export type Ambient = boolean\n`,
      'src/features/b/util.ts': `export const bar = 2\nexport const shared = 3\n`
    })
    gitIn(repo, ['add', '.'])
    gitIn(repo, ['commit', '-m', 'feat: init ts'])

    // 模拟真实 code-audit 产物：status 使用真实 schema 值 'dead'，api.json 的 callers 位于 ep.callers
    writeFileSync(join(auditDir, 'demo-ts.files.json'), JSON.stringify({
      version: 1,
      items: [{ kind: 'file', target: 'src/features/a/deadImporter.ts', status: 'dead', verify: { passed: true } }]
    }))
    writeFileSync(join(auditDir, 'demo-ts.api.json'), JSON.stringify({
      version: 1,
      endpoints: [{
        key: 'GET /api/orders',
        method: 'GET',
        path: '/api/orders',
        status: 'live',
        definitions: [{ file: 'src/api/order.ts', line: 1, fn: 'listOrders', state: 'live' }],
        callers: [
          { from: 'src/features/a/liveCaller.ts', name: 'listOrders' },
          { from: 'src/features/b/util.ts', name: 'listOrders' }
        ]
      }]
    }))

    const config = resolveConfig({ aliases: { '@': 'src' } })
    const res = scanConverge({ root: repo, project: 'demo-ts', config, auditDir })

    assert.equal(res.engines.ast, 'oxc-parser')
    assert.deepEqual(res.engines.auditSources, ['demo-ts.files.json', 'demo-ts.api.json'])
    // .d.ts 不计入活跃源码
    assert.equal(res.summary.activeSourceFiles, 5)
    // typeOnly.ts 的 import type 和 import { type Bar } 均被忽略，剩 deadImporter 与 liveCaller 两条边
    assert.equal(res.crossFeature.summary.edgeCount, 2)
    const deadEdge = res.evidence.gradedEdges.find((e) => e.from === 'src/features/a/deadImporter.ts')
    const liveEdge = res.evidence.gradedEdges.find((e) => e.from === 'src/features/a/liveCaller.ts')
    // deadImporter 被 code-audit 判为 dead → 证据等级自动降为 C
    assert.equal(deadEdge.grade, 'C')
    assert.equal(deadEdge.deadFrom, true)
    // liveCaller 与 b/util 共用 ep.callers 中的接口 → 升级为 A 级多源实锤
    assert.equal(liveEdge.grade, 'A')
    assert.ok(liveEdge.evidenceTags.some((t) => t.includes('共用接口(1)')))
  } finally {
    rmSync(repo, { recursive: true, force: true })
    rmSync(auditDir, { recursive: true, force: true })
  }
})

test('over-fragmentation: 识别碎片父文件、一次性微组件/Mixin 与纯透传空壳层', () => {
  const repo = mkdtempSync(join(tmpdir(), 'code-converge-frag-'))
  try {
    gitIn(repo, ['init', '-b', 'main'])
    writeFiles(repo, {
      'src/features/demo/Page.vue': `<template><A /><B /><C /></template>\n<script>\nimport A from './TinyA.vue'\nimport B from './TinyB.vue'\nimport C from './WrapperC.vue'\nimport mix from './onlyOnceMixin.js'\nexport default { components: { A, B, C }, mixins: [mix] }\n</script>`,
      'src/features/demo/TinyA.vue': `<template><div>A</div></template>\n<script>export default { name: 'TinyA' }</script>`,
      'src/features/demo/TinyB.vue': `<template><div>B</div></template>\n<script>export default { name: 'TinyB' }</script>`,
      'src/features/demo/WrapperC.vue': `<template><RealC /></template>\n<script>\nimport RealC from './RealC.vue'\nexport default { components: { RealC } }\n</script>`,
      'src/features/demo/RealC.vue': `<template><div>Real</div></template>\n<script>\nexport default {\n  data() { return { x: 1 } },\n  methods: { run() { return this.x } }\n}\n</script>`,
      'src/features/demo/onlyOnceMixin.js': `export default { methods: { foo() { return 1 } } }\n`,
      'src/features/demo/reexportShell.js': `export * from './RealC.vue'\n`
    })
    gitIn(repo, ['add', '.'])
    gitIn(repo, ['commit', '-m', 'feat: add fragmented page'])

    const config = resolveConfig({ aliases: { '@': 'src' } })
    const res = scanConverge({ root: repo, project: 'frag-demo', config })

    assert.equal(res.overFragmentation.summary.fragmentedParentCount, 1)
    assert.equal(res.overFragmentation.fragmentedParents[0].parent, 'src/features/demo/Page.vue')
    assert.equal(res.overFragmentation.fragmentedParents[0].childCount, 4)
    // WrapperC.vue 和 reexportShell.js 都被识别为空壳转发层
    const wrapperPaths = res.overFragmentation.thinWrappers.map((w) => w.file)
    assert.ok(wrapperPaths.includes('src/features/demo/WrapperC.vue'))
    assert.ok(wrapperPaths.includes('src/features/demo/reexportShell.js'))
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('duplicate-functions: 识别跨文件换皮克隆与疑似双胞胎函数', () => {
  const repo = mkdtempSync(join(tmpdir(), 'code-converge-dup-'))
  try {
    gitIn(repo, ['init', '-b', 'main'])
    writeFiles(repo, {
      'src/features/a/formatUtil.js': `export function formatMoney(val) {
  if (val === null || val === undefined || val === '') return '--'
  const num = Number(val)
  if (!Number.isFinite(num)) return '--'
  return num.toFixed(2).replace(/\\B(?=(\\d{3})+(?!\\d))/g, ',')
}\n`,
      'src/features/b/priceHelper.js': `export function formatPrice(amount) {
  if (amount === null || amount === undefined || amount === '') return '-'
  const n = Number(amount)
  if (!Number.isFinite(n)) return '-'
  return n.toFixed(2).replace(/\\B(?=(\\d{3})+(?!\\d))/g, ',')
}\n`
    })
    gitIn(repo, ['add', '.'])
    gitIn(repo, ['commit', '-m', 'feat: add duplicate helpers'])

    const config = resolveConfig({ aliases: { '@': 'src' } })
    const res = scanConverge({ root: repo, project: 'dup-demo', config })

    assert.equal(res.duplicateFunctions.summary.exactCloneGroups, 1)
    assert.equal(res.duplicateFunctions.clusters[0].kind, 'exact-clone')
    assert.equal(res.duplicateFunctions.clusters[0].members.length, 2)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('回归: views/<feature>/{components,utils} 不被误判为二级容器', () => {
  const fileContents = [
    { path: 'src/views/order/index.vue', content: `<script>\nimport T from './components/OrderTable.vue'\nexport default { components: { T } }\n</script>` },
    { path: 'src/views/order/components/OrderTable.vue', content: `<script>\nimport { fmt } from '../utils/format'\nexport default { methods: { fmt } }\n</script>` },
    { path: 'src/views/order/utils/format.js', content: 'export const fmt = (v) => String(v)\n' }
  ]
  const config = {
    sourceRoots: ['src'],
    menus: [{ name: '订单管理', files: ['src/views/order/index.vue'] }]
  }
  const { ownerOf, summarize } = createFeatureOwner({
    files: fileContents.map((f) => f.path),
    fileContents,
    config
  })
  assert.equal(ownerOf('src/views/order/index.vue').feature, '订单管理')
  assert.equal(ownerOf('src/views/order/components/OrderTable.vue').feature, '订单管理')
  assert.equal(ownerOf('src/views/order/utils/format.js').feature, '订单管理')
  assert.equal(summarize(fileContents.map((f) => f.path)).unassignedFiles.length, 0)
  const cf = analyzeCrossFeature({ files: fileContents, ownerOf })
  assert.equal(cf.summary.edgeCount, 0)
})

test('回归: duplicate-functions 支持 Vue Options API 方法提取并跳过死代码文件', () => {
  const auditDir = mkdtempSync(join(tmpdir(), 'code-converge-dup-audit-'))
  const repo = mkdtempSync(join(tmpdir(), 'code-converge-dup-vue-'))
  try {
    gitIn(repo, ['init', '-b', 'main'])
    const vueBody = (fnName, fallback) => `<template><div /></template>
<script>
export default {
  methods: {
    ${fnName}(val) {
      if (val === null || val === undefined || val === '') return '${fallback}'
      const num = Number(val)
      if (!Number.isFinite(num)) return '${fallback}'
      return num.toFixed(2).replace(/\\B(?=(\\d{3})+(?!\\d))/g, ',')
    }
  }
}
</script>\n`
    writeFiles(repo, {
      'src/features/a/PageA.vue': vueBody('formatAmount', '--'),
      'src/features/b/PageB.vue': vueBody('formatMoney', '-'),
      'src/features/c/DeadPage.vue': vueBody('formatDead', '0')
    })
    gitIn(repo, ['add', '.'])
    gitIn(repo, ['commit', '-m', 'feat: add vue options methods'])

    writeFileSync(join(auditDir, 'dup-vue.files.json'), JSON.stringify({
      version: 1,
      items: [{ kind: 'file', target: 'src/features/c/DeadPage.vue', status: 'dead' }]
    }))

    const config = resolveConfig({ aliases: { '@': 'src' } })
    const res = scanConverge({ root: repo, project: 'dup-vue', config, auditDir })

    assert.equal(res.duplicateFunctions.summary.exactCloneGroups, 1)
    const files = res.duplicateFunctions.clusters[0].members.map((m) => m.file)
    assert.deepEqual(files, ['src/features/a/PageA.vue', 'src/features/b/PageB.vue'])
  } finally {
    rmSync(repo, { recursive: true, force: true })
    rmSync(auditDir, { recursive: true, force: true })
  }
})

test('回归: Vue 双 script 块 lang=ts、import.meta.glob 盲区、空壳误报与报告解析报错数', () => {
  const repo = mkdtempSync(join(tmpdir(), 'code-converge-reg-'))
  try {
    gitIn(repo, ['init', '-b', 'main'])
    writeFiles(repo, {
      'src/features/a/DualScript.vue': `<template><div v-if="ok"><Child /></div></template>
<script>
export default { name: 'DualScript' }
</script>
<script setup lang="ts">
import Child from './Child.vue'
const ok: boolean = true
const mods = import.meta.glob('./extra/*.ts')
console.log(ok, mods)
</script>\n`,
      'src/features/a/Child.vue': `<template><div>child</div></template>\n<script>export default { mixins: [{}], data() { return { a: 1 } } }</script>\n`,
      'src/features/a/MultiLineReexport.js': `export {\n  foo,\n  bar\n} from './helper'\n`,
      'src/features/a/helper.js': `export const foo = 'https://example.com'\nexport const bar = 2\n`,
      'src/features/a/Broken.js': `export const broken = (\n`
    })
    gitIn(repo, ['add', '.'])
    gitIn(repo, ['commit', '-m', 'feat: regression cases'])

    const config = resolveConfig({ aliases: { '@': 'src' } })
    const res = scanConverge({ root: repo, project: 'reg-demo', config })

    // DualScript.vue 的双 script 块（第二块 lang="ts"）应正常解析，仅 Broken.js 报错
    assert.equal(res.crossFeature.blindSpots.parseErrorsCount, 1)
    assert.equal(res.crossFeature.blindSpots.parseErrorSamples[0].file, 'src/features/a/Broken.js')
    // import.meta.glob 被显式记入动态加载盲区
    assert.equal(res.crossFeature.blindSpots.dynamicImportsCount, 1)
    // DualScript.vue 含 v-if 不应被误判为空壳，MultiLineReexport.js 应被识别为纯转发空壳
    const wrappers = res.overFragmentation.thinWrappers.map((w) => w.file)
    assert.ok(!wrappers.includes('src/features/a/DualScript.vue'))
    assert.ok(wrappers.includes('src/features/a/MultiLineReexport.js'))

    // 报告顶部自检行不应在有解析报错时仍显示 "0 解析报错"
    const md = formatConvergeMarkdown(res)
    assert.match(md, /1 解析报错/)
    assert.doesNotMatch(md, /覆盖 .*，0 解析报错/)
    assert.match(md, /「四」里标出\*\*双向互引\*\*/)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('精度增强: 全局组件与自动导入补全引用（防误报碎文件 + 防漏报跨业务域）', () => {
  const repo = mkdtempSync(join(tmpdir(), 'code-converge-implicit-'))
  try {
    gitIn(repo, ['init', '-b', 'main'])
    writeFiles(repo, {
      'src/components.d.ts': `declare module 'vue' {
  export interface GlobalComponents {
    OrderBadge: typeof import('./features/orders/OrderBadge.vue')['default']
  }
}\n`,
      'src/auto-imports.d.ts': `declare global {
  const usePrice: typeof import('./features/orders/usePrice')['usePrice']
}\n`,
      'src/features/orders/OrderBadge.vue': `<template><span>badge</span></template>\n<script>export default { name: 'OrderBadge' }</script>\n`,
      'src/features/orders/usePrice.js': `export function usePrice(v) { return Number(v).toFixed(2) }\n`,
      'src/features/orders/OrderPage.vue': `<template><OrderBadge />{{ usePrice(10) }}</template>\n<script>export default { name: 'OrderPage' }</script>\n`,
      'src/features/billing/InvoicePage.vue': `<template><order-badge /></template>\n<script>export default { methods: { calc() { return usePrice(20) } } }</script>\n`
    })
    gitIn(repo, ['add', '.'])
    gitIn(repo, ['commit', '-m', 'feat: implicit refs'])

    const config = resolveConfig({ aliases: { '@': 'src' } })
    const res = scanConverge({ root: repo, project: 'implicit-demo', config })

    // 声明文件不计入活跃源码，仅 4 个业务源码文件
    assert.equal(res.summary.activeSourceFiles, 4)
    assert.equal(res.engines.implicitRefs.globalComponentRefs, 2)
    assert.equal(res.engines.implicitRefs.autoImportRefs, 2)
    // OrderBadge.vue 和 usePrice.js 都被 2 个页面使用，不应误报为单处引用碎文件
    assert.equal(res.overFragmentation.summary.singleUseCount, 0)
    // billing 通过全局标签与自动导入偷调 orders 的私有文件，应被跨业务域捕获
    assert.equal(res.crossFeature.summary.edgeCount, 2)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('精度增强: Tarjan SCC 循环依赖检测（忽略 import type 与异步 import()，识别 barrel 伪环与切口）', () => {
  const repo = mkdtempSync(join(tmpdir(), 'code-converge-cycle-'))
  try {
    gitIn(repo, ['init', '-b', 'main'])
    writeFiles(repo, {
      'src/features/a/a.ts': `import { b } from '../b/b'\nexport const a = () => b + 1\n`,
      'src/features/b/b.ts': `import { a } from '../a/a'\nexport const b = a\n`,
      // 仅 import type 构成的伪环不应被误报
      'src/features/c/c1.ts': `import type { C2 } from './c2'\nexport interface C1 { ref?: C2 }\nexport const c1 = 1\n`,
      'src/features/c/c2.ts': `import type { C1 } from './c1'\nexport interface C2 { ref?: C1 }\nexport const c2 = 2\n`,
      // 用异步 import() 主动破环不应被误报
      'src/features/d/d1.ts': `import { d2 } from './d2'\nexport const d1 = d2\n`,
      'src/features/d/d2.ts': `export const loadD1 = () => import('./d1')\nexport const d2 = 1\n`,
      // 经过 index.js 聚合导出引发的 barrel 伪环应被标注并给出绕开 index 的切口
      'src/features/e/caller.js': `import { helper } from './utils'\nexport const run = () => helper()\n`,
      'src/features/e/utils/index.js': `export * from './sub'\nexport const helper = () => 1\n`,
      'src/features/e/utils/sub.js': `import { run } from '../caller'\nexport const sub = () => run()\n`
    })
    gitIn(repo, ['add', '.'])
    gitIn(repo, ['commit', '-m', 'feat: circular deps'])

    const config = resolveConfig({ aliases: { '@': 'src' } })
    const res = scanConverge({ root: repo, project: 'cycle-demo', config })

    // 应仅检出 a<->b 跨模块环与 e 的 barrel 环，排除 c(import type) 与 d(异步 import())
    assert.equal(res.circularDeps.summary.cycleCount, 2)
    assert.equal(res.circularDeps.summary.crossFeatureCycleCount, 1)
    assert.equal(res.circularDeps.summary.barrelCycleCount, 1)
    assert.deepEqual(res.circularDeps.cycles[0].sampleCycle, [
      'src/features/a/a.ts',
      'src/features/b/b.ts',
      'src/features/a/a.ts'
    ])
    const barrelCycle = res.circularDeps.cycles.find((c) => c.likelyBarrelCycle)
    assert.ok(barrelCycle)
    assert.equal(barrelCycle.suggestedCut.to, 'src/features/e/utils/index.js')
    assert.equal(res.evidence.aiReviewQueue[0].kind, 'circular-dependency')

    const md = formatConvergeMarkdown(res)
    assert.match(md, /优先行动清单/)
    assert.match(md, /运行时循环依赖/)
    assert.match(md, /barrel 伪环/)
    assert.match(md, /src\/features\/a\/a\.ts.*→.*src\/features\/b\/b\.ts/)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('精度增强: Git 共变追踪文件重命名（-M），重命名前后的共变不断链', () => {
  const repo = mkdtempSync(join(tmpdir(), 'code-converge-rename-'))
  try {
    gitIn(repo, ['init', '-b', 'main'])
    writeFiles(repo, {
      'src/features/orders/oldOrder.js': 'export const order = 1\nexport const keep = "stable-content-for-rename-detection"\n',
      'src/features/billing/bill.js': 'export const bill = 1\n'
    })
    gitIn(repo, ['add', '.'])
    gitIn(repo, ['commit', '-m', 'feat: init'], { GIT_AUTHOR_DATE: '2026-12-01T10:00:00+08:00', GIT_COMMITTER_DATE: '2026-12-01T10:00:00+08:00' })

    // 重命名前共同修改 2 次
    for (let i = 1; i <= 2; i++) {
      writeFiles(repo, {
        'src/features/orders/oldOrder.js': `export const order = ${i + 1}\nexport const keep = "stable-content-for-rename-detection"\n`,
        'src/features/billing/bill.js': `export const bill = ${i + 1}\n`
      })
      gitIn(repo, ['add', '.'])
      gitIn(repo, ['commit', '-m', `feat: sync before rename ${i}`], {
        GIT_AUTHOR_DATE: `2026-12-0${i + 1}T10:00:00+08:00`,
        GIT_COMMITTER_DATE: `2026-12-0${i + 1}T10:00:00+08:00`
      })
    }

    // 用噪音提交重命名文件（即使被跳过噪音提交，重命名映射也必须生效）
    gitIn(repo, ['mv', 'src/features/orders/oldOrder.js', 'src/features/orders/newOrder.js'])
    gitIn(repo, ['commit', '-m', 'chore: rename order file'], {
      GIT_AUTHOR_DATE: '2026-12-05T10:00:00+08:00',
      GIT_COMMITTER_DATE: '2026-12-05T10:00:00+08:00'
    })

    // 重命名后共同修改 1 次
    writeFiles(repo, {
      'src/features/orders/newOrder.js': 'export const order = 10\nexport const keep = "stable-content-for-rename-detection"\n',
      'src/features/billing/bill.js': 'export const bill = 10\n'
    })
    gitIn(repo, ['add', '.'])
    gitIn(repo, ['commit', '-m', 'feat: sync after rename'], {
      GIT_AUTHOR_DATE: '2026-12-06T10:00:00+08:00',
      GIT_COMMITTER_DATE: '2026-12-06T10:00:00+08:00'
    })

    const config = resolveConfig({ converge: { days: 0 } })
    const res = scanConverge({ root: repo, project: 'rename-demo', config })

    assert.equal(res.cochange.cleaning.resolvedRenames, 1)
    assert.equal(res.cochange.pairs.length, 1)
    // 1 次 init + 2 次重命名前 + 1 次重命名后 = 4 次完整共变，全部归到新文件名下
    assert.equal(res.cochange.pairs[0].cochanges, 4)
    assert.ok(
      res.cochange.pairs[0].fileA === 'src/features/orders/newOrder.js' ||
      res.cochange.pairs[0].fileB === 'src/features/orders/newOrder.js'
    )
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('对抗加固 1: 根目录 .d.ts、AST 作用域自动导入防误报、tsconfig paths 兜底与未配别名告警', () => {
  const repo = mkdtempSync(join(tmpdir(), 'code-converge-hard1-'))
  try {
    gitIn(repo, ['init', '-b', 'main'])
    writeFiles(repo, {
      'tsconfig.json': `{
  // 带注释和尾逗号的 tsconfig
  "compilerOptions": {
    "baseUrl": ".",
    "paths": {
      "@/*": ["./src/*"],
    }
  }
}\n`,
      // 位于仓库根目录（不在 src/ 下）的声明文件
      'components.d.ts': `declare module 'vue' {
  export interface GlobalComponents {
    PayTag: typeof import('./src/features/pay/PayTag.vue')['default']
  }
}\n`,
      'auto-imports.d.ts': `declare global {
  const calcFee: typeof import('./src/features/pay/calcFee')['calcFee']
}\n`,
      'src/features/pay/PayTag.vue': `<template><span>pay</span></template>\n<script>export default { name: 'PayTag' }</script>\n`,
      'src/features/pay/calcFee.ts': `export function calcFee(n: number) { return n * 2 }\n`,
      // 仅含字符串、对象键名、成员属性和同名局部变量遮蔽，绝不能触发假 auto-import 跨模块边或假环
      'src/features/order/falseAlarm.ts': `const label = 'calcFee'
const obj = { calcFee: 123 }
const prop = (obj as any).calcFee
function shadowed(calcFee: number) { return calcFee + 1 }
export const out = [label, prop, shadowed(1)]
`,
      // 真实使用 @/（由 tsconfig 推导）+ 未配置的 ~/（必须暴露到 unresolved 盲区）
      'src/features/user/realConsumer.vue': `<template><PayTag /></template>
<script lang="ts">
import { out } from '@/features/order/falseAlarm'
import missing from '~/features/unknown/x'
export const total = calcFee(10) + out.length + Number(Boolean(missing))
</script>\n`
    })
    gitIn(repo, ['add', '.'])
    gitIn(repo, ['commit', '-m', 'feat: root dts and ast auto-import'])

    // 故意不传 aliases，验证 tsconfig.json 自动兜底 + ~/ 未配置别名不静默丢失
    const res = scanConverge({ root: repo, project: 'hard1-demo' })

    assert.equal(res.engines.implicitRefs.globalComponentRefs, 1)
    // 只有 realConsumer.vue 真正调用了 calcFee，falseAlarm.ts 的字符串/属性键/遮蔽变量均不触发
    assert.equal(res.engines.implicitRefs.autoImportRefs, 1)
    assert.equal(res.crossFeature.blindSpots.unresolvedCodeImportsCount, 1)
    assert.equal(res.crossFeature.blindSpots.unresolvedSamples[0].spec, '~/features/unknown/x')
    // user -> order(@/ 推导成功) + user -> pay(PayTag) + user -> pay(calcFee) = 3 条真实跨模块边，order -> pay 为 0
    assert.equal(res.crossFeature.summary.edgeCount, 3)
    assert.ok(!res.crossFeature.edges.some((e) => e.from.includes('falseAlarm')))
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('对抗加固 2: Monorepo 子目录路径对齐、过期 audit-dir 提交拦截与死代码不捧热点', () => {
  const mono = mkdtempSync(join(tmpdir(), 'code-converge-mono-'))
  const auditDir = mkdtempSync(join(tmpdir(), 'code-converge-stale-'))
  try {
    gitIn(mono, ['init', '-b', 'main'])
    const sub = join(mono, 'packages/web')
    writeFiles(sub, {
      'src/features/a/one.js': `import { target } from '../b/target'\nexport const one = target\n`,
      'src/features/c/deadCaller.js': `import { target } from '../b/target'\nexport const dead = target\n`,
      'src/features/b/target.js': `export const target = 1\n`
    })
    gitIn(mono, ['add', '.'])
    gitIn(mono, ['commit', '-m', 'feat: init monorepo'])
    const oldCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: mono, encoding: 'utf8' }).trim()

    // 再提交 2 次共变，产生新 HEAD
    for (let i = 1; i <= 2; i++) {
      writeFiles(sub, {
        'src/features/a/one.js': `import { target } from '../b/target'\nexport const one = target + ${i}\n`,
        'src/features/b/target.js': `export const target = ${i + 1}\n`
      })
      gitIn(mono, ['add', '.'])
      gitIn(mono, ['commit', '-m', `feat: cochange ${i}`])
    }
    const headCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: mono, encoding: 'utf8' }).trim()

    // 1) 传入过期 commit 的 files.json：应被拦截记入 staleAuditSources，不误用旧结论
    writeFileSync(join(auditDir, 'web.files.json'), JSON.stringify({
      version: 1,
      project: { name: 'web', root: sub, rev: oldCommit, entries: [] },
      items: [{ kind: 'file', target: 'src/features/a/one.js', status: 'dead' }]
    }))
    const staleRes = scanConverge({ root: sub, project: 'web', auditDir })
    assert.equal(staleRes.engines.staleAuditSources.length, 1)
    assert.equal(staleRes.cochange.pairs.length, 1)
    assert.equal(staleRes.cochange.pairs[0].cochanges, 3)
    assert.match(formatConvergeMarkdown(staleRes), /提交号与当前不一致/)

    // 2) 传入匹配当前 HEAD 的 files.json：deadCaller.js 为死代码，不应把 target.js 捧成跨 2 域热点
    writeFileSync(join(auditDir, 'web.files.json'), JSON.stringify({
      version: 1,
      project: { name: 'web', root: sub, rev: headCommit, entries: [] },
      items: [{ kind: 'file', target: 'src/features/c/deadCaller.js', status: 'dead' }]
    }))
    const freshRes = scanConverge({ root: sub, project: 'web', auditDir })
    assert.equal(freshRes.engines.staleAuditSources.length, 0)
    assert.equal(freshRes.crossFeature.summary.edgeCount, 2)
    assert.equal(freshRes.crossFeature.hotTargets.length, 0)
  } finally {
    rmSync(mono, { recursive: true, force: true })
    rmSync(auditDir, { recursive: true, force: true })
  }
})

test('对抗加固 3: import.meta.glob 展开、<script src>、唯一目标解析与 index.vue 真假 Barrel 区分', () => {
  const repo = mkdtempSync(join(tmpdir(), 'code-converge-hard3-'))
  try {
    gitIn(repo, ['init', '-b', 'main'])
    writeFiles(repo, {
      // glob 批量加载 2 个模块，且被其他地方引 1 次 → 总引用方为 2，不误报单处碎文件
      'src/features/a/loader.js': `const mods = import.meta.glob('./items/*.js')\nexport default mods\n`,
      'src/features/a/consumer.js': `import { item1 } from './items/item1'\nexport const use1 = item1\n`,
      'src/features/a/items/item1.js': `export const item1 = 1\n`,
      // <script src> 外部脚本引用
      'src/features/a/ExtComp.vue': `<template><div>ext</div></template>\n<script src="./extLogic.js"></script>\n`,
      'src/features/a/extLogic.js': `import { w } from './Widget'\nexport default { data() { return { w } } }\n`,
      // 同名 .ts 与 .vue 并存：import './Widget' 只能唯一命中 Widget.ts，不能连到 Widget.vue
      'src/features/a/Widget.ts': `export const w = 42\n`,
      'src/features/a/Widget.vue': `<template><div>w</div></template>\n<script>export default {}</script>\n`,
      // TS ESM 写 .js 后缀指向磁盘上的 .ts 文件应正常解析（0 未解析）
      'src/features/a/tsEsmCaller.ts': `import { w } from './Widget.js'\nexport const w2 = w + 1\n`,
      // 容器目录下直接挂载的 views/components/ 应归为 shared 而非业务域
      'src/views/components/SharedCell.vue': `<template><span>cell</span></template>\n<script>export default {}</script>\n`,
      // 两个 index.vue 业务主页直接互引：属于真循环，绝不能误判为 barrel 伪环
      'src/views/order/index.vue': `<script>\nimport B from '../bill/index.vue'\nimport SharedCell from '../components/SharedCell.vue'\nexport default { components: { B, SharedCell } }\n</script>\n`,
      'src/views/bill/index.vue': `<script>\nimport A from '../order/index.vue'\nexport default { components: { A } }\n</script>\n`
    })
    gitIn(repo, ['add', '.'])
    gitIn(repo, ['commit', '-m', 'feat: glob script-src unique-resolve barrel'])

    const res = scanConverge({ root: repo, project: 'hard3-demo' })

    assert.equal(res.engines.implicitRefs.globImportRefs, 1)
    assert.equal(res.crossFeature.blindSpots.unresolvedCodeImportsCount, 0)
    assert.equal(res.crossFeature.hotTargets.length, 0)
    // glob 已命中真实文件，不再计入未知动态盲区
    assert.equal(res.crossFeature.blindSpots.dynamicImportsCount, 0)
    // item1.js 同时被 loader.js(glob) 与 consumer.js 引用，不应判为单处引用碎文件
    assert.ok(!res.overFragmentation.singleUseFiles.some((f) => f.file.endsWith('item1.js')))
    // Widget.vue 未被任何文件引用（import './Widget' 唯一命中了 Widget.ts）
    assert.ok(!res.overFragmentation.singleUseFiles.some((f) => f.file.endsWith('Widget.vue')))
    // index.vue <-> index.vue 是真组件环，likelyBarrelCycle 必须为 false
    assert.equal(res.circularDeps.summary.cycleCount, 1)
    assert.equal(res.circularDeps.cycles[0].likelyBarrelCycle, false)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('对抗加固 4: 路由表/Barrel/Store工厂不误报碎文件与空壳，JSX标签区分哈希且提取 Hook 内子函数', () => {
  const repo = mkdtempSync(join(tmpdir(), 'code-converge-hard4-'))
  try {
    gitIn(repo, ['init', '-b', 'main'])
    writeFiles(repo, {
      // 路由模块引 3 个页面：路由表不能被判成碎片父文件，页面也不能被建议内联进路由表
      'src/router/orderRoutes.js': `import P1 from '../views/order/P1.vue'\nimport P2 from '../views/order/P2.vue'\nimport P3 from '../views/order/P3.vue'\nexport default [P1, P2, P3]\n`,
      'src/views/order/P1.vue': `<template><div>1</div></template>\n<script>export default { data() { return { a: 1 } } }</script>\n`,
      'src/views/order/P2.vue': `<template><div>2</div></template>\n<script>export default { data() { return { a: 2 } } }</script>\n`,
      'src/views/order/P3.vue': `<template><div>3</div></template>\n<script>export default { data() { return { a: 3 } } }</script>\n`,
      // 公共组件 Barrel 被 2 个页面引用：其 re-export 的 FormItem.vue 不应误报为单处碎文件
      'src/components/Form/index.js': `export { default as FormItem } from './FormItem.vue'\n`,
      'src/components/Form/FormItem.vue': `<template><div class="item"><slot /></div></template>\n<script>export default { props: { label: String } }</script>\n`,
      // 两步 Barrel（先 import 再 export { ... }）与 Vuex store 注册入口都不应被误判为碎片父文件
      'src/mixins/index.js': `import m1 from './m1'\nimport m2 from './m2'\nimport m3 from './m3'\nexport { m1, m2, m3 }\n`,
      'src/mixins/m1.js': `export default { methods: { a() { return 1 } } }\n`,
      'src/mixins/m2.js': `export default { methods: { b() { return 2 } } }\n`,
      'src/mixins/m3.js': `export default { methods: { c() { return 3 } } }\n`,
      'src/store/index.js': `import app from './modules/app'\nimport auth from './modules/auth'\nimport getters from './getters'\nexport default { modules: { app, auth }, getters }\n`,
      'src/store/getters.js': `export default { token: (s) => s.auth.token }\n`,
      'src/store/modules/app.js': `export default { state: { open: true } }\n`,
      'src/store/modules/auth.js': `export default { state: { token: '' } }\n`,
      'src/views/a/UseForm1.vue': `<script>\nimport { FormItem } from '@/components/Form'\nimport { m1 } from '@/mixins'\nexport default { components: { FormItem }, mixins: [m1] }\n</script>\n`,
      'src/views/b/UseForm2.vue': `<script>\nimport { FormItem } from '@/components/Form'\nimport { m2 } from '@/mixins'\nexport default { components: { FormItem }, mixins: [m2] }\n</script>\n`,
      // 工厂/配置对象不是空壳，纯入参透传才是空壳
      'src/features/a/realService.js': `export function queryList(params) { return params }\nexport function createStore(id, opts) { return { id, opts } }\n`,
      'src/features/a/storeDef.js': `import { createStore } from './realService'\nexport const useOrderStore = () => createStore('order', { cache: true })\n`,
      'src/features/a/passThrough.js': `import { queryList } from './realService'\nexport const fetchList = (params) => queryList(params)\n`,
      // JSX 结构层级相同但标签与属性不同：绝不能撞出 exact-clone
      'src/features/a/CardA.tsx': `export function renderViewA(data: any) {
  const title = data?.name ?? ''
  return (
    <section className="wrap">
      <UserHeader title={title} showAvatar={true} />
      <UserFooter count={data?.count} />
    </section>
  )
}\n`,
      'src/features/b/TableB.tsx': `export function renderViewB(info: any) {
  const label = info?.name ?? ''
  return (
    <article className="wrap">
      <OrderTable columns={label} bordered={true} />
      <OrderPager total={info?.count} />
    </article>
  )
}\n`,
      // 两个不同职责的 Composable 内部各自定义了 1 个高度重复的业务子函数（>= 6 行），应精确揪出子函数而不双倍重复报
      'src/features/a/useOrderA.ts': `export function useOrderA(orderList: any[]) {
  const calcDiscount = (price: number, rate: number) => {
    if (!Number.isFinite(price) || price <= 0) return 0
    if (!Number.isFinite(rate) || rate <= 0) return price
    const raw = price * (1 - rate)
    const rounded = Number(raw.toFixed(2))
    return rounded < 0 ? 0 : rounded
  }
  const activeCount = orderList.filter((x) => x.active).length
  return { calcDiscount, activeCount }
}\n`,
      'src/features/b/useOrderB.ts': `export function useOrderB(invoiceId: string) {
  const computeRebate = (amount: number, ratio: number) => {
    if (!Number.isFinite(amount) || amount <= 0) return 0
    if (!Number.isFinite(ratio) || ratio <= 0) return amount
    const res = amount * (1 - ratio)
    const finalVal = Number(res.toFixed(2))
    return finalVal < 0 ? 0 : finalVal
  }
  return { invoiceId: invoiceId.trim(), computeRebate }
}\n`
    })
    gitIn(repo, ['add', '.'])
    gitIn(repo, ['commit', '-m', 'feat: precision guards'])

    const config = resolveConfig({ aliases: { '@': 'src' } })
    const res = scanConverge({ root: repo, project: 'hard4-demo', config })

    // 路由表不被判成碎片父文件，FormItem.vue 不被判成单处碎文件
    assert.equal(res.overFragmentation.fragmentedParents.length, 0)
    assert.ok(!res.overFragmentation.singleUseFiles.some((f) => f.file.endsWith('FormItem.vue')))
    // storeDef.js 不是空壳，passThrough.js 是空壳
    const wrappers = res.overFragmentation.thinWrappers.map((w) => w.file)
    assert.ok(!wrappers.includes('src/features/a/storeDef.js'))
    assert.ok(wrappers.includes('src/features/a/passThrough.js'))
    // Composable 内部子函数 calcDiscount / computeRebate 被识别为 exact-clone，而不同标签的 JSX 不会撞成 exact-clone
    assert.equal(res.duplicateFunctions.summary.exactCloneGroups, 1)
    assert.deepEqual(
      res.duplicateFunctions.clusters.find((c) => c.kind === 'exact-clone').members.map((m) => m.name).sort(),
      ['calcDiscount', 'computeRebate']
    )
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('loadAuditEvidence 兼容 code-audit run 写入的 <project>.json API 缓存命名，并跳过非 API 结构文件', () => {
  const dir = mkdtempSync(join(tmpdir(), 'converge-audit-api-'))
  try {
    // 1. <project>.json 为 code-audit run 产出的 API 缓存
    writeFileSync(join(dir, 'app-a.json'), JSON.stringify({
      kind: 'api',
      project: { rev: '1111111111111111111111111111111111111111' },
      endpoints: [
        {
          method: 'GET',
          path: '/api/orders',
          status: 'live',
          menus: ['orders'],
          definitions: [{ file: 'src/api/order.js', callers: [{ from: 'src/views/order/index.vue' }] }],
          nginx: { hits: 42 }
        }
      ]
    }))
    const ev = loadAuditEvidence({
      auditDir: dir,
      project: 'app-a',
      expectedCommit: '1111111111111111111111111111111111111111'
    })
    assert.equal(ev.enabled, true)
    assert.deepEqual(ev.loadedSources, ['app-a.json'])
    assert.ok(ev.fileToEndpoints.get('src/views/order/index.vue')?.has('GET /api/orders'))
    assert.equal(ev.featureApiStats.get('orders')?.totalHits, 42)

    // 2. 非 API 结构的 <project>.json 不应挡住兜底的 api.json
    writeFileSync(join(dir, 'app-b.json'), JSON.stringify({ random: true }))
    writeFileSync(join(dir, 'api.json'), JSON.stringify({
      kind: 'api',
      endpoints: [{ method: 'POST', path: '/api/pay', callers: [{ from: 'src/views/pay/index.vue' }] }]
    }))
    const ev2 = loadAuditEvidence({ auditDir: dir, project: 'app-b' })
    assert.deepEqual(ev2.loadedSources, ['api.json'])
    assert.ok(ev2.fileToEndpoints.get('src/views/pay/index.vue')?.has('POST /api/pay'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('profile.converge.ignore：配置校验、过滤生效且在附录 B 显式列出豁免项', () => {
  // 校验非法配置：crossFeature 缺少 reason 必须报错
  assert.throws(
    () => resolveConvergeConfig({ ignore: { crossFeature: [{ from: 'src/a/**', target: 'src/b/**' }] } }),
    /reason/
  )
  assert.throws(
    () => resolveConvergeConfig({ ignore: { thinWrappers: ['/abs/path.vue'] } }),
    /thinWrappers/
  )

  const repo = mkdtempSync(join(tmpdir(), 'converge-ignore-'))
  try {
    gitIn(repo, ['init'])
    writeFiles(repo, {
      'src/views/error-state/ErrorCard.vue': '<template><div class="err"><slot /></div></template>\n<script>export default { name: "ErrorCard" }</script>\n',
      'src/views/error-state/404.vue': '<template><ErrorCard>404</ErrorCard></template>\n<script>import ErrorCard from "./ErrorCard.vue"; export default { components: { ErrorCard } }</script>\n',
      'src/features/order/OrderPage.vue': `<template><A /><B /><C /></template>
<script>
import A from './tinyA.js'
import B from './tinyB.js'
import C from './tinyC.js'
import { secretHelper } from '@/features/billing/secret.js'
export default { methods: { run() { return [A(), B(), C(), secretHelper()] } } }
</script>\n`,
      'src/features/order/tinyA.js': 'export default function tinyA() { return 1 }\n',
      'src/features/order/tinyB.js': 'export default function tinyB() { return 2 }\n',
      'src/features/order/tinyC.js': 'export default function tinyC() { return 3 }\n',
      'src/features/billing/secret.js': 'export function secretHelper() { return 42 }\n',
      'src/features/billing/index.js': 'import { secretHelper } from "./secret.js"\nexport const billingVal = secretHelper()\n'
    })
    gitIn(repo, ['add', '.'])
    gitIn(repo, ['commit', '-m', 'feat: init ignore fixture'])

    const config = resolveConfig({
      aliases: { '@': 'src' },
      converge: {
        ignore: {
          thinWrappers: ['src/views/error-state/*.vue'],
          singleUseFiles: ['src/features/order/tinyA.js'],
          crossFeature: [
            {
              from: 'src/features/order/**',
              target: 'src/features/billing/secret.js',
              reason: '订单与计费共享临时过渡约定，Q2 统一抽离'
            }
          ]
        }
      }
    })

    const res = scanConverge({ root: repo, project: 'ignore-demo', config })

    // 1. 404.vue 空壳被豁免
    assert.ok(!res.overFragmentation.thinWrappers.some((w) => w.file === 'src/views/error-state/404.vue'))
    assert.ok(res.ignored.thinWrappers.some((w) => w.file === 'src/views/error-state/404.vue'))

    // 2. tinyA.js 被豁免，且 OrderPage 仅剩 2 个碎子文件不再触发 fragmentedParents（门槛 3）
    assert.ok(!res.overFragmentation.singleUseFiles.some((f) => f.file === 'src/features/order/tinyA.js'))
    assert.equal(res.overFragmentation.fragmentedParents.length, 0)
    assert.ok(res.ignored.singleUseFiles.some((f) => f.file === 'src/features/order/tinyA.js'))

    // 3. 跨模块引用被豁免，不再进入 edges
    assert.equal(res.crossFeature.edges.length, 0)
    assert.equal(res.ignored.crossFeature.length, 1)
    assert.equal(res.ignored.total, 3)
    assert.equal(res.summary.ignoredCount, 3)

    // 4. 报告附录 B 显式列出已人工豁免数量与理由
    const md = formatConvergeMarkdown(res)
    assert.match(md, /已人工豁免 \*\*3\*\* 项/)
    assert.match(md, /src\/views\/error-state\/404\.vue/)
    assert.match(md, /订单与计费共享临时过渡约定/)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('工作区模式：批量扫描多项目、自动复用 ws.cacheDir、生成 SUMMARY.md 与防歧义校验', async () => {
  const base = mkdtempSync(join(tmpdir(), 'converge-ws-'))
  try {
    const repoA = join(base, 'app-a')
    const repoB = join(base, 'app-b')
    const cacheDir = join(base, 'audit-cache')
    const outDir = join(base, 'out')

    for (const [repo, modName] of [[repoA, 'alpha'], [repoB, 'beta']]) {
      mkdirSync(repo, { recursive: true })
      gitIn(repo, ['init'])
      writeFiles(repo, {
        [`src/features/${modName}/index.js`]: `export const name = '${modName}'\n`
      })
      gitIn(repo, ['add', '.'])
      gitIn(repo, ['commit', '-m', `feat: init ${modName}`])
    }

    const revA = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoA, encoding: 'utf8' }).trim()
    mkdirSync(cacheDir, { recursive: true })
    writeFileSync(join(cacheDir, 'app-a.json'), JSON.stringify({
      kind: 'api',
      project: { rev: revA },
      endpoints: [{ method: 'GET', path: '/api/a', callers: [{ from: 'src/features/alpha/index.js' }] }]
    }))

    const profilePath = join(base, 'common.profile.js')
    writeFileSync(profilePath, `export default { aliases: { '@': 'src' } }\n`)
    const wsPath = join(base, 'workspace.js')
    writeFileSync(wsPath, `export default {
  projects: [
    { name: 'app-a', root: ${JSON.stringify(repoA)}, profile: ${JSON.stringify(profilePath)} },
    { name: 'app-b', root: ${JSON.stringify(repoB)}, profile: ${JSON.stringify(profilePath)} }
  ],
  cacheDir: ${JSON.stringify(cacheDir)}
}\n`)

    // 1. 批量扫描全部项目
    const logs = []
    const wsRes = await runWorkspaceConverge({
      configPath: wsPath,
      outDir,
      log: (m) => logs.push(m)
    })
    assert.equal(wsRes.entries.length, 2)
    assert.ok(existsSync(join(outDir, 'SUMMARY.md')))
    assert.ok(existsSync(join(outDir, 'app-a', 'converge.json')))
    assert.ok(existsSync(join(outDir, 'app-a', 'converge-report.md')))
    assert.ok(existsSync(join(outDir, 'app-b', 'converge.json')))

    // app-a 自动命中了 ws.cacheDir 里的 app-a.json API 证据
    const jsonA = JSON.parse(readFileSync(join(outDir, 'app-a', 'converge.json'), 'utf8'))
    assert.deepEqual(jsonA.engines.auditSources, ['app-a.json'])

    const summaryMd = readFileSync(join(outDir, 'SUMMARY.md'), 'utf8')
    assert.match(summaryMd, /\[app-a\]\(\.\/app-a\/converge-report\.md\)/)
    assert.match(summaryMd, /\[app-b\]\(\.\/app-b\/converge-report\.md\)/)
    assert.match(summaryMd, /\*\*合计\*\*/)

    // 2. --project 筛选单项目
    const outDirSingle = join(base, 'out-single')
    const singleRes = await runWorkspaceConverge({
      configPath: wsPath,
      projectFilter: 'app-b',
      outDir: outDirSingle,
      log: () => {}
    })
    assert.deepEqual(singleRes.entries.map((e) => e.name), ['app-b'])

    // 3. 防歧义校验：--repo 与 --config 互斥；工作区模式不能传 --profile；单仓不能传 --no-sync
    await assert.rejects(
      () => runConvergeCli(['--repo', repoA, '--config', wsPath]),
      /不能同时指定 --repo 和 --config/
    )
    await assert.rejects(
      () => runConvergeCli(['--config', wsPath, '--profile', profilePath]),
      /工作区模式下不能指定 --profile/
    )
    await assert.rejects(
      () => runConvergeCli(['--repo', repoA, '--no-sync']),
      /--no-sync 仅适用于工作区模式/
    )

    // 4. defaultConvergeOutDir 同天重跑不覆盖旧目录
    const reportsBase = join(base, 'reports-converge')
    const fixedDate = new Date(2026, 11, 25, 17, 30, 45)
    const dir1 = defaultConvergeOutDir(reportsBase, fixedDate)
    assert.ok(dir1.endsWith('report-2026-12-25'))
    mkdirSync(dir1, { recursive: true })
    const dir2 = defaultConvergeOutDir(reportsBase, fixedDate)
    assert.ok(dir2.endsWith('report-2026-12-25-173045'))
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('P1-a 增量门禁：支持 WORKTREE 未提交检测、历史旧债与行号漂移不误报、分级门禁与消除统计', async () => {
  const base = mkdtempSync(join(tmpdir(), 'converge-check-'))
  try {
    const repo = join(base, 'demo-app')
    mkdirSync(repo, { recursive: true })
    gitIn(repo, ['init'])

    // 基线提交：故意埋入 1 条历史跨模块引用 + 1 个历史纯透传空壳
    writeFiles(repo, {
      'src/features/billing/secret.js': 'export function billingSecret() { return 1 }\nexport function billingOther() { return 2 }\n',
      'src/features/order/oldCross.js': `import { billingSecret } from '@/features/billing/secret.js'\nexport function oldFn() { return billingSecret() }\n`,
      'src/features/order/oldWrapper.js': `export * from './realLogic.js'\n`,
      'src/features/order/realLogic.js': `export function calcPrice(price, rate) {\n  if (!Number.isFinite(price) || price <= 0) return 0\n  if (!Number.isFinite(rate) || rate <= 0) return price\n  const raw = price * (1 - rate)\n  const rounded = Number(raw.toFixed(2))\n  return rounded < 0 ? 0 : rounded\n}\n`,
      'src/features/report/entry.js': `export function reportEntry() { return 'ok' }\n`
    })
    gitIn(repo, ['add', '.'])
    gitIn(repo, ['commit', '-m', 'feat: baseline with legacy debt'])
    const baseRev = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()

    // 在工作区制造增量改动（尚未 commit）：
    // 1. 给历史 oldCross.js 顶部加 3 行注释（行号漂移，不应误报为新增跨模块引用）
    // 2. 删除历史 oldWrapper.js（应计入 resolved 消除项）
    // 3. 新增同步循环依赖 cycleA <-> cycleB（应报 risk）
    // 4. 新增跨业务域私有引用 report -> billing（应报 warn）
    // 5. 新增 100% 精确克隆函数 computeDiscount（应报 warn）
    // 6. 新增纯透传空壳 newShell.js（应报 info）
    // 7. 新增碎片父文件 BigPage.vue 独占 3 个微文件（应报 warn）
    writeFiles(repo, {
      'src/features/order/oldCross.js': `// line 1\n// line 2\n// line 3\nimport { billingSecret } from '@/features/billing/secret.js'\nexport function oldFn() { return billingSecret() }\n`,
      'src/features/report/cycleA.js': `import { b } from './cycleB.js'\nexport function a() { return b() + 1 }\n`,
      'src/features/report/cycleB.js': `import { a } from './cycleA.js'\nexport function b() { return a() + 1 }\n`,
      'src/features/report/newCross.js': `import { billingOther } from '@/features/billing/secret.js'\nexport function useOther() { return billingOther() }\n`,
      'src/features/report/cloneFn.js': `export function computeDiscount(amount, ratio) {\n  if (!Number.isFinite(amount) || amount <= 0) return 0\n  if (!Number.isFinite(ratio) || ratio <= 0) return amount\n  const res = amount * (1 - ratio)\n  const fixed = Number(res.toFixed(2))\n  return fixed < 0 ? 0 : fixed\n}\n`,
      'src/features/report/newShell.js': `export * from './entry.js'\n`,
      'src/features/report/BigPage.vue': `<template><div /></template>\n<script>\nimport x1 from './sub1.js'\nimport x2 from './sub2.js'\nimport x3 from './sub3.js'\nexport default { methods: { run() { return [x1(), x2(), x3()] } } }\n</script>\n`,
      'src/features/report/sub1.js': 'export default function sub1() { return 1 }\n',
      'src/features/report/sub2.js': 'export default function sub2() { return 2 }\n',
      'src/features/report/sub3.js': 'export default function sub3() { return 3 }\n'
    })
    rmSync(join(repo, 'src/features/order/oldWrapper.js'))

    const config = resolveConfig({ aliases: { '@': 'src' } })

    // A. 先用 WORKTREE 检查未提交改动
    const wtRes = checkConverge({ root: repo, project: 'demo-app', config, base: 'HEAD', head: 'WORKTREE' })
    assert.equal(wtRes.head.worktree, true)
    // 历史 oldCross.js 行号漂移绝不误报
    assert.ok(!wtRes.findings.some((f) => f.kind === 'new-cross-feature' && f.from === 'src/features/order/oldCross.js'))
    // 5 类净新增问题全部抓准
    assert.ok(wtRes.findings.some((f) => f.level === 'risk' && f.kind === 'new-circular-dep'))
    assert.ok(wtRes.findings.some((f) => f.level === 'warn' && f.kind === 'new-cross-feature' && f.from === 'src/features/report/newCross.js'))
    assert.ok(wtRes.findings.some((f) => f.level === 'warn' && f.kind === 'new-exact-clone'))
    assert.ok(wtRes.findings.some((f) => f.level === 'warn' && f.kind === 'new-fragmented-parent' && f.parent === 'src/features/report/BigPage.vue'))
    assert.ok(wtRes.findings.some((f) => f.level === 'info' && f.kind === 'new-thin-wrapper' && f.file === 'src/features/report/newShell.js'))
    // 删除历史空壳记入 resolved
    assert.ok(wtRes.resolved.some((r) => r.kind === 'thin-wrapper' && r.key === 'src/features/order/oldWrapper.js'))

    // Soft Gate vs 硬门禁
    assert.equal(shouldFailConvergeCheck(wtRes, null), false)
    assert.equal(shouldFailConvergeCheck(wtRes, 'risk'), true)
    assert.equal(shouldFailConvergeCheck(wtRes, 'warn'), true)

    const md = formatConvergeCheckMarkdown(wtRes)
    assert.match(md, /需处理（risk）/)
    assert.match(md, /本次顺手消除的存量架构债/)

    // B. 提交后用 CLI check --base <baseRev> --head HEAD 验证落盘 JSON/Markdown 与 Soft Gate 退出码
    gitIn(repo, ['add', '-A'])
    gitIn(repo, ['commit', '-m', 'feat: incremental changes'])
    const profileFile = join(base, 'demo.profile.js')
    writeFileSync(profileFile, `export default { aliases: { '@': 'src' } }\n`)
    const outJson = join(base, 'check.json')
    const outMd = join(base, 'check.md')

    const prevExit = process.exitCode
    process.exitCode = undefined
    const cliRes = await runConvergeCli([
      'check',
      '--repo', repo,
      '--profile', profileFile,
      '--base', baseRev,
      '--head', 'HEAD',
      '--out', outJson,
      '--markdown', outMd
    ])
    assert.equal(process.exitCode, undefined, '默认 Soft Gate 不应把 exitCode 设为 1')
    process.exitCode = prevExit
    assert.equal(cliRes.summary.risk, 1)
    assert.ok(existsSync(outJson))
    assert.ok(existsSync(outMd))
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('P1-b MCP 集成：converge_check_boundary / converge_find_similar / converge_check_change 与安全边界', async () => {
  const base = mkdtempSync(join(tmpdir(), 'converge-mcp-'))
  try {
    const repo = join(base, 'demo-app')
    mkdirSync(repo, { recursive: true })
    gitIn(repo, ['init'])

    writeFiles(repo, {
      'src/utils/money.js': `export function formatMoney(val, currency = 'CNY') {\n  return currency + ' ' + Number(val || 0).toFixed(2)\n}\n`,
      'src/features/billing/secret.js': `export function secretTax() { return 0.06 }\nexport function formatMoneyLocal(v) { return String(v) }\n`,
      'src/features/billing/exempt.js': `export function exemptHelper() { return 1 }\n`,
      'src/features/order/OrderList.vue': `<template><div /></template>\n<script>export default { name: 'OrderList' }</script>\n`
    })
    gitIn(repo, ['add', '.'])
    gitIn(repo, ['commit', '-m', 'feat: init mcp converge fixture'])

    const profileFile = join(base, 'demo.profile.js')
    writeFileSync(profileFile, `export default {
  aliases: { '@': 'src' },
  converge: {
    ignore: {
      crossFeature: [
        { from: 'src/features/order/**', target: 'src/features/billing/exempt.js', reason: '约定的临时共享接口' }
      ]
    }
  }
}\n`)

    const projects = new Map([['demo-app', { root: repo, profile: profileFile }]])
    const ctx = { dir: null, projects }

    const call = (name, args) => handle({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args }
    }, ctx)

    // 1. tools/list 自动提示当前已登记的项目名，减少 AI 猜项目名试错
    const listResp = await handle({ jsonrpc: '2.0', id: 0, method: 'tools/list' }, ctx)
    const boundaryTool = listResp.result.tools.find((t) => t.name === 'converge_check_boundary')
    assert.match(boundaryTool.inputSchema.properties.project.description, /当前已登记：demo-app/)

    // 2. 安全边界：未登记项目拒绝、非法 git rev 拒绝
    const unreg = await call('converge_check_boundary', { project: 'unknown', file: 'src/a.js' })
    assert.equal(unreg.result.isError, true)
    assert.match(unreg.result.content[0].text, /没有登记这个项目/)

    const badRev = await call('converge_check_change', { project: 'demo-app', base: '--exec=evil' })
    assert.equal(badRev.result.isError, true)
    assert.match(badRev.result.content[0].text, /提交写法不对/)

    // 2. converge_check_boundary：查尚未落盘的新建文件路径
    const b1 = JSON.parse((await call('converge_check_boundary', {
      project: 'demo-app',
      file: 'src/features/order/NewOrderCard.vue',
      target: 'src/features/billing/secret.js'
    })).result.content[0].text)
    assert.equal(b1.owner.feature, 'features/order')
    assert.equal(b1.importCheck.verdict, 'cross-feature-private')

    const b2 = JSON.parse((await call('converge_check_boundary', {
      project: 'demo-app',
      file: 'src/features/order/NewOrderCard.vue',
      target: 'src/features/billing/exempt.js'
    })).result.content[0].text)
    assert.equal(b2.importCheck.verdict, 'ignored')
    assert.equal(b2.importCheck.ignoreReason, '约定的临时共享接口')

    const b3 = JSON.parse((await call('converge_check_boundary', {
      project: 'demo-app',
      file: 'src/features/order/NewOrderCard.vue',
      target: 'src/utils/money.js'
    })).result.content[0].text)
    assert.equal(b3.importCheck.verdict, 'allowed')

    // 3. converge_find_similar：公共目录 shared 导出函数优先推荐
    const sim = JSON.parse((await call('converge_find_similar', {
      project: 'demo-app',
      query: 'formatMoney'
    })).result.content[0].text)
    assert.ok(sim.matches.length >= 1)
    assert.equal(sim.matches[0].file, 'src/utils/money.js')
    assert.equal(sim.matches[0].name, 'formatMoney')
    assert.equal(sim.matches[0].scope, 'shared')

    // 4. converge_check_change：工作区新写一处跨模块引用，无需 commit 即可检出
    writeFiles(repo, {
      'src/features/order/newDirty.js': `import { secretTax } from '@/features/billing/secret.js'\nexport const t = secretTax()\n`
    })
    const chg = JSON.parse((await call('converge_check_change', { project: 'demo-app' })).result.content[0].text)
    assert.equal(chg.head.worktree, true)
    assert.equal(chg.summary.warn, 1)
    assert.equal(chg.findings[0].kind, 'new-cross-feature')
    assert.match(chg.markdown, /newDirty\.js/)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('工作区趋势对比 changes.md：自动对比上一份历史报告并汇总新增与消除项', async () => {
  const base = mkdtempSync(join(tmpdir(), 'converge-changes-'))
  try {
    const repo = join(base, 'app-a')
    mkdirSync(repo, { recursive: true })
    gitIn(repo, ['init'])
    writeFiles(repo, {
      'src/features/billing/secret.js': 'export function s() { return 1 }\n',
      'src/features/order/real.js': 'export function r() { return 2 }\n',
      'src/features/order/shell.js': 'export * from "./real.js"\n'
    })
    gitIn(repo, ['add', '.'])
    gitIn(repo, ['commit', '-m', 'feat: v1'])

    const profilePath = join(base, 'p.js')
    writeFileSync(profilePath, `export default { aliases: { '@': 'src' } }\n`)
    const wsPath = join(base, 'ws.js')
    writeFileSync(wsPath, `export default {
  projects: [{ name: 'app-a', root: ${JSON.stringify(repo)}, profile: ${JSON.stringify(profilePath)} }]
}\n`)

    const reportsBase = join(base, 'reports')
    const out1 = join(reportsBase, 'report-2026-12-25')
    const r1 = await runWorkspaceConverge({ configPath: wsPath, outDir: out1, log: () => {} })
    assert.equal(r1.changesFile, null)

    // 删掉旧空壳 shell.js，同时新增跨模块引用
    rmSync(join(repo, 'src/features/order/shell.js'))
    writeFiles(repo, {
      'src/features/order/cross.js': 'import { s } from "@/features/billing/secret.js"\nexport const v = s()\n'
    })
    gitIn(repo, ['add', '-A'])
    gitIn(repo, ['commit', '-m', 'feat: v2'])

    const out2 = join(reportsBase, 'report-2026-12-26')
    const r2 = await runWorkspaceConverge({ configPath: wsPath, outDir: out2, log: () => {} })
    assert.ok(r2.changesFile && existsSync(r2.changesFile))
    assert.equal(r2.changes.totals.newWarn, 1)
    assert.equal(r2.changes.totals.resolved, 1)

    const changesMd = readFileSync(r2.changesFile, 'utf8')
    assert.match(changesMd, /report-2026-12-25/)
    assert.match(changesMd, /消除存量债/)
    const summaryMd = readFileSync(r2.summaryFile, 'utf8')
    assert.match(summaryMd, /changes\.md/)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('P2 受控收敛任务包（plan + MCP converge_refactor_plan）与验收闭环（verify）', async () => {
  const base = mkdtempSync(join(tmpdir(), 'converge-p2-'))
  try {
    const repo = join(base, 'p2-app')
    mkdirSync(repo, { recursive: true })
    gitIn(repo, ['init'])

    writeFiles(repo, {
      'src/features/a/cycle1.js': 'import { c2 } from "./cycle2.js"\nexport function c1() { return c2() }\n',
      'src/features/a/cycle2.js': 'import { c1 } from "./cycle1.js"\nexport function c2() { return c1() }\n',
      'src/features/a/real.js': 'export function realA() { return 1 }\n',
      'src/features/a/shell.js': 'export * from "./real.js"\n',
      'src/utils/calc.js': `export function calcFee(price, rate) {\n  if (!Number.isFinite(price) || price <= 0) return 0\n  if (!Number.isFinite(rate) || rate <= 0) return price\n  const raw = price * (1 - rate)\n  const rounded = Number(raw.toFixed(2))\n  return rounded < 0 ? 0 : rounded\n}\n`,
      'src/features/b/dupCalc.js': `export function computeFee(amount, ratio) {\n  if (!Number.isFinite(amount) || amount <= 0) return 0\n  if (!Number.isFinite(ratio) || ratio <= 0) return amount\n  const res = amount * (1 - ratio)\n  const fixed = Number(res.toFixed(2))\n  return fixed < 0 ? 0 : fixed\n}\n`
    })
    gitIn(repo, ['add', '.'])
    gitIn(repo, ['commit', '-m', 'feat: p2 baseline'])

    const profilePath = join(base, 'p2.profile.js')
    writeFileSync(profilePath, `export default { aliases: { '@': 'src' } }\n`)
    const config = resolveConfig({ aliases: { '@': 'src' } })

    // 1. 生成 P2 任务包：低风险优先（wrapper + shared clone 在 low，非 barrel cycle 在 medium）
    const scan = scanConverge({ root: repo, project: 'p2-app', config, skipCochange: true })
    const fullPlan = buildConvergePlan(scan, { maxRisk: 'high', top: 10 })
    assert.ok(fullPlan.tasks.length >= 3)
    assert.equal(fullPlan.tasks[0].risk, 'low')
    assert.ok(fullPlan.tasks.some((t) => t.kind === 'wrapper'))
    assert.ok(fullPlan.tasks.some((t) => t.kind === 'clone'))
    assert.ok(fullPlan.tasks.some((t) => t.kind === 'cycle'))

    const lowOnly = buildConvergePlan(scan, { maxRisk: 'low', top: 10 })
    assert.ok(lowOnly.tasks.every((t) => t.risk === 'low'))
    const planMd = formatConvergePlanMarkdown(fullPlan)
    assert.match(planMd, /P2-1/)
    assert.match(planMd, /build\/类型检查不能证明逻辑等价/)

    // 2. 通过 MCP 调用 converge_refactor_plan
    const projects = new Map([['p2-app', { root: repo, profile: profilePath }]])
    const mcpResp = await handle({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'converge_refactor_plan', arguments: { project: 'p2-app', risk: 'low', top: 5 } }
    }, { dir: null, projects })
    const mcpPlan = JSON.parse(mcpResp.result.content[0].text)
    assert.ok(mcpPlan.tasks.length >= 2)
    assert.ok(mcpPlan.tasks.every((t) => t.risk === 'low'))

    // 3. 执行一刀真实小步收敛（移除空壳 shell.js + 解开循环依赖），再跑 verifyConverge 验收
    rmSync(join(repo, 'src/features/a/shell.js'))
    writeFiles(repo, {
      'src/features/a/cycle2.js': 'export function c2() { return 42 }\n'
    })

    const vPass = await verifyConverge({
      root: repo,
      project: 'p2-app',
      config,
      base: 'HEAD',
      head: 'WORKTREE',
      runBuild: true,
      runTest: true
    })
    assert.equal(vPass.passed, true)
    assert.equal(vPass.check.summary.risk, 0)
    assert.ok(vPass.check.summary.resolvedCount >= 2)
    assert.ok(vPass.check.resolved.some((r) => r.kind === 'circular-dep'))
    assert.ok(vPass.check.resolved.some((r) => r.kind === 'thin-wrapper' && r.key === 'src/features/a/shell.js'))
    assert.equal(vPass.skipped.length, 2, '未配置 build/test 应显式记为 skipped')
    const vMd = formatConvergeVerifyMarkdown(vPass)
    assert.match(vMd, /✅ 验收通过/)
    assert.match(vMd, /已验证消除的存量架构债/)

    // 4. 模拟构建命令失败时，verifyConverge 必须判不通过
    const vFail = await verifyConverge({
      root: repo,
      project: 'p2-app',
      config: resolveConfig({ aliases: { '@': 'src' }, verify: { build: 'fake-build' } }),
      base: 'HEAD',
      head: 'WORKTREE',
      runBuild: true,
      commandRunner: async (cmd) => ({ command: cmd, ok: false, exitCode: 1, timedOut: false, durationMs: 50, output: 'Build error', signals: 'Build error', truncated: false })
    })
    assert.equal(vFail.passed, false)
    assert.equal(vFail.commandsPassed, false)

    // 5. 回归：基线本身存在历史失败单测时，0 新增失败且通过数未降应判通过；新增失败时必须拦住
    const baseOut = ' FAIL  src/tests/old.test.js > old failing case\n Tests  1 failed | 99 passed (100)\n'
    const fakeWs = () => ({ dir: join(base, 'fake-ws'), cleanup: () => {} })
    const vHistRedPass = await verifyConverge({
      root: repo,
      project: 'p2-app',
      config: resolveConfig({ aliases: { '@': 'src' }, verify: { test: 'vitest run' } }),
      base: 'HEAD',
      head: 'WORKTREE',
      runTest: true,
      useBaselineCache: false,
      workspaceFactory: fakeWs,
      commandRunner: async () => ({ command: 'vitest run', ok: false, exitCode: 1, timedOut: false, durationMs: 100, output: baseOut, signals: baseOut, truncated: false })
    })
    assert.equal(vHistRedPass.passed, true)
    assert.equal(vHistRedPass.commands[0].baselineCompared, true)
    assert.equal(vHistRedPass.commands[0].baselineFailedCount, 1)
    assert.match(formatConvergeVerifyMarkdown(vHistRedPass), /基线原有 1 项历史失败，本次 0 新增失败/)

    const worseOut = ' FAIL  src/tests/old.test.js > old failing case\n FAIL  src/tests/new.test.js > newly broken\n Tests  2 failed | 98 passed (100)\n'
    let callIdx = 0
    const vHistRedFail = await verifyConverge({
      root: repo,
      project: 'p2-app',
      config: resolveConfig({ aliases: { '@': 'src' }, verify: { test: 'vitest run' } }),
      base: 'HEAD',
      head: 'WORKTREE',
      runTest: true,
      useBaselineCache: false,
      workspaceFactory: fakeWs,
      commandRunner: async () => {
        const out = callIdx++ === 0 ? worseOut : baseOut
        return { command: 'vitest run', ok: false, exitCode: 1, timedOut: false, durationMs: 100, output: out, signals: out, truncated: false }
      }
    })
    assert.equal(vHistRedFail.passed, false)
    assert.ok(vHistRedFail.commands[0].newFailures.some((x) => x.includes('newly broken')))
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('P2 plan 回归：整文件 Composable 克隆自动聚合且定级为 medium，0 引用空壳提示先用 code-audit 核实', () => {
  const mockScan = {
    project: 'agg-demo',
    commit: '1111111111111111111111111111111111111111',
    shortCommit: '11111111',
    circularDeps: { cycles: [] },
    crossFeature: { hotTargets: [] },
    overFragmentation: {
      fragmentedParents: [],
      thinWrappers: [
        { file: 'src/views/x/DeadShell.vue', targets: ['src/views/x/Inner.vue'], importers: [], effectiveLines: 10, reason: '纯透传壳组件' }
      ]
    },
    duplicateFunctions: {
      clusters: [
        { id: 'D1', kind: 'exact-clone', crossFeature: true, members: [{ file: 'src/views/a/useViewer.ts', name: 'fn1', line: 10, feature: 'a' }, { file: 'src/views/b/useViewer.ts', name: 'fn1', line: 10, feature: 'b' }] },
        { id: 'D2', kind: 'exact-clone', crossFeature: true, members: [{ file: 'src/views/a/useViewer.ts', name: 'fn2', line: 30, feature: 'a' }, { file: 'src/views/b/useViewer.ts', name: 'fn2', line: 30, feature: 'b' }] },
        { id: 'D3', kind: 'exact-clone', crossFeature: true, members: [{ file: 'src/views/a/useViewer.ts', name: 'fn3', line: 50, feature: 'a' }, { file: 'src/views/b/useViewer.ts', name: 'fn3', line: 50, feature: 'b' }] }
      ]
    }
  }
  const plan = buildConvergePlan(mockScan, { maxRisk: 'high', top: 10 })
  const cloneTasks = plan.tasks.filter((t) => t.kind === 'clone')
  assert.equal(cloneTasks.length, 1, '同组文件 3 个精确克隆应聚合为 1 条整文件任务')
  assert.equal(cloneTasks[0].risk, 'medium')
  assert.match(cloneTasks[0].title, /整文件级重复收敛/)
  assert.match(cloneTasks[0].steps[1], /src\/composables\//)

  const wrapperTask = plan.tasks.find((t) => t.kind === 'wrapper')
  assert.match(wrapperTask.steps[0], /当前静态引用方为 0，请先用 `code-audit` 核实/)
})

test('代码审查加固：parseError 同数替换不漏报、TopN 截断不丢精确克隆、SFC generic/</script> 字符串与空壳注释剥离、tsconfig extends/#imports 与去硬编码', () => {
  const repo = mkdtempSync(join(tmpdir(), 'converge-hard5-'))
  try {
    gitIn(repo, ['init'])

    // 基线：1 个语法坏文件 brokenA.js + 1 组高分三胞胎克隆（把 duplicateMaxClusters=1 占满）
    const cloneBody = (fnName) => `export function ${fnName}(price, rate) {\n  if (!Number.isFinite(price) || price <= 0) return 0\n  if (!Number.isFinite(rate) || rate <= 0) return price\n  const raw = price * (1 - rate)\n  const rounded = Number(raw.toFixed(2))\n  return rounded < 0 ? 0 : rounded\n}\n`
    writeFiles(repo, {
      'tsconfig.base.json': `{\n  // 带注释的 base 配置\n  "compilerOptions": {\n    "baseUrl": ".",\n    "paths": { "@/*": ["app/*"] }\n  }\n}\n`,
      'tsconfig.app.json': `{\n  "extends": "./tsconfig.base.json"\n}\n`,
      'tsconfig.json': `{\n  "files": [],\n  "references": [{ "path": "./tsconfig.app.json" }]\n}\n`,
      'package.json': JSON.stringify({
        name: 'hard5-demo',
        imports: { '#shared/*': './app/utils/*' }
      }, null, 2),
      'app/utils/math.js': `export function baseHelper() { return 1 }\n`,
      'app/contexts/alpha/brokenA.js': `export function broken( { return 1 }\n`,
      'app/contexts/alpha/c1.js': cloneBody('calcA'),
      'app/contexts/beta/c2.js': cloneBody('calcB'),
      'app/contexts/gamma/c3.js': cloneBody('calcC')
    })
    gitIn(repo, ['add', '.'])
    gitIn(repo, ['commit', '-m', 'feat: baseline'])

    // 工作区改动：
    // 1. 修好 brokenA.js，但新增 brokenB.js（解析错误总数仍是 1 -> 1，验证 check 仍必须抓出 brokenB.js！）
    // 2. 新增一组 >15 行的重型 submit() 精确克隆（尽管 duplicateMaxClusters=1 被前一组三胞胎占满，且名字叫 submit，仍必须被检出！）
    // 3. Vue SFC 含 generic="T extends Record<string, any>" + 字符串含 "</script>" + 注释含 "// no methods" 空壳 + #shared 子路径导入 + 未配置 #unknown 盲区
    const heavySubmit = `export function submit(form, extra) {
  if (!form || typeof form !== 'object') return null
  const name = String(form.name ?? '').trim()
  const code = String(form.code ?? '').trim()
  if (!name || !code) throw new Error('invalid')
  const items = Array.isArray(form.items) ? form.items.filter(Boolean) : []
  let total = 0
  for (const it of items) {
    const val = Number(it.amount ?? 0)
    if (Number.isFinite(val) && val > 0) total += val
  }
  const discount = Number(extra?.discount ?? 0)
  const finalAmount = Math.max(0, total - discount)
  return {
    name,
    code,
    count: items.length,
    finalAmount: Number(finalAmount.toFixed(2))
  }
}\n`

    writeFiles(repo, {
      'app/contexts/alpha/brokenA.js': `import { baseHelper } from '#shared/math.js'\nimport { x } from '#unconfigured/foo.js'\nexport function fixedA() { return baseHelper() + x }\n`,
      'app/contexts/beta/brokenB.js': `export const bad = (\n`,
      'app/contexts/alpha/formSubmit.js': heavySubmit,
      'app/contexts/beta/formSubmitCopy.js': heavySubmit,
      'app/contexts/alpha/GenericComp.vue': `<template><div>{{ tpl }}</div></template>
<script setup lang="ts" generic="T extends Record<string, any>">
import { fixedA } from '@/contexts/alpha/brokenA.js'
const tpl = '<script>alert(1)</script>'
const count = fixedA()
</script>\n`,
      'app/contexts/alpha/ShellWithComment.vue': `<template><GenericComp /></template>
<script>
// no methods or computed needed here
import GenericComp from './GenericComp.vue'
export default { components: { GenericComp } }
</script>\n`,
      'app/contexts/beta/steal.js': `import { fixedA } from '@/contexts/alpha/brokenA.js'\nexport const s = fixedA()\n`,
      'app/contexts/gamma/steal2.js': `import { fixedA } from '@/contexts/alpha/brokenA.js'\nexport const s2 = fixedA()\n`
    })

    // 不手写 aliases，完全靠 tsconfig references+extends 与 package.json#imports 自动推导；自定义 sourceRoots=['app'] 与 featureContainers=['contexts']
    const config = resolveConfig({
      sourceRoots: ['app'],
      converge: {
        duplicateMaxClusters: 1,
        featureContainers: ['contexts']
      }
    })

    const chk = checkConverge({ root: repo, project: 'hard5-demo', config, base: 'HEAD', head: 'WORKTREE' })

    // 1. 解析错误总数 1 -> 1，但新坏的 brokenB.js 精准报 risk
    assert.ok(chk.findings.some((f) => f.level === 'risk' && f.kind === 'parse-error' && f.file === 'app/contexts/beta/brokenB.js'))
    // GenericComp.vue 含 generic="T extends Record<string, any>" 与 '</script>' 字符串，0 解析报错
    assert.ok(!chk.findings.some((f) => f.kind === 'parse-error' && f.file?.endsWith('GenericComp.vue')))

    // 2. 即使 duplicateMaxClusters=1，第 2 组重型 submit() 精确克隆依然被 check 检出
    assert.ok(chk.findings.some((f) => f.kind === 'new-exact-clone' && f.key.includes('formSubmit.js#submit')))

    // 3. 含 "// no methods" 注释的纯透传组件依然被识别为空壳
    assert.ok(chk.findings.some((f) => f.kind === 'new-thin-wrapper' && f.file === 'app/contexts/alpha/ShellWithComment.vue'))

    // 4. tsconfig references+extends 的 @/* 和 package.json#imports 的 #shared/* 均成功解析，未配置的 #unconfigured/* 显式暴露为盲区
    const wtScan = scanConverge({ root: repo, project: 'hard5-demo', config, rev: 'WORKTREE', skipCochange: true })
    assert.equal(wtScan.crossFeature.blindSpots.unresolvedCodeImportsCount, 1)
    assert.equal(wtScan.crossFeature.blindSpots.unresolvedSamples[0].spec, '#unconfigured/foo.js')

    // 5. plan 动态跟随 sourceRoots=['app']（推荐 app/utils/ 而非写死 src/utils/），且不丢第 2 组 submit 精确克隆
    const plan = buildConvergePlan(wtScan, { maxRisk: 'high', top: 20 })
    const hoistTask = plan.tasks.find((t) => t.kind === 'hoist')
    assert.ok(hoistTask)
    assert.match(hoistTask.title, /app\/utils\//)
    assert.ok(plan.tasks.some((t) => t.kind === 'clone' && t.title.includes('submit')))
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('AI 二次核验双模：review-pack 脱敏窄切片（供反重力/Codex Skill）与 DeepSeek ai-verify 接口核验（防幻觉 ID 过滤）', async () => {
  assert.equal(
    redactSnippet(`const apiKey = "sk-1234567890abcdef"; const url = "https://internal.corp.local/api/v1"`),
    `const apiKey = "<redacted>"; const url = "https://<host>/api/v1"`
  )
  assert.equal(
    redactSnippet(`wss://10.0.1.8:8080/ws redis://user:pwd@192.168.1.5:6379/0 Authorization: Bearer abcdef123456 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.signature12345 host=172.16.0.9`),
    `wss://<host>/ws redis://<host>/0 Authorization: Bearer <redacted> <redacted-jwt> host=<private-ip>`
  )

  const repo = mkdtempSync(join(tmpdir(), 'converge-aiverify-'))
  try {
    gitIn(repo, ['init'])
    writeFiles(repo, {
      'src/features/alpha/sharedHot.js': `const secretToken = 'my-super-secret-value'\nconst endpoint = 'https://prod.gateway.internal/v1'\nexport function hotUtil(v) { return String(v ?? '') + endpoint + secretToken }\n`,
      'src/features/beta/use1.js': `import { hotUtil } from '@/features/alpha/sharedHot.js'\nimport { missing } from '@/features/alpha/notExist.js'\nexport function formatOrderCard(item) {\n  if (!item) return null\n  const title = String(item.title ?? '').trim()\n  const price = Number(item.price ?? 0)\n  const tax = price * 0.06\n  return { label: hotUtil(title), total: Number((price + tax).toFixed(2)), missing }\n}\n`,
      'src/features/gamma/use2.js': `import { hotUtil } from '@/features/alpha/sharedHot.js'\nexport function formatInvoiceCard(row) {\n  if (!row) return undefined\n  const title = String(row.name ?? '').trim()\n  const amount = Number(row.amount ?? 0)\n  const tax = amount * 0.13\n  const extra = row.remark ? String(row.remark) : ''\n  return { label: hotUtil(title), total: Number((amount + tax).toFixed(2)), extra }\n}\n`
    })
    gitIn(repo, ['add', '.'])
    gitIn(repo, ['commit', '-m', 'feat: init review-pack fixture'])

    // 工作区制造一点未提交 diff，验证 --with-diff 切口 3
    writeFiles(repo, {
      'src/features/gamma/use2.js': `import { hotUtil } from '@/features/alpha/sharedHot.js'\nexport function formatInvoiceCard(row) {\n  if (!row) return null\n  const title = String(row.name ?? '').trim()\n  const amount = Number(row.amount ?? 0)\n  const tax = amount * 0.13\n  const extra = row.remark ? String(row.remark) : ''\n  return { label: hotUtil(title), total: Number((amount + tax).toFixed(2)), extra }\n}\n`
    })

    const config = resolveConfig({ aliases: { '@': 'src' } })
    const pack = buildReviewPack({
      root: repo,
      project: 'ai-demo',
      config,
      rev: 'WORKTREE',
      maxItems: 8,
      includeDiff: true,
      base: 'HEAD'
    })

    // 包含盲区、疑似双胞胎、跨模块热点、以及重构 Diff 四类窄切口
    const cats = new Set(pack.items.map((x) => x.category))
    assert.ok(cats.has('blind-spot'))
    assert.ok(cats.has('twin-candidate'))
    assert.ok(cats.has('hot-target-state'))
    assert.ok(cats.has('diff-equivalence'))

    // 验证源码切片已完成主机名和密钥脱敏
    const packMd = formatReviewPackMarkdown(pack)
    assert.ok(!packMd.includes('my-super-secret-value'))
    assert.ok(!packMd.includes('prod.gateway.internal'))
    assert.match(packMd, /<redacted>/)
    assert.match(packMd, /https:\/\/<host>/)

    // 未配置 DEEPSEEK_API_KEY 时报错并提示可直接用反重力/Codex Skill
    await assert.rejects(
      () => runAiVerify(pack, { env: {} }),
      /DEEPSEEK_API_KEY[\s\S]*code-audit-converge Skill/
    )

    // 模拟 DeepSeek API（含 <think> 推理标签 + ```json 围栏 + 1 条幻觉 ID RV-999）
    let capturedUrl = ''
    let capturedAuth = ''
    const aiRes = await runAiVerify(pack, {
      env: { DEEPSEEK_API_KEY: 'sk-test-key' },
      fetchImpl: async (url, init) => {
        capturedUrl = url
        capturedAuth = init.headers.Authorization
        const fakeContent = `<think>先对比两段代码空值返回值与税率常量差异...</think>\n\`\`\`json\n${JSON.stringify({
          reviews: [
            {
              id: 'RV-1',
              verdict: 'profile_patch',
              confidence: 'high',
              conclusion: 'notExist.js 目标文件缺失，需核对路径或清理无效引用',
              boundaryNotes: 'use1.js 第 2 行引用了不存在的路径',
              suggestedAction: '修复或移除该 import'
            },
            {
              id: 'RV-2',
              verdict: 'keep_and_ignore',
              confidence: 'high',
              conclusion: '订单税率 6% 与发票税率 13% 及返回字段不同，属不同业务规则，不应强行合并',
              boundaryNotes: 'use1.js:7 税率 0.06 vs use2.js:6 税率 0.13',
              suggestedAction: '各自保留领域函数'
            },
            {
              id: 'RV-999',
              verdict: 'confirm_converge',
              confidence: 'low',
              conclusion: '这条是模型幻觉多造的 ID，必须被过滤掉'
            }
          ]
        })}\n\`\`\``
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              choices: [{ message: { content: fakeContent } }],
              usage: { total_tokens: 612 }
            }
          }
        }
      }
    })

    assert.equal(capturedUrl, 'https://api.deepseek.com/v1/chat/completions')
    assert.equal(capturedAuth, 'Bearer sk-test-key')
    assert.equal(aiRes.model, 'deepseek-chat')
    // RV-999 幻觉条目已被严格剔除
    assert.deepEqual(aiRes.reviews.map((r) => r.id), ['RV-1', 'RV-2'])

    const aiMd = formatAiVerifyMarkdown(aiRes)
    assert.match(aiMd, /合理分叉\/约定/)
    assert.match(aiMd, /612/)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('buildReviewPack：Vue SFC 热点文件优先从 <script> 行起切片，避免被长 <template> 截断丢失 import 与 Store 上下文', () => {
  const repo = mkdtempSync(join(tmpdir(), 'converge-vue-slice-'))
  try {
    gitIn(repo, ['init'])
    const longTemplate = ['<template>', ...Array.from({ length: 75 }, (_, i) => `  <div class="row-${i}">row ${i}</div>`), '</template>'].join('\n')
    const vueContent = `${longTemplate}\n<script setup>\nimport { useAlphaStore } from './alphaStore'\nconst store = useAlphaStore()\n</script>\n`
    writeFiles(repo, {
      'src/features/alpha/alphaStore.js': 'export function useAlphaStore() { return { id: 1 } }\n',
      'src/features/alpha/HotPanel.vue': vueContent,
      'src/features/beta/PageB.js': `import HotPanel from '@/features/alpha/HotPanel.vue'\nexport const b = HotPanel\n`,
      'src/features/gamma/PageC.js': `import HotPanel from '@/features/alpha/HotPanel.vue'\nexport const c = HotPanel\n`
    })
    gitIn(repo, ['add', '.'])
    gitIn(repo, ['commit', '-m', 'feat: vue hot target'])

    const pack = buildReviewPack({
      root: repo,
      project: 'vue-slice',
      config: resolveConfig({ aliases: { '@': 'src' } }),
      rev: 'HEAD',
      maxItems: 8
    })
    const hot = pack.items.find((x) => x.category === 'hot-target-state' && x.files.includes('src/features/alpha/HotPanel.vue'))
    assert.ok(hot)
    assert.match(hot.snippets[0].code, /import \{ useAlphaStore \} from '\.\/alphaStore'/)
    assert.ok(hot.snippets[0].range.startsWith('78-'))
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})
