/**
 * run 子命令：工作区一键编排入口。读一份工作区配置（默认 profiles/workspace.js），
 * 支持本地目录（root）或 Git 仓库链接（repo），按需同步仓库、复用缓存，
 * 执行文件（files）/ 导出（exports）/ 接口（api）维度扫描并生成报告：
 * - 同项目多维度自动复用一次 knip / scanFiles 扫描结果
 * - 多项目默认按 CPU 核数自动并发执行（worker_threads，可用 --concurrency 调整）
 * - 实时显示任务清单、子阶段进度、预计剩余时间（ETA）与耗时汇总表
 *
 * 用法：
 *   code-audit run [--config profiles/workspace.js] [--only api|files|exports|all]
 *                  [--project name1,name2] [--concurrency 4] [--out <目录>]
 *                  [--fresh] [--no-sync] [--no-history]
 */
import { existsSync, mkdirSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { basename, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { Worker } from 'node:worker_threads'
import { loadProfile, parseDeprecatedFlag, withScanDeprecated } from '../core/config.js'
import { assertEmptyDir, assertOutsideRepo, pathExists, readJson, writeDirSafely, writeFileSafely } from '../core/output.js'
import { ensureSafeName, inferRepoName, prepareProjectRepo } from '../core/repo.js'
import { createReporter, estimateRemainingMs, formatDuration, formatSummaryTable, loadTimings, saveTimings, timingKey } from '../core/progress.js'
import { diffSnapshots, formatDiffMarkdown, formatDiffTerminal, snapshotCache } from '../core/diff.js'
import { buildApiReport, toCsv, toMarkdown, VERDICTS } from '../api/report.js'
import { applyNginxLogs, collectLogFiles, matchNginxLogs } from '../api/nginx-log.js'
import { executeProjectTasks } from './run-worker.js'

const DEFAULT_CONFIG_PATH = 'profiles/workspace.js'
const VALID_TASKS = ['files', 'exports', 'api']
const TASK_LABELS = { files: '文件', exports: '导出', api: '接口' }
const WORKER_URL = new URL('./run-worker.js', import.meta.url)

const USAGE = `用法：code-audit run [选项]

按工作区配置（默认 profiles/workspace.js）批量执行多项目排查，零侵入业务仓库：
  - 支持本地目录（root，严格只读）或 Git 仓库链接（repo，自动 clone/fetch 到 .cache/repos）
  - 逐个项目检查提交号与规则版本：没变化直接复用缓存 JSON，有变化才重扫
  - 同项目多维度自动共享一次 knip 扫描；多项目默认自动并发执行
  - 实时显示任务总进度、子阶段状态、预计剩余时间（ETA）与耗时汇总表

选项：
  --config       工作区配置文件，默认 ${DEFAULT_CONFIG_PATH}（写法见 profiles/workspace.example.js）
  --only         指定维度：api | files | exports | all，可用逗号组合（如 api,exports）
                 不传时使用工作区配置的 tasks（默认 api）
  --project      只跑指定项目名（可用逗号分隔多个，匹配 workspace.js 中的 name）
  --concurrency  多项目并发数（正整数，默认 min(项目数, CPU 核数, 4)；传 1 表示串行）
  --out          指定输出目录（不传时自动写到 <outDir>/report-<日期>）
  --fresh        忽略缓存，强制重扫所有项目
  --no-sync            跳过 repo 项目的 git fetch，直接使用本地已缓存的仓库提交
  --no-history         不查 git 历史（大幅提速，对 files / exports / api 均生效）
  --skip-deprecated    跳过已隔离目录（默认 _deprecated）中的文件（覆盖工作区/profile 配置）
  --include-deprecated 扫描已隔离目录中的文件（覆盖工作区/profile 配置）
  -h, --help           显示帮助`

export function parseTasks(raw) {
  if (raw === undefined || raw === null) return null
  const list = Array.isArray(raw) ? raw : String(raw).split(',').map((s) => s.trim()).filter(Boolean)
  if (list.length === 0) throw new Error('--only 不能为空（可选：api、files、exports、all）')
  const out = []
  for (const item of list) {
    if (item === 'all') {
      for (const t of VALID_TASKS) if (!out.includes(t)) out.push(t)
    } else if (VALID_TASKS.includes(item)) {
      if (!out.includes(item)) out.push(item)
    } else {
      throw new Error(`不认识的维度：${item}（可选：${VALID_TASKS.join('、')}、all）`)
    }
  }
  return out
}

export function parseConcurrency(raw, projectCount) {
  if (raw === undefined || raw === null) {
    const cpu = typeof availableParallelism === 'function' ? availableParallelism() : 4
    return Math.max(1, Math.min(projectCount, cpu, 4))
  }
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`--concurrency 必须是正整数：${raw}`)
  }
  return Math.max(1, Math.min(n, Math.max(1, projectCount)))
}

