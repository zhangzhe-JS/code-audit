/**
 * 基于 oxc-parser 的 AST 级静态依赖提取器
 *
 * 相比正则扫 import 的升级：
 * - 真正解析 JS/TS/JSX/TSX 及 Vue/Svelte 的 <script> / <script setup> AST
 * - 自动忽略注释、字符串字面量假象和 TypeScript `import type` / `export type`
 * - 同时产出：
 *   1. refsByTarget（供跨业务域私有引用检测）
 *   2. outgoing 邻接表（供共变耦合交叉印证直接/2跳静态依赖）
 *   3. 显式盲区清单（parseErrors / 未解析本地代码 import / 动态拼接 import()）
 */
import { posix } from 'node:path'
import { findKnip } from '../collect/knip.js'
import { buildLookup, findImportRefs, IMPORT_SPEC, resolveSpec } from '../collect/path-refs.js'
import { codeOf, lineAt, scriptOnly, SFC_EXTENSIONS } from '../collect/source-text.js'
import { loadParser } from '../api/extract.js'

const NON_CODE_ASSET_EXT = /\.(?:css|scss|sass|less|styl|stylus|svg|png|jpe?g|gif|webp|ico|bmp|avif|woff2?|ttf|eot|otf|json|md|txt|html|xml|mp3|mp4|wav|pdf|xlsx?|csv)$/i

function isLocalOrAliasSpec(spec, aliases) {
  if (spec.startsWith('./') || spec.startsWith('../') || spec.startsWith('/')) return true
  return Object.keys(aliases).some((a) => spec === a || spec.startsWith(`${a}/`))
}

function sfcLang(content) {
  const m = content.match(/<script\b[^>]*\blang\s*=\s*['"]([^'"]+)['"]/i)
  if (!m) return 'js'
  const raw = m[1].toLowerCase()
  if (raw === 'tsx') return 'tsx'
  if (raw === 'ts' || raw === 'typescript') return 'ts'
  if (raw === 'jsx') return 'jsx'
  return 'js'
}

function langForFile(filePath, content) {
  if (SFC_EXTENSIONS.some((e) => filePath.endsWith(e))) return sfcLang(content)
  const ext = posix.extname(filePath).toLowerCase()
  if (ext === '.tsx') return 'tsx'
  if (ext === '.ts' || ext === '.mts' || ext === '.cts') return 'ts'
  if (ext === '.jsx') return 'jsx'
  return 'js'
}

function lineStartsOf(code) {
  const starts = [0]
  for (let i = 0; i < code.length; i++) {
    if (code.charCodeAt(i) === 10) starts.push(i + 1)
  }
  return starts
}

function lineOfOffset(starts, pos) {
  let lo = 0
  let hi = starts.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (starts[mid] <= pos) lo = mid + 1
    else hi = mid - 1
  }
  return lo
}

function tryLoadOxcParser() {
  try {
    const knip = findKnip()
    return loadParser(knip.dir)
  } catch {
    return null
  }
}

/** 轻量遍历 AST，提取运行时静态 import / reexport / require / dynamic import() */
function walkAstImports(program, code, starts) {
  const staticSpecs = []
  const dynamicExprs = []
  const stack = [program]

  while (stack.length > 0) {
    const node = stack.pop()
    if (!node || typeof node !== 'object') continue

    if (node.type === 'ImportDeclaration') {
      if (node.importKind !== 'type' && node.source?.value) {
        staticSpecs.push({
          spec: node.source.value,
          line: lineOfOffset(starts, node.start ?? 0),
          kind: 'import'
        })
      }
      continue
    }

    if (node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') {
      if (node.exportKind !== 'type' && node.source?.value) {
        staticSpecs.push({
          spec: node.source.value,
          line: lineOfOffset(starts, node.start ?? 0),
          kind: 'reexport'
        })
      }
      continue
    }

    if (node.type === 'ImportExpression') {
      const src = node.source
      const line = lineOfOffset(starts, node.start ?? 0)
      if (src?.type === 'Literal' && typeof src.value === 'string') {
        staticSpecs.push({ spec: src.value, line, kind: 'dynamic-literal' })
      } else if (src?.type === 'TemplateLiteral' && src.expressions?.length === 0 && src.quasis?.length === 1) {
        staticSpecs.push({ spec: src.quasis[0].value.cooked ?? src.quasis[0].value.raw, line, kind: 'dynamic-literal' })
      } else {
        const snippet = typeof node.start === 'number' && typeof node.end === 'number'
          ? code.slice(node.start, Math.min(node.end, node.start + 80)).replace(/\s+/g, ' ').trim()
          : 'import(...)'
        dynamicExprs.push({ line, expr: snippet })
      }
      continue
    }

    if (
      node.type === 'CallExpression' &&
      node.callee?.type === 'Identifier' &&
      node.callee.name === 'require' &&
      node.arguments?.length === 1 &&
      node.arguments[0]?.type === 'Literal' &&
      typeof node.arguments[0].value === 'string'
    ) {
      staticSpecs.push({
        spec: node.arguments[0].value,
        line: lineOfOffset(starts, node.start ?? 0),
        kind: 'require'
      })
    }

    for (const key of Object.keys(node)) {
      if (key === 'start' || key === 'end' || key === 'type') continue
      const val = node[key]
      if (!val) continue
      if (Array.isArray(val)) {
        for (let i = val.length - 1; i >= 0; i--) {
          if (val[i] && typeof val[i] === 'object' && typeof val[i].type === 'string') stack.push(val[i])
        }
      } else if (typeof val === 'object' && typeof val.type === 'string') {
        stack.push(val)
      }
    }
  }

  return { staticSpecs, dynamicExprs }
}

