/**
 * 隔离恢复：把 _deprecated（隔离区）里的文件安全放回原位置
 *
 * - 自动读取文件头注释里的「原路径：...」；没有头注释时按隔离目录约定反推原路径（也支持 --to 手动指定）
 * - 自动移除隔离头注释（不动普通 JSDoc），自动修正相对 import 路径
 * - 使用 git mv 移回原路径（保留完整 git 历史，改名暂存），内容改动与 README 更新不暂存，由开发人员审阅后提交
 * - 若隔离目录有 README.md，自动在「## 已恢复」下登记恢复日期与路径
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs'
import { dirname, join, posix } from 'node:path'
import { DEFAULT_CONFIG, isQuarantinedPath } from '../core/config.js'
import { git } from '../history/git.js'
import { makeLocator, rewriteRelativePaths } from './rewrite.js'

/**
 * 提取文件顶部可能存在的隔离头注释块（跳过开头的 #! 或 frontmatter ---）
 * 只识别包含隔离标记（原路径： / [DEPRECATED] / [code-audit]）的注释块，不误删普通注释
 */
export function extractQuarantineHeader(content) {
  let prefixEnd = 0
  if (content.startsWith('#!')) {
    const nl = content.indexOf('\n')
    prefixEnd = nl < 0 ? content.length : nl + 1
  } else if (content.startsWith('---\n')) {
    const end = content.indexOf('\n---', 4)
    if (end >= 0) {
      const nl = content.indexOf('\n', end + 4)
      prefixEnd = nl < 0 ? content.length : nl + 1
    }
  }
  const rest = content.slice(prefixEnd)
  let match = null
  if (rest.startsWith('/**')) {
    match = rest.match(/^\/\*\*[\s\S]*?\*\/\r?\n?/)
  } else if (rest.startsWith('<!--')) {
    match = rest.match(/^<!--[\s\S]*?-->\r?\n?/)
  }
  if (!match) return null
  const block = match[0]
  if (!/(原路径[：:]|\[DEPRECATED\]|\[code-audit\])/.test(block)) return null
  return { start: prefixEnd, end: prefixEnd + block.length, block }
}

