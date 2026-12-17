import { existsSync, readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { git } from '../history/git.js'

/** 从待验证提交的工作目录读取声明，并记录当前实际执行环境。 */
export function inspectEnvironment(root, rev = null) {
  const read = (name) => {
    try { return (rev ? git(root, ['show', `${rev}:${name}`]) : readFileSync(join(root, name), 'utf8')).trim() } catch { return null }
  }
  let pkg = {}
  try { pkg = JSON.parse(read('package.json') ?? '{}') } catch { pkg = {} }
  const actual = {
    node: version(process.execPath, ['--version']),
    npm: commandVersion('npm'),
    pnpm: commandVersion('pnpm'),
    yarn: commandVersion('yarn')
  }
  const declaredNode = read('.nvmrc') ?? read('.node-version') ?? pkg.engines?.node ?? null
  const declaredPackageManager = pkg.packageManager ?? null
  const exists = (name) => {
    if (!rev) return existsSync(join(root, name))
    try { git(root, ['cat-file', '-e', `${rev}:${name}`]); return true } catch { return false }
  }
  const ci = ['.gitlab-ci.yml', '.github/workflows', 'Jenkinsfile', '.circleci/config.yml'].filter(exists)
  const docker = ['Dockerfile', 'Dockerfile.dev', 'docker-compose.yml', 'docker-compose.yaml'].filter(exists)
  return {
    declared: { node: declaredNode, packageManager: declaredPackageManager, ci, docker },
    actual,
    match: { node: matchNode(actual.node, declaredNode), packageManager: matchPackageManager(actual, declaredPackageManager) },
    source: '待验证提交的 package.json/.nvmrc/.node-version、CI/Docker 文件；版本为 verify 进程实际环境'
  }
}

function version(file, args) {
  try { return execFileSync(file, args, { encoding: 'utf8' }).trim().replace(/^v/, '') } catch { return null }
}
function commandVersion(command) {
  try { return execFileSync(command, ['--version'], { encoding: 'utf8' }).trim().replace(/^v/, '') } catch { return null }
}
function matchNode(actual, declared) {
  if (!actual || !declared) return 'unknown'
  const cur = parseVersion(actual)
  if (!cur) return 'unknown'
  const branches = String(declared).split('||').map((s) => s.trim()).filter(Boolean)
  if (branches.length === 0) return 'unknown'
  let recognized = false
  for (const branch of branches) {
    const tokens = branch.match(/(?:>=|<=|>|<|\^|~|=)?\s*v?\d+(?:\.(?:\d+|x|\*))?(?:\.(?:\d+|x|\*))?/g)
    if (!tokens || tokens.length === 0) continue
    recognized = true
    if (tokens.every((token) => satisfies(cur, token))) return 'match'
  }
  return recognized ? 'mismatch' : 'unknown'
}
function parseVersion(v) {
  const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(String(v).trim())
  return m ? [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)] : null
}
function cmpVersion(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i]
  return 0
}
function satisfies(cur, token) {
  const m = /^(>=|<=|>|<|\^|~|=)?\s*v?(\d+)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?$/.exec(token.trim())
  if (!m) return false
  const op = m[1] || '='
  const major = Number(m[2])
  const minorWild = !m[3] || m[3] === 'x' || m[3] === '*'
  const patchWild = !m[4] || m[4] === 'x' || m[4] === '*'
  const minor = minorWild ? 0 : Number(m[3])
  const patch = patchWild ? 0 : Number(m[4])
  const target = [major, minor, patch]
  if (op === '>=') return cmpVersion(cur, target) >= 0
  if (op === '>') return cmpVersion(cur, target) > 0
  if (op === '<=') return cmpVersion(cur, [major, minorWild ? Infinity : minor, patchWild ? Infinity : patch]) <= 0
  if (op === '<') return cmpVersion(cur, target) < 0
  if (op === '^') {
    const upper = major > 0 ? [major + 1, 0, 0] : minor > 0 ? [0, minor + 1, 0] : [0, 0, patch + 1]
    return cmpVersion(cur, target) >= 0 && cmpVersion(cur, upper) < 0
  }
  if (op === '~') {
    const upper = minorWild ? [major + 1, 0, 0] : [major, minor + 1, 0]
    return cmpVersion(cur, target) >= 0 && cmpVersion(cur, upper) < 0
  }
  if (cur[0] !== major) return false
  if (!minorWild && cur[1] !== minor) return false
  if (!patchWild && cur[2] !== patch) return false
  return true
}
function matchPackageManager(actual, declared) {
  if (!declared || typeof declared !== 'string') return 'unknown'
  const m = /^(npm|pnpm|yarn)@(.+)$/.exec(declared)
  if (!m || !actual[m[1]]) return 'unknown'
  return actual[m[1]] === m[2] ? 'match' : 'mismatch'
}
