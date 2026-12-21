/**
 * 仓库准备模块：支持「本地目录（root）」和「Git 仓库链接（repo）」两种接入方式。
 *
 * 原则：
 * - 不侵入、不改动任何业务仓库：
 *   - 本地目录（root）：只读访问，不执行 git fetch / checkout 等任何写操作
 *   - 远程仓库（repo）：克隆到 code-audit 自己管理的缓存目录（默认 .cache/repos/<项目名>），
 *     使用 --no-checkout（不检出工作区文件，体积极小），按需执行 git fetch --prune origin
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { git, resolveCommit } from '../history/git.js'

/**
 * 从 Git 仓库链接推断项目名
 * 例：git@gitlab.example.com:team/findip-mec-web.git -> findip-mec-web
 *     https://github.com/org/my-app.git/ -> my-app
 * @param {string} repoUrl
 */
export function inferRepoName(repoUrl) {
  const cleaned = String(repoUrl).trim().replace(/[\\/]+$/, '').replace(/\.git$/i, '')
  const seg = cleaned.split(/[/:\\]/).filter(Boolean).pop()
  if (!seg) throw new Error(`无法从仓库地址推断项目名，请显式指定 name：${repoUrl}`)
  return ensureSafeName(seg)
}

/**
 * 校验项目名，防止拼接缓存目录或报告路径时出现路径穿越
 * @param {string} name
 */
export function ensureSafeName(name) {
  if (typeof name !== 'string' || !name.trim()) {
    throw new Error('项目名不能为空')
  }
  const trimmed = name.trim()
  if (trimmed === '.' || trimmed === '..' || /[\\/]/.test(trimmed) || trimmed.includes('..')) {
    throw new Error(`非法项目名（不能包含路径分隔符或 ..）：${name}`)
  }
  return trimmed
}

/**
 * 准备项目仓库并返回可用于分析的本地路径与完整提交号
 * @param {{name: string, root?: string, repo?: string, branch?: string, rev?: string}} project
 * @param {{reposDir: string, sync?: boolean, log?: (msg: string) => void}} opts
 * @returns {{root: string, rev: string, source: 'local'|'repo'}}
 */
export function prepareProjectRepo(project, { reposDir, sync = true, log = () => {} }) {
  if (project.root) {
    if (!existsSync(project.root)) {
      throw new Error(`找不到本地项目目录：${project.root}（项目：${project.name}）`)
    }
    const targetRev = project.rev || project.branch || 'HEAD'
    return {
      root: project.root,
      rev: resolveCommit(project.root, targetRev),
      source: 'local'
    }
  }

  if (!project.repo) {
    throw new Error(`项目 ${project.name} 必须配置 root（本地目录）或 repo（Git 仓库链接）`)
  }

  const name = ensureSafeName(project.name)
  const dir = resolve(reposDir, name)
  const gitDir = join(dir, '.git')

  if (!existsSync(gitDir)) {
    mkdirSync(dirname(dir), { recursive: true })
    log(`[克隆仓库] ${name}（${project.repo}）...`)
    runGitClone(project.repo, dir)
  } else if (sync) {
    syncExistingRepo(dir, name, project.repo, log)
  }

  const rev = resolveRemoteCommit(dir, project)
  return { root: dir, rev, source: 'repo' }
}

function runGitClone(repoUrl, targetDir) {
  try {
    execFileSync('git', ['clone', '--no-checkout', repoUrl, targetDir], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe']
    })
  } catch (e) {
    const detail = String(e.stderr || e.message).trim()
    throw new Error(`克隆仓库失败（${repoUrl}）：${detail}`)
  }
}

function syncExistingRepo(dir, name, repoUrl, log) {
  try {
    const currentUrl = git(dir, ['remote', 'get-url', 'origin'])
    if (currentUrl !== repoUrl) {
      git(dir, ['remote', 'set-url', 'origin', repoUrl])
    }
  } catch {
    git(dir, ['remote', 'add', 'origin', repoUrl])
  }
  log(`[同步仓库] ${name}...`)
  git(dir, ['fetch', '--prune', 'origin'])
  try {
    git(dir, ['remote', 'set-head', 'origin', '--auto'])
  } catch {
    // 某些本地测试仓库或精简远端不支持自动解析默认分支，忽略即可
  }
}

function resolveRemoteCommit(dir, project) {
  if (project.rev) {
    return resolveCommit(dir, project.rev)
  }
  if (project.branch) {
    try {
      return resolveCommit(dir, `origin/${project.branch}`)
    } catch {
      return resolveCommit(dir, project.branch)
    }
  }
  try {
    return resolveCommit(dir, 'origin/HEAD')
  } catch {
    return resolveCommit(dir, 'HEAD')
  }
}
