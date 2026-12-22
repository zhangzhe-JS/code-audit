/**
 * restore 子命令：把 _deprecated（隔离区）里的文件放回原位置
 *
 *   code-audit restore --project <项目名> --file <隔离文件路径>           只打印计划，不改任何东西
 *   code-audit restore --project <项目名> --file <隔离文件路径> --apply   在工作区里恢复，不建分支、不提交
 */
import { parseArgs } from 'node:util'
import { resolve } from 'node:path'
import { DEFAULT_CONFIG, loadProfile } from '../core/config.js'
import { git } from '../history/git.js'
import { buildRestorePlan, applyRestorePlan } from '../quarantine/restore.js'
import { resolveWorkspaceProject } from './run.js'

const USAGE = `用法：
  code-audit restore --project <项目名> --file <隔离文件路径> [--apply]         从 workspace.js 读取配置（推荐）
  code-audit restore --root <仓库> [--profile <配置>] --file <路径> [--apply]   手动指定路径

把已隔离（_deprecated）的文件安全放回原位置：
  - 自动读取文件头注释里的「原路径：...」，没有则按目录结构反推（也可用 --to 手动指定）
  - 使用 git mv 移回原路径（保留 git 历史），自动去掉隔离头注释、修正相对 import 路径
  - 自动在隔离目录 README.md 的「## 已恢复」中登记
  - 默认只打印计划，加 --apply 才改动工作区；不建分支、不提交

选项：
  --project      从工作区配置（默认 profiles/workspace.js）按项目名读取 root 与 profile
  --config       工作区配置文件，默认 profiles/workspace.js（配合 --project 使用）
  --root         仓库目录，默认当前目录
  --profile      项目配置文件（可选，不传时按默认 _deprecated 约定）
  --file         要恢复的文件路径（相对仓库根目录；可重复传多个或用逗号分隔）
  --to           手动指定恢复目标路径（仅恢复单个文件时可用）
  --apply        真的执行：在工作区里移回文件、去头注释、改路径、更新 README。不建分支、不提交
  --restored-at  README 里写的恢复日期，默认今天（YYYY-MM-DD）
  -h, --help     显示帮助`

export async function run(argv) {
  let values
  try {
    ;({ values } = parseArgs({
      args: argv,
      options: {
        project: { type: 'string' },
        config: { type: 'string' },
        root: { type: 'string' },
        profile: { type: 'string' },
        file: { type: 'string', multiple: true },
        to: { type: 'string' },
        apply: { type: 'boolean' },
        'restored-at': { type: 'string' },
        help: { type: 'boolean', short: 'h' }
      }
    }))
  } catch (e) {
    return fail(`${e.message}\n\n${USAGE}`)
  }
  if (values.help) {
    console.log(USAGE)
    return
  }

  let rootArg = values.root
  let profileArg = values.profile
  if (values.project) {
    try {
      const wp = await resolveWorkspaceProject({ configPath: values.config, projectName: values.project })
      rootArg = values.root ?? wp.root
      profileArg = values.profile ?? wp.profile
    } catch (e) {
      return fail(e.message)
    }
  }

  const targets = (values.file ?? []).flatMap((f) => f.split(',').map((s) => s.trim()).filter(Boolean))
  if (targets.length === 0) return fail(`缺少 --file（要恢复的隔离文件路径）\n\n${USAGE}`)

  const root = resolve(rootArg ?? '.')
  const log = (msg) => console.error(msg)
  try {
    const config = profileArg ? await loadProfile(profileArg) : DEFAULT_CONFIG
    const restoredAt = values['restored-at'] ?? today()
    if (!isDate(restoredAt)) throw new Error(`--restored-at 必须是实际存在的 YYYY-MM-DD 日期：${restoredAt}`)

    const files = git(root, ['ls-tree', '-r', '-z', '--name-only', 'HEAD'], { raw: true }).split('\0').filter(Boolean)
    const readFile = (p) => git(root, ['show', `HEAD:${p}`], { raw: true })
    const plan = buildRestorePlan({
      targets,
      files,
      readFile,
      config,
      toOverride: values.to
    })
    printPlan(plan, log)

    if (!values.apply) {
      log('\n以上只是计划，没有改任何东西。确认后加 --apply 执行（只改工作区，不建分支、不提交）')
      return
    }

    const dirty = git(root, ['status', '--porcelain', '--untracked-files=no'])
    if (dirty) throw new Error(`目标项目的工作区有没提交的改动，先提交或处理掉再恢复：\n${dirty}`)

    const r = applyRestorePlan({ root, plan, config, restoredAt, log })
    printResult(r, root, log)
  } catch (e) {
    fail(e.message)
  }
}

function printPlan(plan, log) {
  log(`要恢复 ${plan.moves.length} 个文件：`)
  for (const m of plan.moves) {
    const fromLabel = m.source === 'header' ? '按头注释原路径' : m.source === 'manual' ? '按 --to 指定' : '按目录反推'
    log(`  - ${m.from} → ${m.to}（${fromLabel}）`)
    if (m.headerStripped) log('      移除顶部隔离头注释')
    for (const c of m.changes) log(`      第 ${c.line} 行：${c.before} → ${c.after}`)
    for (const u of m.unresolved) log(`      第 ${u.line} 行：${u.spec} 找不到指向的文件，不改`)
  }
  if (plan.readmes.length > 0) {
    log(`更新隔离目录 README ${plan.readmes.length} 份（在「## 已恢复」中登记）：`)
    for (const r of plan.readmes) log(`  - ${r.path}`)
  }
}

function printResult(r, root, log) {
  log('\n恢复完成（只改了工作区，没有建分支、没有提交）：')
  log(`移回 ${r.moved.length} 个文件（git mv，已暂存）：`)
  for (const m of r.moved) log(`  - ${m.from} → ${m.to}`)
  if (r.headersStripped.length > 0) log(`移除隔离头注释 ${r.headersStripped.length} 个文件（未暂存）`)
  if (r.rewrites.length > 0) {
    log(`修正 ${r.rewrites.length} 处相对路径（未暂存）：`)
    for (const c of r.rewrites) log(`  - ${c.file} 第 ${c.line} 行：${c.before} → ${c.after}`)
  }
  if (r.readmes.length > 0) {
    log(`更新 README ${r.readmes.length} 份（未暂存）：`)
    for (const p of r.readmes) log(`  - ${p}`)
  }
  log(`\n查看改动：git -C ${root} status；git -C ${root} diff`)
  log(`想撤回：git -C ${root} reset --hard HEAD`)
}

function today() {
  const d = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function isDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const [year, month, day] = value.split('-').map(Number)
  const date = new Date(Date.UTC(year, month - 1, day))
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
}

function fail(message) {
  console.error(message)
  process.exitCode = 1
}
