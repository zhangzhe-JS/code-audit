/**
 * AI 辅助核验外挂模块（严格遵循“确定性主引擎定大局，AI 仅在 3 个窄切口补短板与做二次验证”）
 *
 * 两层解耦架构：
 * 1. buildReviewPack（100% 纯本地确定性、自带主机名与密钥脱敏）：
 *    仅从主引擎结果中抽取“静态规则无法独自拍板”的 3 类窄切片：
 *    - blind-spot：未解析路径 / 动态 import(...) 盲区上下文（供补 profile 规则）
 *    - twin-candidate：78%~99% 结构相似但非 100% 克隆的疑似双胞胎函数源码对比（判真重复 vs 合理分叉）
 *    - hot-target-state：被多模块借用的私有文件头部状态/依赖切片（判是否绑死私有 store、能否安全下沉）
 *    - diff-equivalence（可选 --with-diff）：重构前后 git diff 切片（补无单测仓的边界等价性挑刺）
 *    --> 该包可直接喂给本地 Antigravity（反重力）/ Codex（通过 Skill），零 API Key、代码不出本机。
 *
 * 2. runAiVerify（可选 API Key 模式，原生 fetch 零 SDK 依赖）：
 *    支持 DeepSeek（默认 https://api.deepseek.com/v1 + deepseek-chat）及任意 OpenAI 兼容接口，
 *    将上述脱敏窄切片包发给模型做结构化二次核验，单独产出 ai-verify.md，绝不篡改 converge.json。
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createSnapshot } from '../collect/snapshot.js'
import { git } from '../history/git.js'
import { scanConverge, WORKTREE_REV } from './index.js'

export const DEFAULT_AI_BASE_URL = 'https://api.deepseek.com/v1'
export const DEFAULT_AI_MODEL = 'deepseek-chat'

const SECRET_ASSIGN_RE = /((?:token|secret|password|passwd|api[_-]?key|access[_-]?key|private[_-]?key)\s*[:=]\s*)(['"`])([^'"`\n]{4,})\2/gi
const URL_HOST_RE = /\b((?:https?|wss?|mysql|postgres(?:ql)?|mongodb(?:\+srv)?|rediss?|amqps?):\/\/)([^/\s'"`<>]+)/gi
const BEARER_TOKEN_RE = /\b(Bearer\s+)([A-Za-z0-9._~+/=-]{8,})/gi
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g
const PRIVATE_IP_RE = /\b(?:10\.(?:\d{1,3}\.){2}\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3})\b/g

/**
 * 源码与 Diff 片段脱敏：隐藏主机名/连接串、私有 IP、Bearer/JWT 令牌与疑似密钥字面量，防止外发 API 泄露敏感配置
 */
export function redactSnippet(text) {
  return String(text ?? '')
    .replace(URL_HOST_RE, '$1<host>')
    .replace(SECRET_ASSIGN_RE, '$1$2<redacted>$2')
    .replace(BEARER_TOKEN_RE, '$1<redacted>')
    .replace(JWT_RE, '<redacted-jwt>')
    .replace(PRIVATE_IP_RE, '<private-ip>')
}

function isWorktree(rev) {
  return typeof rev === 'string' && rev.trim().toUpperCase() === WORKTREE_REV
}

function sliceLinesWithNumbers(content, startLine, endLine) {
  const all = String(content ?? '').split(/\r?\n/)
  const s = Math.max(1, startLine)
  const e = Math.min(all.length, Math.max(s, endLine))
  const out = []
  for (let ln = s; ln <= e; ln++) {
    out.push(`${String(ln).padStart(4, ' ')} | ${all[ln - 1]}`)
  }
  return redactSnippet(out.join('\n'))
}

function sliceHotTargetSnippet(filePath, content, maxLines = 65) {
  const all = String(content ?? '').split(/\r?\n/)
  let startLine = 1
  if (/\.(?:vue|svelte)$/i.test(filePath)) {
    const idx = all.findIndex((line) => /<script\b/i.test(line))
    if (idx >= 0) startLine = idx + 1
  }
  const endLine = Math.min(all.length, startLine + maxLines - 1)
  return {
    range: `${startLine}-${Math.max(startLine, endLine)}`,
    code: sliceLinesWithNumbers(content, startLine, endLine)
  }
}

