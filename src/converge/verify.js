/**
 * P2：存量收敛验收闭环（code-converge verify）
 *
 * 将“架构债是否真的消除（无新债引入）”与“可选构建/测试基线验证（复用 src/verify/run-command.js）”
 * 合并为一份结构化 P2 验收单：
 * 1. 必跑：checkConverge（默认对比 HEAD → WORKTREE），统计本次消除的存量架构债与净新增风险
 * 2. 可选（--build / --test）：按 profile.verify.build / test 在目标仓执行构建与测试命令（不改 git 历史）
 * 3. 明确纪律：未配单测时显式标记 skipped 并提醒人工核对活代码逻辑等价，绝不伪装“测试通过”
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runCommand } from '../verify/run-command.js'
import { createWorkspace } from '../verify/workspace.js'
import { compare, failures, passedCount } from '../verify/signals.js'
import { checkConverge } from './check.js'
import { WORKTREE_REV } from './index.js'

const BASELINE_CACHE_DIR = join(tmpdir(), 'code-converge-verify-cache')

function formatMs(ms) {
  if (ms < 1000) return `${ms}ms`
  return `${(ms / 1000).toFixed(2)}s`
}

function workDirsOf(dir) {
  const out = [dir]
  try {
    const real = realpathSync(dir)
    if (real !== dir) out.push(real)
  } catch {
    // 忽略
  }
  return out
}

function baselineCachePath(root, commit, command) {
  const hash = createHash('sha256').update(`${root}\0${commit}\0${command}`).digest('hex').slice(0, 16)
  return join(BASELINE_CACHE_DIR, `${hash}.json`)
}

function readCachedBaseline(root, commit, command) {
  const file = baselineCachePath(root, commit, command)
  if (!existsSync(file)) return null
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'))
    if (data && data.commit === commit && data.command === command && data.result) return data
  } catch {
    // 缓存损坏时忽略重跑
  }
  return null
}

function writeCachedBaseline(root, commit, command, result, workDirs) {
  try {
    mkdirSync(BASELINE_CACHE_DIR, { recursive: true })
    writeFileSync(baselineCachePath(root, commit, command), JSON.stringify({
      commit,
      command,
      cachedAt: new Date().toISOString(),
      workDirs,
      result
    }))
  } catch {
    // 写缓存失败不影响主流程
  }
}

async function runTestBaseline({ root, baseCommit, testCmd, timeoutSeconds, commandRunner, workspaceFactory, useCache }) {
  if (useCache && baseCommit) {
    const cached = readCachedBaseline(root, baseCommit, testCmd)
    if (cached) return { result: cached.result, workDirs: cached.workDirs, fromCache: true }
  }
  const ws = workspaceFactory({ root, rev: baseCommit })
  try {
    const result = await commandRunner(testCmd, { cwd: ws.dir, timeoutSeconds })
    const workDirs = workDirsOf(ws.dir)
    if (useCache && baseCommit) writeCachedBaseline(root, baseCommit, testCmd, result, workDirs)
    return { result, workDirs, fromCache: false }
  } finally {
    ws.cleanup()
  }
}

/**
 * 执行 P2 存量收敛验收
 * @param {object} opts
 * @param {string} opts.root
 * @param {string} [opts.project]
 * @param {object} [opts.config]
 * @param {string} [opts.base]
 * @param {string} [opts.head]
 * @param {string|null} [opts.auditDir]
 * @param {boolean} [opts.runBuild]
 * @param {boolean} [opts.runTest]
 * @param {boolean} [opts.strictWarn]
 * @param {boolean} [opts.crossFeatureRisk]
 * @param {Function} [opts.commandRunner] 测试时可注入替换 runCommand
 */
