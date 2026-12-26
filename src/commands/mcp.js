/**
 * mcp 子命令：启动 MCP 服务（stdio），给 AI 编码工具用
 *
 * 用法：
 *   code-audit mcp --workspace profiles/workspace.js [--dir <结果目录>]
 *   code-audit mcp --dir <结果目录> [--check <仓库目录>::<profile>]...
 *
 * 标准 stdio MCP 服务，任意支持 MCP 的客户端（Antigravity、Cursor、VS Code 等）均可通过 mcpServers JSON 配置接入：
 *   { "command": "node", "args": ["/path/to/code-audit/bin/code-audit.js", "mcp", "--workspace", "/path/to/code-audit/profiles/workspace.js"] }
 */
import { parseArgs } from 'node:util'
import { existsSync, statSync } from 'node:fs'
import { basename, dirname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadWorkspace } from './run.js'
import { serve } from '../mcp/server.js'

const TOOL_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

/** 兼容从业务仓 cwd 启动 MCP 时，workspace.js 中相对 code-audit 根目录写的路径 */
function resolveWithToolRootFallback(absFromCwd) {
  if (!absFromCwd || existsSync(absFromCwd)) return absFromCwd
  const rel = relative(process.cwd(), absFromCwd)
  if (!rel.startsWith('..') && !rel.startsWith('/')) {
    const candidate = resolve(TOOL_ROOT, rel)
    if (existsSync(candidate)) return candidate
  }
  return absFromCwd
}

const USAGE = `用法：
  code-audit mcp --workspace <workspace.js> [--dir <结果目录>] [--check <仓库目录>::<profile>]...
  code-audit mcp --dir <结果目录> [--check <仓库目录>::<profile>]...

启动 MCP 服务（stdio），提供工具：
  - 接口/死代码查询：api_impact、similar_apis、search_apis、file_info、check_change
  - 架构收敛防呆（P1-b）：converge_check_boundary（写前查边界）、converge_find_similar（写前查重）、converge_check_change（改后秒级自检）

参数说明：
  --workspace  自动从工作区配置登记所有本地 root 项目（免手写多个 --check），并默认复用 ws.cacheDir 作为 --dir
  --dir        code-audit api / exports 结果目录（每次调用都重新读）
  --check      手动登记允许检查的项目（<仓库目录>::<profile>，可写多次）；profile 会被加载执行，只允许登记过的项目

标准 stdio MCP 协议，任意 MCP 客户端均可按如下配置接入（mcpServers）：
  command: node
  args: ["<code-audit 目录>/bin/code-audit.js", "mcp", "--workspace", "<code-audit 目录>/profiles/workspace.js"]`

export async function run(argv) {
  let values
  try {
    ;({ values } = parseArgs({
      args: argv,
      options: {
        dir: { type: 'string' },
        workspace: { type: 'string' },
        check: { type: 'string', multiple: true },
        help: { type: 'boolean', short: 'h' }
      }
    }))
  } catch (e) {
    console.error(`${e.message}\n\n${USAGE}`)
    process.exitCode = 1
    return
  }
  if (values.help) return console.log(USAGE)

  const projects = new Map()
  let dir = values.dir ? resolve(values.dir) : null

  if (values.workspace) {
    try {
      const wsPath = resolveWithToolRootFallback(resolve(values.workspace))
      const ws = await loadWorkspace(wsPath)
      const cacheDir = resolveWithToolRootFallback(ws.cacheDir)
      if (!dir && cacheDir && existsSync(cacheDir) && statSync(cacheDir).isDirectory()) {
        dir = cacheDir
      }
      for (const p of ws.projects) {
        const root = resolveWithToolRootFallback(p.root)
        const profile = resolveWithToolRootFallback(p.profile)
        if (root && existsSync(root) && existsSync(profile)) {
          projects.set(p.name, { root, profile })
        }
      }
    } catch (e) {
      console.error(`加载 --workspace 失败：${e.message}`)
      process.exitCode = 1
      return
    }
  }

  for (const item of values.check ?? []) {
    const [root, profile] = item.split('::')
    if (!root || !profile || !existsSync(resolve(root)) || !existsSync(resolve(profile))) {
      console.error(`--check 写法是 <仓库目录>::<profile>，两个都要存在：${item}`)
      process.exitCode = 1
      return
    }
    projects.set(basename(resolve(root)), { root: resolve(root), profile: resolve(profile) })
  }

  if (values.dir && (!dir || !existsSync(dir) || !statSync(dir).isDirectory())) {
    console.error(`--dir 指定的目录不存在：${values.dir}\n\n${USAGE}`)
    process.exitCode = 1
    return
  }
  if (!dir && projects.size === 0) {
    console.error(`缺少 --dir 或 --workspace（或 --check），请至少提供一项\n\n${USAGE}`)
    process.exitCode = 1
    return
  }

  const parts = []
  if (dir) parts.push(`结果目录：${dir}`)
  if (projects.size > 0) parts.push(`已登记可检查项目（${projects.size}）：${[...projects.keys()].join('、')}`)
  console.error(`code-audit / code-converge MCP 服务已启动，${parts.join('；')}`)
  serve({ dir, projects })
}
