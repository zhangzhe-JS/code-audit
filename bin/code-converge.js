#!/usr/bin/env node
/**
 * code-converge CLI（确定性架构熵值扫描器、增量门禁与 P2 受控收敛工作流）
 *
 * 与 code-audit 独立入口，保持“删除安全审计”与“活代码架构收敛”心智分离。
 * 支持五种用法：
 *   1. 工作区模式（默认）：读取 profiles/workspace.js 批量体检并生成顶层 SUMMARY.md + changes.md
 *   2. 单仓模式（传 --repo）：扫描单个本地仓库，保持原有单仓用法 100% 兼容
 *   3. 增量门禁（check 子命令）：对比 base..head（支持 WORKTREE），只报本次改动净新增问题（默认 Soft Gate）
 *   4. P2 收敛规划（plan 子命令）：按低风险高收益输出可执行存量收敛任务包（解环/去空壳/下沉/合克隆/合碎片）
 *   5. P2 收敛验收（verify 子命令）：校验目标旧债消除 + 无新债引入 + 可选构建/测试基线核验
 *
 * 配置优先级：默认配置 → profile.converge → CLI 参数。
 */
import { parseArgs } from 'node:util'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_CONFIG, loadProfile } from '../src/core/config.js'
import { assertEmptyDir, assertOutsideRepo, writeFileSafely } from '../src/core/output.js'
import { resolveWorkspaceProject } from '../src/commands/run.js'
import { scanConverge, WORKTREE_REV } from '../src/converge/index.js'
import { formatConvergeMarkdown } from '../src/converge/report.js'
import { DEFAULT_WORKSPACE_CONFIG, runWorkspaceConverge } from '../src/converge/workspace.js'
import { checkConverge, formatConvergeCheckMarkdown, shouldFailConvergeCheck } from '../src/converge/check.js'
import { buildConvergePlan, formatConvergePlanMarkdown, VALID_PLAN_KINDS } from '../src/converge/plan.js'
import { verifyConverge, formatConvergeVerifyMarkdown } from '../src/converge/verify.js'
import { buildReviewPack, formatAiVerifyMarkdown, formatReviewPackMarkdown, runAiVerify } from '../src/converge/ai-verify.js'

function printHelp() {
  console.log(`用法：
  工作区模式（默认，免记长路径）：
    code-converge [--config ${DEFAULT_WORKSPACE_CONFIG}] [--project name1,name2] [--out <dir>] [--prev <dir>] [--no-sync] [通用选项]

  单仓模式（扫描单个本地仓库）：
    code-converge --repo <仓库路径> [--profile <path>] [--project <name>] [--audit-dir <dir>] [--out <dir>] [通用选项]

  子命令：
    code-converge check       --project <项目名> | --repo <路径> --base <rev> [--head <rev|WORKTREE>] [--fail-on risk|warn]
    code-converge plan        --project <项目名> | --repo <路径> | --in <converge.json> [--kind ...] [--risk low|medium|high] [--top 15]
    code-converge verify      --project <项目名> | --repo <路径> [--base HEAD] [--head WORKTREE] [--build] [--test]
    code-converge review-pack --project <项目名> | --repo <路径> [--max-items 8] [--with-diff]  (导出脱敏窄切片包，供反重力/Codex Skill 核验)
    code-converge ai-verify   --project <项目名> | --repo <路径> [--model deepseek-chat]        (用 DEEPSEEK_API_KEY 自动对疑似项做二次核验)

工作区选项：
  --config <path>          工作区配置文件，默认 ${DEFAULT_WORKSPACE_CONFIG}（与 --repo 互斥）
  --project <name[,...]>   工作区模式下筛选项目名（支持逗号多选）；单仓模式下为自定义项目名
  --prev <dir>             工作区模式下显式指定对比的上次报告目录（默认自动寻找最近一次 report-* 生成 changes.md）
  --no-sync                工作区模式下跳过远端 repo 的 git fetch

单仓选项：
  --repo <path>            目标仓库本地路径（只读访问，与 --config 互斥）
  --profile <path>         项目配置文件（仅单仓模式使用；支持 profile.converge）

通用选项：
  --audit-dir <dir>        复用已有 code-audit 产物目录（工作区模式默认自动使用 ws.cacheDir）
  --out <dir>              输出目录（须在目标仓库外；单仓不传打到终端，工作区默认输出至 reports/converge/report-YYYY-MM-DD/）
  --rev <rev>              分析的提交（单仓默认 HEAD，支持 WORKTREE；工作区默认使用各项目配置分支/提交）
  --days <n>               Git 共变统计天数，默认 180（0 表示不限时间）
  --max-files <n|auto>     单次提交源码数截断上限，默认 auto（按仓库 P95 自适应）
  --min-cochanges <n>      高置信共变最少共同修改次数（同时不高于宽采集底线）
  --min-confidence <n>     高置信共变最小置信度（0~1）
  --show-all               在 Markdown 报告中展开弱信号共变对（默认仅存 JSON）
  -h, --help               显示帮助`)
}