function createFileReader(root, rev, warnings = []) {
  if (isWorktree(rev)) {
    return {
      read(relPath) {
        const full = join(root, relPath)
        if (!existsSync(full)) {
          warnings.push(`文件不存在，已跳过切片读取：${relPath}`)
          return null
        }
        try {
          return readFileSync(full, 'utf8')
        } catch (e) {
          warnings.push(`读取文件失败（${relPath}）：${e.message}`)
          return null
        }
      },
      cleanup() {}
    }
  }
  const repoPrefix = git(root, ['rev-parse', '--show-prefix'])
  const snap = createSnapshot(root, rev)
  const cache = new Map()
  return {
    read(relPath) {
      if (cache.has(relPath)) return cache.get(relPath)
      try {
        snap.extract([relPath])
        const text = readFileSync(join(snap.dir, repoPrefix, relPath), 'utf8')
        cache.set(relPath, text)
        return text
      } catch (e) {
        warnings.push(`从提交快照读取文件失败（${relPath}）：${e.message}`)
        cache.set(relPath, null)
        return null
      }
    },
    cleanup() {
      snap.cleanup()
    }
  }
}

function collectGitDiffSnippet(root, base, head, maxChars = 12000, warnings = []) {
  try {
    const raw = isWorktree(head)
      ? git(root, ['diff', '--unified=5', '--relative', base], { raw: true })
      : git(root, ['diff', '--unified=5', '--relative', base, head], { raw: true })
    const trimmed = String(raw ?? '').trim()
    if (!trimmed) return null
    const redacted = redactSnippet(trimmed)
    if (redacted.length <= maxChars) return { truncated: false, diff: redacted }
    return {
      truncated: true,
      diff: `${redacted.slice(0, maxChars)}\n... [diff 已截断，原始长度 ${redacted.length} 字符]`
    }
  } catch (e) {
    warnings.push(`获取 git diff 失败（${base} → ${head}）：${e.message}`)
    return null
  }
}

/**
 * 构建供 AI（本地 Antigravity/Codex Skill 或远端 DeepSeek API）二次核验的脱敏窄切片包
 */
