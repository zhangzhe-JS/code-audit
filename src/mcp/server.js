/**
 * MCP 服务（stdio）：把查询和变化检查给 AI 编码工具（Claude Code、Cursor 等）用
 *
 * 协议：MCP 的 stdio 传输，每行一条 JSON-RPC 2.0 消息；stdout 只写协议消息，日志写 stderr。
 * 不依赖 MCP SDK（核心零依赖），只实现用到的部分：initialize、tools/list、tools/call、ping
 *
 * 工具：
 *   api_impact              一个接口在各项目在不在用、哪些菜单在用、引用方、停用历史（改接口、删接口前先查）
 *   similar_apis            路径相似的接口（新增接口前先查有没有现成的）
 *   search_apis             路径里含某段文字的接口
 *   file_info               一个文件里定义的接口、没人用的导出（改文件前先查）
 *   check_change            对比两个提交的接口变化（要跑分析，十几秒）。只能检查启动时登记过的项目
 *   converge_check_boundary 写代码/加 import 前查文件业务域归属与跨业务域私有引用风险（只读）
 *   converge_find_similar   写新函数前按名称/关键词查仓内已有工具函数，防重复造轮子（只读）
 *   converge_check_change   改完代码后跑增量架构自检（默认 HEAD → WORKTREE，秒级拦截新增循环依赖/跨模块偷调/精确克隆/碎文件）
 *   converge_refactor_plan  获取 P2 低风险高收益存量收敛任务包（解环/去空壳/下沉/合克隆/合碎片，只出方案不改代码）
 *
 * 结果目录（code-audit api / exports 的 JSON）每次调用都重新读：结果更新了不用重启服务
 */
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { TOOL } from '../core/tool.js'
import { loadIndex, apiImpact, similarApis, searchApis, fileInfo } from '../query/index.js'

export const PROTOCOL_VERSION = '2025-06-18'

export const TOOLS = Object.freeze([
  {
    name: 'api_impact',
    description: '查一个后端接口（方法 + 路径）在各前端项目里在不在用、哪些菜单在用、引用方文件、定义位置、什么时候停用的。改接口、删接口、改调用前先查',
    inputSchema: { type: 'object', properties: { api: { type: 'string', description: '接口，如 "GET /template/v2/{}"；不写方法就查所有方法；${id} 这种参数写法也行' } }, required: ['api'] }
  },
  {
    name: 'similar_apis',
    description: '找路径相似的已有接口。新增接口前先查，避免同一个接口写两遍',
    inputSchema: { type: 'object', properties: { api: { type: 'string', description: '打算新增的接口或路径' }, limit: { type: 'number', description: '最多返回几个，默认 10' } }, required: ['api'] }
  },
  {
    name: 'search_apis',
    description: '按路径里的一段文字搜接口（不分大小写）',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }
  },
  {
    name: 'file_info',
    description: '查一个源码文件里定义了哪些接口（在不在用、哪些菜单在用）、有哪些没人用的导出。改文件、删函数前先查',
    inputSchema: { type: 'object', properties: { file: { type: 'string', description: '相对仓库根目录的路径，如 src/api/user.js' }, project: { type: 'string', description: '只看这个项目（结果里的项目名）' } }, required: ['file'] }
  },
  {
    name: 'check_change',
    description: '对比两个提交的接口变化：地址改了、新增的和已有的很像、在用变成没人用、多处定义等。只能检查启动服务时登记过的项目；要跑分析，十几秒',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: '项目名（启动服务时 --check 登记的，即仓库目录名）' },
        base: { type: 'string', description: '目标分支或提交，如 origin/master' },
        head: { type: 'string', description: '当前提交，默认 HEAD' }
      },
      required: ['project', 'base']
    }
  },
  {
    name: 'converge_check_boundary',
    description: '写代码或新增 import 前查业务域归属与跨模块私有引用风险（支持尚未新建的路径）。只能检查启动服务时登记过的项目',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: '项目名（启动服务时通过 --workspace 或 --check 登记的）' },
        file: { type: 'string', description: '当前文件或计划新建文件的相对路径，如 src/views/order/OrderList.vue' },
        target: { type: 'string', description: '可选：打算 import 的目标文件相对路径，用于判断是否构成跨业务域私有引用' }
      },
      required: ['project', 'file']
    }
  },
  {
    name: 'converge_find_similar',
    description: '写新工具函数前，按函数名或意图关键词搜索仓内已有函数（优先推荐公共目录 shared 与导出函数），避免重复造轮子',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: '项目名（启动服务时通过 --workspace 或 --check 登记的）' },
        query: { type: 'string', description: '计划写的函数名或关键词，如 "formatAmount"、"parseJson"、"debounce"' },
        limit: { type: 'number', description: '最多返回几条，默认 10' }
      },
      required: ['project', 'query']
    }
  },
  {
    name: 'converge_check_change',
    description: '改完代码提交前做增量架构自检（默认对比 HEAD 到当前未提交工作区 WORKTREE，秒级完成）：只报本次净新增的循环依赖、跨业务域私有引用、精确克隆函数、空壳层与碎片父文件',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: '项目名（启动服务时通过 --workspace 或 --check 登记的）' },
        base: { type: 'string', description: '对比基线提交，默认 HEAD（查整个分支可传 origin/master）' },
        head: { type: 'string', description: '对比目标提交，默认 WORKTREE（含未提交改动；也可传 HEAD）' },
        crossFeatureRisk: { type: 'boolean', description: '是否将新增跨业务域私有引用提升为 risk 等级，默认 false' }
      },
      required: ['project']
    }
  },
  {
    name: 'converge_refactor_plan',
    description: '获取按低风险高收益排序的 P2 存量收敛任务包（解环/去空壳/下沉公共目录/合并精确克隆/反向内联碎片），包含具体步骤、人工边界核对清单与验收命令',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: '项目名（启动服务时通过 --workspace 或 --check 登记的）' },
        kinds: { type: 'string', description: '可选：筛选任务类型，逗号分隔：cycle,wrapper,hoist,clone,fragment' },
        risk: { type: 'string', description: '最高风险等级：low | medium | high（默认 low，推荐首批试点）' },
        top: { type: 'number', description: '最多返回几条任务，默认 5' }
      },
      required: ['project']
    }
  }
])

