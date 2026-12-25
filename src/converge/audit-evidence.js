/**
 * 复用 code-audit 已有扫描产物（零重复扫描 knip / api / nginx-log）
 *
 * 从 --audit-dir 读取已生成的 JSON 文件：
 * - <project>.verified.json / <project>.files.json（或 verified.json / files.json）→ 死代码状态
 * - <project>.api.json（或 api.json）→ 文件调用的后端接口映射 + 菜单接口/线上热度
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const DEAD_STATUSES = new Set(['dead', 'dead-only-ref', 'dormant', 'test-only'])

function readJsonIfExists(filePath) {
  if (!existsSync(filePath)) return null
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'))
  } catch {
    return null
  }
}

function findFirstJson(dir, candidates, predicate = null) {
  for (const name of candidates) {
    const full = join(dir, name)
    const data = readJsonIfExists(full)
    if (data && (!predicate || predicate(data))) return { path: full, name, data }
  }
  return null
}

/**
 * 加载指定项目已有的 code-audit 证据产物
 * @param {object} opts
 * @param {string|null|undefined} opts.auditDir
 * @param {string} opts.project
 * @param {string|null} [opts.expectedCommit] 当前扫描的完整提交号；若产物带 project.rev 且不一致则拒绝误用过期结论
 */
export function loadAuditEvidence({ auditDir, project, expectedCommit = null }) {
  const empty = {
    enabled: false,
    auditDir: auditDir ?? null,
    loadedSources: [],
    staleSources: [],
    deadFiles: new Map(),
    fileToEndpoints: new Map(),
    featureApiStats: new Map()
  }
  if (!auditDir) return empty

  const loadedSources = []
  const staleSources = []
  const deadFiles = new Map()
  const fileToEndpoints = new Map()
  const featureApiStats = new Map()

  const isStale = (artifact) => {
    const rev = artifact?.data?.project?.rev
    if (expectedCommit && typeof rev === 'string' && rev.length >= 7 && rev !== expectedCommit) {
      staleSources.push({
        name: artifact.name,
        artifactRev: rev,
        expectedRev: expectedCommit
      })
      return true
    }
    return false
  }

  // 1. 优先读取 verified.json，其次 files.json
  const filesArtifact = findFirstJson(auditDir, [
    `${project}.verified.json`,
    `${project}.files.json`,
    'verified.json',
    'files.json',
    'candidates.json'
  ], (data) => Array.isArray(data?.items))
  if (filesArtifact?.data && !isStale(filesArtifact)) {
    loadedSources.push(filesArtifact.name)
    for (const item of filesArtifact.data.items) {
      if (item.kind !== 'file' || !item.target) continue
      const confirmedDead = DEAD_STATUSES.has(item.status)
      deadFiles.set(item.target, {
        status: item.status,
        confirmedDead,
        verifyResult: item.verify ? (item.verify.passed ? 'passed' : 'failed') : null
      })
    }
  }

  // 2. 读取 api.json（接口定义与调用方、菜单映射、可选线上热度）
  // 兼容 code-audit run 写入 ws.cacheDir 的默认命名 <project>.json
  const apiArtifact = findFirstJson(auditDir, [
    `${project}.api.json`,
    `${project}.json`,
    'api.json'
  ], (data) => Array.isArray(data?.endpoints))
  if (apiArtifact?.data && !isStale(apiArtifact)) {
    loadedSources.push(apiArtifact.name)
    const addEp = (file, key) => {
      if (!file || !key) return
      const set = fileToEndpoints.get(file) ?? new Set()
      set.add(key)
      fileToEndpoints.set(file, set)
    }

    for (const ep of apiArtifact.data.endpoints) {
      const key = ep.key || `${ep.method ?? ''} ${ep.path ?? ''}`.trim()
      for (const def of ep.definitions ?? []) {
        addEp(def.file, key)
        for (const c of def.callers ?? []) addEp(c.from, key)
      }
      for (const c of ep.callers ?? []) addEp(c.from, key)
      for (const r of ep.sdk?.refs ?? []) addEp(r.from, key)

      const hits = Number(ep.nginx?.hits ?? ep.hits ?? 0) || 0
      for (const menu of ep.menus ?? []) {
        const st = featureApiStats.get(menu) ?? { liveEndpoints: 0, totalHits: 0 }
        if (ep.status === 'live') st.liveEndpoints++
        st.totalHits += hits
        featureApiStats.set(menu, st)
      }
    }
  }

  return {
    enabled: loadedSources.length > 0,
    auditDir,
    loadedSources,
    staleSources,
    deadFiles,
    fileToEndpoints,
    featureApiStats
  }
}
