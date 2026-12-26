/**
 * 通用业务域归属（Feature Ownership）
 *
 * 将仓库源码文件划分为四个作用域：
 * - global：全局入口、布局、路由、鉴权等（来自 profile.menus 中 global: true）
 * - shared：公共组件、工具、接口、状态等公共目录
 * - feature：具体业务域（优先从 profile.menus 派生，其次按目录约定自动识别，兼容 Vue / React）
 * - unassigned：暂无法归属的文件
 */
import { posix } from 'node:path'
import { globToRegExp } from '../collect/glob-imports.js'
import { findImportRefs } from '../collect/path-refs.js'
import { DEFAULT_FEATURE_CONTAINERS, DEFAULT_SHARED_SEGMENTS } from './config.js'

export { DEFAULT_FEATURE_CONTAINERS, DEFAULT_SHARED_SEGMENTS }

/** 去掉 glob 通配符，提取路径里的确定目录前缀（不以 / 结尾） */
function staticDirOfPattern(pattern) {
  const parts = pattern.split('/')
  const clean = []
  for (const part of parts) {
    if (/[*?[\]{}]/.test(part)) break
    clean.push(part)
  }
  if (clean.length === 0) return null
  const last = clean[clean.length - 1]
  // 最后一段带扩展名（如 index.vue）→ 取其父目录
  if (/\.[a-z0-9]+$/i.test(last)) clean.pop()
  return clean.length > 0 ? clean.join('/') : null
}

/** 从文件路径中提取一级业务域目录（按目录约定） */
function inferConventionFeature(file, sourceRoots, containerDirs, containerSet) {
  for (const root of sourceRoots) {
    const prefix = `${root}/`
    if (!file.startsWith(prefix)) continue
    const rel = file.slice(prefix.length)
    const segs = rel.split('/')
    if (segs.length < 2) return null
    const top = segs[0]
    if (!containerSet.has(top)) return null
    // src/views/<area>/<name>/... 若 <area> 被识别为二级容器（如 src/views/admin），取第三段
    const level2Dir = `${root}/${top}/${segs[1]}`
    if (containerDirs.has(level2Dir)) {
      if (segs.length < 4) return null
      return `${top}/${segs[1]}/${segs[2]}`
    }
    // 非页面路由型容器（如 modules / features / domains）：容器根目录下的零散单文件不当目录特性
    if (top !== 'views' && top !== 'pages' && top !== 'app') {
      if (segs.length < 3) return null
      return `${top}/${segs[1]}`
    }
    if (segs.length === 2) {
      // 直接位于 views/、pages/、app/ 下的单文件页面（如 src/views/Login.vue）按文件名归为独立页面域，避免落入 unassigned
      const stem = segs[1].replace(/\.[a-z0-9]+$/i, '')
      return stem ? `${top}/${stem}` : null
    }
    return `${top}/${segs[1]}`
  }
  return null
}

/** 合并同目录下多个菜单名，避免重复前缀（如「运营中心 > A / B」） */
function mergeFeatureNames(names) {
  const unique = [...new Set(names)].sort()
  if (unique.length === 1) return unique[0]
  const prefixes = unique.map((n) => {
    const idx = n.lastIndexOf(' > ')
    return idx >= 0 ? n.slice(0, idx) : null
  })
  if (prefixes[0] && prefixes.every((p) => p === prefixes[0])) {
    const tails = unique.map((n) => n.slice(prefixes[0].length + 3))
    return `${prefixes[0]} > ${tails.join(' / ')}`
  }
  return unique.join(' / ')
}

/**
 * 构建业务域归属判定函数
 * @param {object} opts
 * @param {string[]} opts.files   仓库内的有效源码文件（相对路径，POSIX）
 * @param {object} [opts.config]  code-audit / code-converge 配置
 * @param {string[]} [opts.sharedSegments] 自定义公共目录段
 */
