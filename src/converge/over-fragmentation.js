/**
 * P0-b：过度拆分 / 一次性碎文件 / 空壳转发层检测（Over-fragmentation）
 *
 * 专门针对 AI 写代码的典型病灶：把一个页面拆成十几个只用一次的微型组件、
 * 一次性 Mixin / Adapter / Hook，以及只做一层透传的空壳转发文件。
 *
 * 输出三类高确定性信号（全部基于静态引用图 + 代码行数 + 轻量结构判断）：
 * 1. fragmentedParents：独占 >= 3 个一次性子文件的“被拆碎父文件”（最高价值，直击跳转成本）
 * 2. singleUseFiles：全仓仅被 1 个文件引用的微型组件 / 一次性 Mixin / Adapter / Hook
 * 3. thinWrappers：纯转发 / 空壳包装文件（排除路由入口壳与目录 index 汇总文件）
 */
import { posix } from 'node:path'
import { SFC_EXTENSIONS, scriptOnly } from '../collect/source-text.js'
import { templateOnly } from '../collect/global-components.js'
import { stripComments } from '../collect/strip-comments.js'
import { globToRegExp } from '../collect/glob-imports.js'

import { DEFAULT_SPECIAL_FRAGMENT_PATTERNS } from './config.js'

const DATA_ONLY_PATH_RE = /(?:^|\/)(?:constants?|enums?|types?|typings|i18n|locales?|mocks?|styles?|assets|icons?|config)\b|\.(?:constants?|enum|types?|d)\.[jt]s$/i
const ROUTER_OR_REGISTRY_PARENT_RE = /(?:^|\/)(?:router|routers|routes|plugins?|directives?|bootstrap|stores?)\//i
const GLOBAL_COMP_INDEX_RE = /(?:^|\/)components\/index\.[mc]?[jt]sx?$/i
const HOOK_FILE_RE = /(?:^|\/)use[A-Z][^/]*\.[jt]sx?$/
const INDEX_BASENAME_RE = /^index\.[a-z]+$/i

function countNonEmptyTextLines(text) {
  let count = 0
  for (const line of text.split(/\r?\n/)) {
    if (line.trim()) count++
  }
  return count
}

/** 统计真实有效代码行数：去注释，且单文件组件自动剥离 <style> 样式块，防止大段 CSS 扭曲逻辑体积判断 */
function countEffectiveCodeLines(filePath, content) {
  if (SFC_EXTENSIONS.some((e) => filePath.endsWith(e))) {
    const tpl = templateOnly(content)
    const script = stripComments(scriptOnly(content))
    return countNonEmptyTextLines(tpl) + countNonEmptyTextLines(script)
  }
  return countNonEmptyTextLines(stripComments(content))
}

/** 判断 JS/TS 文件是否为纯聚合 Barrel（仅含 import + export { ... } / export * from / export default { ... }，无业务逻辑） */
function isPureBarrelProgram(program) {
  const body = program?.body ?? []
  if (body.length === 0) return false
  let hasExport = false
  for (const stmt of body) {
    if (stmt.type === 'ImportDeclaration') continue
    if (stmt.type === 'ExportAllDeclaration') {
      hasExport = true
      continue
    }
    if (stmt.type === 'ExportNamedDeclaration' && !stmt.declaration) {
      hasExport = true
      continue
    }
    if (stmt.type === 'ExportDefaultDeclaration') {
      const d = stmt.declaration
      if (d?.type === 'Identifier' || (d?.type === 'ObjectExpression' && (d.properties ?? []).every((p) => p.type === 'Property' && p.value?.type === 'Identifier'))) {
        hasExport = true
        continue
      }
    }
    return false
  }
  return hasExport
}