export async function loadWorkspace(filePath) {
  const abs = resolve(filePath)
  if (!existsSync(abs)) {
    throw new Error(`找不到工作区配置：${abs}\n可复制 profiles/workspace.example.js 为 ${DEFAULT_CONFIG_PATH} 并按需修改`)
  }
  const mod = await import(`${pathToFileURL(abs).href}?t=${Date.now()}`)
  const ws = mod.default ?? mod
  if (!ws || typeof ws !== 'object' || !Array.isArray(ws.projects) || ws.projects.length === 0) {
    throw new Error(`工作区配置必须导出非空的 projects 数组：${abs}`)
  }

  const seenNames = new Set()
  const projects = ws.projects.map((p, i) => {
    if (!p || typeof p !== 'object') {
      throw new Error(`projects[${i}] 必须是对象`)
    }
    const hasRoot = typeof p.root === 'string' && p.root.trim() !== ''
    const hasRepo = typeof p.repo === 'string' && p.repo.trim() !== ''
    if (hasRoot === hasRepo) {
      throw new Error(`projects[${i}] 必须二选一配置 root（本地路径）或 repo（Git 仓库链接）`)
    }
    if (typeof p.profile !== 'string' || p.profile.trim() === '') {
      throw new Error(`projects[${i}] 必须包含 profile 字段`)
    }
    const resolvedRoot = hasRoot ? resolve(p.root) : undefined
    const name = p.name
      ? ensureSafeName(p.name)
      : hasRoot
        ? ensureSafeName(basename(resolvedRoot))
        : inferRepoName(p.repo)
    if (seenNames.has(name)) {
      throw new Error(`projects 中存在重复的项目名：${name}`)
    }
    seenNames.add(name)
    if (p.scanDeprecated !== undefined && typeof p.scanDeprecated !== 'boolean') {
      throw new Error(`projects[${i}].scanDeprecated 必须是布尔值（true 或 false）`)
    }
    return {
      name,
      root: resolvedRoot,
      repo: hasRepo ? p.repo.trim() : undefined,
      branch: typeof p.branch === 'string' && p.branch.trim() !== '' ? p.branch.trim() : undefined,
      profile: resolve(p.profile),
      rev: typeof p.rev === 'string' && p.rev.trim() !== '' ? p.rev.trim() : undefined,
      scanDeprecated: p.scanDeprecated
    }
  })

  const tasks = ws.tasks !== undefined ? parseTasks(ws.tasks) : ['api']

  if (ws.scanDeprecated !== undefined && typeof ws.scanDeprecated !== 'boolean') {
    throw new Error('工作区配置的 scanDeprecated 必须是布尔值（true 或 false）')
  }

  return {
    projects,
    tasks,
    concurrency: ws.concurrency,
    reposDir: resolve(ws.reposDir ?? '.cache/repos'),
    cacheDir: resolve(ws.cacheDir ?? 'reports/api-head'),
    nginxLog: ws.nginxLog ? (Array.isArray(ws.nginxLog) ? ws.nginxLog : [ws.nginxLog]).map((x) => resolve(x)) : [],
    prefixes: Array.isArray(ws.prefixes) ? ws.prefixes : [],
    outDir: resolve(ws.outDir ?? 'reports/api-head'),
    history: ws.history !== false,
    sync: ws.sync !== false,
    scanDeprecated: ws.scanDeprecated
  }
}

/**
 * 从工作区配置（默认 profiles/workspace.js）按项目名解析本地项目路径与缓存文件路径，
 * 供 verify / quarantine / restore 等命令通过 --project 简短调用。
 */