export function buildReviewPack({
  root,
  project,
  config,
  rev = 'HEAD',
  auditDir = null,
  scanResult = null,
  maxItems = 8,
  includeDiff = false,
  base = 'HEAD'
}) {
  const scan = scanResult ?? scanConverge({
    root,
    project,
    config,
    rev,
    auditDir,
    skipCochange: true
  })

  const warnings = []
  const reader = createFileReader(root, rev, warnings)
  const items = []

  try {
    // 切口 1：静态盲区（未解析本地/别名路径 + 动态拼接 import）—— 供 AI 协助起草 profile 补丁
    if (items.length < maxItems) {
      const blindSamples = [
        ...(scan.crossFeature?.blindSpots?.unresolvedSamples ?? []).map((s) => ({ subkind: 'unresolved-import', ...s })),
        ...(scan.crossFeature?.blindSpots?.dynamicSamples ?? []).map((s) => ({ subkind: 'dynamic-import', ...s }))
      ]
      for (const b of blindSamples.slice(0, Math.min(3, maxItems - items.length))) {
        const content = reader.read(b.from)
        const snippet = content ? sliceLinesWithNumbers(content, b.line - 6, b.line + 8) : null
        items.push({
          id: `RV-${items.length + 1}`,
          category: 'blind-spot',
          title: b.subkind === 'unresolved-import'
            ? `未解析路径盲区：${b.from}:${b.line} → ${b.spec}`
            : `动态加载盲区：${b.from}:${b.line} → ${b.expr}`,
          question: b.subkind === 'unresolved-import'
            ? `判断 \`${b.spec}\` 指向哪个真实目录或虚拟模块，给出在 profile.aliases 或 scanIgnore 中消除该盲区的配置建议。`
            : `判断 \`${b.expr}\` 会加载本地哪些源码文件（还是仅加载外部资源），是否可安全登记进 profile.reviewedDynamicLoads？`,
          files: [b.from],
          snippets: snippet ? [{ file: b.from, range: `${Math.max(1, b.line - 6)}-${b.line + 8}`, code: snippet }] : []
        })
      }
    }

    // 切口 2A：疑似双胞胎函数（twin-candidate，结构 78%~99% 相似但非 100% 精确克隆）—— 静态 AST 无法判定语义等价
    if (items.length < maxItems) {
      const twinClusters = (scan.duplicateFunctions?.clusters ?? []).filter((c) => c.kind === 'twin-candidate')
      for (const c of twinClusters) {
        if (items.length >= maxItems) break
        const members = c.members.slice(0, 3)
        const snippets = []
        for (const m of members) {
          const content = reader.read(m.file)
          if (!content) continue
          const endLine = Math.min(m.endLine ?? (m.line + m.lineCount - 1), m.line + 70)
          snippets.push({
            file: m.file,
            fn: m.name,
            feature: m.feature,
            range: `${m.line}-${endLine}`,
            code: sliceLinesWithNumbers(content, m.line, endLine)
          })
        }
        items.push({
          id: `RV-${items.length + 1}`,
          category: 'twin-candidate',
          title: `疑似双胞胎函数核验（结构相似度 ${Math.round((c.maxStructSim ?? c.maxScore) * 100)}%）：${members.map((m) => m.name).join(' vs ')}`,
          question: '对比各函数源码：它们是“同一业务逻辑重复造轮子（应抽公共函数，并指出具体边界差异行）”还是“不同业务域巧合结构相似（应各自保留不强行抽象）”？',
          files: [...new Set(members.map((m) => m.file))],
          meta: { clusterId: c.id, maxScore: c.maxScore, maxStructSim: c.maxStructSim, crossFeature: c.crossFeature },
          snippets
        })
      }
    }

    // 切口 2B：跨模块借用热点文件的状态耦合核验 —— 判断是否绑死原模块私有 store/状态
    if (items.length < maxItems) {
      for (const t of scan.crossFeature?.hotTargets ?? []) {
        if (items.length >= maxItems) break
        const content = reader.read(t.target)
        const sliced = content ? sliceHotTargetSnippet(t.target, content, 65) : null
        items.push({
          id: `RV-${items.length + 1}`,
          category: 'hot-target-state',
          title: `跨模块热点下沉可行性核验：${t.target}（被 ${t.externalFeatureCount} 个外部模块借用）`,
          question: `检查 \`${t.target}\` 头部导入与内部状态：是否强绑定了「${t.targetFeature}」的私有 Store / 路由参数 / 局部上下文？能否直接平移至公共目录，还是需先剥离哪几个入参？`,
          files: [t.target],
          meta: { targetFeature: t.targetFeature, externalFeatures: t.externalFeatures, edgeCount: t.edgeCount },
          snippets: sliced ? [{ file: t.target, range: sliced.range, code: sliced.code }] : []
        })
      }
    }

    // 切口 3（可选）：重构改动等价性挑刺（补无单测仓的验证短板）
    const diffInfo = includeDiff ? collectGitDiffSnippet(root, base, rev, 12000, warnings) : null
    if (diffInfo) {
      items.push({
        id: `RV-${items.length + 1}`,
        category: 'diff-equivalence',
        title: `重构改动逻辑等价性挑刺（${base} → ${rev}）`,
        question: '在缺少完备单测覆盖的前提下，逐行对比下方 git diff：合并/修改前后的默认返回值、null/undefined 空值边界、异常捕获与响应式状态副作用是否存在任何细微行为偏移？',
        files: [],
        meta: { base, head: rev, truncated: diffInfo.truncated },
        snippets: [{ file: `git diff ${base}..${rev}`, range: 'diff', code: diffInfo.diff }]
      })
    }
  } finally {
    reader.cleanup()
  }

  return {
    tool: 'code-converge-review-pack',
    project: scan.project,
    commit: scan.commit,
    shortCommit: scan.shortCommit,
    rev,
    generatedAt: new Date().toISOString(),
    deterministicSummary: {
      circularCycles: scan.summary.circularCycles,
      exactCloneGroups: scan.summary.exactCloneGroups,
      crossFeatureHotTargets: scan.summary.crossFeatureHotTargets,
      twinCandidateGroups: scan.duplicateFunctions?.summary?.twinCandidateGroups ?? 0,
      unresolvedCodeImports: scan.summary.blindSpots.unresolvedCodeImports,
      dynamicImports: scan.summary.blindSpots.dynamicImports
    },
    itemCount: items.length,
    warnings,
    items
  }
}

