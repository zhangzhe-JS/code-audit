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
import { findImportRefs, IMPORT_SPEC, resolveSpec } from '../collect/path-refs.js'
import { findGlobImports, globToRegExp } from '../collect/glob-imports.js'
import { codeOf, lineAt, scriptOnly, SFC_EXTENSIONS } from '../collect/source-text.js'
import { findGlobalComponents, findTagUses, templateOnly } from '../collect/global-components.js'
import { findAutoImports, findNameUses } from '../collect/auto-imports.js'
import { loadParser } from '../api/extract.js'

const NON_CODE_ASSET_EXT = /\.(?:css|scss|sass|less|styl|stylus|svg|png|jpe?g|gif|webp|ico|bmp|avif|woff2?|ttf|eot|otf|json|md|txt|html|xml|mp3|mp4|wav|pdf|xlsx?|csv)$/i
const SYNC_IMPORT_KINDS = new Set(['import', 'reexport', 'require', 'regex', 'auto-import'])
const DEFAULT_EXT_ORDER = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '.vue', '.svelte']
const TS_ESM_EXT_MAP = Object.freeze({
  '.js': ['.ts', '.tsx'],
  '.jsx': ['.tsx'],
  '.mjs': ['.mts'],
  '.cjs': ['.cts']
})
const TS_TYPE_ONLY_NODES = new Set([
  'TSTypeAnnotation', 'TSTypeReference', 'TSInterfaceDeclaration', 'TSTypeAliasDeclaration',
  'TSTypeLiteral', 'TSQualifiedName', 'TSTypeParameterDeclaration', 'TSTypeParameterInstantiation',
  'TSDeclareFunction', 'TSModuleDeclaration'
])
const TYPE_ONLY_FIELDS = new Set(['typeAnnotation', 'typeParameters', 'superTypeParameters', 'returnType', 'implements'])

function isLocalOrAliasSpec(spec, aliases) {
  if (spec.startsWith('./') || spec.startsWith('../') || spec.startsWith('/')) return true
  // @/、~/、@@/ 与 Node/Nuxt 子路径导入 #xxx 在 npm 规范中不是第三方包名，未配 aliases 时必须暴露为未解析本地路径而非静默丢弃
  if (spec.startsWith('@/') || spec.startsWith('~/') || spec.startsWith('@@/') || spec.startsWith('#')) return true
  return Object.keys(aliases).some((a) => spec === a || spec.startsWith(`${a}/`))
}

/** 按打包器真实解析优先级唯一命中目标文件（精确路径 > TS ESM .js→.ts 映射 > 同名补扩展名 > 目录 index），避免同名不同后缀同时连边 */
function resolveUniqueTarget(resolved, sourceSet, extensions) {
  if (resolved === null) return null
  if (sourceSet.has(resolved)) return resolved
  // TypeScript ESM / Vite 规范：源码中写 import './foo.js' 可指向磁盘上的 foo.ts / foo.tsx
  const ext = posix.extname(resolved).toLowerCase()
  const mappedExts = TS_ESM_EXT_MAP[ext]
  if (mappedExts) {
    const stem = resolved.slice(0, -ext.length)
    for (const alt of mappedExts) {
      if (sourceSet.has(stem + alt)) return stem + alt
    }
  }
  const exts = extensions.length > 0
    ? [...new Set([...DEFAULT_EXT_ORDER.filter((e) => extensions.includes(e)), ...extensions])]
    : DEFAULT_EXT_ORDER
  for (const e of exts) {
    if (sourceSet.has(resolved + e)) return resolved + e
  }
  for (const e of exts) {
    const idx = `${resolved}/index${e}`
    if (sourceSet.has(idx)) return idx
  }
  return null
}

function collectPatternNames(pat, set) {
  if (!pat || typeof pat !== 'object') return
  if (pat.type === 'Identifier') {
    set.add(pat.name)
  } else if (pat.type === 'ObjectPattern') {
    for (const p of pat.properties ?? []) {
      collectPatternNames(p.type === 'RestElement' ? p.argument : p.value, set)
    }
  } else if (pat.type === 'ArrayPattern') {
    for (const el of pat.elements ?? []) collectPatternNames(el, set)
  } else if (pat.type === 'RestElement') {
    collectPatternNames(pat.argument, set)
  } else if (pat.type === 'AssignmentPattern') {
    collectPatternNames(pat.left, set)
  }
}

