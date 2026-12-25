/**
 * code-converge 工作区批量体检编排与多项目汇总总览（SUMMARY.md）
 *
 * 复用 code-audit 的 loadWorkspace 与 prepareProjectRepo（只读 import，零侵入主链路）：
 * - 同时支持本地 root（严格只读）与远端 repo（--no-checkout 自动同步）
 * - 默认将 ws.cacheDir 作为 --audit-dir，自动校验提交号一致性
 * - 默认输出至独立目录 reports/converge/report-YYYY-MM-DD/（同天重跑自动加 -HHMMSS，不覆盖旧报告）
 */
import { join, resolve } from 'node:path'
import { loadWorkspace } from '../commands/run.js'
import { loadProfile } from '../core/config.js'
import { assertEmptyDir, assertOutsideRepo, pathExists, writeFileSafely } from '../core/output.js'
import { prepareProjectRepo } from '../core/repo.js'
import { scanConverge } from './index.js'
import { formatConvergeMarkdown } from './report.js'

export const DEFAULT_WORKSPACE_CONFIG = 'profiles/workspace.js'
export const DEFAULT_CONVERGE_OUT_BASE = 'reports/converge'

/**
 * 生成不覆盖旧目录的默认输出路径：report-YYYY-MM-DD（同天重跑自动追加 -HHMMSS）
 * @param {string} [baseDir]
 * @param {Date} [now]
 */
export function defaultConvergeOutDir(baseDir = resolve(DEFAULT_CONVERGE_OUT_BASE), now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0')
  const day = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
  const first = resolve(baseDir, `report-${day}`)
  if (!pathExists(first)) return first
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  const second = resolve(baseDir, `report-${day}-${time}`)
  if (!pathExists(second)) return second
  return resolve(baseDir, `report-${day}-${time}-${String(now.getMilliseconds()).padStart(3, '0')}`)
}

function formatMs(ms) {
  if (ms < 1000) return `${ms}ms`
  return `${(ms / 1000).toFixed(2)}s`
}

