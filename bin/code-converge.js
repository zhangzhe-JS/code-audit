#!/usr/bin/env node
/**
 * code-converge CLI（P0-a：确定性架构熵值扫描器）
 *
 * 与 code-audit 独立入口，保持“删除安全审计”与“活代码架构收敛”心智分离。
 * 配置优先级：默认配置 → profile.converge → CLI 参数。
 */
import { parseArgs } from 'node:util'
import { join, resolve } from 'node:path'
import { DEFAULT_CONFIG, loadProfile } from '../src/core/config.js'
import { assertEmptyDir, assertOutsideRepo, writeFileSafely } from '../src/core/output.js'
import { scanConverge } from '../src/converge/index.js'
import { formatConvergeMarkdown } from '../src/converge/report.js'

function printHelp() {
  console.log(`用法：code-converge --repo <仓库路径> [选项]

选项：
  --repo <path>            目标仓库本地路径（必填，只读访问）
  --profile <path>         项目配置文件（复用 code-audit profile，支持 profile.converge）
  --audit-dir <dir>        可选：复用已有 code-audit 产物目录（files/verified/api JSON，零重复扫描）
  --out <dir>              输出目录（须在目标仓库外；不传则直接把 Markdown 打到终端）
  --project <name>         项目名（默认取仓库目录名）
  --rev <rev>              分析的提交，默认 HEAD
  --days <n>               Git 共变统计天数，默认 180（0 表示不限时间）
  --max-files <n|auto>     单次提交源码数截断上限，默认 auto（按仓库 P95 自适应）
  --min-cochanges <n>      高置信共变最少共同修改次数（同时不高于宽采集底线）
  --min-confidence <n>     高置信共变最小置信度（0~1）
  --show-all               在 Markdown 报告中展开弱信号共变对（默认仅存 JSON）
  -h, --help               显示帮助`)
}

function numOpt(raw, name, { min = 0, max = Infinity, int = false } = {}) {
  if (raw === undefined) return undefined
  const n = Number(raw)
  if (!Number.isFinite(n) || n < min || n > max || (int && !Number.isInteger(n))) {
    throw new Error(`参数 --${name} 无效：${raw}`)
  }
  return n
}

async function main() {
  const { values } = parseArgs({
    options: {
      repo: { type: 'string' },
      profile: { type: 'string' },
      'audit-dir': { type: 'string' },
      out: { type: 'string' },
      project: { type: 'string' },
      rev: { type: 'string' },
      days: { type: 'string' },
      'max-files': { type: 'string' },
      'min-cochanges': { type: 'string' },
      'min-confidence': { type: 'string' },
      'show-all': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h' }
    },
    allowPositionals: false
  })

  if (values.help) {
    printHelp()
    return
  }
  if (!values.repo) {
    printHelp()
    process.exitCode = 1
    return
  }

  const root = resolve(values.repo)
  const config = values.profile ? await loadProfile(values.profile) : DEFAULT_CONFIG

  const converge = {}
  const days = numOpt(values.days, 'days', { min: 0, int: true })
  if (days !== undefined) converge.days = days

  if (values['max-files'] !== undefined) {
    converge.maxFilesPerCommit = values['max-files'] === 'auto'
      ? 'auto'
      : numOpt(values['max-files'], 'max-files', { min: 2, int: true })
  }

  const minCochanges = numOpt(values['min-cochanges'], 'min-cochanges', { min: 2, int: true })
  const minConfidence = numOpt(values['min-confidence'], 'min-confidence', { min: 0, max: 1 })
  if (minCochanges !== undefined || minConfidence !== undefined) {
    if (minCochanges !== undefined && minCochanges < 2) converge.captureMinCochanges = minCochanges
    if (minConfidence !== undefined && minConfidence < 0.3) converge.captureMinConfidence = minConfidence
    converge.tiers = {
      high: {
        ...(minCochanges !== undefined ? { minCochanges } : {}),
        ...(minConfidence !== undefined ? { minConfidence } : {})
      }
    }
  }

  const result = scanConverge({
    root,
    project: values.project,
    config,
    rev: values.rev || 'HEAD',
    converge: Object.keys(converge).length > 0 ? converge : null,
    auditDir: values['audit-dir'] ? resolve(values['audit-dir']) : null
  })
  const md = formatConvergeMarkdown(result, { showAll: Boolean(values['show-all']) })

  if (!values.out) {
    process.stdout.write(md)
    return
  }

  const outDir = resolve(values.out)
  assertOutsideRepo(outDir, root)
  assertEmptyDir(outDir)
  writeFileSafely(join(outDir, 'converge.json'), `${JSON.stringify(result, null, 2)}\n`)
  writeFileSafely(join(outDir, 'converge-report.md'), md)
  console.log('已输出：')
  console.log(`  ${join(outDir, 'converge.json')}`)
  console.log(`  ${join(outDir, 'converge-report.md')}`)
}

main().catch((err) => {
  console.error(err?.message ?? err)
  process.exitCode = 1
})
