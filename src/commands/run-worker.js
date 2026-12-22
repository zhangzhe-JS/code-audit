/**
 * 单项目任务执行器：供 run 命令在主线程或 worker_threads 中并行执行。
 *
 * 两大性能优化都在这里落地：
 * 1. 同项目复用 knip / scanFiles 扫描结果：同一项目连续跑 files / exports / api 时，
 *    只在首次未命中缓存时跑一次 scanFiles（同时开启 exports: true），后续维度直接复用。
 * 2. 多项目并发：每个项目独立跑在各自的 worker 线程中，互不阻塞，实时通过 postMessage 汇报进度。
 */
import { existsSync, mkdirSync, unlinkSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { isMainThread, parentPort, workerData } from 'node:worker_threads'
import { loadProfile, withScanDeprecated } from '../core/config.js'
import { readJson, writeDirSafely, writeFileSafely } from '../core/output.js'
import { timingKey } from '../core/progress.js'
import { scan as scanFiles } from '../collect/scan.js'
import { runKnip } from '../collect/knip.js'
import { buildReport as buildFilesReport } from '../history/batch.js'
import { buildOutputs as buildFilesOutputs } from '../report/outputs.js'
import { scanExports } from '../exports/scan.js'
import { exportsCsv, exportsMarkdown, traceExportsHistory } from '../exports/report.js'
import { scanApi } from '../api/scan.js'
import { traceApiHistory } from '../api/history.js'

function writeCacheFile(cacheFile, data) {
  if (existsSync(cacheFile)) unlinkSync(cacheFile)
  mkdirSync(dirname(cacheFile), { recursive: true })
  writeFileSafely(cacheFile, `${JSON.stringify(data, null, 2)}\n`)
}

/**
 * 为同一个项目只跑一次 scanFiles + knip(exports: true)，供 files / exports / api 三个维度共享
 */
function runSharedFileScan({ root, project, config, rev }) {
  const testSet = new Set(config.testEntries)
  let mainRun = null
  let testRun = null
  let lastRun = null
  const unusedRuns = new Set()

  const capture = (args) => {
    const r = runKnip({ ...args, exports: true })
    lastRun = r
    for (const file of r.unusedFiles) unusedRuns.add(file)
    if (args.config.entry.some((e) => testSet.has(e))) testRun = r
    else mainRun = r
    return r
  }

  const files = scanFiles({ root, project, config, rev, run: capture })
  return { files, mainRun, testRun, lastRun, unusedRuns }
}

/**
 * 执行单个项目在本轮中的所有任务
 * @param {object} payload
 * @param {{name: string, root: string, rev: string, profile: string}} payload.project
 * @param {{task: 'files'|'exports'|'api', cacheFile?: string, useCache: boolean, skip: boolean}[]} payload.items
 * @param {string} payload.outDir
 * @param {boolean} payload.multiTask
 * @param {boolean} payload.wantHistory
 * @param {(event: object) => void} emit
 */
export async function executeProjectTasks(payload, emit) {
  const { project: p, items, outDir, multiTask, wantHistory, scanDeprecated } = payload
  const config = withScanDeprecated(await loadProfile(p.profile), scanDeprecated)

  let sharedScan = null
  const getSharedScan = (task) => {
    if (!sharedScan) {
      emit({ type: 'stage', project: p.name, task, text: `静态扫描 (knip)（${p.rev.slice(0, 8)}）...` })
      sharedScan = runSharedFileScan({ root: p.root, project: p.name, config, rev: p.rev })
    }
    return sharedScan
  }

  const summaryRows = []
  const newTimings = {}
  let apiCacheFile = null
  const apiPrefixes = [...(config.api?.prefixes ?? [])]

  for (const item of items) {
    const { task, cacheFile, useCache, skip } = item
    const stepStart = Date.now()

    if (skip) {
      const row = { task, project: p.name, mode: 'skip', detail: '未配置 api 规则', durationMs: 0 }
      summaryRows.push(row)
      emit({ type: 'taskDone', project: p.name, task, mode: 'skip', detail: '未配置 api 规则', rev: p.rev, durationMs: 0 })
      continue
    }

    if (task === 'files') {
      let report = useCache ? readJson(cacheFile) : null
      if (!report) {
        const shared = getSharedScan(task)
        const candidates = shared.files.candidates
        const historyStart = Date.now()
        if (wantHistory && candidates.files.length > 0) {
          emit({ type: 'stage', project: p.name, task, text: `查 git 历史 0/${candidates.files.length}...` })
        }
        report = buildFilesReport({
          root: p.root,
          candidates,
          rev: p.rev,
          config,
          history: wantHistory,
          progress: (done, total) => emit({ type: 'progress', project: p.name, task, label: '查 git 历史', done, total, startedAt: historyStart })
        })
        writeCacheFile(cacheFile, { ...report, scanDeprecated: config.scanDeprecated })
        const elapsed = Date.now() - stepStart
        newTimings[timingKey(task, p.name)] = { durationMs: elapsed, updatedAt: new Date().toISOString() }
      }
      const { files } = buildFilesOutputs(report, { config })
      const targetDir = multiTask ? resolve(outDir, 'files', p.name) : resolve(outDir, p.name)
      writeDirSafely(targetDir, files)
      const durationMs = Date.now() - stepStart
      const detail = `${report.items.length} 个候选文件`
      summaryRows.push({ task, project: p.name, mode: useCache ? 'cache' : 'scan', detail, durationMs })
      emit({ type: 'taskDone', project: p.name, task, mode: useCache ? 'cache' : 'scan', detail, rev: p.rev, durationMs })
    } else if (task === 'exports') {
      let res = useCache ? readJson(cacheFile) : null
      if (!res) {
        const reusedKnip = sharedScan !== null
        const shared = getSharedScan(task)
        emit({ type: 'stage', project: p.name, task, text: reusedKnip ? '复用 knip 结果，分析导出...' : '分析导出...' })
        res = scanExports({ root: p.root, project: p.name, config, rev: p.rev, sharedScan: shared })
        if (wantHistory) {
          const historyStart = Date.now()
          emit({ type: 'stage', project: p.name, task, text: '查 git 历史...' })
          traceExportsHistory({
            root: p.root,
            result: res,
            config,
            progress: (done, total) => emit({ type: 'progress', project: p.name, task, label: '查 git 历史', done, total, startedAt: historyStart })
          })
        }
        writeCacheFile(cacheFile, { ...res, scanDeprecated: config.scanDeprecated })
        const elapsed = Date.now() - stepStart
        newTimings[timingKey(task, p.name)] = { durationMs: elapsed, updatedAt: new Date().toISOString() }
      }
      const targetDir = multiTask ? resolve(outDir, 'exports', p.name) : resolve(outDir, p.name)
      writeDirSafely(targetDir, [
        { path: 'report.md', content: exportsMarkdown(res) },
        { path: 'exports.csv', content: exportsCsv(res) }
      ])
      const durationMs = Date.now() - stepStart
      const detail = `${res.items.length} 个未使用导出`
      summaryRows.push({ task, project: p.name, mode: useCache ? 'cache' : 'scan', detail, durationMs })
      emit({ type: 'taskDone', project: p.name, task, mode: useCache ? 'cache' : 'scan', detail, rev: p.rev, durationMs })
    } else if (task === 'api') {
      let res = useCache ? readJson(cacheFile) : null
      if (!res) {
        const reusedKnip = sharedScan !== null
        const shared = getSharedScan(task)
        emit({ type: 'stage', project: p.name, task, text: reusedKnip ? '复用 knip 结果，提取接口...' : '提取接口...' })
        res = scanApi({ root: p.root, project: p.name, config, rev: p.rev, sharedScan: shared })
        if (wantHistory) {
          const historyStart = Date.now()
          emit({ type: 'stage', project: p.name, task, text: '查 git 历史...' })
          traceApiHistory({
            root: p.root,
            result: res,
            config,
            progress: (done, total) => emit({ type: 'progress', project: p.name, task, label: '查 git 历史', done, total, startedAt: historyStart })
          })
        }
        writeCacheFile(cacheFile, { ...res, scanDeprecated: config.scanDeprecated })
        const elapsed = Date.now() - stepStart
        newTimings[timingKey(task, p.name)] = { durationMs: elapsed, updatedAt: new Date().toISOString() }
      }
      apiCacheFile = cacheFile
      const durationMs = Date.now() - stepStart
      const detail = `${res.endpoints.length} 个接口`
      summaryRows.push({ task, project: p.name, mode: useCache ? 'cache' : 'scan', detail, durationMs })
      emit({ type: 'taskDone', project: p.name, task, mode: useCache ? 'cache' : 'scan', detail, rev: p.rev, durationMs })
    }
  }

  return { project: p.name, summaryRows, newTimings, apiCacheFile, apiPrefixes }
}

if (!isMainThread && parentPort) {
  executeProjectTasks(workerData, (event) => parentPort.postMessage(event))
    .then((result) => parentPort.postMessage({ type: 'result', result }))
    .catch((err) => parentPort.postMessage({ type: 'error', message: err?.message ?? String(err) }))
}