export async function verifyConverge({
  root,
  project,
  config = {},
  base = 'HEAD',
  head = WORKTREE_REV,
  auditDir = null,
  runBuild = false,
  runTest = false,
  strictWarn = false,
  crossFeatureRisk = false,
  useBaselineCache = true,
  commandRunner = runCommand,
  workspaceFactory = createWorkspace
}) {
  const startedAt = Date.now()
  const check = checkConverge({
    root,
    project,
    config,
    base,
    head,
    auditDir,
    options: { crossFeatureLevel: crossFeatureRisk ? 'risk' : 'warn' }
  })

  const timeoutSeconds = config?.verify?.timeoutSeconds ?? 1800
  const commands = []
  const skipped = []

  if (runBuild) {
    const rawBuild = config?.verify?.build
    const buildCmds = Array.isArray(rawBuild) ? rawBuild : rawBuild ? [rawBuild] : []
    if (buildCmds.length === 0) {
      skipped.push({ step: 'build', reason: 'profile.verify.build 未配置，已跳过构建验证' })
    } else {
      for (const cmd of buildCmds) {
        const res = await commandRunner(cmd, { cwd: root, timeoutSeconds })
        commands.push({
          step: 'build',
          command: cmd,
          ok: res.ok,
          exitCode: res.exitCode,
          timedOut: res.timedOut,
          durationMs: res.durationMs,
          tail: res.ok ? '' : String(res.signals || res.output || '').slice(-1500)
        })
      }
    }
  }

  if (runTest) {
    const testCmd = config?.verify?.test
    if (!testCmd) {
      skipped.push({ step: 'test', reason: 'profile.verify.test 未配置（无单测基线），请务必人工核对活代码合并的边界等价性' })
    } else {
      const res = await commandRunner(testCmd, { cwd: root, timeoutSeconds })
      if (res.ok) {
        const curPassed = passedCount(res.signals || res.output || '', workDirsOf(root))
        commands.push({
          step: 'test',
          command: testCmd,
          ok: true,
          exitCode: res.exitCode,
          timedOut: res.timedOut,
          durationMs: res.durationMs,
          baselineCompared: false,
          passedTests: curPassed?.n ?? null,
          tail: ''
        })
      } else {
        // 测试退出码非 0 时，不直接一刀切判死：在隔离临时目录跑 base 提交基线做增量对比（兼容历史红测，仅拦新增失败或通过数减少）
        let baselineInfo = null
        let comparison = null
        try {
          baselineInfo = await runTestBaseline({
            root,
            baseCommit: check.base.rev,
            testCmd,
            timeoutSeconds,
            commandRunner,
            workspaceFactory,
            useCache: useBaselineCache
          })
          comparison = compare(
            { test: baselineInfo.result },
            { test: res },
            { baseline: baselineInfo.workDirs, current: workDirsOf(root) }
          )
        } catch (e) {
          comparison = { passed: false, problems: [`无法建立 base 测试基线：${e.message}`], test: { newFailures: [] } }
        }

        const baseFailCount = baselineInfo ? failures(baselineInfo.result.signals || baselineInfo.result.output || '', baselineInfo.workDirs).length : null
        const basePass = baselineInfo ? passedCount(baselineInfo.result.signals || baselineInfo.result.output || '', baselineInfo.workDirs) : null
        const curPass = passedCount(res.signals || res.output || '', workDirsOf(root), basePass?.by ?? null)
        const ok = Boolean(comparison?.passed)

        commands.push({
          step: 'test',
          command: testCmd,
          ok,
          exitCode: res.exitCode,
          timedOut: res.timedOut,
          durationMs: res.durationMs + (baselineInfo?.fromCache ? 0 : (baselineInfo?.result?.durationMs ?? 0)),
          baselineCompared: true,
          baselineFromCache: Boolean(baselineInfo?.fromCache),
          baselineFailedCount: baseFailCount,
          baselinePassedCount: basePass?.n ?? null,
          currentPassedCount: curPass?.n ?? null,
          newFailures: comparison?.test?.newFailures ?? [],
          problems: comparison?.problems ?? [],
          tail: ok ? '' : String(res.signals || res.output || '').slice(-1500)
        })
      }
    }
  }

  const archPassed = check.summary.risk === 0 && (!strictWarn || check.summary.warn === 0)
  const commandsPassed = commands.every((c) => c.ok)
  const passed = archPassed && commandsPassed
  const totalElapsedMs = Date.now() - startedAt

  return {
    project: check.project,
    base: check.base,
    head: check.head,
    passed,
    archPassed,
    commandsPassed,
    strictWarn,
    totalElapsedMs,
    check,
    commands,
    skipped
  }
}