function esc(s) {
  return String(s ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}

function buildHealthAlerts(result) {
  const s = result.summary
  const alerts = []
  if (s.circularCycles > 0) alerts.push(`循环依赖(${s.circularCycles})`)
  if (s.crossFeatureHotTargets >= 3) alerts.push(`跨模块热点(${s.crossFeatureHotTargets})`)
  if (s.exactCloneGroups >= 5) alerts.push(`精确克隆(${s.exactCloneGroups})`)
  if (typeof s.avgFilesPerCommit === 'number' && s.avgFilesPerCommit >= 6) {
    alerts.push(`高扩散(${s.avgFilesPerCommit})`)
  }
  if ((result.engines?.staleAuditSources?.length ?? 0) > 0) {
    alerts.push('audit缓存过期')
  }
  return alerts
}

/**
 * 生成多项目架构体检横向汇总总览（SUMMARY.md）
 * @param {{ name: string, result: object, durationMs: number }[]} entries
 * @param {{ generatedAt?: string, configPath?: string, totalElapsedMs?: number }} [meta]
 */
export function formatWorkspaceSummaryMarkdown(entries, { generatedAt = new Date().toISOString(), configPath = DEFAULT_WORKSPACE_CONFIG, totalElapsedMs = 0 } = {}) {
  const lines = []
  lines.push('# 架构收敛体检汇总（code-converge）')
  lines.push('')
  lines.push(`- **生成时间**：${generatedAt}`)
  lines.push(`- **工作区配置**：\`${configPath}\``)
  lines.push(`- **扫描项目**：${entries.length} 个 ｜ **总耗时**：${formatMs(totalElapsedMs)}`)
  lines.push('')

  lines.push('## 各项目健康度横向对比')
  lines.push('')
  lines.push('| 项目 | 提交 | 活源码 | 循环依赖 | 跨模块热点 | 精确克隆 | 碎文件 / 空壳 | 平均扩散度 | 已豁免 | 耗时 | 健康告警 |')
  lines.push('|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---|')

  let totalSources = 0
  let totalCycles = 0
  let totalHot = 0
  let totalClones = 0
  let totalSingleUse = 0
  let totalWrappers = 0
  let totalIgnored = 0
  const staleProjects = []

  for (const { name, result, durationMs } of entries) {
    const s = result.summary
    totalSources += s.activeSourceFiles
    totalCycles += s.circularCycles
    totalHot += s.crossFeatureHotTargets
    totalClones += s.exactCloneGroups
    totalSingleUse += s.singleUseFiles
    totalWrappers += s.thinWrappers
    totalIgnored += s.ignoredCount ?? 0

    const stale = result.engines?.staleAuditSources ?? []
    if (stale.length > 0) staleProjects.push({ name, stale })

    const alerts = buildHealthAlerts(result)
    const alertText = alerts.length > 0 ? alerts.join('；') : '正常'
    const spreadText = typeof s.avgFilesPerCommit === 'number' ? String(s.avgFilesPerCommit) : '—'

    lines.push(
      `| [${esc(name)}](./${encodeURIComponent(name)}/converge-report.md) | \`${esc(result.shortCommit)}\` | ${s.activeSourceFiles} | ${s.circularCycles} | ${s.crossFeatureHotTargets} | ${s.exactCloneGroups} | ${s.singleUseFiles} / ${s.thinWrappers} | ${spreadText} | ${s.ignoredCount ?? 0} | ${formatMs(durationMs)} | ${esc(alertText)} |`
    )
  }

  if (entries.length > 1) {
    lines.push(
      `| **合计** | — | **${totalSources}** | **${totalCycles}** | **${totalHot}** | **${totalClones}** | **${totalSingleUse} / ${totalWrappers}** | — | **${totalIgnored}** | **${formatMs(totalElapsedMs)}** | — |`
    )
  }
  lines.push('')

  if (staleProjects.length > 0) {
    lines.push('> [!NOTE]')
    lines.push('> 以下项目的 `code-audit` 缓存提交号与当前仓不一致，本次体检已自动跳过过期死代码/接口结论（如需联动最新死代码结论，可先执行 `npm run audit`）：')
    for (const { name, stale } of staleProjects) {
      const files = stale.map((x) => `\`${x.name}\`（缓存 \`${x.artifactRev.slice(0, 8)}\` vs 当前 \`${x.expectedRev.slice(0, 8)}\`）`).join('、')
      lines.push(`> - **${esc(name)}**：${files}`)
    }
    lines.push('')
  }

  lines.push('## 各项目报告索引')
  lines.push('')
  for (const { name } of entries) {
    lines.push(`- **${esc(name)}**：[体检报告](./${encodeURIComponent(name)}/converge-report.md) ｜ [完整数据](./${encodeURIComponent(name)}/converge.json)`)
  }
  lines.push('')

  return lines.join('\n')
}

/**
 * 按工作区配置串行执行多项目 code-converge 体检
 * @param {object} opts
 * @param {string} [opts.configPath]
 * @param {string} [opts.projectFilter] 逗号分隔的项目名筛选
 * @param {string} [opts.outDir] 自定义输出目录；不传则输出到 reports/converge/report-YYYY-MM-DD/
 * @param {string} [opts.auditDir] 覆盖默认 ws.cacheDir 的 code-audit 产物目录
 * @param {string} [opts.rev] 显式覆盖提交号（不传时使用 prepareProjectRepo 解析出的提交号）
 * @param {object|null} [opts.converge] CLI 级 converge 参数覆盖
 * @param {boolean} [opts.showAll]
 * @param {boolean} [opts.noSync]
 * @param {(msg: string) => void} [opts.log]
 */
export async function runWorkspaceConverge({
  configPath = DEFAULT_WORKSPACE_CONFIG,
  projectFilter = undefined,
  outDir = undefined,
  auditDir = undefined,
  rev = undefined,
  converge = null,
  showAll = false,
  noSync = false,
  log = (msg) => console.log(msg)
} = {}) {
  const startedAt = Date.now()
  const ws = await loadWorkspace(configPath)

  let projects = ws.projects
  if (projectFilter) {
    const wanted = new Set(String(projectFilter).split(',').map((s) => s.trim()).filter(Boolean))
    if (wanted.size === 0) {
      throw new Error('--project 不能为空')
    }
    const known = new Set(ws.projects.map((p) => p.name))
    for (const w of wanted) {
      if (!known.has(w)) {
        throw new Error(`工作区配置里找不到项目：${w}（可用项目：${[...known].join('、')}）`)
      }
    }
    projects = ws.projects.filter((p) => wanted.has(p.name))
  }

  const targetOutDir = outDir ? resolve(outDir) : defaultConvergeOutDir()
  assertEmptyDir(targetOutDir)

  const wantSync = noSync ? false : ws.sync
  const effectiveAuditDir = auditDir ? resolve(auditDir) : ws.cacheDir
  const entries = []

  log(`开始工作区架构体检（共 ${projects.length} 个项目，输出目录：${targetOutDir}）：`)

  for (let i = 0; i < projects.length; i++) {
    const p = projects[i]
    const itemStart = Date.now()
    const repoInfo = prepareProjectRepo(p, {
      reposDir: ws.reposDir,
      sync: wantSync,
      log
    })
    assertOutsideRepo(targetOutDir, repoInfo.root)

    const config = await loadProfile(p.profile)
    const result = scanConverge({
      root: repoInfo.root,
      project: p.name,
      config,
      rev: rev || repoInfo.rev,
      converge,
      auditDir: effectiveAuditDir
    })
    const md = formatConvergeMarkdown(result, { showAll: Boolean(showAll) })
    const projOutDir = join(targetOutDir, p.name)
    writeFileSafely(join(projOutDir, 'converge.json'), `${JSON.stringify(result, null, 2)}\n`)
    writeFileSafely(join(projOutDir, 'converge-report.md'), md)

    const durationMs = Date.now() - itemStart
    entries.push({ name: p.name, result, durationMs })
    const s = result.summary
    log(`  [${i + 1}/${projects.length}] ${p.name} (${result.shortCommit}) ✔ 活源码 ${s.activeSourceFiles} | 循环 ${s.circularCycles} | 热点 ${s.crossFeatureHotTargets} | 克隆 ${s.exactCloneGroups} | 碎文件 ${s.singleUseFiles}（${formatMs(durationMs)}）`)
  }

  const totalElapsedMs = Date.now() - startedAt
  const summaryMd = formatWorkspaceSummaryMarkdown(entries, {
    configPath,
    totalElapsedMs
  })
  const summaryFile = join(targetOutDir, 'SUMMARY.md')
  writeFileSafely(summaryFile, summaryMd)

  log(`\n全部完成，共耗时 ${formatMs(totalElapsedMs)}`)
  log(`总览报告：${summaryFile}`)

  return {
    outDir: targetOutDir,
    summaryFile,
    entries,
    totalElapsedMs
  }
}