export function formatReviewPackMarkdown(pack) {
  const lines = []
  lines.push(`# AI 辅助二次核验切片包：${pack.project}`)
  lines.push('')
  lines.push('> 定位：确定性实锤（循环依赖、100% 精确克隆、已验证死代码）已由主引擎直接定案，不在本包重复列出。')
  lines.push('> 本包**仅抽取主引擎需要语义辅助的窄切口**（盲区补规则 / 疑似双胞胎判真伪 / 热点状态耦合 / 重构 Diff 等价性挑刺），主机名与敏感键值已脱敏。')
  lines.push('')
  lines.push(`- **提交**：\`${pack.shortCommit}\` ｜ **待核验条目**：**${pack.itemCount}** 项`)
  lines.push(`- **主引擎确定性基线**：同步循环依赖 ${pack.deterministicSummary.circularCycles} 处 ｜ 100% 精确克隆 ${pack.deterministicSummary.exactCloneGroups} 组 ｜ 跨模块热点 ${pack.deterministicSummary.crossFeatureHotTargets} 个 ｜ 疑似双胞胎 ${pack.deterministicSummary.twinCandidateGroups} 组`)
  lines.push('')

  if (pack.warnings?.length > 0) {
    lines.push('> ⚠️ **切片构建告警**：')
    for (const w of pack.warnings) lines.push(`> - ${w}`)
    lines.push('')
  }

  if (pack.items.length === 0) {
    lines.push('✅ 当前仓库没有需要 AI 二次核验的盲区、疑似双胞胎或未决热点。')
    lines.push('')
    return lines.join('\n')
  }

  for (const item of pack.items) {
    lines.push(`## ${item.id}｜[${item.category}] ${item.title}`)
    lines.push('')
    lines.push(`- **核验问题**：${item.question}`)
    if (item.files.length > 0) {
      lines.push(`- **涉及文件**：${item.files.map((f) => `\`${f}\``).join('、')}`)
    }
    if (item.meta?.truncated) {
      lines.push('> ⚠️ **截断提醒**：该 Diff 超过字符上限已被截断（仅展示前段），请勿仅凭截断片段直接放行，务必核对未展示的后半段改动或拆分为更小步提交。')
    }
    lines.push('')
    for (const s of item.snippets) {
      const header = s.fn ? `${s.file} (${s.fn}, lines ${s.range})` : `${s.file} (${s.range})`
      lines.push(`**\`${header}\`**：`)
      lines.push('```ts')
      lines.push(s.code)
      lines.push('```')
      lines.push('')
    }
  }

  return lines.join('\n')
}

/**
 * 解析 AI API 配置（默认对接 DeepSeek OpenAI 兼容接口，也支持任意内网/第三方兼容地址）
 */
export function resolveAiApiConfig({ apiKey, baseUrl, model, env = process.env } = {}) {
  const resolvedKey = (apiKey ?? env.DEEPSEEK_API_KEY ?? env.CONVERGE_AI_API_KEY ?? env.OPENAI_API_KEY ?? '').trim()
  if (!resolvedKey) {
    throw new Error(
      '未检测到 API Key（请设置环境变量 DEEPSEEK_API_KEY 或 CONVERGE_AI_API_KEY）。\n' +
      '提示：若你在 Antigravity（反重力）或 Codex 等本地 Agent 中使用，无需配置 Key，直接运行 "npm run converge:review-pack -- --project <项目名>" 或使用 code-audit-converge Skill 即可在本地完成核验。'
    )
  }
  const resolvedBaseUrl = String(baseUrl || env.CONVERGE_AI_BASE_URL || env.DEEPSEEK_BASE_URL || DEFAULT_AI_BASE_URL)
    .trim()
    .replace(/\/+$/, '')
  const resolvedModel = String(model || env.CONVERGE_AI_MODEL || env.DEEPSEEK_MODEL || DEFAULT_AI_MODEL).trim()
  return { apiKey: resolvedKey, baseUrl: resolvedBaseUrl, model: resolvedModel }
}

