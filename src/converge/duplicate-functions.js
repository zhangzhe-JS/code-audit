/**
 * P0-c：跨目录重复造轮子探测（双胞胎函数 / 换皮克隆）
 *
 * 基于 oxc-parser 提取非 trivial 函数的归一化 AST 结构指纹、API 调用集合与命名分词：
 * - 精确/换皮克隆（exact-clone）：去掉注释、统一局部变量名与字面量后 AST 哈希完全一致（不同文件）
 * - 疑似双胞胎候选（twin-candidate）：AST 3-gram 结构相似度 + API 调用集合 + 命名分词综合达标
 *
 * 降噪纪律：
 * - 跳过纯接口定义目录（src/api/，由 code-audit api 负责相似接口检测）与数据/多语言/测试目录
 * - 跳过过短的样板函数（< duplicateMinLines 或 AST 节点 < duplicateMinNodes）
 * - 明确区分“换皮克隆”与“疑似候选（需人工/AI 核对边界条件）”，不越界下语义等价结论
 */
import { createHash } from 'node:crypto'
import { findKnip } from '../collect/knip.js'
import { scriptOnly, SFC_EXTENSIONS } from '../collect/source-text.js'
import { loadParser } from '../api/extract.js'
import { langForFile, lineOfOffset, lineStartsOf } from './ast-imports.js'

import { DEFAULT_GENERIC_SHORT_FN_NAMES, DEFAULT_SKIP_DUPLICATE_FN_NAMES } from './config.js'

const SKIP_PATH_RE = /(?:^|\/)(?:api|apis|i18n|locales?|mocks?|constants?|enums?|types?|typings|styles?|assets|icons?|router|routers|tests?|__tests__)\//i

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