/**
 * 处理一条请求，返回响应（通知返回 null）
 * @param {object} msg
 * @param {{dir: string, projects?: Map<string, {root: string, profile: string}>, check?: Function}} ctx
 *   dir：结果目录；projects：允许 check_change 的项目（名字 → 仓库目录、profile）；check：测试时替换 check_change 的实现
 */
export async function handle(msg, ctx) {
  const reply = (result) => ({ jsonrpc: '2.0', id: msg.id, result })
  const error = (code, message) => ({ jsonrpc: '2.0', id: msg.id ?? null, error: { code, message } })
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return error(-32600, '不是 JSON-RPC 2.0 请求')
  const isNotification = msg.id === undefined
  switch (msg.method) {
    case 'initialize':
      return reply({ protocolVersion: msg.params?.protocolVersion ?? PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: TOOL.name, version: TOOL.version } })
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return null
    case 'ping':
      return reply({})
    case 'tools/list': {
      const names = [...(ctx.projects?.keys() ?? [])]
      if (names.length === 0) return reply({ tools: TOOLS })
      const hint = `（当前已登记：${names.join('、')}）`
      const tools = TOOLS.map((t) => {
        if (!t.inputSchema?.properties?.project) return t
        return {
          ...t,
          inputSchema: {
            ...t.inputSchema,
            properties: {
              ...t.inputSchema.properties,
              project: {
                ...t.inputSchema.properties.project,
                description: `${t.inputSchema.properties.project.description}${hint}`
              }
            }
          }
        }
      })
      return reply({ tools })
    }
    case 'tools/call': {
      const name = msg.params?.name
      const args = msg.params?.arguments ?? {}
      try {
        const data = await callTool(name, args, ctx)
        return reply({ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] })
      } catch (e) {
        // 工具自己的错误（参数不对、结果文件坏了）按 MCP 的约定放在结果里，让模型看得到原因
        return reply({ content: [{ type: 'text', text: e.message }], isError: true })
      }
    }
    default:
      return isNotification ? null : error(-32601, `不支持的方法：${msg.method}`)
  }
}