function extractJsonObject(rawText) {
  const text = String(rawText ?? '').trim()
  if (!text) throw new Error('模型返回内容为空')
  // 剥离 DeepSeek-R1 可能附带的 <think>...</think> 推理块与 ```json 代码围栏
  const withoutThink = text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim()
  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(withoutThink)
  const candidate = fenceMatch ? fenceMatch[1].trim() : withoutThink
  try {
    return JSON.parse(candidate)
  } catch {
    const firstBrace = candidate.indexOf('{')
    const lastBrace = candidate.lastIndexOf('}')
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      return JSON.parse(candidate.slice(firstBrace, lastBrace + 1))
    }
    throw new Error(`无法将模型响应解析为 JSON：${candidate.slice(0, 200)}`)
  }
}

/**
 * 调用 DeepSeek（或任意 OpenAI Chat Completions 兼容接口）对 reviewPack 做受控二次核验
 */
export async function runAiVerify(pack, {
  apiKey,
  baseUrl,
  model,
  env = process.env,
  fetchImpl = globalThis.fetch,
  timeoutMs = 90000
} = {}) {
  const cfg = resolveAiApiConfig({ apiKey, baseUrl, model, env })
  if (typeof fetchImpl !== 'function') {
    throw new Error('当前 Node 环境不支持全局 fetch（需要 Node 18+）')
  }

  if (!pack.items || pack.items.length === 0) {
    return {
      project: pack.project,
      commit: pack.commit,
      shortCommit: pack.shortCommit,
      model: cfg.model,
      baseUrl: cfg.baseUrl,
      generatedAt: new Date().toISOString(),
      reviews: []
    }
  }

  const systemPrompt = [
    '你是一名严谨的前端架构复核专家，负责为确定性静态分析引擎（code-converge）做二次语义核验。',
    '严格遵守以下纪律：',
    '1. 严禁编造输入切片之外的文件、行号或新问题；只针对输入中的每一条 RV-* 候选给出裁决。',
    '2. verdict 只能取以下 5 个值之一：',
    '   - "confirm_converge"：确认属于真重复/可安全下沉/真架构问题，值得纳入改造；',
    '   - "keep_and_ignore"：属于不同业务合理分叉或约定写法，不应强行合并，建议写入 profile.converge.ignore；',
    '   - "profile_patch"：针对盲区项，给出明确的 profile 配置补丁建议；',
    '   - "equivalent_pass"：针对 diff-equivalence，未发现边界行为退化；',
    '   - "equivalence_risk"：针对 diff-equivalence，发现潜在空值/返回值/副作用不等价风险。',
    '3. 必须指出源码中的具体行号与边界差异（如参数默认值、空值处理、私有 store 依赖）。',
    '4. 仅输出合法 JSON 对象，格式固定为：',
    '{"reviews":[{"id":"RV-1","verdict":"...","confidence":"high|medium|low","conclusion":"一句话结论","boundaryNotes":"具体行号与边界差异说明","suggestedAction":"下一步可执行动作（或 ignore 配置草稿）"}]}'
  ].join('\n')

  const userPrompt = formatReviewPackMarkdown(pack)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)

  let resp
  try {
    resp = await fetchImpl(`${cfg.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.apiKey}`
      },
      body: JSON.stringify({
        model: cfg.model,
        temperature: 0.1,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt }
        ]
      }),
      signal: controller.signal
    })
  } catch (e) {
    if (e?.name === 'AbortError') throw new Error(`调用 AI 接口超时（>${Math.round(timeoutMs / 1000)}s）：${cfg.baseUrl}`)
    throw new Error(`调用 AI 接口网络失败（${cfg.baseUrl}）：${e.message}`)
  } finally {
    clearTimeout(timer)
  }

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '')
    throw new Error(`AI 接口返回 HTTP ${resp.status}：${errText.slice(0, 300)}`)
  }

  const data = await resp.json()
  const content = data?.choices?.[0]?.message?.content ?? ''
  const parsed = extractJsonObject(content)
  const reviews = Array.isArray(parsed?.reviews) ? parsed.reviews : []

  // 只保留与输入 RV-id 匹配的条目，杜绝模型幻觉多造 ID
  const validIds = new Set(pack.items.map((x) => x.id))
  const itemById = new Map(pack.items.map((x) => [x.id, x]))
  const normalizedReviews = reviews
    .filter((r) => r && validIds.has(r.id))
    .map((r) => ({
      id: r.id,
      category: itemById.get(r.id)?.category ?? 'unknown',
      title: itemById.get(r.id)?.title ?? '',
      verdict: String(r.verdict ?? 'need_human'),
      confidence: ['high', 'medium', 'low'].includes(r.confidence) ? r.confidence : 'medium',
      conclusion: String(r.conclusion ?? '').trim(),
      boundaryNotes: String(r.boundaryNotes ?? '').trim(),
      suggestedAction: String(r.suggestedAction ?? '').trim()
    }))

  return {
    project: pack.project,
    commit: pack.commit,
    shortCommit: pack.shortCommit,
    model: cfg.model,
    baseUrl: cfg.baseUrl,
    usage: data?.usage ?? null,
    generatedAt: new Date().toISOString(),
    reviews: normalizedReviews
  }
}