/** 用 AST 精确判定函数体是否仅把入参原样透传给已导入的函数（不构造对象/数组配置，避免误伤 defineStore / schema 工厂） */
function isPurePassThroughProgram(program) {
  const body = program?.body ?? []
  if (body.length === 0) return false
  const importedLocals = new Set()
  let exportedCount = 0

  const isForwardedCall = (expr) => {
    if (!expr || expr.type !== 'CallExpression') return false
    const isImportedCallee = expr.callee?.type === 'Identifier' && importedLocals.has(expr.callee.name)
    if (!isImportedCallee) return false
    return (expr.arguments ?? []).every((arg) =>
      arg.type === 'Identifier' ||
      (arg.type === 'SpreadElement' && arg.argument?.type === 'Identifier')
    )
  }

  const isPassThroughFn = (fnNode) => {
    if (!fnNode || (fnNode.type !== 'ArrowFunctionExpression' && fnNode.type !== 'FunctionExpression' && fnNode.type !== 'FunctionDeclaration')) {
      return false
    }
    if (fnNode.body?.type === 'CallExpression') return isForwardedCall(fnNode.body)
    if (fnNode.body?.type === 'BlockStatement' && fnNode.body.body?.length === 1 && fnNode.body.body[0].type === 'ReturnStatement') {
      return isForwardedCall(fnNode.body.body[0].argument)
    }
    return false
  }

  for (const stmt of body) {
    if (stmt.type === 'ImportDeclaration') {
      for (const s of stmt.specifiers ?? []) {
        if (s.local?.name) importedLocals.add(s.local.name)
      }
      continue
    }
    if (stmt.type === 'ExportDefaultDeclaration') {
      exportedCount++
      const decl = stmt.declaration
      if (decl?.type === 'Identifier' && importedLocals.has(decl.name)) continue
      if (isPassThroughFn(decl)) continue
      return false
    }
    if (stmt.type === 'ExportNamedDeclaration' && stmt.declaration) {
      const decl = stmt.declaration
      if (decl.type === 'FunctionDeclaration' && isPassThroughFn(decl)) {
        exportedCount++
        continue
      }
      if (decl.type === 'VariableDeclaration' && decl.declarations?.length > 0 && decl.declarations.every((d) => isPassThroughFn(d.init))) {
        exportedCount += decl.declarations.length
        continue
      }
      return false
    }
    return false
  }
  return exportedCount > 0 && exportedCount <= 2
}