async function callTool(name, args, ctx) {
  const need = (k) => {
    if (typeof args[k] !== 'string' || args[k].trim() === '') throw new Error(`缺少参数 ${k}`)
    return args[k]
  }
  const needProject = () => {
    const projects = ctx.projects ?? new Map()
    const projName = need('project')
    const p = projects.get(projName)
    if (!p) throw new Error(projects.size === 0 ? `${name} 没有可用的项目：启动服务时用 --check <仓库目录>::<profile> 或 --workspace <workspace.js> 登记` : `没有登记这个项目：${projName}（可用的：${[...projects.keys()].join('、')}）`)
    return { projName, ...p }
  }
  const validateRev = (rev) => {
    if (typeof rev !== 'string' || rev.trim() === '' || rev.startsWith('-')) throw new Error(`提交写法不对：${rev}`)
    return rev
  }

  if (name === 'check_change') {
    const p = needProject()
    const base = validateRev(need('base'))
    const head = validateRev(args.head ?? 'HEAD')
    const run = ctx.check ?? (await import('./check-tool.js')).runCheck
    return run({ root: p.root, profile: p.profile, base, head, dir: ctx.dir })
  }
  if (name === 'converge_check_boundary') {
    const p = needProject()
    const file = need('file')
    const target = args.target !== undefined && args.target !== null && String(args.target).trim() !== '' ? String(args.target) : null
    const run = ctx.converge?.checkBoundary ?? (await import('./converge-tool.js')).runConvergeCheckBoundary
    return run({ root: p.root, profile: p.profile, project: p.projName, file, target })
  }
  if (name === 'converge_find_similar') {
    const p = needProject()
    const query = need('query')
    const limit = Number.isInteger(args.limit) && args.limit > 0 ? Math.min(args.limit, 50) : 10
    const run = ctx.converge?.findSimilar ?? (await import('./converge-tool.js')).runConvergeFindSimilar
    return run({ root: p.root, profile: p.profile, project: p.projName, query, limit })
  }
  if (name === 'converge_check_change') {
    const p = needProject()
    const base = validateRev(args.base ?? 'HEAD')
    const head = validateRev(args.head ?? 'WORKTREE')
    const run = ctx.converge?.checkChange ?? (await import('./converge-tool.js')).runConvergeCheckChange
    return run({ root: p.root, profile: p.profile, project: p.projName, base, head, dir: ctx.dir, crossFeatureRisk: Boolean(args.crossFeatureRisk) })
  }
  if (name === 'converge_refactor_plan') {
    const p = needProject()
    const kinds = args.kinds !== undefined && args.kinds !== null && String(args.kinds).trim() !== '' ? String(args.kinds) : null
    const maxRisk = args.risk !== undefined && args.risk !== null && String(args.risk).trim() !== '' ? String(args.risk) : 'low'
    const top = Number.isInteger(args.top) && args.top > 0 ? Math.min(args.top, 30) : 5
    const run = ctx.converge?.refactorPlan ?? (await import('./converge-tool.js')).runConvergeRefactorPlan
    return run({ root: p.root, profile: p.profile, project: p.projName, kinds, maxRisk, top, dir: ctx.dir })
  }
  if (!ctx.dir) throw new Error(`${name} 需要启动服务时传 --dir <结果目录>（或配置带有效 cacheDir 的 --workspace）`)
  const index = loadIndex(resultFiles(ctx.dir))
  if (name === 'api_impact') return apiImpact(index, need('api'))
  if (name === 'similar_apis') return similarApis(index, need('api'), { limit: Number.isInteger(args.limit) && args.limit > 0 ? args.limit : 10 })
  if (name === 'search_apis') return searchApis(index, need('text'))
  if (name === 'file_info') return fileInfo(index, need('file'), args.project)
  throw new Error(`没有这个工具：${name}`)
}

export function resultFiles(dir) {
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.json') && !f.startsWith('.') && !f.endsWith('.files.json'))
    .sort()
    .map((f) => join(dir, f))
  if (files.length === 0) throw new Error(`结果目录里没有 .json：${dir}（先用 code-audit api / exports 生成）`)
  return files
}

/**
 * 跑服务：按行读 stdin，一行一条请求；同一时间可能有多条在处理，各自写回
 * @param {{dir: string, projects?: Map<string, {root: string, profile: string}>, input?: NodeJS.ReadableStream, output?: NodeJS.WritableStream}} opts
 */
export function serve({ dir, projects = new Map(), input = process.stdin, output = process.stdout }) {
  let buf = ''
  const write = (obj) => output.write(`${JSON.stringify(obj)}\n`)
  input.setEncoding?.('utf8')
  input.on('data', (chunk) => {
    buf += chunk
    let nl
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (!line) continue
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: '不是合法的 JSON' } })
        continue
      }
      handle(msg, { dir, projects }).then((res) => res && write(res), (e) => write({ jsonrpc: '2.0', id: msg.id ?? null, error: { code: -32603, message: e.message } }))
    }
  })
}