export function formatConvergeVerifyMarkdown(v) {
  const lines = []
  const headLabel = v.head.worktree ? `${v.head.shortCommit}（当前工作区）` : `\`${v.head.shortCommit}\``
  const badge = v.passed ? '✅ 验收通过' : '❌ 验收未通过'
  lines.push(`# P2 存量收敛验收单：${v.project}（${badge}）`)
  lines.push('')
  lines.push(`- **对比区间**：\`${v.base.shortCommit}\` → ${headLabel} ｜ **总耗时**：${formatMs(v.totalElapsedMs)}`)
  lines.push(`- **架构增量结果**：${v.archPassed ? '通过' : '未通过'}（新增 risk **${v.check.summary.risk}** / warn **${v.check.summary.warn}** / info **${v.check.summary.info}** ｜ 消除旧债 **${v.check.summary.resolvedCount}** 项）`)
  if (v.commands.length > 0) {
    lines.push(`- **构建 / 测试命令**：${v.commandsPassed ? '全部通过' : '存在失败'}（共 ${v.commands.length} 条）`)
  }
  lines.push('')

  if (v.check.resolved.length > 0) {
    lines.push(`## 🎉 已验证消除的存量架构债（${v.check.resolved.length}）`)
    lines.push('')
    for (const r of v.check.resolved) {
      lines.push(`- ${r.detail}`)
    }
    lines.push('')
  } else {
    lines.push('> 本次改动尚未消除已登记的存量架构债（resolved = 0），请确认目标改造是否完成。')
    lines.push('')
  }

  if (v.check.findings.length > 0) {
    lines.push(`## 新增架构告警（${v.check.findings.length}）`)
    lines.push('')
    for (const f of v.check.findings) {
      lines.push(`- **[${f.level}]** ${f.detail}`)
    }
    lines.push('')
  }

  if (v.commands.length > 0 || v.skipped.length > 0) {
    lines.push('## 构建与测试核验')
    lines.push('')
    for (const c of v.commands) {
      let extra = ''
      if (c.baselineCompared) {
        const cacheTag = c.baselineFromCache ? '，复用基线缓存' : ''
        const passPart = c.baselinePassedCount !== null && c.currentPassedCount !== null
          ? `，通过数 ${c.baselinePassedCount} → ${c.currentPassedCount}`
          : ''
        extra = c.ok
          ? `（基线对比通过：基线原有 ${c.baselineFailedCount ?? '?'} 项历史失败，本次 0 新增失败${passPart}${cacheTag}）`
          : `（基线对比失败：${(c.problems ?? []).join('；') || '存在回归'}${cacheTag}）`
      } else if (c.step === 'test' && c.passedTests !== null && c.passedTests !== undefined) {
        extra = `（通过 ${c.passedTests} 项）`
      }
      lines.push(`- ${c.ok ? '✅' : '❌'} \`[${c.step}] ${c.command}\`（退出码 ${c.exitCode ?? 'timeout'}，耗时 ${formatMs(c.durationMs)}）${extra}`)
      if (!c.ok && c.newFailures?.length > 0) {
        lines.push('  新增失败用例：')
        for (const nf of c.newFailures.slice(0, 10)) lines.push(`  - \`${nf}\``)
      }
      if (!c.ok && c.tail) {
        lines.push('```text')
        lines.push(c.tail.trim())
        lines.push('```')
      }
    }
    for (const s of v.skipped) {
      lines.push(`- ⏭️ \`[${s.step}]\` ${s.reason}`)
    }
    lines.push('')
  }

  if (!v.commands.some((c) => c.step === 'test' && c.ok)) {
    lines.push('> [!IMPORTANT]')
    lines.push('> 本次未执行自动化测试通过验证：`build` 与静态分析不能证明活代码合并后的业务逻辑等价，合并前请逐项复核边界条件（空值、异常、响应式副作用）。')
    lines.push('')
  }

  return lines.join('\n')
}