export async function resolveWorkspaceProject({ configPath, projectName } = {}) {
  const ws = await loadWorkspace(configPath ?? DEFAULT_CONFIG_PATH)
  let p
  if (projectName) {
    p = ws.projects.find((item) => item.name === projectName)
    if (!p) {
      throw new Error(`工作区配置里找不到项目：${projectName}（可用项目：${ws.projects.map((x) => x.name).join('、')}）`)
    }
  } else if (ws.projects.length === 1) {
    p = ws.projects[0]
  } else {
    throw new Error(`工作区配置里有多个项目，请用 --project 指定一个（可用项目：${ws.projects.map((x) => x.name).join('、')}）`)
  }
  if (!p.root) {
    throw new Error(`项目 ${p.name} 配置的是远程 repo，不是本地路径（root）；请使用本地仓库路径或在配置里改用 root`)
  }
  return {
    name: p.name,
    root: p.root,
    profile: p.profile,
    cacheDir: ws.cacheDir,
    filesJson: resolve(ws.cacheDir, `${p.name}.files.json`),
    verifiedJson: resolve(ws.cacheDir, `${p.name}.verified.json`)
  }
}

function canReuseApiCache(cached, { rev, rulesVersion, wantHistory, scanDeprecated }) {
  if (!cached || cached.kind !== 'api') return false
  if (cached.project?.rev !== rev) return false
  if (cached.rules?.version !== rulesVersion) return false
  if (wantHistory && cached.historyTraced !== true) return false
  if ((cached.scanDeprecated ?? true) !== scanDeprecated) return false
  return true
}

function canReuseExportsCache(cached, { rev, wantHistory, scanDeprecated }) {
  if (!cached || cached.kind !== 'exports') return false
  if (cached.project?.rev !== rev) return false
  if (wantHistory && cached.historyTraced !== true) return false
  if ((cached.scanDeprecated ?? true) !== scanDeprecated) return false
  return true
}

function canReuseFilesCache(cached, { rev, wantHistory, scanDeprecated }) {
  if (!cached || !Array.isArray(cached.items)) return false
  if (cached.project?.rev !== rev) return false
  if (wantHistory && cached.items.some((item) => item.history === null)) return false
  if ((cached.scanDeprecated ?? true) !== scanDeprecated) return false
  return true
}

function tryReadCache(cacheFile, validator) {
  if (!existsSync(cacheFile)) return null
  try {
    const cached = readJson(cacheFile)
    return validator(cached) ? cached : null
  } catch {
    return null
  }
}

function defaultOutDir(baseDir, now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0')
  const day = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
  const first = resolve(baseDir, `report-${day}`)
  if (!pathExists(first)) return first
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  return resolve(baseDir, `report-${day}-${time}`)
}

function runInWorker(payload, onEvent) {
  return new Promise((resolvePromise, rejectPromise) => {
    const worker = new Worker(WORKER_URL, { workerData: payload })
    let settled = false
    worker.on('message', (msg) => {
      if (msg.type === 'result') {
        settled = true
        resolvePromise(msg.result)
      } else if (msg.type === 'error') {
        settled = true
        rejectPromise(new Error(msg.message))
      } else {
        onEvent(msg)
      }
    })
    worker.on('error', (err) => {
      if (!settled) {
        settled = true
        rejectPromise(err)
      }
    })
    worker.on('exit', (code) => {
      if (!settled) {
        settled = true
        rejectPromise(new Error(`项目 ${payload.project.name} 的工作线程异常退出（退出码 ${code}）`))
      }
    })
  })
}

async function runPool(jobs, concurrency, runner) {
  const results = new Array(jobs.length)
  let next = 0
  let failed = null

  async function workerLoop() {
    while (next < jobs.length && !failed) {
      const idx = next++
      try {
        results[idx] = await runner(jobs[idx], idx)
      } catch (e) {
        failed = e
        throw e
      }
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, jobs.length) }, () => workerLoop())
  await Promise.all(workers)
  return results
}