export function createFeatureOwner({
  files,
  fileContents = null,
  astImports = null,
  config = {},
  sharedSegments = DEFAULT_SHARED_SEGMENTS,
  featureContainers = DEFAULT_FEATURE_CONTAINERS
}) {
  const sourceRoots = config.sourceRoots?.length ? config.sourceRoots : ['src']
  const menus = Array.isArray(config.menus) ? config.menus : []
  const aliases = config.aliases ?? {}
  const sharedSet = new Set(sharedSegments)
  const containerSet = new Set(featureContainers)

  const globalMatchers = menus
    .filter((m) => m.global)
    .map((m) => ({ name: m.name, res: m.files.map(globToRegExp) }))

  const specificMenus = menus.filter((m) => !m.global)

  // 识别二级容器目录（例如 src/views/admin 下既有独立子目录、又有少量 wrapper 单文件）
  // 判定标准：在 src/views/<area>/ 下存在至少 2 个非公共支撑类（components/utils/hooks 等）的业务子目录时，
  // 才将 src/views/<area> 视为二级容器，避免把单个业务页面目录（如 views/order/{components,utils}）误判为容器
  const subdirsByLevel2 = new Map()
  for (const f of files) {
    for (const root of sourceRoots) {
      const prefix = `${root}/`
      if (!f.startsWith(prefix)) continue
      const segs = f.slice(prefix.length).split('/')
      if (segs.length >= 4 && (segs[0] === 'views' || segs[0] === 'pages')) {
        if (sharedSet.has(segs[2])) continue
        const l2 = `${root}/${segs[0]}/${segs[1]}`
        const set = subdirsByLevel2.get(l2) ?? new Set()
        set.add(segs[2])
        subdirsByLevel2.set(l2, set)
      }
    }
  }
  const containerDirs = new Set()
  for (const [dir, subs] of subdirsByLevel2) {
    if (subs.size >= 2) containerDirs.add(dir)
  }
  // 顶级容器目录本身（如 src/views、src/modules）也属于容器，不可整目录归给单个菜单
  for (const root of sourceRoots) {
    for (const c of containerSet) containerDirs.add(`${root}/${c}`)
  }

  const isSharedPath = (file) => {
    for (const root of sourceRoots) {
      const prefix = `${root}/`
      if (!file.startsWith(prefix)) continue
      const segs = file.slice(prefix.length).split('/')
      if (segs.length >= 2 && sharedSet.has(segs[0])) return true
      // 容器目录下直接挂载的公共目录（如 src/views/components/、src/pages/shared/）同样属于共享目录
      if (segs.length >= 3 && containerSet.has(segs[0]) && sharedSet.has(segs[1])) return true
    }
    return false
  }

  // 从 profile.menus 派生「目录 → 业务域」映射与「精确文件 → 业务域」映射
  const dirToNames = new Map()
  const exactRules = []

  for (const m of specificMenus) {
    const res = m.files.map(globToRegExp)
    exactRules.push({ name: m.name, res })
    for (const pat of m.files) {
      const dir = staticDirOfPattern(pat)
      if (!dir) continue
      // 若入口位于 src/modules/<mod>/... 或 src/features/<feat>/...，将其归一化到该特性根目录
      let featureDir = dir
      for (const root of sourceRoots) {
        const prefix = `${root}/`
        if (!dir.startsWith(prefix)) continue
        const segs = dir.slice(prefix.length).split('/')
        if (containerSet.has(segs[0]) && segs[0] !== 'views' && segs[0] !== 'pages' && segs.length >= 2) {
          featureDir = `${root}/${segs[0]}/${segs[1]}`
        } else if ((segs[0] === 'views' || segs[0] === 'pages') && segs.length >= 3 && containerDirs.has(`${root}/${segs[0]}/${segs[1]}`)) {
          featureDir = `${root}/${segs[0]}/${segs[1]}/${segs[2]}`
        }
      }
      // 跳过容器目录本身，且避免将公共目录（如 src/store/modules/order.js 的父目录 src/store/modules）整目录泛化为单一业务域
      if (containerDirs.has(featureDir) || sourceRoots.includes(featureDir) || isSharedPath(`${featureDir}/_`)) continue
      const list = dirToNames.get(featureDir) ?? []
      list.push(m.name)
      dirToNames.set(featureDir, list)
    }
  }

  // 壳入口自动穿透：若某个菜单只配了容器里的单文件入口（如 src/views/admin/channelWrapper.vue），
  // 且该文件只 import 了某一个尚未被其他菜单认领的特性目录（如 src/modules/channelManagement/index.vue），
  // 则自动把该特性目录归给同一个菜单，避免“壳文件引用自家正文”被误报成跨业务域。
  if (Array.isArray(fileContents) && fileContents.length > 0 && exactRules.length > 0) {
    const contentByPath = new Map(fileContents.map((f) => [f.path, f]))
    const wrapperFiles = []
    const wrapperMenuByFile = new Map()
    for (const f of files) {
      const hits = exactRules.filter((r) => r.res.some((re) => re.test(f))).map((r) => r.name)
      if (hits.length === 0) continue
      // 若已经在某个独立业务目录规则里，不需要穿透
      if ([...dirToNames.keys()].some((d) => f.startsWith(`${d}/`) || f === d)) continue
      const fc = contentByPath.get(f)
      if (fc) {
        wrapperFiles.push(fc)
        wrapperMenuByFile.set(f, mergeFeatureNames(hits))
      }
    }
    if (wrapperFiles.length > 0) {
      const wrapperSet = new Set(wrapperFiles.map((w) => w.path))
      const refs = astImports?.refsByTarget
        ? new Map(
            [...astImports.refsByTarget.entries()]
              .map(([target, list]) => [target, list.filter((r) => wrapperSet.has(r.from))])
              .filter(([, list]) => list.length > 0)
          )
        : findImportRefs({ files: wrapperFiles, targets: files, aliases })
      const importedDirsByWrapper = new Map()
      for (const [target, list] of refs) {
        const conv = inferConventionFeature(target, sourceRoots, containerDirs, containerSet)
        if (!conv) continue
        // 还原出带 sourceRoot 的完整目录路径（如 src/modules/channelManagement）
        const targetDir = sourceRoots.map((r) => `${r}/${conv}`).find((d) => target.startsWith(`${d}/`))
        if (!targetDir || dirToNames.has(targetDir)) continue
        for (const r of list) {
          const set = importedDirsByWrapper.get(r.from) ?? new Set()
          set.add(targetDir)
          importedDirsByWrapper.set(r.from, set)
        }
      }
      // 仅当某未登记特性目录只被唯一 1 个菜单的壳入口认领时才自动穿透；若多个不同菜单壳都只引它，说明它是多模块共用目录，不独占归属
      const claimersByDir = new Map()
      for (const [wrapperPath, dirs] of importedDirsByWrapper) {
        if (dirs.size !== 1) continue
        const [onlyDir] = dirs
        if (dirToNames.has(onlyDir)) continue
        const menuName = wrapperMenuByFile.get(wrapperPath)
        if (!menuName) continue
        const claimers = claimersByDir.get(onlyDir) ?? new Set()
        claimers.add(menuName)
        claimersByDir.set(onlyDir, claimers)
      }
      for (const [onlyDir, claimers] of claimersByDir) {
        if (claimers.size === 1) {
          dirToNames.set(onlyDir, [[...claimers][0]])
        }
      }
    }
  }

  // 按目录长度降序排列（更具体的目录优先）
  const dirRules = [...dirToNames.entries()]
    .map(([dir, names]) => ({ dir, prefix: `${dir}/`, feature: mergeFeatureNames(names) }))
    .sort((a, b) => b.dir.length - a.dir.length)

  const cache = new Map()

  /**
   * @param {string} file
   * @returns {{scope: 'feature'|'shared'|'global'|'unassigned', feature: string|null, source: string}}
   */
  function ownerOf(file) {
    if (cache.has(file)) return cache.get(file)

    // 1. 全局域（profile.menus global: true）
    const g = globalMatchers.find((m) => m.res.some((re) => re.test(file)))
    if (g) {
      const res = { scope: 'global', feature: g.name, source: 'global' }
      cache.set(file, res)
      return res
    }

    // 2. profile 精确匹配规则（高于默认公共目录约定，例如团队显式把 src/store/modules/order.js 划归订单模块）
    const exactHits = exactRules.filter((r) => r.res.some((re) => re.test(file))).map((r) => r.name)
    // 若同时落在已合并的业务目录规则里，优先使用目录合并后的统一业务域名（如同目录下多菜单合并）
    const dirHit = dirRules.find((r) => file.startsWith(r.prefix) || file === r.dir)
    if (dirHit) {
      const res = { scope: 'feature', feature: dirHit.feature, source: 'profile-dir' }
      cache.set(file, res)
      return res
    }
    if (exactHits.length > 0) {
      const res = { scope: 'feature', feature: mergeFeatureNames(exactHits), source: 'profile-exact' }
      cache.set(file, res)
      return res
    }

    // 3. 共享公共目录
    if (isSharedPath(file)) {
      const res = { scope: 'shared', feature: null, source: 'shared' }
      cache.set(file, res)
      return res
    }

    // 5. 目录约定回退（无 profile 或未登记的新业务目录）
    const conv = inferConventionFeature(file, sourceRoots, containerDirs, containerSet)
    if (conv) {
      const res = { scope: 'feature', feature: conv, source: 'convention' }
      cache.set(file, res)
      return res
    }

    // 6. 源码根目录下的零散入口文件（如 src/main.js、src/App.vue）视为 global
    for (const root of sourceRoots) {
      if (posix.dirname(file) === root) {
        const res = { scope: 'global', feature: 'root-entry', source: 'convention' }
        cache.set(file, res)
        return res
      }
    }

    const res = { scope: 'unassigned', feature: null, source: 'none' }
    cache.set(file, res)
    return res
  }

  function summarize(fileList = files) {
    const byFeature = new Map()
    const counts = { feature: 0, shared: 0, global: 0, unassigned: 0 }
    const unassignedFiles = []
    for (const f of fileList) {
      const o = ownerOf(f)
      counts[o.scope]++
      if (o.scope === 'unassigned') unassignedFiles.push(f)
      if (o.scope === 'feature' && o.feature) {
        const entry = byFeature.get(o.feature) ?? { feature: o.feature, fileCount: 0, source: o.source }
        entry.fileCount++
        byFeature.set(o.feature, entry)
      }
    }
    const features = [...byFeature.values()].sort((a, b) => b.fileCount - a.fileCount || a.feature.localeCompare(b.feature))
    unassignedFiles.sort()
    return { counts, features, unassignedFiles }
  }

  return { ownerOf, summarize }
}