function printCheckHelp() {
  console.log(`用法：
  code-converge check --repo <仓库路径> [--profile <path>] [--base <rev>] [--head <rev|WORKTREE>] [选项]
  code-converge check --project <项目名> [--config ${DEFAULT_WORKSPACE_CONFIG}] [--base <rev>] [--head <rev|WORKTREE>] [选项]

对比 base 与 head，仅报告本次改动净新增的架构问题（历史旧债不刷屏）：
  - risk：新增同步循环依赖、新增语法解析报错（可通过 --cross-feature-risk 将新增跨模块引用也升为 risk）
  - warn：新增跨业务域私有引用、新增 100% 精确克隆函数、新增过度拆分父文件
  - info：新增纯透传空壳层、已有碎片父文件继续恶化

选项：
  --repo <path>            目标仓库本地路径（与 --config 互斥）
  --profile <path>         项目配置文件（单仓模式可选）
  --project <name>         工作区模式下按项目名查找本地仓库与 profile（单仓模式下为自定义项目名）
  --config <path>          工作区配置文件，默认 ${DEFAULT_WORKSPACE_CONFIG}
  --base <rev>             对比基线提交（如 origin/master）；当 --head 为 WORKTREE 时默认 HEAD
  --head <rev|WORKTREE>    当前提交，默认 HEAD；传 WORKTREE 直接检查未提交的工作区改动
  --audit-dir <dir>        可选：复用 code-audit 产物目录（工作区模式默认 ws.cacheDir）
  --out <file>             将完整 JSON 结果写入该文件（须在目标仓库外）
  --markdown <file>        将 Markdown 写入该文件（须在目标仓库外；不传则直接输出到终端）
  --fail-on <risk|warn>    CI 硬门禁阈值（默认不设，即 Soft Gate 仅提醒不阻断）
  --cross-feature-risk     将新增跨业务域私有引用提升为 risk 等级
  -h, --help               显示帮助`)
}

function printPlanHelp() {
  console.log(`用法：
  code-converge plan --project <项目名> [--config ${DEFAULT_WORKSPACE_CONFIG}] [选项]
  code-converge plan --repo <仓库路径> [--profile <path>] [选项]
  code-converge plan --in <converge.json> [选项]

从扫描结果生成按「低风险高收益」排序的 P2 存量受控收敛任务包（只出方案，不改业务代码）。

选项：
  --project <name>         工作区项目名（免记路径，自动读取对应本地仓与 profile）
  --config <path>          工作区配置文件，默认 ${DEFAULT_WORKSPACE_CONFIG}
  --repo <path>            目标仓库本地路径（与 --config / --in 互斥）
  --profile <path>         项目配置文件（仅 --repo 模式使用）
  --in <file>              直接复用已生成的 converge.json（无需重扫）
  --rev <rev>              扫描提交，默认 HEAD（支持 WORKTREE）
  --kind <list>            筛选任务类型，逗号分隔：${VALID_PLAN_KINDS.join(',')}
  --risk <level>           最高风险等级：low | medium | high（默认 high；试点推荐 low）
  --top <n>                最多输出几条任务，默认 15
  --out <file>             写入结构化 JSON 任务包（须在目标仓库外）
  --markdown <file>        写入 Markdown 任务清单（不传则打印到终端）
  -h, --help               显示帮助`)
}