/** 驼峰 / 下划线 / 短横线拆词（用于函数名相似度） */
export function nameWords(name) {
  return String(name ?? '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[\s\-_.]+/)
    .map((w) => w.toLowerCase())
    .filter((w) => w.length >= 2)
}

function jaccard(setA, setB) {
  if (setA.size === 0 || setB.size === 0) return 0
  let common = 0
  for (const x of setA) if (setB.has(x)) common++
  return common / (setA.size + setB.size - common)
}

function makeNgrams(tokens, n = 3) {
  const set = new Set()
  if (tokens.length < n) {
    if (tokens.length > 0) set.add(tokens.join('|'))
    return set
  }
  for (let i = 0; i <= tokens.length - n; i++) {
    set.add(`${tokens[i]}|${tokens[i + 1]}|${tokens[i + 2]}`)
  }
  return set
}

/**
 * 提取函数体的归一化 AST token 序列与调用的 API 集合
 * 局部变量名归一为 ID，字面量归一为 LIT:<type>，但保留方法名与运算符以体现真实算法骨架
 */
function fingerprintBody(bodyNode) {
  const tokens = []
  const apis = new Set()
  let nodeCount = 0

  const visit = (node) => {
    if (!node || typeof node !== 'object' || typeof node.type !== 'string') return
    nodeCount++

    switch (node.type) {
      case 'Identifier':
        tokens.push('ID')
        return
      case 'Literal':
        if (node.regex) tokens.push('LIT:re')
        else tokens.push(`LIT:${node.value === null ? 'null' : typeof node.value}`)
        return
      case 'BinaryExpression':
      case 'LogicalExpression':
      case 'AssignmentExpression':
      case 'UnaryExpression':
      case 'UpdateExpression':
        tokens.push(`${node.type}:${node.operator}`)
        break
      case 'CallExpression': {
        let calleeTag = 'call'
        if (node.callee?.type === 'Identifier') {
          calleeTag = node.callee.name
          apis.add(calleeTag)
        } else if (node.callee?.type === 'MemberExpression' && !node.callee.computed && node.callee.property?.type === 'Identifier') {
          const prop = node.callee.property.name
          const obj = node.callee.object?.type === 'Identifier' ? node.callee.object.name : ''
          calleeTag = obj && /^[A-Z]/.test(obj) ? `${obj}.${prop}` : `.${prop}`
          apis.add(calleeTag)
        }
        tokens.push(`Call:${calleeTag}`)
        break
      }
      case 'NewExpression': {
        const cls = node.callee?.type === 'Identifier' ? node.callee.name : 'obj'
        apis.add(`new:${cls}`)
        tokens.push(`New:${cls}`)
        break
      }
      case 'MemberExpression':
        if (!node.computed && node.property?.type === 'Identifier') {
          tokens.push(`Mem:.${node.property.name}`)
        } else {
          tokens.push('Mem:[]')
        }
        break
      case 'JSXOpeningElement': {
        let tag = 'jsx'
        if (node.name?.type === 'JSXIdentifier') tag = node.name.name
        else if (node.name?.type === 'JSXMemberExpression' && node.name.property?.name) tag = `.${node.name.property.name}`
        tokens.push(`JSX:<${tag}`)
        break
      }
      case 'JSXAttribute': {
        const attr = node.name?.type === 'JSXIdentifier' ? node.name.name : 'attr'
        tokens.push(`JSXAttr:${attr}`)
        break
      }
      default:
        tokens.push(node.type)
    }

    for (const key of Object.keys(node)) {
      if (key === 'start' || key === 'end' || key === 'type' || key === 'loc' || key === 'raw') continue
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

  visit(bodyNode)
  const hash = createHash('sha1').update(tokens.join(',')).digest('hex').slice(0, 12)
  return {
    nodeCount,
    tokens,
    ngrams: makeNgrams(tokens, 3),
    apis,
    hash
  }
}

/** 从对象字面量（含 Vue Options API methods/computed 或工具对象）中提取函数 */
function extractObjectFunctions(objNode, recordFn, exported, { allowVueOptions = false } = {}) {
  if (!objNode || objNode.type !== 'ObjectExpression') return
  for (const prop of objNode.properties ?? []) {
    if (prop.type !== 'Property' || prop.computed) continue
    const keyName = prop.key?.type === 'Identifier'
      ? prop.key.name
      : prop.key?.type === 'Literal' && typeof prop.key.value === 'string'
        ? prop.key.value
        : null
    if (!keyName) continue

    const val = prop.value
    if (val?.type === 'FunctionExpression' || val?.type === 'ArrowFunctionExpression') {
      recordFn(keyName, val, exported)
    } else if (allowVueOptions && (keyName === 'methods' || keyName === 'computed') && val?.type === 'ObjectExpression') {
      extractObjectFunctions(val, recordFn, exported, { allowVueOptions: false })
    }
  }
}

/** 解包 Vue defineComponent({...}) / Vue.extend({...}) 中的选项对象 */
function unwrapOptionsObject(node) {
  if (!node) return null
  if (node.type === 'ObjectExpression') return node
  if (node.type === 'CallExpression' && node.arguments?.length >= 1 && node.arguments[0]?.type === 'ObjectExpression') {
    const callee = node.callee
    const isDefineComponent = callee?.type === 'Identifier' && callee.name === 'defineComponent'
    const isVueExtend = callee?.type === 'MemberExpression' && !callee.computed && callee.property?.name === 'extend'
    if (isDefineComponent || isVueExtend) return node.arguments[0]
  }
  return null
}

/** 从单个文件 AST 中提取顶层函数、React 组件/Composable 内一层业务子函数、Vue Options API 方法、导出对象与类方法 */
function extractFunctionsFromProgram(program, filePath, code, starts, {
  minLines,
  minNodes,
  skipFnSet = new Set(DEFAULT_SKIP_DUPLICATE_FN_NAMES),
  genericShortSet = new Set(DEFAULT_GENERIC_SHORT_FN_NAMES),
  genericFnMaxLines = 15
}) {
  const fns = []
  const body = program?.body ?? []
  const seenSpan = new Set()

  const recordFn = (name, fnNode, exported, depth = 0, parentId = null) => {
    if (!fnNode?.body) return
    const startLine = lineOfOffset(starts, fnNode.start ?? 0)
    const endLine = lineOfOffset(starts, fnNode.end ?? fnNode.start ?? 0)
    const selfId = name ? `${filePath}#${name}:${startLine}` : null

    // 即使外层组件/Composable 本身名字在跳过表（如 setup）或与其他页面整体不同，也扫描其函数体顶层的具名业务子函数（仅下探 1 层）
    if (depth === 0 && fnNode.body.type === 'BlockStatement') {
      for (const inner of fnNode.body.body ?? []) {
        if (inner.type === 'FunctionDeclaration' && inner.id?.name) {
          recordFn(inner.id.name, inner, false, 1, selfId)
        } else if (inner.type === 'VariableDeclaration') {
          for (const d of inner.declarations ?? []) {
            if (d.id?.type === 'Identifier' && (d.init?.type === 'ArrowFunctionExpression' || d.init?.type === 'FunctionExpression')) {
              recordFn(d.id.name, d.init, false, 1, selfId)
            }
          }
        }
      }
    }

    if (!name || skipFnSet.has(name)) return
    const spanKey = `${fnNode.start ?? 0}:${fnNode.end ?? 0}`
    if (seenSpan.has(spanKey)) return
    const lineCount = endLine - startLine + 1
    if (lineCount < minLines) return
    if (genericShortSet.has(name) && lineCount <= genericFnMaxLines) return

    const fp = fingerprintBody(fnNode.body)
    if (fp.nodeCount < minNodes) return
    seenSpan.add(spanKey)

    fns.push({
      id: selfId,
      parentId,
      file: filePath,
      name,
      line: startLine,
      endLine,
      lineCount,
      exported,
      paramCount: fnNode.params?.length ?? 0,
      nodeCount: fp.nodeCount,
      hash: fp.hash,
      ngrams: fp.ngrams,
      apis: fp.apis,
      nameSet: new Set(nameWords(name))
    })
  }

  const inspectClass = (clsNode, exported) => {
    for (const member of clsNode?.body?.body ?? []) {
      if (member.type !== 'MethodDefinition' || member.computed) continue
      const name = member.key?.type === 'Identifier' ? member.key.name : null
      if (name && member.value?.type === 'FunctionExpression') {
        recordFn(name, member.value, exported, 1)
      }
    }
  }

  // 记录 `const Page = defineComponent({ methods: ... })` 供后续 `export default Page` 解引用
  const localOptionsObjects = new Map()
  for (const stmt of body) {
    if (stmt.type === 'VariableDeclaration') {
      for (const d of stmt.declarations ?? []) {
        if (d.id?.type === 'Identifier') {
          const opt = unwrapOptionsObject(d.init)
          if (opt) localOptionsObjects.set(d.id.name, opt)
        }
      }
    }
  }

  const inspectDecl = (decl, exported) => {
    if (!decl) return
    if (decl.type === 'FunctionDeclaration' && decl.id?.name) {
      recordFn(decl.id.name, decl, exported, 0)
    } else if (decl.type === 'ClassDeclaration') {
      inspectClass(decl, exported)
    } else if (decl.type === 'VariableDeclaration') {
      for (const d of decl.declarations ?? []) {
        if (d.id?.type !== 'Identifier') continue
        const init = d.init
        if (init?.type === 'ArrowFunctionExpression' || init?.type === 'FunctionExpression') {
          recordFn(d.id.name, init, exported, 0)
        } else if (init?.type === 'ObjectExpression' && exported) {
          extractObjectFunctions(init, (n, fn, exp) => recordFn(n, fn, exp, 1), true)
        }
      }
    }
  }

  for (const stmt of body) {
    if (stmt.type === 'ExportNamedDeclaration') {
      inspectDecl(stmt.declaration, true)
    } else if (stmt.type === 'ExportDefaultDeclaration') {
      const decl = stmt.declaration
      if (decl?.type === 'FunctionDeclaration' && decl.id?.name) {
        recordFn(decl.id.name, decl, true, 0)
      } else if (decl?.type === 'ClassDeclaration' || decl?.type === 'ClassExpression') {
        inspectClass(decl, true)
      } else if (decl?.type === 'Identifier' && localOptionsObjects.has(decl.name)) {
        extractObjectFunctions(localOptionsObjects.get(decl.name), (n, fn, exp) => recordFn(n, fn, exp, 1), true, { allowVueOptions: true })
      } else {
        const optObj = unwrapOptionsObject(decl)
        if (optObj) extractObjectFunctions(optObj, (n, fn, exp) => recordFn(n, fn, exp, 1), true, { allowVueOptions: true })
      }
    } else if (stmt.type === 'FunctionDeclaration' || stmt.type === 'VariableDeclaration' || stmt.type === 'ClassDeclaration') {
      inspectDecl(stmt, false)
    } else if (stmt.type === 'ExpressionStatement' && stmt.expression?.type === 'AssignmentExpression') {
      // 兼容 CommonJS module.exports = { ... } / exports.fn = function() {}
      const { left, right } = stmt.expression
      if (left?.type === 'MemberExpression' && !left.computed && left.object?.type === 'Identifier') {
        if (left.object.name === 'module' && left.property?.name === 'exports') {
          if (right?.type === 'ObjectExpression') extractObjectFunctions(right, (n, fn, exp) => recordFn(n, fn, exp, 1), true)
          else if ((right?.type === 'FunctionExpression' || right?.type === 'ArrowFunctionExpression') && right.id?.name) recordFn(right.id.name, right, true, 0)
        } else if (left.object.name === 'exports' && left.property?.name && (right?.type === 'FunctionExpression' || right?.type === 'ArrowFunctionExpression')) {
          recordFn(left.property.name, right, true, 0)
        }
      }
    }
  }

  return fns
}

/**
 * 扫描跨目录重复造轮子函数
 * @param {object} opts
 * @param {{path: string, content: string}[]} opts.files
 * @param {(file: string) => {scope: string, feature: string|null}} opts.ownerOf
 * @param {object} opts.convergeConfig
 * @param {Map<string, {program: object, code: string, starts: number[]}>|null} [opts.parsedPrograms]
 * @param {Map<string, {confirmedDead: boolean}>|null} [opts.deadFiles]
 */
/**
 * 提取项目中的函数目录（供 MCP 写前查重使用：不截断短工具函数，按导出和公共目录优先检索）
 */
export function collectFunctionCatalog({
  files,
  ownerOf,
  parsedPrograms = null,
  deadFiles = null
}) {
  const parser = parsedPrograms ? null : tryLoadOxcParser()
  if (!parsedPrograms && !parser) return []

  const catalog = []
  for (const { path, content } of files) {
    if (SKIP_PATH_RE.test(path)) continue
    if (deadFiles?.get(path)?.confirmedDead) continue

    let program
    let code
    let starts
    const cached = parsedPrograms?.get(path)
    if (cached) {
      program = cached.program
      code = cached.code
      starts = cached.starts
    } else if (parser) {
      const isSfc = SFC_EXTENSIONS.some((e) => path.endsWith(e))
      code = isSfc ? scriptOnly(content) : content
      if (!code.trim()) continue
      const lang = langForFile(path, content)
      const fakeFilename = isSfc ? `${path}.${lang}` : path
      try {
        const parsed = parser.parseSync(fakeFilename, code, { lang })
        if (!parsed?.program) continue
        program = parsed.program
        starts = lineStartsOf(code)
      } catch {
        continue
      }
    } else {
      continue
    }

    const owner = ownerOf(path)
    const fns = extractFunctionsFromProgram(program, path, code, starts, {
      minLines: 1,
      minNodes: 1,
      genericFnMaxLines: 0
    })
    for (const fn of fns) {
      catalog.push({
        file: fn.file,
        name: fn.name,
        line: fn.line,
        lineCount: fn.lineCount,
        exported: fn.exported,
        paramCount: fn.paramCount,
        scope: owner.scope,
        feature: owner.feature ?? owner.scope,
        words: [...fn.nameSet]
      })
    }
  }
  return catalog
}

export function analyzeDuplicateFunctions({ files, ownerOf, convergeConfig = {}, parsedPrograms = null, deadFiles = null }) {
  const {
    duplicateMinLines = 6,
    duplicateMinNodes = 25,
    duplicateStructThreshold = 0.78,
    duplicateMaxClusters = 30,
    genericFnMaxLines = 15,
    skipDuplicateFnNames = DEFAULT_SKIP_DUPLICATE_FN_NAMES,
    genericShortFnNames = DEFAULT_GENERIC_SHORT_FN_NAMES
  } = convergeConfig
  const skipFnSet = new Set(skipDuplicateFnNames)
  const genericShortSet = new Set(genericShortFnNames)

  const parser = parsedPrograms ? null : tryLoadOxcParser()
  if (!parsedPrograms && !parser) {
    return {
      engine: 'unavailable',
      summary: { scannedFunctions: 0, exactCloneGroups: 0, twinCandidateGroups: 0, pairCount: 0, clusterCount: 0 },
      exactCloneClusters: [],
      clusters: [],
      pairs: []
    }
  }

  const allFns = []
  for (const { path, content } of files) {
    if (SKIP_PATH_RE.test(path)) continue
    if (deadFiles?.get(path)?.confirmedDead) continue

    let program
    let code
    let starts
    const cached = parsedPrograms?.get(path)
    if (cached) {
      program = cached.program
      code = cached.code
      starts = cached.starts
    } else if (parser) {
      const isSfc = SFC_EXTENSIONS.some((e) => path.endsWith(e))
      code = isSfc ? scriptOnly(content) : content
      if (!code.trim()) continue

      const lang = langForFile(path, content)
      const fakeFilename = isSfc ? `${path}.${lang}` : path
      let parsed
      try {
        parsed = parser.parseSync(fakeFilename, code, { lang })
      } catch {
        continue
      }
      if (!parsed?.program) continue
      program = parsed.program
      starts = lineStartsOf(code)
    } else {
      continue
    }

    const fns = extractFunctionsFromProgram(program, path, code, starts, {
      minLines: duplicateMinLines,
      minNodes: duplicateMinNodes,
      skipFnSet,
      genericShortSet,
      genericFnMaxLines
    })
    for (const fn of fns) {
      const owner = ownerOf(path)
      fn.feature = owner.feature ?? owner.scope
      allFns.push(fn)
    }
  }

  // 基于 3-gram 倒排索引的无损候选剪枝：仅对共享至少 1 个 AST 3-gram 的跨文件函数计算相似度，避免大仓 O(n^2) 全量扫描
  const pairs = []
  const ngramIndex = new Map()
  for (let i = 0; i < allFns.length; i++) {
    const a = allFns[i]
    const commonCounts = new Map()
    for (const ng of a.ngrams) {
      const posting = ngramIndex.get(ng)
      if (posting) {
        for (const j of posting) {
          commonCounts.set(j, (commonCounts.get(j) ?? 0) + 1)
        }
        posting.push(i)
      } else {
        ngramIndex.set(ng, [i])
      }
    }

    for (const [j, common] of commonCounts) {
      const b = allFns[j]
      if (a.file === b.file) continue
      const sizeRatio = Math.min(a.nodeCount, b.nodeCount) / Math.max(a.nodeCount, b.nodeCount)
      if (sizeRatio < 0.45) continue

      const exactClone = a.hash === b.hash
      const unionSize = a.ngrams.size + b.ngrams.size - common
      const structSim = exactClone ? 1 : (unionSize > 0 ? common / unionSize : 0)
      if (!exactClone && structSim < 0.42) continue

      const nameSim = jaccard(a.nameSet, b.nameSet)
      const apiSim = jaccard(a.apis, b.apis)

      const qualified =
        exactClone ||
        structSim >= duplicateStructThreshold ||
        (structSim >= 0.58 && nameSim >= 0.5) ||
        (nameSim >= 0.75 && apiSim >= 0.5 && structSim >= 0.45)

      if (!qualified) continue

      const score = exactClone
        ? 1
        : Number((structSim * 0.65 + apiSim * 0.2 + nameSim * 0.15).toFixed(2))

      // 保持 fnA/fnB 顺序与原索引顺序一致（j < i）
      pairs.push({
        kind: exactClone ? 'exact-clone' : 'twin-candidate',
        score,
        structSim: Number(structSim.toFixed(2)),
        apiSim: Number(apiSim.toFixed(2)),
        nameSim: Number(nameSim.toFixed(2)),
        parentKeyA: b.parentId,
        parentKeyB: a.parentId,
        keyA: b.id,
        keyB: a.id,
        fnA: { file: b.file, name: b.name, line: b.line, lineCount: b.lineCount, feature: b.feature },
        fnB: { file: a.file, name: a.name, line: a.line, lineCount: a.lineCount, feature: a.feature },
        crossFeature: a.feature !== b.feature
      })
    }
  }

  // 若外层父函数对本身已构成重复对，剔除其包裹的内层子函数重复对，避免“外层 Hook + 内层子函数”双重计分
  const outerPairKinds = new Map()
  for (const p of pairs) {
    const k = p.keyA < p.keyB ? `${p.keyA}\0${p.keyB}` : `${p.keyB}\0${p.keyA}`
    outerPairKinds.set(k, p.kind)
  }
  const dedupedPairs = pairs.filter((p) => {
    if (!p.parentKeyA || !p.parentKeyB) return true
    const pk = p.parentKeyA < p.parentKeyB ? `${p.parentKeyA}\0${p.parentKeyB}` : `${p.parentKeyB}\0${p.parentKeyA}`
    const parentKind = outerPairKinds.get(pk)
    if (!parentKind) return true
    // 父函数已是 exact-clone，或父子同级时不再重复报子函数
    if (parentKind === 'exact-clone' || p.kind !== 'exact-clone') return false
    return true
  })

  dedupedPairs.sort((a, b) =>
    Number(b.kind === 'exact-clone') - Number(a.kind === 'exact-clone') ||
    b.score - a.score ||
    b.structSim - a.structSim ||
    a.fnA.file.localeCompare(b.fnA.file)
  )

  // 分离聚合：
  // 1. exact-clone 严格按（去重后的）精确克隆连通等价类聚合（组内成员 AST 哈希 100% 一致，不被弱相似边染色）
  // 2. twin-candidate 仅对非精确克隆边做连通分量聚类
  const clusters = []
  const collectComponents = (subset, kind) => {
    const adj = new Map()
    const fnMeta = new Map()
    for (const p of subset) {
      const kA = p.keyA
      const kB = p.keyB
      fnMeta.set(kA, p.fnA)
      fnMeta.set(kB, p.fnB)
      const lA = adj.get(kA) ?? []
      lA.push({ next: kB, pair: p })
      adj.set(kA, lA)
      const lB = adj.get(kB) ?? []
      lB.push({ next: kA, pair: p })
      adj.set(kB, lB)
    }
    const visited = new Set()
    for (const start of adj.keys()) {
      if (visited.has(start)) continue
      const queue = [start]
      const nodes = new Set([start])
      const edgeSet = new Set()
      visited.add(start)
      while (queue.length > 0) {
        const cur = queue.shift()
        for (const { next, pair } of adj.get(cur) ?? []) {
          edgeSet.add(pair)
          if (!visited.has(next)) {
            visited.add(next)
            nodes.add(next)
            queue.push(next)
          }
        }
      }
      const members = [...nodes].map((k) => fnMeta.get(k)).sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)
      const edges = [...edgeSet]
      const maxScore = Math.max(...edges.map((e) => e.score))
      const maxStructSim = Math.max(...edges.map((e) => e.structSim))
      const features = [...new Set(members.map((m) => m.feature))].sort()
      clusters.push({
        id: '',
        kind,
        maxScore,
        maxStructSim,
        crossFeature: features.length >= 2,
        features,
        members
      })
    }
  }

  collectComponents(dedupedPairs.filter((p) => p.kind === 'exact-clone'), 'exact-clone')
  collectComponents(dedupedPairs.filter((p) => p.kind === 'twin-candidate'), 'twin-candidate')

  const publicPairs = dedupedPairs.map(({ parentKeyA, parentKeyB, keyA, keyB, ...rest }) => rest)

  clusters.sort((a, b) =>
    Number(b.kind === 'exact-clone') - Number(a.kind === 'exact-clone') ||
    b.members.length - a.members.length ||
    b.maxScore - a.maxScore ||
    a.members[0].file.localeCompare(b.members[0].file)
  )
  clusters.forEach((c, i) => {
    c.id = `D${i + 1}`
  })

  const exactCloneClusters = clusters.filter((c) => c.kind === 'exact-clone')

  return {
    engine: 'oxc-parser',
    options: { duplicateMinLines, duplicateMinNodes, duplicateStructThreshold },
    summary: {
      scannedFunctions: allFns.length,
      exactCloneGroups: exactCloneClusters.length,
      twinCandidateGroups: clusters.filter((c) => c.kind === 'twin-candidate').length,
      pairCount: publicPairs.length,
      clusterCount: clusters.length
    },
    exactCloneClusters,
    clusters: clusters.slice(0, duplicateMaxClusters),
    pairs: publicPairs.slice(0, 100)
  }
}
