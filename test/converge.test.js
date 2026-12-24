import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { resolveConvergeConfig } from '../src/converge/config.js'
import { createFeatureOwner } from '../src/converge/feature-ownership.js'
import { analyzeCrossFeature } from '../src/converge/cross-feature.js'
import { scanConverge } from '../src/converge/index.js'
import { formatConvergeMarkdown } from '../src/converge/report.js'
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