function printVerifyHelp() {
  console.log(`用法：
  code-converge verify --project <项目名> [--config ${DEFAULT_WORKSPACE_CONFIG}] [选项]
  code-converge verify --repo <仓库路径> [--profile <path>] [选项]

P2 存量收敛验收闭环：校验目标旧债消除、无新增架构风险，并可选执行 profile.verify.build / test。

选项：
  --project <name>         工作区项目名
  --config <path>          工作区配置文件，默认 ${DEFAULT_WORKSPACE_CONFIG}
  --repo <path>            目标仓库本地路径（与 --config 互斥）
  --profile <path>         项目配置文件（仅 --repo 模式使用）
  --base <rev>             对比基线提交，默认 HEAD
  --head <rev|WORKTREE>    当前状态，默认 WORKTREE（含未提交改动）
  --build                  同时执行 profile.verify.build 核验构建
  --test                   同时执行 profile.verify.test 核验测试
  --strict-warn            严格模式：存在新增 warn 也判验收不通过（默认仅阻断 risk 与命令失败）
  --cross-feature-risk     将新增跨业务域私有引用视为 risk
  --out <file>             写入完整验收 JSON（须在目标仓库外）
  --markdown <file>        写入验收 Markdown（不传则打印到终端）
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

async function resolveTargetTarget(values) {
  if (values.repo && values.config) {
    throw new Error('不能同时指定 --repo 和 --config：单仓模式请仅传 --repo，工作区模式请传 --project / --config')
  }
  let auditDir = values['audit-dir'] ? resolve(values['audit-dir']) : null
  if (values.repo) {
    return {
      root: resolve(values.repo),
      projectName: values.project,
      config: values.profile ? await loadProfile(values.profile) : DEFAULT_CONFIG,
      auditDir
    }
  }
  if (values.profile) {
    throw new Error('工作区模式下不能指定 --profile（已使用工作区配置中对应项目的 profile）；若要单仓运行请传 --repo')
  }
  const wsProject = await resolveWorkspaceProject({
    configPath: values.config ?? DEFAULT_WORKSPACE_CONFIG,
    projectName: values.project
  })
  return {
    root: wsProject.root,
    projectName: wsProject.name,
    config: await loadProfile(wsProject.profile),
    auditDir: auditDir ?? wsProject.cacheDir
  }
}

async function runCheckSubcommand(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      repo: { type: 'string' },
      profile: { type: 'string' },
      project: { type: 'string' },
      config: { type: 'string' },
      base: { type: 'string' },
      head: { type: 'string' },
      'audit-dir': { type: 'string' },
      out: { type: 'string' },
      markdown: { type: 'string' },
      'fail-on': { type: 'string' },
      'cross-feature-risk': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h' }
    },
    allowPositionals: false
  })

  if (values.help) {
    printCheckHelp()
    return null
  }
  if (values['fail-on'] && values['fail-on'] !== 'risk' && values['fail-on'] !== 'warn') {
    throw new Error(`--fail-on 只支持 risk 或 warn：${values['fail-on']}`)
  }

  const { root, projectName, config, auditDir } = await resolveTargetTarget(values)
  const head = values.head || 'HEAD'
  const isWt = head.trim().toUpperCase() === WORKTREE_REV
  const base = values.base || (isWt ? 'HEAD' : null)
  if (!base) {
    throw new Error('缺少 --base <基线分支或提交>（如 --base origin/master；检查本地未提交改动可用 --head WORKTREE）')
  }

  const result = checkConverge({
    root,
    project: projectName,
    config,
    base,
    head,
    auditDir,
    options: { crossFeatureLevel: values['cross-feature-risk'] ? 'risk' : 'warn' }
  })
  const md = formatConvergeCheckMarkdown(result)

  if (values.out) {
    const outFile = resolve(values.out)
    assertOutsideRepo(outFile, root)
    writeFileSafely(outFile, `${JSON.stringify(result, null, 2)}\n`)
  }
  if (values.markdown) {
    const mdFile = resolve(values.markdown)
    assertOutsideRepo(mdFile, root)
    writeFileSafely(mdFile, md)
  } else {
    process.stdout.write(md)
  }

  if (shouldFailConvergeCheck(result, values['fail-on'])) {
    process.exitCode = 1
  }
  return result
}

async function runPlanSubcommand(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      repo: { type: 'string' },
      profile: { type: 'string' },
      project: { type: 'string' },
      config: { type: 'string' },
      in: { type: 'string' },
      rev: { type: 'string' },
      'audit-dir': { type: 'string' },
      kind: { type: 'string' },
      risk: { type: 'string' },
      top: { type: 'string' },
      out: { type: 'string' },
      markdown: { type: 'string' },
      help: { type: 'boolean', short: 'h' }
    },
    allowPositionals: false
  })

  if (values.help) {
    printPlanHelp()
    return null
  }
  if (values.in && (values.repo || values.config)) {
    throw new Error('不能同时指定 --in 和 --repo / --config')
  }

  const top = numOpt(values.top, 'top', { min: 1, int: true }) ?? 15
  const maxRisk = values.risk ?? 'high'
  let scanResult
  let targetRoot = null

  if (values.in) {
    scanResult = JSON.parse(readFileSync(resolve(values.in), 'utf8'))
  } else {
    const target = await resolveTargetTarget(values)
    targetRoot = target.root
    scanResult = scanConverge({
      root: target.root,
      project: target.projectName,
      config: target.config,
      rev: values.rev || 'HEAD',
      auditDir: target.auditDir,
      skipCochange: true
    })
  }

  const plan = buildConvergePlan(scanResult, { kinds: values.kind, maxRisk, top })
  const md = formatConvergePlanMarkdown(plan)

  if (values.out) {
    const outFile = resolve(values.out)
    if (targetRoot) assertOutsideRepo(outFile, targetRoot)
    writeFileSafely(outFile, `${JSON.stringify(plan, null, 2)}\n`)
  }
  if (values.markdown) {
    const mdFile = resolve(values.markdown)
    if (targetRoot) assertOutsideRepo(mdFile, targetRoot)
    writeFileSafely(mdFile, md)
  } else {
    process.stdout.write(md)
  }

  return plan
}

async function runVerifySubcommand(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      repo: { type: 'string' },
      profile: { type: 'string' },
      project: { type: 'string' },
      config: { type: 'string' },
      base: { type: 'string' },
      head: { type: 'string' },
      'audit-dir': { type: 'string' },
      build: { type: 'boolean', default: false },
      test: { type: 'boolean', default: false },
      'strict-warn': { type: 'boolean', default: false },
      'cross-feature-risk': { type: 'boolean', default: false },
      out: { type: 'string' },
      markdown: { type: 'string' },
      help: { type: 'boolean', short: 'h' }
    },
    allowPositionals: false
  })

  if (values.help) {
    printVerifyHelp()
    return null
  }

  const { root, projectName, config, auditDir } = await resolveTargetTarget(values)
  const result = await verifyConverge({
    root,
    project: projectName,
    config,
    base: values.base || 'HEAD',
    head: values.head || WORKTREE_REV,
    auditDir,
    runBuild: Boolean(values.build),
    runTest: Boolean(values.test),
    strictWarn: Boolean(values['strict-warn']),
    crossFeatureRisk: Boolean(values['cross-feature-risk'])
  })
  const md = formatConvergeVerifyMarkdown(result)

  if (values.out) {
    const outFile = resolve(values.out)
    assertOutsideRepo(outFile, root)
    writeFileSafely(outFile, `${JSON.stringify(result, null, 2)}\n`)
  }
  if (values.markdown) {
    const mdFile = resolve(values.markdown)
    assertOutsideRepo(mdFile, root)
    writeFileSafely(mdFile, md)
  } else {
    process.stdout.write(md)
  }

  if (!result.passed) {
    process.exitCode = 1
  }
  return result
}

function printReviewPackHelp() {
  console.log(`用法：
  code-converge review-pack --project <项目名> [--config ${DEFAULT_WORKSPACE_CONFIG}] [选项]
  code-converge review-pack --repo <仓库路径> [--profile <path>] [选项]

抽取主引擎需要语义辅助的 3 类脱敏窄切片包（盲区 / 疑似双胞胎函数 / 跨模块热点状态 / 可选重构 git diff），
供本地 Antigravity（反重力）、Codex 等 Agent 按 Skill 规程做二次核验（零 API Key，代码不出本机）。

选项：
  --project <name>         工作区项目名
  --config <path>          工作区配置文件，默认 ${DEFAULT_WORKSPACE_CONFIG}
  --repo <path>            目标仓库本地路径（与 --config 互斥）
  --profile <path>         项目配置文件（仅 --repo 模式使用）
  --rev <rev|WORKTREE>     扫描版本，默认 HEAD（查未提交改动传 WORKTREE）
  --max-items <n>          最多抽取几条待核验切片，默认 8（传 0 配合 --with-diff 仅导出 Diff 挑刺包）
  --with-diff              附带相对 --base 的脱敏 git diff 切片（用于无单测重构等价性挑刺）
  --base <rev>             --with-diff 的对比基线，默认 HEAD
  --out <file>             写入 JSON 切片包（须在目标仓库外）
  --markdown <file>        写入 Markdown 切片包（不传则打印到终端）
  -h, --help               显示帮助`)
}

function printAiVerifyHelp() {
  console.log(`用法：
  DEEPSEEK_API_KEY=sk-... code-converge ai-verify --project <项目名> [选项]
  DEEPSEEK_API_KEY=sk-... code-converge ai-verify --repo <仓库路径> [--profile <path>] [选项]

使用 DeepSeek（或任意 OpenAI Chat Completions 兼容接口）对 review-pack 窄切片做无人值守二次语义核验，
单独输出辅助附表（绝不修改 converge.json 确定性结果）。

环境变量：
  DEEPSEEK_API_KEY / CONVERGE_AI_API_KEY   API 密钥（必填）
  CONVERGE_AI_BASE_URL                     接口根地址，默认 https://api.deepseek.com/v1
  CONVERGE_AI_MODEL                        模型名称，默认 deepseek-chat

选项：
  --project <name>         工作区项目名
  --config <path>          工作区配置文件，默认 ${DEFAULT_WORKSPACE_CONFIG}
  --repo <path>            目标仓库本地路径（与 --config 互斥）
  --profile <path>         项目配置文件（仅 --repo 模式使用）
  --rev <rev|WORKTREE>     扫描版本，默认 HEAD
  --max-items <n>          最多核验几条候选，默认 8
  --with-diff              同时核验相对 --base 的重构 git diff 等价性
  --base <rev>             --with-diff 的对比基线，默认 HEAD
  --base-url <url>         覆盖 AI 接口地址
  --model <name>           覆盖模型名称（如 deepseek-chat / deepseek-reasoner）
  --out <file>             写入核验 JSON（须在目标仓库外）
  --markdown <file>        写入核验 Markdown（不传则打印到终端）
  -h, --help               显示帮助`)
}

async function runReviewPackSubcommand(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      repo: { type: 'string' },
      profile: { type: 'string' },
      project: { type: 'string' },
      config: { type: 'string' },
      rev: { type: 'string' },
      'audit-dir': { type: 'string' },
      'max-items': { type: 'string' },
      'with-diff': { type: 'boolean', default: false },
      base: { type: 'string' },
      out: { type: 'string' },
      markdown: { type: 'string' },
      help: { type: 'boolean', short: 'h' }
    },
    allowPositionals: false
  })
  if (values.help) {
    printReviewPackHelp()
    return null
  }
  const maxItems = numOpt(values['max-items'], 'max-items', { min: 0, max: 30, int: true }) ?? 8
  const { root, projectName, config, auditDir } = await resolveTargetTarget(values)
  const rev = values.rev || (values['with-diff'] ? WORKTREE_REV : 'HEAD')
  const pack = buildReviewPack({
    root,
    project: projectName,
    config,
    rev,
    auditDir,
    maxItems,
    includeDiff: Boolean(values['with-diff']),
    base: values.base || 'HEAD'
  })
  const md = formatReviewPackMarkdown(pack)
  if (values.out) {
    const outFile = resolve(values.out)
    assertOutsideRepo(outFile, root)
    writeFileSafely(outFile, `${JSON.stringify(pack, null, 2)}\n`)
  }
  if (values.markdown) {
    const mdFile = resolve(values.markdown)
    assertOutsideRepo(mdFile, root)
    writeFileSafely(mdFile, md)
  } else {
    process.stdout.write(md)
  }
  return pack
}

async function runAiVerifySubcommand(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      repo: { type: 'string' },
      profile: { type: 'string' },
      project: { type: 'string' },
      config: { type: 'string' },
      rev: { type: 'string' },
      'audit-dir': { type: 'string' },
      'max-items': { type: 'string' },
      'with-diff': { type: 'boolean', default: false },
      base: { type: 'string' },
      'base-url': { type: 'string' },
      model: { type: 'string' },
      out: { type: 'string' },
      markdown: { type: 'string' },
      help: { type: 'boolean', short: 'h' }
    },
    allowPositionals: false
  })
  if (values.help) {
    printAiVerifyHelp()
    return null
  }
  const maxItems = numOpt(values['max-items'], 'max-items', { min: 0, max: 30, int: true }) ?? 8
  const { root, projectName, config, auditDir } = await resolveTargetTarget(values)
  const rev = values.rev || (values['with-diff'] ? WORKTREE_REV : 'HEAD')
  const pack = buildReviewPack({
    root,
    project: projectName,
    config,
    rev,
    auditDir,
    maxItems,
    includeDiff: Boolean(values['with-diff']),
    base: values.base || 'HEAD'
  })
  const aiResult = await runAiVerify(pack, {
    baseUrl: values['base-url'],
    model: values.model
  })
  const md = formatAiVerifyMarkdown(aiResult)
  if (values.out) {
    const outFile = resolve(values.out)
    assertOutsideRepo(outFile, root)
    writeFileSafely(outFile, `${JSON.stringify(aiResult, null, 2)}\n`)
  }
  if (values.markdown) {
    const mdFile = resolve(values.markdown)
    assertOutsideRepo(mdFile, root)
    writeFileSafely(mdFile, md)
  } else {
    process.stdout.write(md)
  }
  return aiResult
}

export async function runConvergeCli(argv = process.argv.slice(2)) {
  if (argv[0] === 'check') return runCheckSubcommand(argv.slice(1))
  if (argv[0] === 'plan') return runPlanSubcommand(argv.slice(1))
  if (argv[0] === 'verify') return runVerifySubcommand(argv.slice(1))
  if (argv[0] === 'review-pack') return runReviewPackSubcommand(argv.slice(1))
  if (argv[0] === 'ai-verify') return runAiVerifySubcommand(argv.slice(1))

  const { values } = parseArgs({
    args: argv,
    options: {
      repo: { type: 'string' },
      config: { type: 'string' },
      profile: { type: 'string' },
      'audit-dir': { type: 'string' },
      out: { type: 'string' },
      prev: { type: 'string' },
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
      prevDir: values.prev,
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