function classifyRole(filePath) {
  const base = posix.basename(filePath)
  if (/mixin/i.test(base) || /\/mixins?\//i.test(filePath)) return 'Mixin'
  if (/adapter/i.test(base) || /\/adapters?\//i.test(filePath)) return 'Adapter'
  if (HOOK_FILE_RE.test(filePath) || /\/(?:hooks|composables)\//i.test(filePath)) return 'Hook/Composable'
  if (SFC_EXTENSIONS.some((e) => filePath.endsWith(e)) || /\.[jt]sx$/i.test(filePath)) return '组件'
  if (/helper|util|codec|mapper|payload|formatter/i.test(base)) return '辅助工具'
  return '模块'
}

/** 轻量判断是否为纯透传/空壳转发文件 */
function detectThinWrapper({ path, content, effectiveLines, maxLines, outgoingCount, program = null }) {
  if (effectiveLines > maxLines) return null
  if (INDEX_BASENAME_RE.test(posix.basename(path))) return null
  if (DATA_ONLY_PATH_RE.test(path)) return null

  const isSfc = SFC_EXTENSIONS.some((e) => path.endsWith(e))
  if (isSfc) {
    // Vue 空壳组件：仅导入 1 个子组件，无自身逻辑/模板控制流，模板极短
    if (outgoingCount !== 1) return null
    const script = stripComments(scriptOnly(content))
    const hasLogic = /\b(?:methods|computed|watch|data\s*\(|created\s*\(|mounted\s*\(|setup\s*\(|mixins\s*:|emits\s*:|props\s*:|defineProps|defineEmits|ref\s*\(|reactive\s*\(|computed\s*\(|provide\s*\(|inject\s*\(|onMounted\s*\(|onBeforeMount\s*\(|watchEffect\s*\(|useStore\s*\(|useRouter\s*\()\b/.test(script)
    if (hasLogic) return null
    const tplBody = templateOnly(content)
    if (/\bv-(?:if|else-if|else|for|show)\b/.test(tplBody)) return null
    const tplLines = countNonEmptyTextLines(tplBody)
    if (tplLines > 0 && tplLines <= 10) {
      return { reason: `纯透传壳组件（仅 ${effectiveLines} 行，无自身状态/方法，仅包了一层子组件）` }
    }
    return null
  }

  // JS/TS 纯 re-export 或单句转发层（用 stripComments 避免破坏字符串里的 https://）
  const stripped = stripComments(content).trim()
  if (!stripped) return null

  // 全部语句都是 export ... from '...'（支持多行花括号 re-export）
  const allReexport = /^(?:export\s+(?:\*(?:\s+as\s+\w+)?|\{[^}]*\})\s+from\s+['"][^'"]+['"]\s*;?\s*)+$/.test(stripped)
  if (allReexport && outgoingCount === 1) {
    return { reason: `纯转发文件（仅 ${effectiveLines} 行，原样 re-export 另一个文件）` }
  }

  // 基于 AST 精确判定纯入参透传包装（避免把 defineStore、表单 Schema、预配置工厂误判为空壳）
  if (outgoingCount === 1 && effectiveLines <= 12 && program && isPurePassThroughProgram(program)) {
    return { reason: `极薄透传包装层（仅 ${effectiveLines} 行，仅原样转发入参至下游函数）` }
  }

  return null
}

/**
 * 执行过度拆分与空壳层检测
 * @param {object} opts
 * @param {{path: string, content: string}[]} opts.files
 * @param {Map<string, {from: string, line: number}[]>} opts.refsByTarget
 * @param {Map<string, Set<string>>} opts.outgoing
 * @param {(file: string) => {scope: string, feature: string|null}} opts.ownerOf
 * @param {object} opts.config
 * @param {object} opts.convergeConfig
 */
export function analyzeOverFragmentation({
  files,
  refsByTarget,
  outgoing,
  parsedPrograms = null,
  ownerOf,
  config = {},
  convergeConfig,
  deadFiles = null
}) {
  const {
    microFileMaxLines = 60,
    singleUseSpecialMaxLines = 200,
    fragmentedParentMinChildren = 3,
    thinWrapperMaxLines = 25,
    specialFragmentPatterns = DEFAULT_SPECIAL_FRAGMENT_PATTERNS,
    ignore = null
  } = convergeConfig

  const thinWrapperIgnoreMatchers = (ignore?.thinWrappers ?? []).map((pattern) => ({ pattern, re: globToRegExp(pattern) }))
  const singleUseIgnoreMatchers = (ignore?.singleUseFiles ?? []).map((pattern) => ({ pattern, re: globToRegExp(pattern) }))
  const matchIgnore = (matchers, filePath) => matchers.find((m) => m.re.test(filePath))?.pattern ?? null

  // 路由菜单与项目入口显式登记的文件不判成碎文件或空壳层
  const menuEntryRes = [
    ...(config.entries ?? []).map(globToRegExp),
    ...(config.menus ?? [])
      .filter((m) => !m.global)
      .flatMap((m) => m.files.map(globToRegExp))
  ]
  const isMenuEntry = (filePath) => menuEntryRes.some((re) => re.test(filePath))
  const liveImportersOf = (target) => [
    ...new Set(
      (refsByTarget.get(target) ?? [])
        .filter((r) => !deadFiles?.get(r.from)?.confirmedDead)
        .map((r) => r.from)
    )
  ]

  const singleUseFiles = []
  const thinWrappers = []
  const ignoredThinWrappers = []
  const ignoredSingleUseFiles = []
  const childrenByParent = new Map()

  for (const { path, content } of files) {
    if (deadFiles?.get(path)?.confirmedDead) continue
    const owner = ownerOf(path)
    if (owner.scope === 'global') continue
    if (isMenuEntry(path)) continue

    const effectiveLines = countEffectiveCodeLines(path, content)
    const liveRefs = (refsByTarget.get(path) ?? []).filter((r) => !deadFiles?.get(r.from)?.confirmedDead)
    const uniqueImporters = [...new Set(liveRefs.map((r) => r.from))]
    const outCount = outgoing.get(path)?.size ?? 0
    const role = classifyRole(path)

    // 1. 空壳/纯透传包装检测
    const wrapper = detectThinWrapper({
      path,
      content,
      effectiveLines,
      maxLines: thinWrapperMaxLines,
      outgoingCount: outCount,
      program: parsedPrograms?.get(path)?.program ?? null
    })
    if (wrapper) {
      const wrapperItem = {
        file: path,
        role,
        feature: owner.feature ?? owner.scope,
        effectiveLines,
        importerCount: uniqueImporters.length,
        importers: uniqueImporters,
        targets: [...(outgoing.get(path) ?? [])],
        reason: wrapper.reason
      }
      const matchedPattern = matchIgnore(thinWrapperIgnoreMatchers, path)
      if (matchedPattern) {
        ignoredThinWrappers.push({ ...wrapperItem, matchedPattern })
      } else {
        thinWrappers.push(wrapperItem)
      }
    }

    // 2. 单处引用碎文件检测（排除纯数据常量文件与入口 index 文件）
    if (uniqueImporters.length !== 1) continue
    if (DATA_ONLY_PATH_RE.test(path)) continue
    if (INDEX_BASENAME_RE.test(posix.basename(path))) continue

    const isSpecial = role === 'Mixin' || role === 'Adapter' || role === 'Hook/Composable' || specialFragmentPatterns.some((re) => re.test(path))
    const isMicro = effectiveLines <= microFileMaxLines
    const isSingleUseSpecial = isSpecial && effectiveLines <= singleUseSpecialMaxLines

    if (!isMicro && !isSingleUseSpecial) continue

    const parent = uniqueImporters[0]
    // 排除被路由配置表、全局插件/指令/全局组件注册器挂载的页面或组件（不能反向内联合并进路由表/注册器）
    const parentOwner = ownerOf(parent)
    if (
      parentOwner.scope === 'global' ||
      ROUTER_OR_REGISTRY_PARENT_RE.test(parent) ||
      GLOBAL_COMP_INDEX_RE.test(parent)
    ) {
      continue
    }
    // 排除由对外 Barrel（含一步 `export ... from` 或两步 `import X; export { X }` 聚合桶）暴露的子组件/子模块
    const isOneStepReexport = liveRefs.length > 0 && liveRefs.every((r) => r.kind === 'reexport')
    const isTwoStepBarrel = INDEX_BASENAME_RE.test(posix.basename(parent)) && isPureBarrelProgram(parsedPrograms?.get(parent)?.program)
    if (isOneStepReexport || isTwoStepBarrel) {
      const barrelImporters = liveImportersOf(parent)
      if (barrelImporters.length !== 1) continue
    }
    const sameDir = posix.dirname(parent) === posix.dirname(path)
    const item = {
      file: path,
      role,
      feature: owner.feature ?? owner.scope,
      effectiveLines,
      parent,
      sameDir,
      category: isMicro ? 'micro' : 'single-use-abstraction',
      reason: isMicro
        ? `仅 ${effectiveLines} 行的微型${role}，全仓只被 1 个文件引用`
        : `一次性 ${role}（${effectiveLines} 行），全仓只被 1 个文件引用，未形成复用`
    }
    const matchedSingleUsePattern = matchIgnore(singleUseIgnoreMatchers, path)
    if (matchedSingleUsePattern) {
      ignoredSingleUseFiles.push({ ...item, matchedPattern: matchedSingleUsePattern })
      continue
    }

    singleUseFiles.push(item)

    const list = childrenByParent.get(parent) ?? []
    list.push(item)
    childrenByParent.set(parent, list)
  }

  singleUseFiles.sort((a, b) =>
    a.effectiveLines - b.effectiveLines ||
    a.file.localeCompare(b.file)
  )

  thinWrappers.sort((a, b) =>
    a.effectiveLines - b.effectiveLines ||
    a.file.localeCompare(b.file)
  )

  // 3. 按父文件聚合：揪出被拆得最碎的“碎片父文件”
  const fragmentedParents = [...childrenByParent.entries()]
    .filter(([, children]) => children.length >= fragmentedParentMinChildren)
    .map(([parent, children]) => {
      const owner = ownerOf(parent)
      const totalChildLines = children.reduce((s, c) => s + c.effectiveLines, 0)
      const roleCounts = {}
      for (const c of children) roleCounts[c.role] = (roleCounts[c.role] ?? 0) + 1
      return {
        parent,
        feature: owner.feature ?? owner.scope,
        childCount: children.length,
        totalChildLines,
        roleCounts,
        children: children.sort((a, b) => a.effectiveLines - b.effectiveLines)
      }
    })
    .sort((a, b) => b.childCount - a.childCount || a.totalChildLines - b.totalChildLines)

  const byRole = {}
  for (const f of singleUseFiles) byRole[f.role] = (byRole[f.role] ?? 0) + 1

  return {
    options: {
      microFileMaxLines,
      singleUseSpecialMaxLines,
      fragmentedParentMinChildren,
      thinWrapperMaxLines
    },
    summary: {
      singleUseCount: singleUseFiles.length,
      microCount: singleUseFiles.filter((f) => f.category === 'micro').length,
      singleUseAbstractionCount: singleUseFiles.filter((f) => f.category === 'single-use-abstraction').length,
      fragmentedParentCount: fragmentedParents.length,
      thinWrapperCount: thinWrappers.length,
      ignoredThinWrapperCount: ignoredThinWrappers.length,
      ignoredSingleUseCount: ignoredSingleUseFiles.length,
      byRole
    },
    fragmentedParents,
    thinWrappers,
    singleUseFiles,
    ignored: {
      thinWrappers: ignoredThinWrappers.sort((a, b) => a.file.localeCompare(b.file)),
      singleUseFiles: ignoredSingleUseFiles.sort((a, b) => a.file.localeCompare(b.file))
    }
  }
}