const VERDICT_LABELS = Object.freeze({
  confirm_converge: '✅ 确认为真收敛项（建议改造）',
  keep_and_ignore: '🛡️ 合理分叉/约定（建议保留并写 ignore）',
  profile_patch: '🔧 建议补充 profile 规则消除盲区',
  equivalent_pass: '✅ Diff 边界核验通过',
  equivalence_risk: '⚠️ 发现 Diff 等价性偏移风险'
})

export function formatAiVerifyMarkdown(aiResult) {
  const lines = []
  lines.push(`# AI 二次语义核验附表：${aiResult.project}`)
  lines.push('')
  lines.push('> 说明：本报告为确定性主引擎的**辅助复核附表**，不修改 `converge.json` 原始结论；仅针对疑似双胞胎、跨模块热点状态、静态盲区与重构 Diff 提供语义参考。')
  lines.push('')
  const usageText = aiResult.usage?.total_tokens ? ` ｜ **消耗 Tokens**：${aiResult.usage.total_tokens}` : ''
  lines.push(`- **提交**：\`${aiResult.shortCommit}\` ｜ **核验模型**：\`${aiResult.model}\`${usageText}`)
  lines.push(`- **完成核验**：**${aiResult.reviews.length}** 项`)
  lines.push('')

  if (aiResult.reviews.length === 0) {
    lines.push('当前无待核验条目。')
    lines.push('')
    return lines.join('\n')
  }

  lines.push('## 核验结论总览')
  lines.push('')
  lines.push('| 编号 | 类别 | AI 复核裁决 | 置信度 | 一句话结论 |')
  lines.push('|---|---|---|---|---|')
  for (const r of aiResult.reviews) {
    const label = VERDICT_LABELS[r.verdict] ?? r.verdict
    lines.push(`| ${r.id} | ${r.category} | ${label} | ${r.confidence} | ${r.conclusion.replace(/\|/g, '\\|')} |`)
  }
  lines.push('')

  lines.push('## 逐项边界分析与动作建议')
  lines.push('')
  for (const r of aiResult.reviews) {
    lines.push(`### ${r.id}｜${r.title}`)
    lines.push('')
    lines.push(`- **裁决**：${VERDICT_LABELS[r.verdict] ?? r.verdict}（置信度：\`${r.confidence}\`）`)
    lines.push(`- **结论**：${r.conclusion}`)
    if (r.boundaryNotes) lines.push(`- **源码边界与行号核对**：${r.boundaryNotes}`)
    if (r.suggestedAction) lines.push(`- **建议动作**：${r.suggestedAction}`)
    lines.push('')
  }

  return lines.join('\n')
}