export async function run(argv) {
  let values
  try {
    ;({ values } = parseArgs({
      args: argv,
      options: {
        config: { type: 'string' },
        only: { type: 'string' },
        project: { type: 'string' },
        concurrency: { type: 'string' },
        out: { type: 'string' },
        fresh: { type: 'boolean' },
        'no-sync': { type: 'boolean' },
        'no-history': { type: 'boolean' },
        'skip-deprecated': { type: 'boolean' },
        'include-deprecated': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' }
      }
    }))
  } catch (e) {
    return fail(`${e.message}\n\n${USAGE}`)
  }
  if (values.help) return console.log(USAGE)

  const reporter = createReporter()
  const runStart = Date.now()

  try {
    const ws = await loadWorkspace(values.config ?? DEFAULT_CONFIG_PATH)
    const tasks = values.only !== undefined ? parseTasks(values.only) : ws.tasks
    const explicitApiOnly = values.only !== undefined && !values.only.split(',').map((s) => s.trim()).includes('all') && tasks.includes('api')
    const wantHistory = values['no-history'] ? false : ws.history
    const wantSync = values['no-sync'] ? false : ws.sync
    const cliScanDeprecated = parseDeprecatedFlag(values)
    const outDir = values.out ? resolve(values.out) : defaultOutDir(ws.outDir)

    let projects = ws.projects
    if (values.project) {
      const wanted = new Set(values.project.split(',').map((s) => s.trim()).filter(Boolean))
      const known = new Set(ws.projects.map((p) => p.name))
      for (const w of wanted) {
        if (!known.has(w)) {
          throw new Error(`工作区配置里找不到项目：${w}（可用项目：${[...known].join('、')}）`)
        }
      }
      projects = ws.projects.filter((p) => wanted.has(p.name))
    }

    assertEmptyDir(outDir)
    mkdirSync(ws.cacheDir, { recursive: true })

    // 1. 准备每个项目的仓库（本地只读 / 远程自动克隆或同步）并加载 profile
    const prepared = []
    for (const p of projects) {
      const repoInfo = prepareProjectRepo(p, {
        reposDir: ws.reposDir,
        sync: wantSync,
        log: (msg) => reporter.line(msg)
      })
      assertOutsideRepo(ws.cacheDir, repoInfo.root)
      assertOutsideRepo(outDir, repoInfo.root)
      const rawConfig = await loadProfile(p.profile)
      const effectiveScanDeprecated = cliScanDeprecated ?? p.scanDeprecated ?? ws.scanDeprecated ?? rawConfig.scanDeprecated
      const config = withScanDeprecated(rawConfig, effectiveScanDeprecated)
      prepared.push({ ...p, root: repoInfo.root, rev: repoInfo.rev, source: repoInfo.source, config })
    }

    // 2. 按项目分组预检缓存，生成执行计划
    const timings = loadTimings(ws.cacheDir)
    const multiTask = tasks.length > 1
    const projectJobs = []
    const prevSnapshots = []
    let totalSteps = 0
    let cachedCount = 0
    let skipCount = 0
    let toScanCount = 0
    const projectEstMs = []

    for (const p of prepared) {
      const items = []
      let pEst = 0
      let pHasEst = false
      let pNeedsScan = false

      for (const task of tasks) {
        totalSteps++
        if (task === 'api' && !p.config.api) {
          if (explicitApiOnly || tasks.length === 1) {
            throw new Error(`项目 ${p.name} 的 profile 未配置 api 规则（${p.profile}）`)
          }
          skipCount++
          items.push({ task, useCache: false, skip: true })
          continue
        }
        const cacheFile = task === 'api'
          ? resolve(ws.cacheDir, `${p.name}.json`)
          : resolve(ws.cacheDir, `${p.name}.${task}.json`)
        let hit = false
        if (!values.fresh) {
          const scanDeprecated = p.config.scanDeprecated
          if (task === 'files') hit = tryReadCache(cacheFile, (c) => canReuseFilesCache(c, { rev: p.rev, wantHistory, scanDeprecated })) !== null
          else if (task === 'exports') hit = tryReadCache(cacheFile, (c) => canReuseExportsCache(c, { rev: p.rev, wantHistory, scanDeprecated })) !== null
          else if (task === 'api') hit = tryReadCache(cacheFile, (c) => canReuseApiCache(c, { rev: p.rev, rulesVersion: p.config.api?.version, wantHistory, scanDeprecated })) !== null
        }
        if (hit) {
          cachedCount++
        } else {
          toScanCount++
          pNeedsScan = true
          if (existsSync(cacheFile)) {
            try {
              const prevSnap = snapshotCache(task, readJson(cacheFile))
              if (prevSnap) prevSnapshots.push({ task, project: p.name, cacheFile, prev: prevSnap })
            } catch {
              // 旧缓存损坏时跳过对比
            }
          }
          const prev = timings[timingKey(task, p.name)]
          if (prev && Number.isFinite(prev.durationMs)) {
            pEst += prev.durationMs
            pHasEst = true
          }
        }
        items.push({ task, cacheFile, useCache: hit, skip: false })
      }

      if (pNeedsScan && pHasEst) projectEstMs.push(pEst)
      projectJobs.push({
        project: { name: p.name, root: p.root, rev: p.rev, profile: p.profile },
        items,
        needsScan: pNeedsScan,
        outDir,
        multiTask,
        wantHistory,
        scanDeprecated: p.config.scanDeprecated
      })
    }

    const scanProjectsCount = projectJobs.filter((j) => j.needsScan).length
    const concurrency = parseConcurrency(values.concurrency ?? ws.concurrency, Math.max(1, scanProjectsCount))
    const useWorkers = concurrency > 1 && scanProjectsCount > 1

    // 并发模式下按最慢分片估算预计总耗时
    let estimateText = ''
    if (projectEstMs.length > 0) {
      const sorted = [...projectEstMs].sort((a, b) => b - a)
      const buckets = Array.from({ length: Math.min(concurrency, sorted.length) }, () => 0)
      for (const ms of sorted) {
        let minIdx = 0
        for (let i = 1; i < buckets.length; i++) if (buckets[i] < buckets[minIdx]) minIdx = i
        buckets[minIdx] += ms
      }
      const estTotal = Math.max(...buckets)
      estimateText = `（参考历史耗时，预计约 ${formatDuration(estTotal)}${projectEstMs.length < scanProjectsCount ? ' 起' : ''}）`
    }

    reporter.line(`工作区任务计划（${prepared.length} 个项目 × ${tasks.map((t) => TASK_LABELS[t]).join(' / ')} = ${totalSteps} 项${wantHistory ? '' : '，跳过 git 历史'}${useWorkers ? `，${concurrency} 并发` : ''}）：`)
    reporter.line(`  复用缓存 ${cachedCount} 项，待扫描 ${toScanCount} 项${skipCount > 0 ? `，跳过 ${skipCount} 项` : ''}${estimateText}`)

    // 3. 执行所有项目任务（单并发在主线程跑，多并发在 worker 线程池跑）
    let completedSteps = 0
    const activeStatus = new Map()

    function renderParallelStatus() {
      if (!reporter.isTTY || activeStatus.size === 0) return
      const parts = [...activeStatus.values()]
      reporter.inline(`[已完成 ${completedSteps}/${totalSteps}] 进行中：${parts.join(' | ')}`)
    }

    function handleEvent(ev) {
      const taskLabel = TASK_LABELS[ev.task] ?? ev.task
      if (ev.type === 'stage') {
        if (useWorkers) {
          activeStatus.set(ev.project, `${ev.project}·${taskLabel}: ${ev.text}`)
          if (reporter.isTTY) renderParallelStatus()
          else reporter.line(`[进行中 ${completedSteps}/${totalSteps}] ${ev.project} · ${taskLabel} ▸ ${ev.text}`)
        } else {
          const prefix = `[${completedSteps + 1}/${totalSteps}] ${ev.project} · ${taskLabel}`
          reporter.stage(prefix, ev.text)
        }
      } else if (ev.type === 'progress') {
        if (useWorkers) {
          const elapsed = Date.now() - ev.startedAt
          const pct = Math.round((ev.done / ev.total) * 100)
          const eta = estimateRemainingMs(elapsed, ev.done, ev.total)
          const etaStr = eta !== null ? `, ~${formatDuration(eta)}` : ''
          activeStatus.set(ev.project, `${ev.project}·${taskLabel} ${ev.done}/${ev.total}(${pct}%${etaStr})`)
          renderParallelStatus()
        } else {
          const prefix = `[${completedSteps + 1}/${totalSteps}] ${ev.project} · ${taskLabel}`
          reporter.progress(prefix, ev.label, ev.done, ev.total, ev.startedAt)
        }
      } else if (ev.type === 'taskDone') {
        completedSteps++
        activeStatus.delete(ev.project)
        const prefix = `[${completedSteps}/${totalSteps}] ${ev.project} · ${taskLabel}`
        if (ev.mode === 'skip') {
          reporter.done(`${prefix}（已跳过：${ev.detail}）`)
        } else if (ev.mode === 'cache') {
          reporter.done(`${prefix} ✔ 复用缓存（${ev.rev.slice(0, 8)}，${ev.detail}）`)
        } else {
          reporter.done(`${prefix} ✔ 完成（${ev.detail}，耗时 ${formatDuration(ev.durationMs)}）`)
        }
        if (useWorkers) renderParallelStatus()
      }
    }

    const jobResults = await runPool(projectJobs, useWorkers ? concurrency : 1, async (job) => {
      const payload = {
        project: job.project,
        items: job.items,
        outDir: job.outDir,
        multiTask: job.multiTask,
        wantHistory: job.wantHistory,
        scanDeprecated: job.scanDeprecated
      }
      if (useWorkers && job.needsScan) {
        return runInWorker(payload, handleEvent)
      }
      return executeProjectTasks(payload, handleEvent)
    })

    // 按原始项目顺序收集汇总结果与耗时，确保报告顺序 100% 确定
    const summaryRows = []
    const apiResults = []
    const allPrefixes = new Set(ws.prefixes)
    for (const r of jobResults) {
      summaryRows.push(...r.summaryRows)
      Object.assign(timings, r.newTimings)
      for (const pre of r.apiPrefixes) allPrefixes.add(pre)
      if (r.apiCacheFile) apiResults.push(readJson(r.apiCacheFile))
    }

    saveTimings(ws.cacheDir, timings)

    // 4. 接口跨项目汇总 + Nginx 日志比对
    if (tasks.includes('api') && apiResults.length > 0) {
      let report = buildApiReport(apiResults)

      if (ws.nginxLog.length > 0) {
        const existing = ws.nginxLog.filter((x) => existsSync(x))
        let logFiles = []
        if (existing.length > 0) {
          try {
            logFiles = collectLogFiles(existing)
          } catch {
            logFiles = []
          }
        }
        if (logFiles.length > 0) {
          const prefixes = allPrefixes.size > 0 ? [...allPrefixes] : ['/api']
          const logResult = matchNginxLogs({ rows: report.rows, files: logFiles, prefixes })
          report = applyNginxLogs(report, logResult)
          reporter.line(`[Nginx 日志] ${logFiles.length} 份（${logResult.window.from ?? '?'} ～ ${logResult.window.to ?? '?'}）：命中 ${logResult.matchedEndpoints} 个接口，非「在用」候选命中 ${report.nginxLogs.caughtNonLive.length} 个`)
        } else {
          reporter.line(`[Nginx 日志] 目录为空或不存在，已跳过（${ws.nginxLog.join('、')}）`)
        }
      }

      const apiOutDir = multiTask ? resolve(outDir, 'api') : outDir
      writeDirSafely(apiOutDir, [
        { path: 'report.md', content: toMarkdown(report) },
        { path: 'endpoints.csv', content: toCsv(report) }
      ])
      reporter.line(`\n接口汇总完成（共 ${report.rows.length} 个接口）：${VERDICTS.map((v) => `${v} ${report.rows.filter((r) => r.verdict === v).length}`).join('，')}`)
      reporter.line(`接口报告：${apiOutDir}/report.md`)
      reporter.line(`接口表格：${apiOutDir}/endpoints.csv`)
    }

    // 5. 对比上次缓存，输出本次增删变化清单（changes.md）
    if (prevSnapshots.length > 0) {
      const diffs = []
      for (const item of prevSnapshots) {
        try {
          const nextSnap = snapshotCache(item.task, readJson(item.cacheFile))
          if (nextSnap) diffs.push(diffSnapshots(item.task, item.project, item.prev, nextSnap))
        } catch {
          // 忽略异常
        }
      }
      if (diffs.length > 0) {
        const changesFile = resolve(outDir, 'changes.md')
        writeFileSafely(changesFile, formatDiffMarkdown(diffs))
        reporter.line(formatDiffTerminal(diffs))
        reporter.line(`变更清单：${changesFile}`)
      }
    }

    const totalElapsedMs = Date.now() - runStart
    reporter.line(formatSummaryTable(summaryRows, totalElapsedMs))
    reporter.line(`\n全部完成，最终耗时：${formatDuration(totalElapsedMs)}`)
    reporter.line(`输出目录：${outDir}`)
  } catch (e) {
    fail(e.message)
  }
}

function fail(message) {
  console.error(message)
  process.exitCode = 1
}