/** 从隔离头注释里解析「原路径：...」 */
export function parseOriginalPath(content) {
  const header = extractQuarantineHeader(content)
  if (!header) return null
  const m = header.block.match(/原路径[：:]\s*([^\s（(]+)/)
  if (!m) return null
  const p = m[1].replace(/\\/g, '/').trim()
  if (!p || p.startsWith('/') || p.split('/').includes('..')) return null
  return p
}

/** 移除文件顶部的隔离头注释；不是隔离头注释时原样返回 */
export function stripQuarantineHeader(content) {
  const header = extractQuarantineHeader(content)
  if (!header) return { content, stripped: false }
  return {
    content: content.slice(0, header.start) + content.slice(header.end),
    stripped: true
  }
}

/** 根据隔离配置反推原路径（兜底用） */
export function inferOriginalPath(filePath, config = DEFAULT_CONFIG) {
  const q = config.quarantine ?? DEFAULT_CONFIG.quarantine
  if (q.layout === 'central') {
    const dir = q.dir ?? `${config.sourceRoots[0]}/${q.dirName}`
    const base = q.base ?? config.sourceRoots[0]
    if (filePath.startsWith(`${dir}/`)) {
      return posix.join(base, filePath.slice(dir.length + 1))
    }
  }
  const parts = filePath.split('/')
  const idx = parts.lastIndexOf(q.dirName)
  if (idx < 0 || idx === parts.length - 1) return null
  const restored = [...parts.slice(0, idx), ...parts.slice(idx + 1)].join('/')
  return restored || null
}

/** 找到文件所属的隔离目录（用来定位 README.md） */
export function quarantineDirOf(filePath, config = DEFAULT_CONFIG) {
  const q = config.quarantine ?? DEFAULT_CONFIG.quarantine
  if (q.layout === 'central') {
    const dir = q.dir ?? `${config.sourceRoots[0]}/${q.dirName}`
    if (filePath.startsWith(`${dir}/`)) return dir
  }
  const parts = filePath.split('/')
  const idx = parts.lastIndexOf(q.dirName)
  if (idx < 0) return null
  return parts.slice(0, idx + 1).join('/')
}

/**
 * 生成恢复计划（只算不改）
 */
export function buildRestorePlan({ targets, files, readFile, config = DEFAULT_CONFIG, toOverride } = {}) {
  const fileSet = new Set(files)
  if (!Array.isArray(targets) || targets.length === 0) {
    throw new Error('请至少指定一个要恢复的文件（--file <路径>）')
  }
  if (toOverride && targets.length > 1) {
    throw new Error('恢复多个文件时不能同时指定 --to')
  }

  const normalizedTargets = [...new Set(targets.map((t) => t.replace(/\\/g, '/').replace(/^\.\//, '')))]
  const pairs = []
  const targetTos = new Set()

  for (const from of normalizedTargets) {
    if (!fileSet.has(from)) {
      throw new Error(`仓库里找不到要恢复的文件：${from}`)
    }
    if (!isQuarantinedPath(from, config)) {
      throw new Error(`文件不在隔离目录（${config.quarantine.dirName}）中，无需恢复：${from}`)
    }
    const content = readFile(from)
    const fromHeader = parseOriginalPath(content)
    const inferred = inferOriginalPath(from, config)
    const to = toOverride ? toOverride.replace(/\\/g, '/').replace(/^\.\//, '') : (fromHeader ?? inferred)
    if (!to || to.startsWith('/') || to.split('/').includes('..')) {
      throw new Error(`无法确定 ${from} 的恢复目标路径，请用 --to <原路径> 手动指定`)
    }
    if (fileSet.has(to)) {
      throw new Error(`目标位置已存在同名文件，无法覆盖：${to}`)
    }
    if (targetTos.has(to)) {
      throw new Error(`多个文件都试图恢复到同一路径：${to}`)
    }
    targetTos.add(to)
    pairs.push({
      from,
      to,
      source: toOverride ? 'manual' : fromHeader ? 'header' : 'inferred',
      content
    })
  }

  const moved = new Map(pairs.map((p) => [p.from, p.to]))
  const locate = makeLocator(new Set([...fileSet, ...targetTos]), config.extensions)

  const moves = pairs.map((p) => {
    const { content: noHeader, stripped } = stripQuarantineHeader(p.content)
    const { changes, unresolved } = rewriteRelativePaths({
      content: noHeader,
      from: p.from,
      to: p.to,
      moved,
      aliases: config.aliases,
      locate
    })
    return {
      from: p.from,
      to: p.to,
      source: p.source,
      headerStripped: stripped,
      changes,
      unresolved
    }
  })

  // 关联隔离目录的 README.md（仅更新已存在的）
  const byReadme = new Map()
  for (const m of moves) {
    const dir = quarantineDirOf(m.from, config)
    if (!dir) continue
    const readmePath = `${dir}/README.md`
    if (fileSet.has(readmePath)) {
      byReadme.set(readmePath, [...(byReadme.get(readmePath) ?? []), m])
    }
  }
  const readmes = [...byReadme].map(([path, ms]) => ({ path, moves: ms }))

  return { moves, readmes }
}

/** 更新隔离目录 README.md 中的「## 已恢复」记录 */
export function appendRestoredToReadme(existing, moves, restoredAt) {
  const entries = moves.map((m) => `- ${restoredAt}：\`${m.from}\` → \`${m.to}\``)
  const block = entries.join('\n')
  const headingRe = /^## 已恢复[ \t]*$/m
  const match = existing.match(headingRe)
  if (!match) {
    const sep = existing.endsWith('\n') ? '\n' : '\n\n'
    return `${existing}${sep}## 已恢复\n\n${block}\n`
  }
  const afterHeadingIdx = match.index + match[0].length
  const rest = existing.slice(afterHeadingIdx)
  // 如果下面只有「（暂无）」，直接替换掉
  const placeholder = rest.match(/^\r?\n\r?\n（暂无）\r?\n?/)
  if (placeholder) {
    return `${existing.slice(0, afterHeadingIdx)}\n\n${block}\n${rest.slice(placeholder[0].length)}`
  }
  // 找到下一个 ## 标题或文件结尾，在其前面追加
  const nextHeading = rest.search(/\r?\n## /)
  if (nextHeading < 0) {
    const sep = existing.endsWith('\n') ? '' : '\n'
    return `${existing}${sep}${block}\n`
  }
  const insertAt = afterHeadingIdx + nextHeading
  return `${existing.slice(0, insertAt)}\n${block}${existing.slice(insertAt)}`
}

/**
 * 执行恢复计划：只改工作区，不建分支、不提交；出错自动回滚
 */
export function applyRestorePlan({ root, plan, config = DEFAULT_CONFIG, restoredAt, log = () => {} }) {
  if (plan.moves.length === 0) throw new Error('没有要恢复的文件')
  const dirty = git(root, ['status', '--porcelain', '--untracked-files=no'])
  if (dirty) throw new Error(`目标项目的工作区有未提交的改动，为避免回滚误清工作区，请先提交或暂存后再恢复：\n${dirty}`)
  const createdDirs = []
  const originals = new Map()
  const result = { moved: [], rewrites: [], headersStripped: [], readmes: [] }

  try {
    for (const m of plan.moves) {
      assertNoSymlink(root, m.from)
      assertNoSymlink(root, m.to, { allowMissing: true })
    }

    // 1. git mv 移回原路径（已暂存，保留 git 历史）
    for (const m of plan.moves) {
      createdDirs.push(...missingDirs(root, dirname(m.to)))
      mkdirSync(dirname(join(root, m.to)), { recursive: true })
      git(root, ['mv', '--', m.from, m.to])
      result.moved.push({ from: m.from, to: m.to })
    }
    log(`恢复 ${result.moved.length} 个文件（git mv，已暂存）`)

    // 2. 移除隔离头注释 + 修正相对路径（未暂存）
    const files = new Set(git(root, ['ls-files', '-z'], { raw: true }).split('\0').filter(Boolean))
    const moved = new Map(plan.moves.map((m) => [m.from, m.to]))
    const locate = makeLocator(new Set([...files, ...moved.keys()]), config.extensions)

    for (const m of plan.moves) {
      const p = join(root, m.to)
      const before = utf8Text(readFileSync(p), m.to)
      const { content: noHeader, stripped } = stripQuarantineHeader(before)
      const r = rewriteRelativePaths({ content: noHeader, from: m.from, to: m.to, moved, aliases: config.aliases, locate })
      if (stripped) result.headersStripped.push(m.to)
      result.rewrites.push(...r.changes.map((c) => ({ file: m.to, ...c })))
      if (r.content !== before) writeFileSync(p, r.content, 'utf8')
    }

    // 3. 更新隔离目录 README.md（登记到「## 已恢复」）
    for (const r of plan.readmes) {
      assertNoSymlink(root, r.path)
      const readmePath = join(root, r.path)
      if (!existsSync(readmePath)) continue
      const before = readFileSync(readmePath, 'utf8')
      originals.set(readmePath, before)
      writeFileSync(readmePath, appendRestoredToReadme(before, r.moves, restoredAt), 'utf8')
      result.readmes.push(r.path)
    }

    // 4. 清理移走后变空的隔离目录（只删空目录，不删 README）
    for (const m of plan.moves) {
      pruneEmptyDirs(root, dirname(m.from))
    }

    return result
  } catch (e) {
    rollback(root, { createdDirs, originals })
    throw new Error(`恢复没有完成，已撤回，目标项目和执行前一样：\n${e.message}`)
  }
}

function rollback(root, { createdDirs, originals }) {
  try {
    git(root, ['reset', '--hard', 'HEAD'])
    for (const [f, content] of originals) writeFileSync(f, content, 'utf8')
    for (const d of [...createdDirs].reverse()) {
      const p = join(root, d)
      if (existsSync(p) && readdirSync(p).length === 0) rmdirSync(p)
    }
  } catch (e) {
    throw new Error(`撤回时出错，请手动检查目标项目（git status）：${e.message}`)
  }
}

function missingDirs(root, dir) {
  const out = []
  let d = dir
  while (d && d !== '.' && !existsSync(join(root, d))) {
    out.unshift(d)
    d = dirname(d)
  }
  return out
}

function pruneEmptyDirs(root, dir) {
  let d = dir
  while (d && d !== '.') {
    const full = join(root, d)
    if (!existsSync(full)) break
    if (readdirSync(full).length > 0) break
    rmdirSync(full)
    d = dirname(d)
  }
}

function utf8Text(buffer, file) {
  const text = buffer.toString('utf8')
  if (!buffer.equals(Buffer.from(text, 'utf8'))) throw new Error(`文件不是可逆 UTF-8，不能安全改写恢复内容：${file}`)
  return text
}

function assertNoSymlink(root, relPath, { allowMissing = false } = {}) {
  const parts = relPath.split('/')
  for (let i = 1; i <= parts.length; i++) {
    const p = join(root, ...parts.slice(0, i))
    if (!existsSync(p)) {
      if (allowMissing) return
      return
    }
    if (lstatSync(p).isSymbolicLink()) {
      throw new Error(`路径包含符号链接，停止操作：${parts.slice(0, i).join('/')}`)
    }
  }
}