/**
 * 提取所有源码文件的静态依赖图与解析盲区
 * @param {object} opts
 * @param {{path: string, content: string}[]} opts.files
 * @param {Record<string, string>} [opts.aliases]
 * @param {number} [opts.auditSampleSize]
 */
export function extractAstImports({ files, aliases = {}, auditSampleSize = 5 }) {
  const targets = files.map((f) => f.path)
  const lookup = buildLookup(targets)
  const parser = tryLoadOxcParser()

  const refsByTarget = new Map()
  const outgoing = new Map()
  const parseErrors = []
  const unresolved = []
  const dynamic = []

  const addEdge = (from, target, line, kind) => {
    if (target === from) return
    const refs = refsByTarget.get(target) ?? []
    if (!refs.some((r) => r.from === from && r.line === line)) {
      refs.push({ from, line, kind })
      refsByTarget.set(target, refs)
    }
    const out = outgoing.get(from) ?? new Set()
    out.add(target)
    outgoing.set(from, out)
  }

  if (!parser) {
    // 降级模式：环境没有 oxc-parser 时回退到正则提取
    const fallbackRefs = findImportRefs({ files, targets, aliases })
    for (const [target, list] of fallbackRefs) {
      for (const r of list) addEdge(r.from, target, r.line, 'regex')
    }
    for (const { path, content } of files) {
      const code = codeOf(path, content)
      for (const m of code.matchAll(IMPORT_SPEC)) {
        const spec = m[2] ?? m[4]
        if (!spec || spec.includes('${') || !isLocalOrAliasSpec(spec, aliases)) continue
        const cleaned = spec.replace(/[?#].*$/, '')
        if (NON_CODE_ASSET_EXT.test(cleaned)) continue
        const resolved = resolveSpec(spec, path, aliases)
        if (resolved === null || !lookup.has(resolved)) {
          unresolved.push({ from: path, line: lineAt(code, m.index), spec })
        }
      }
    }
    return {
      engine: 'regex-fallback',
      refsByTarget,
      outgoing,
      blindSpots: {
        parseErrorsCount: 0,
        parseErrorSamples: [],
        unresolvedCodeImportsCount: unresolved.length,
        unresolvedSamples: unresolved.slice(0, auditSampleSize),
        dynamicImportsCount: 0,
        dynamicSamples: []
      }
    }
  }

  for (const { path, content } of files) {
    const isSfc = SFC_EXTENSIONS.some((e) => path.endsWith(e))
    const code = isSfc ? scriptOnly(content) : content
    if (!code.trim()) continue

    const lang = langForFile(path, content)
    const fakeFilename = isSfc ? `${path}.${lang}` : path
    let parsed
    try {
      parsed = parser.parseSync(fakeFilename, code, { lang })
    } catch (e) {
      parseErrors.push({ file: path, message: e?.message ?? String(e) })
      continue
    }

    if (parsed.errors?.length > 0) {
      parseErrors.push({ file: path, message: parsed.errors[0].message ?? 'AST 解析错误' })
    }
    if (!parsed.program) continue

    const starts = lineStartsOf(code)
    const { staticSpecs, dynamicExprs } = walkAstImports(parsed.program, code, starts)

    for (const d of dynamicExprs) {
      dynamic.push({ from: path, line: d.line, expr: d.expr })
    }

    for (const item of staticSpecs) {
      const resolved = resolveSpec(item.spec, path, aliases)
      const matched = resolved === null ? [] : (lookup.get(resolved) ?? [])
      if (matched.length > 0) {
        for (const target of matched) addEdge(path, target, item.line, item.kind)
      } else if (isLocalOrAliasSpec(item.spec, aliases)) {
        const cleaned = item.spec.replace(/[?#].*$/, '')
        if (!NON_CODE_ASSET_EXT.test(cleaned)) {
          unresolved.push({ from: path, line: item.line, spec: item.spec })
        }
      }
    }
  }

  for (const refs of refsByTarget.values()) {
    refs.sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : a.line - b.line))
  }

  return {
    engine: 'oxc-parser',
    refsByTarget,
    outgoing,
    blindSpots: {
      parseErrorsCount: parseErrors.length,
      parseErrorSamples: parseErrors.slice(0, auditSampleSize),
      unresolvedCodeImportsCount: unresolved.length,
      unresolvedSamples: unresolved.slice(0, auditSampleSize),
      dynamicImportsCount: dynamic.length,
      dynamicSamples: dynamic.slice(0, auditSampleSize)
    }
  }
}