/**
 * 基于 AST 作用域查找真实的未声明自由标识符引用（用于 unplugin-auto-import）：
 * 自动跳过字符串字面量、对象属性键 `{ name: 1 }`、成员属性 `obj.name`、TS 类型注解及同名局部变量遮蔽
 */
function findAstFreeIdentifierLines(program, starts, candidateNames) {
  const hits = new Map()
  const topScope = new Set()
  for (const stmt of program?.body ?? []) {
    if (stmt.type === 'ImportDeclaration' && stmt.importKind !== 'type') {
      for (const s of stmt.specifiers ?? []) {
        if (s.importKind !== 'type' && s.local?.name) topScope.add(s.local.name)
      }
    } else if (stmt.type === 'FunctionDeclaration' || stmt.type === 'ClassDeclaration') {
      if (stmt.id?.name) topScope.add(stmt.id.name)
    } else if (stmt.type === 'VariableDeclaration') {
      for (const d of stmt.declarations ?? []) collectPatternNames(d.id, topScope)
    } else if (stmt.type === 'ExportNamedDeclaration' && stmt.declaration) {
      const decl = stmt.declaration
      if ((decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') && decl.id?.name) topScope.add(decl.id.name)
      else if (decl.type === 'VariableDeclaration') {
        for (const d of decl.declarations ?? []) collectPatternNames(d.id, topScope)
      }
    }
  }

  const scopes = [topScope]
  const isDeclared = (name) => {
    for (let i = scopes.length - 1; i >= 0; i--) {
      if (scopes[i].has(name)) return true
    }
    return false
  }

  const visit = (node) => {
    if (!node || typeof node !== 'object' || typeof node.type !== 'string') return
    if (TS_TYPE_ONLY_NODES.has(node.type)) return
    if (node.type === 'ImportDeclaration' || node.type === 'ExportAllDeclaration') return
    if (node.type === 'ExportNamedDeclaration' && !node.declaration) return

    if (node.type === 'Identifier') {
      if (candidateNames.has(node.name) && !isDeclared(node.name) && !hits.has(node.name)) {
        hits.set(node.name, lineOfOffset(starts, node.start ?? 0))
      }
      return
    }

    if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') {
      const fnScope = new Set()
      if (node.id?.name) fnScope.add(node.id.name)
      for (const p of node.params ?? []) collectPatternNames(p, fnScope)
      scopes.push(fnScope)
      visit(node.body)
      scopes.pop()
      return
    }

    if (node.type === 'BlockStatement') {
      const blockScope = new Set()
      for (const s of node.body ?? []) {
        if ((s.type === 'FunctionDeclaration' || s.type === 'ClassDeclaration') && s.id?.name) blockScope.add(s.id.name)
        else if (s.type === 'VariableDeclaration') {
          for (const d of s.declarations ?? []) collectPatternNames(d.id, blockScope)
        }
      }
      scopes.push(blockScope)
      for (const s of node.body ?? []) visit(s)
      scopes.pop()
      return
    }

    if (node.type === 'CatchClause') {
      const catchScope = new Set()
      collectPatternNames(node.param, catchScope)
      scopes.push(catchScope)
      visit(node.body)
      scopes.pop()
      return
    }

    if (node.type === 'VariableDeclarator') {
      visit(node.init)
      return
    }

    if (node.type === 'MemberExpression') {
      visit(node.object)
      if (node.computed) visit(node.property)
      return
    }

    if (node.type === 'Property' || node.type === 'MethodDefinition' || node.type === 'PropertyDefinition') {
      if (node.computed) visit(node.key)
      visit(node.value)
      return
    }

    if (node.type === 'ClassDeclaration' || node.type === 'ClassExpression') {
      visit(node.superClass)
      visit(node.body)
      return
    }

    if (node.type === 'LabeledStatement' || node.type === 'BreakStatement' || node.type === 'ContinueStatement') {
      if (node.body) visit(node.body)
      return
    }

    for (const key of Object.keys(node)) {
      if (key === 'start' || key === 'end' || key === 'type' || key === 'loc' || key === 'raw' || TYPE_ONLY_FIELDS.has(key)) continue
      const val = node[key]
      if (!val) continue
      if (Array.isArray(val)) {
        for (const item of val) {
          if (item && typeof item === 'object' && typeof item.type === 'string') visit(item)
        }
      } else if (typeof val === 'object' && typeof val.type === 'string') {
        visit(val)
      }
    }
  }

  visit(program)
  return { hits, topScope }
}

const stripQueryAndHash = (s) => s.replace(/\?.*$/, '').replace(/(?<=.)#.*$/, '')

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function sfcLang(content) {
  let rank = 0
  let best = 'js'
  const score = { js: 0, jsx: 1, ts: 2, tsx: 3 }
  for (const m of content.matchAll(/<script\b[^>]*\blang\s*=\s*['"]([^'"]+)['"]/gi)) {
    const raw = m[1].toLowerCase()
    const lang = raw === 'tsx' ? 'tsx'
      : (raw === 'ts' || raw === 'typescript') ? 'ts'
        : raw === 'jsx' ? 'jsx' : 'js'
    if (score[lang] > rank) {
      rank = score[lang]
      best = lang
    }
  }
  return best
}

export function langForFile(filePath, content) {
  if (SFC_EXTENSIONS.some((e) => filePath.endsWith(e))) return sfcLang(content)
  const ext = posix.extname(filePath).toLowerCase()
  if (ext === '.tsx') return 'tsx'
  if (ext === '.ts' || ext === '.mts' || ext === '.cts') return 'ts'
  if (ext === '.jsx') return 'jsx'
  return 'js'
}

export function lineStartsOf(code) {
  const starts = [0]
  for (let i = 0; i < code.length; i++) {
    if (code.charCodeAt(i) === 10) starts.push(i + 1)
  }
  return starts
}

export function lineOfOffset(starts, pos) {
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
    return loadParser()
  } catch {
    try {
      return loadParser(findKnip().dir)
    } catch {
      return null
    }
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
      const allTypeSpecifiers = Array.isArray(node.specifiers) &&
        node.specifiers.length > 0 &&
        node.specifiers.every((s) => s.importKind === 'type')
      if (node.importKind !== 'type' && !allTypeSpecifiers && node.source?.value) {
        staticSpecs.push({
          spec: node.source.value,
          line: lineOfOffset(starts, node.start ?? 0),
          kind: 'import'
        })
      }
      continue
    }

    if (node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') {
      const allTypeSpecifiers = node.type === 'ExportNamedDeclaration' &&
        Array.isArray(node.specifiers) &&
        node.specifiers.length > 0 &&
        node.specifiers.every((s) => s.exportKind === 'type')
      if (node.exportKind !== 'type' && !allTypeSpecifiers && node.source?.value) {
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
      node.callee?.type === 'MemberExpression' &&
      !node.callee.computed &&
      node.callee.property?.type === 'Identifier'
    ) {
      const prop = node.callee.property.name
      const isMetaGlob = (prop === 'glob' || prop === 'globEager') && node.callee.object?.type === 'MetaProperty'
      const isRequireContext = prop === 'context' && node.callee.object?.type === 'Identifier' && node.callee.object.name === 'require'
      if (isMetaGlob || isRequireContext) {
        const snippet = typeof node.start === 'number' && typeof node.end === 'number'
          ? code.slice(node.start, Math.min(node.end, node.start + 80)).replace(/\s+/g, ' ').trim()
          : `${isMetaGlob ? 'import.meta.glob' : 'require.context'}(...)`
        dynamicExprs.push({ line: lineOfOffset(starts, node.start ?? 0), expr: snippet })
        continue
      }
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
 * @param {{path: string, content: string}[]} [opts.declarationFiles] .d.ts 声明文件（用于识别全局组件与自动导入）
 * @param {string[]} [opts.extensions]
 * @param {Record<string, string>} [opts.aliases]
 * @param {number} [opts.auditSampleSize]
 */
export function extractAstImports({ files, declarationFiles = [], extensions = [], aliases = {}, auditSampleSize = 5 }) {
  const targets = files.map((f) => f.path)
  const sourceSet = new Set(targets)
  const parser = tryLoadOxcParser()

  const refsByTarget = new Map()
  const outgoing = new Map()
  const syncOutgoing = new Map()
  const parsedPrograms = new Map()
  const parseErrors = []
  const unresolved = []
  const dynamic = []
  const implicitStats = { globalComponentRefs: 0, autoImportRefs: 0, globImportRefs: 0 }

  const addEdge = (from, target, line, kind) => {
    if (target === from) return false
    const refs = refsByTarget.get(target) ?? []
    let added = false
    if (!refs.some((r) => r.from === from && r.line === line)) {
      refs.push({ from, line, kind })
      refsByTarget.set(target, refs)
      added = true
    }
    const out = outgoing.get(from) ?? new Set()
    out.add(target)
    outgoing.set(from, out)
    if (SYNC_IMPORT_KINDS.has(kind)) {
      const syncOut = syncOutgoing.get(from) ?? new Set()
      syncOut.add(target)
      syncOutgoing.set(from, syncOut)
    }
    return added
  }

  // 展开字面量 import.meta.glob 为真实依赖边；成功命中文件的不再视为未知盲区
  const expandLiteralGlobs = () => {
    const { globs } = findGlobImports({ files, aliases })
    if (globs.length === 0) return new Set()
    const bySite = new Map()
    for (const g of globs) {
      const siteKey = `${g.from}\0${g.line}`
      const list = bySite.get(siteKey) ?? []
      list.push(g)
      bySite.set(siteKey, list)
    }
    const resolvedSites = new Set()
    for (const [siteKey, list] of bySite) {
      const from = list[0].from
      const line = list[0].line
      const positives = list.filter((g) => !g.resolved.startsWith('!')).map((g) => globToRegExp(g.resolved))
      const negatives = list.filter((g) => g.resolved.startsWith('!')).map((g) => globToRegExp(g.resolved.slice(1)))
      if (positives.length === 0) continue
      // 纯静态非代码资源（如 import.meta.glob('./svg/*.svg')）不会加载任何源码模块，直接消除动态加载盲区假告警
      const positiveSpecs = list.filter((g) => !g.resolved.startsWith('!'))
      if (positiveSpecs.length > 0 && positiveSpecs.every((g) => NON_CODE_ASSET_EXT.test(g.resolved))) {
        resolvedSites.add(siteKey)
        continue
      }
      const matched = targets.filter((t) => t !== from && positives.some((re) => re.test(t)) && !negatives.some((re) => re.test(t)))
      if (matched.length > 0) {
        resolvedSites.add(siteKey)
        for (const t of matched) {
          if (addEdge(from, t, line, 'glob-import')) implicitStats.globImportRefs++
        }
      }
    }
    return resolvedSites
  }

  // 合并 unplugin-vue-components（全局组件）与 unplugin-auto-import（自动导入）的隐式引用
  const mergeImplicitRefs = (useAstForAutoImports) => {
    if (!Array.isArray(declarationFiles) || declarationFiles.length === 0) return
    const globals = findGlobalComponents({ files: declarationFiles, sourceSet, aliases })
    if (globals.components.size > 0) {
      const tagUses = findTagUses({ files, components: globals.components })
      for (const [target, list] of tagUses) {
        for (const r of list) {
          if (addEdge(r.from, target, r.line, 'global-component')) implicitStats.globalComponentRefs++
        }
      }
    }
    const extList = extensions.length > 0 ? extensions : DEFAULT_EXT_ORDER
    const autos = findAutoImports({ files: declarationFiles, sourceSet, extensions: extList, aliases })
    if (autos.names.size === 0) return

    if (!useAstForAutoImports) {
      const nameUses = findNameUses({ files, names: autos.names })
      for (const [target, list] of nameUses) {
        for (const r of list) {
          if (addEdge(r.from, target, r.line, 'auto-import')) implicitStats.autoImportRefs++
        }
      }
      return
    }

    const candidateNames = new Set(autos.names.keys())
    const tplPatterns = [...autos.names.entries()].map(([name, target]) => ({
      name,
      target,
      // 跳过 HTML 标签名（<name / </name）与字符串引号紧邻文字，仅匹配模板插值/指令表达式中的标识符
      re: new RegExp(`(?<![.<\\/\\w$'"])${escapeRe(name)}(?![\\w$'"])`, 'g')
    }))

    for (const { path, content } of files) {
      let topScope = new Set()
      const parsed = parsedPrograms.get(path)
      if (parsed) {
        const res = findAstFreeIdentifierLines(parsed.program, parsed.starts, candidateNames)
        topScope = res.topScope
        for (const [name, line] of res.hits) {
          const target = autos.names.get(name)
          if (target && target !== path) {
            if (addEdge(path, target, line, 'auto-import')) implicitStats.autoImportRefs++
          }
        }
      }
      if (path.endsWith('.vue')) {
        const tpl = templateOnly(content)
        for (const { name, target, re } of tplPatterns) {
          if (target === path || topScope.has(name)) continue
          const m = re.exec(tpl)
          re.lastIndex = 0
          if (m) {
            const line = lineAt(tpl, m.index)
            if (addEdge(path, target, line, 'auto-import')) implicitStats.autoImportRefs++
          }
        }
      }
    }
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
        const cleaned = stripQueryAndHash(spec)
        if (NON_CODE_ASSET_EXT.test(cleaned)) continue
        const resolved = resolveSpec(spec, path, aliases)
        if (resolveUniqueTarget(resolved, sourceSet, extensions) === null) {
          unresolved.push({ from: path, line: lineAt(code, m.index), spec })
        }
      }
    }
    expandLiteralGlobs()
    mergeImplicitRefs(false)
    for (const refs of refsByTarget.values()) {
      refs.sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : a.line - b.line))
    }
    return {
      engine: 'regex-fallback',
      refsByTarget,
      outgoing,
      syncOutgoing,
      parsedPrograms,
      implicitStats,
      blindSpots: {
        parseErrorsCount: 0,
        parseErrors: [],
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
    // 识别 Vue/Svelte <script src="./logic.ts"> 外部脚本引用（其标签内代码往往为空，需在空判断前处理）
    if (isSfc) {
      for (const m of content.matchAll(/<script\b[^>]*\bsrc\s*=\s*(['"])([^'"]+)\1/gi)) {
        const spec = m[2]
        const line = lineAt(content, m.index)
        const target = resolveUniqueTarget(resolveSpec(spec, path, aliases), sourceSet, extensions)
        if (target) {
          addEdge(path, target, line, 'import')
        } else if (isLocalOrAliasSpec(spec, aliases)) {
          const cleaned = stripQueryAndHash(spec)
          if (!NON_CODE_ASSET_EXT.test(cleaned)) unresolved.push({ from: path, line, spec })
        }
      }
    }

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
    parsedPrograms.set(path, { program: parsed.program, code, starts })
    const { staticSpecs, dynamicExprs } = walkAstImports(parsed.program, code, starts)

    for (const d of dynamicExprs) {
      dynamic.push({ from: path, line: d.line, expr: d.expr })
    }

    for (const item of staticSpecs) {
      const resolved = resolveSpec(item.spec, path, aliases)
      const target = resolveUniqueTarget(resolved, sourceSet, extensions)
      if (target) {
        addEdge(path, target, item.line, item.kind)
      } else if (isLocalOrAliasSpec(item.spec, aliases)) {
        const cleaned = stripQueryAndHash(item.spec)
        if (!NON_CODE_ASSET_EXT.test(cleaned)) {
          unresolved.push({ from: path, line: item.line, spec: item.spec })
        }
      }
    }
  }

  const resolvedGlobSites = expandLiteralGlobs()
  if (resolvedGlobSites.size > 0) {
    for (let i = dynamic.length - 1; i >= 0; i--) {
      if (resolvedGlobSites.has(`${dynamic[i].from}\0${dynamic[i].line}`)) {
        dynamic.splice(i, 1)
      }
    }
  }
  mergeImplicitRefs(true)

  for (const refs of refsByTarget.values()) {
    refs.sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : a.line - b.line))
  }

  return {
    engine: 'oxc-parser',
    refsByTarget,
    outgoing,
    syncOutgoing,
    parsedPrograms,
    implicitStats,
    blindSpots: {
      parseErrorsCount: parseErrors.length,
      parseErrors,
      parseErrorSamples: parseErrors.slice(0, auditSampleSize),
      unresolvedCodeImportsCount: unresolved.length,
      unresolvedSamples: unresolved.slice(0, auditSampleSize),
      dynamicImportsCount: dynamic.length,
      dynamicSamples: dynamic.slice(0, auditSampleSize)
    }
  }
}
