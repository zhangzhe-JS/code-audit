#!/usr/bin/env node
/**
 * code-converge CLI（确定性架构熵值扫描器）
 *
 * 与 code-audit 独立入口，保持“删除安全审计”与“活代码架构收敛”心智分离。
 * 支持两种模式：
 *   1. 工作区模式（默认）：读取 profiles/workspace.js 批量体检并生成顶层 SUMMARY.md
 *   2. 单仓模式（传 --repo）：扫描单个本地仓库，保持原有单仓用法 100% 兼容
 *
 * 配置优先级：默认配置 → profile.converge → CLI 参数。
 */
import { parseArgs } from 'node:util'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_CONFIG, loadProfile } from '../src/core/config.js'
import { assertEmptyDir, assertOutsideRepo, writeFileSafely } from '../src/core/output.js'
import { scanConverge } from '../src/converge/index.js'
import { formatConvergeMarkdown } from '../src/converge/report.js'
import { DEFAULT_WORKSPACE_CONFIG, runWorkspaceConverge } from '../src/converge/workspace.js'

function printHelp() {
  console.log(`用法：
  工作区模式（默认，免记长路径）：
    code-converge [--config ${DEFAULT_WORKSPACE_CONFIG}] [--project name1,name2] [--out <dir>] [--no-sync] [通用选项]

  单仓模式（扫描单个本地仓库）：
    code-converge --repo <仓库路径> [--profile <path>] [--project <name>] [--audit-dir <dir>] [--out <dir>] [通用选项]

工作区选项：
  --config <path>          工作区配置文件，默认 ${DEFAULT_WORKSPACE_CONFIG}（与 --repo 互斥）
  --project <name[,...]>   工作区模式下筛选项目名（支持逗号多选）；单仓模式下为自定义项目名
  --no-sync                工作区模式下跳过远端 repo 的 git fetch

单仓选项：
  --repo <path>            目标仓库本地路径（只读访问，与 --config 互斥）
  --profile <path>         项目配置文件（仅单仓模式使用；支持 profile.converge）

通用选项：
  --audit-dir <dir>        复用已有 code-audit 产物目录（工作区模式默认自动使用 ws.cacheDir）
  --out <dir>              输出目录（须在目标仓库外；单仓不传打到终端，工作区默认输出至 reports/converge/report-YYYY-MM-DD/）
  --rev <rev>              分析的提交（单仓默认 HEAD，工作区默认使用各项目配置分支/提交）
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

export async function runConvergeCli(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      repo: { type: 'string' },
      config: { type: 'string' },
      profile: { type: 'string' },
      'audit-dir': { type: 'string' },
      out: { type: 'string' },
      project: { type: 'string' },
      rev: { type: 'string' },
      'no-sync': { type: 'boolean', default: false },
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

  // 防歧义校验：--repo 与 --config 互斥
  if (values.repo && values.config) {
    throw new Error('不能同时指定 --repo 和 --config：单仓模式请仅传 --repo，工作区模式请传 --config（或两者都不传默认读取 profiles/workspace.js）')
  }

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
    converge.tiers = {
      high: {
        ...(minCochanges !== undefined ? { minCochanges } : {}),
        ...(minConfidence !== undefined ? { minConfidence } : {})
      }
    }
  }
  const convergeOverrides = Object.keys(converge).length > 0 ? converge : null

  // 模式 1：工作区模式（未传 --repo）
  if (!values.repo) {
    if (values.profile) {
      throw new Error('工作区模式下不能指定 --profile（各项目已使用工作区配置中各自的 profile）；若要单仓扫描请传 --repo')
    }
    return runWorkspaceConverge({
      configPath: values.config ?? DEFAULT_WORKSPACE_CONFIG,
      projectFilter: values.project,
      outDir: values.out,
      auditDir: values['audit-dir'],
      rev: values.rev,
      converge: convergeOverrides,
      showAll: Boolean(values['show-all']),
      noSync: Boolean(values['no-sync'])
    })
  }

  // 模式 2：单仓模式（现有用法 100% 兼容）
  if (values['no-sync']) {
    throw new Error('--no-sync 仅适用于工作区模式（单仓模式 --repo 本身只读不执行 git fetch）')
  }

  const root = resolve(values.repo)
  const config = values.profile ? await loadProfile(values.profile) : DEFAULT_CONFIG

  const result = scanConverge({
    root,
    project: values.project,
    config,
    rev: values.rev || 'HEAD',
    converge: convergeOverrides,
    auditDir: values['audit-dir'] ? resolve(values['audit-dir']) : null
  })
  const md = formatConvergeMarkdown(result, { showAll: Boolean(values['show-all']) })

  if (!values.out) {
    process.stdout.write(md)
    return result
  }

  const outDir = resolve(values.out)
  assertOutsideRepo(outDir, root)
  assertEmptyDir(outDir)
  writeFileSafely(join(outDir, 'converge.json'), `${JSON.stringify(result, null, 2)}\n`)
  writeFileSafely(join(outDir, 'converge-report.md'), md)
  console.log('已输出：')
  console.log(`  ${join(outDir, 'converge.json')}`)
  console.log(`  ${join(outDir, 'converge-report.md')}`)
  return result
}

const isDirectRun = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (isDirectRun) {
  runConvergeCli().catch((err) => {
    console.error(err?.message ?? err)
    process.exitCode = 1
  })
}
