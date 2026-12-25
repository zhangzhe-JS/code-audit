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
