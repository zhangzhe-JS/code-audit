/**
 * verify 主流程：在临时目录里删掉 dead / dead-only-ref，跑构建、测试，和基线比较，结果写进数据
 *
 * - 用数据里记录的提交（project.rev）：和 scan、history 看到的是同一份代码
 * - 基线构建本来就失败时无法验证，直接报错；基线测试本来就有失败的，按「新增失败」比较
 * - 删了会出问题的：status 改成 unknown，证据写上实际删掉后出的问题。静态分析没看出来的使用，不能当死代码
 * - 轮数用完还没确认的：verify 留空（未验证），状态不变；上一次 verify 留下的结论先清掉，不沿用
 * - 启用了打包器证据（verify.bundler）：静态分析说当前构建用不到（CLAIMS_UNUSED）、基线构建却加载了的，判 unknown。
 *   要删的就不删了：这类文件删了多半构建失败，提前拿掉就不用走对半查找
 * - 基线有缓存就复用（cache.js）：重跑时省掉一遍构建和测试
 */
import { readFileSync, existsSync, realpathSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { dirname, join, posix } from 'node:path'
import { createWorkspace } from './workspace.js'
import { prepareBaseline, runSteps } from './baseline.js'
import { collectModules, workDirsOf } from './bundlers/index.js'
import { runCommand } from './run-command.js'
import { compare, failures, passedCount } from './signals.js'
import { locate } from './locate.js'
import { searchDeletions } from './search.js'
import { isQuarantinedPath } from '../core/config.js'
import { validate } from '../core/schema.js'
import { inspectEnvironment } from './environment.js'

/** 要验证的状态：静态分析认为能删的 */
export const DELETABLE = Object.freeze(['dead', 'dead-only-ref'])

/**
 * 这些状态都在说「当前分支的构建用不到它」（其他分支在用、只有测试用、只在注释里、没人用）。
 * 打包器却加载了它，说明静态分析漏看了引用，结论不可信
 */
export const CLAIMS_UNUSED = Object.freeze(['dead', 'dead-only-ref', 'test-only', 'dormant', 'pending'])

/** 轮数上限：一轮几十秒到几分钟，几十轮就是一两个小时，再多不如人工看 */
export const MAX_ROUNDS = 40

/**
 * @param {object} opts
 * @param {import('../core/schema.js').Report} opts.data   history 输出的数据
 * @param {string} opts.root
 * @param {Readonly<import('../core/config.js').Config>} opts.config
 * @param {(msg: string) => void} [opts.log]
 * @param {number} [opts.maxRounds]
 * @param {typeof runCommand} [opts.run] 测试时可以替换
 * @param {boolean} [opts.useCache] 复用缓存的基线，默认 true
 * @param {string} [opts.cacheDir]  测试时可以换
 * @returns {Promise<{data: import('../core/schema.js').Report, summary: object}>}
 */
export async function verifyReport({ data, root, config, log = () => {}, maxRounds = MAX_ROUNDS, run = runCommand, useCache = true, cacheDir }) {
  const errors = validate(data)
  if (errors.length > 0) throw new Error(`数据不符合格式：\n- ${errors.join('\n- ')}`)
  if (!config.verify.build && !config.verify.test) throw new Error('配置里没有写 verify 的命令（build、test）')

  let targets = data.items.filter((i) => i.kind === 'file' && DELETABLE.includes(i.status)).map((i) => i.target)
  const result = structuredClone(data)
  result.verification = { ...(result.verification ?? {}), environment: inspectEnvironment(root, data.project.rev) }
  // 上一次 verify 的结论作废：这次没来得及验证的（轮数用完、被打包器证据拿掉的）不能沿用旧的 passed，否则会进隔离计划
  const pending = new Set(targets)
  for (const item of result.items) if (pending.has(item.target)) item.verify = null
  if (targets.length === 0) {
    log('没有要验证的文件（dead、dead-only-ref）')
    return { data: result, summary: { targets: 0, passed: 0, failed: 0, unverified: 0, rounds: 0, bundled: [], contradicted: [] } }
  }
  const total = targets.length

  log(`准备临时目录：提交 ${data.project.rev}`)
  const ws = createWorkspace({ root, rev: data.project.rev })
  try {
    const steps = (logDir) => runSteps({ cwd: ws.dir, verify: config.verify, run, logDir })
    log('基线（不删任何文件）…')
    const base = await prepareBaseline({ root, ws, verify: config.verify, useCache, cacheDir, run, log })
    const baseline = base.results
    if (baseline.build && !baseline.build.ok) {
      throw new Error('基线构建就失败了，无法判断删文件有没有影响。先用 verify（不带 --in）试跑，确认构建命令能跑通')
    }
    if (baseline.test && !baseline.test.ok) {
      const baseOutput = baseline.test.signals || baseline.test.output
      if (failures(baseOutput, base.workDir).length === 0 && passedCount(baseOutput, base.workDir) === null) {
        throw new Error('基线测试失败且无法识别测试结果，无法安全比较。请先修复测试命令或换能输出用例结果的 reporter')
      }
      log('  基线测试本来就有失败：按「新增失败的测试」比较')
    }

    // 打包器加载过、静态分析却说「当前构建用不到」的：判 unknown，要删的不删
    const contradicted = base.modules ? result.items.filter((i) => i.kind === 'file' && CLAIMS_UNUSED.includes(i.status) && base.modules.has(i.target)) : []
    const bundled = contradicted.filter((i) => targets.includes(i.target)).map((i) => i.target)
    if (config.verify.bundler) {
      if (base.bundlerDropped) {
        log(`  没有打包器证据：${base.bundlerDropped}。照常验证`)
      } else if (!base.modules) {
        log(`  没拿到打包器的模块列表：构建没有经过套好的配置（构建命令用了别的配置文件？可以在 verify.bundlerConfig 里写上）。照常验证，只是没有这条证据`)
      } else {
        log(`  打包器（${config.verify.bundler}）记录了 ${base.builds} 次构建，加载了 ${base.modules.size} 个源码文件`)
        if (contradicted.length > 0) {
          log(`  其中 ${contradicted.length} 个静态分析说当前构建用不到（${[...new Set(contradicted.map((i) => i.status))].join('、')}），构建却加载了：判 unknown${bundled.length > 0 ? `，${bundled.length} 个要删的不删` : ''}`)
        }
      }
    }
    for (const item of contradicted) {
      const was = item.status
      item.status = 'unknown'
      item.evidence.push({
        rule: 'bundler-included',
        detail: `构建（${config.verify.bundler}）加载了这个文件，和静态分析的结论（${was}）矛盾：静态分析漏看了引用（可能是 glob、插件、别名等）。${DELETABLE.includes(was) ? '不删，' : ''}请人工确认`
      })
    }
    targets = targets.filter((t) => !bundled.includes(t))
    if (targets.length === 0) {
      log('剩下没有要删的文件')
      const errs = validate(result)
      if (errs.length > 0) throw new Error(`生成的数据不符合格式（工具内部错误）：\n- ${errs.join('\n- ')}`)
      return {
        data: result,
        summary: { targets: total, passed: 0, failed: 0, unverified: 0, rounds: 0, bundled, contradicted: contradicted.map((i) => i.target), bundlerDropped: base.bundlerDropped, baselineCachedAt: base.cachedAt }
      }
    }

    const workDirs = [ws.dir, realpathSync(ws.dir)]
    const units = groupUnits(result.items, targets)
    log(`要验证 ${targets.length} 个文件，有 import 关系的绑在一起，共 ${units.length} 组`)

    const search = await searchDeletions({
      units,
      maxRounds,
      log,
      run: async (deleted) => {
        ws.setRemoved(deleted)
        return compare(baseline, await steps(), { baseline: [base.workDir], current: workDirs })
      },
      deadline: Date.now() + config.verify.maxSeconds * 1000,
      locate: (cmp, deleted) =>
        locate({
          newLines: cmp.newLines,
          newFailures: cmp.test.newFailures,
          deleted,
          aliases: config.aliases,
          readFile: (p) => (existsSync(join(ws.dir, p)) ? readFileSync(join(ws.dir, p), 'utf8') : null)
        })
    })

    // 轮数用完、没来得及一起删掉确认：能删的也算未验证
    if (search.good.length > 0 && !search.final) {
      search.unverified.push(...search.good)
      search.good = []
    }
    // 分开删没问题、一起删出了问题：能删的也不敢说能删
    const finalFailed = search.final && !search.final.passed
    const byFile = new Map(result.items.map((i) => [i.target, i]))
    const stamp = (cmp, passed) => ({ rev: ws.commit, build: { ...cmp.build }, test: { ...cmp.test }, steps: cmp.steps, passed })

    for (const unit of search.good) {
      for (const f of unit) byFile.get(f).verify = stamp(search.final, !finalFailed)
    }
    for (const { unit, cmp } of search.bad) {
      for (const f of unit) {
        const item = byFile.get(f)
        item.verify = stamp(cmp, false)
        item.status = 'unknown'
        item.evidence.push({ rule: 'verify-failed', detail: failureDetail(cmp, unit) })
      }
    }
    if (finalFailed) {
      for (const unit of search.good) {
        for (const f of unit) {
          const item = byFile.get(f)
          item.status = 'unknown'
          item.evidence.push({ rule: 'verify-failed', detail: `单独删没问题，和其他文件一起删掉后：${search.final.problems.join('、')}` })
        }
      }
    }

    // 隔离前黑盒产物模块 Diff：在临时目录模拟移入 _deprecated 后再跑一次构建，对比基线模块集
    let blackboxDiff = null
    let blackboxBlocked = 0
    if (!finalFailed && search.good.length > 0 && config.verify.build && base.modules && base.bundlerEnv) {
      const goodFiles = search.good.flat()
      blackboxDiff = await runQuarantineBlackboxCheck({ ws, base, config, goodFiles, run, log })
      result.verification.blackboxDiff = blackboxDiff

      if (blackboxDiff.leakedDeprecated.length > 0) {
        const leakedOriginals = new Set(blackboxDiff.leakedOriginals)
        for (const orig of leakedOriginals) {
          const item = byFile.get(orig)
          if (!item) continue
          item.status = 'unknown'
          if (item.verify) item.verify.passed = false
          item.evidence.push({
            rule: 'blackbox-deprecated-leak',
            detail: `模拟移入 ${config.quarantine.dirName} 后被打包器（${config.verify.bundler}）反扫加载，存在宽泛 glob 等风险，不隔离`
          })
          blackboxBlocked++
        }
      }
      if (!blackboxDiff.buildOk || blackboxDiff.builds === 0 || blackboxDiff.missingModules.length > 0) {
        const reason = !blackboxDiff.buildOk
          ? '模拟移入隔离目录后构建失败'
          : blackboxDiff.builds === 0
            ? `模拟移入隔离目录后未采集到打包器（${config.verify.bundler}）模块记录（builds=0），无法确认是否安全`
            : `模拟移入隔离目录后基线模块缺失 ${blackboxDiff.missingModules.length} 个（${blackboxDiff.missingModules.slice(0, 5).join('、')}）`
        for (const f of goodFiles) {
          const item = byFile.get(f)
          if (!item || item.status === 'unknown') continue
          item.status = 'unknown'
          if (item.verify) item.verify.passed = false
          item.evidence.push({ rule: 'blackbox-diff-failed', detail: `${reason}，需人工核对，暂不隔离` })
          blackboxBlocked++
        }
      }
    }

    const errs = validate(result)
    if (errs.length > 0) throw new Error(`生成的数据不符合格式（工具内部错误）：\n- ${errs.join('\n- ')}`)
    const count = (units) => units.reduce((n, u) => n + u.length, 0)
    return {
      data: result,
      summary: {
        targets: total,
        bundled,
        contradicted: contradicted.map((i) => i.target),
        bundlerDropped: base.bundlerDropped,
        baselineCachedAt: base.cachedAt,
        passed: finalFailed ? 0 : Math.max(0, count(search.good) - blackboxBlocked),
        failed: count(search.bad.map((b) => b.unit)) + (finalFailed ? count(search.good) : 0) + blackboxBlocked,
        unverified: count(search.unverified),
        rounds: search.rounds,
        bad: search.bad.map((b) => ({ files: b.unit, problems: b.cmp.problems })),
        newWarnings: search.final?.build.newWarnings ?? [],
        blackboxDiff
      }
    }
  } finally {
    ws.cleanup()
  }
}

/**
 * 有 import 关系的候选绑成一组：引用方和被引用的要一起删
 * 关系取自 refs 里 via 为 static、引用方也在要删的文件里的
 * @returns {string[][]} 每组按路径排序，组按第一个文件排序
 */
export function groupUnits(items, targets) {
  const set = new Set(targets)
  const parent = new Map(targets.map((t) => [t, t]))
  const find = (x) => (parent.get(x) === x ? x : find(parent.get(x)))
  const union = (a, b) => parent.set(find(a), find(b))
  for (const item of items) {
    if (!set.has(item.target)) continue
    for (const r of item.refs) if (r.via === 'static' && set.has(r.from)) union(item.target, r.from)
  }
  const groups = new Map()
  for (const t of [...targets].sort()) {
    const root = find(t)
    groups.set(root, [...(groups.get(root) ?? []), t])
  }
  return [...groups.values()].sort((a, b) => (a[0] < b[0] ? -1 : 1))
}

/** 删了出问题时写进证据：出了什么问题，加上几行相关的报错 */
function failureDetail(cmp, unit) {
  const related = cmp.newLines.filter((l) => /error|fail|cannot|could not|not found|unresolved|无法|失败/i.test(l)).slice(0, 3)
  const group = unit.length > 1 ? `（和 ${unit.length - 1} 个互相引用的文件一起删）` : ''
  return `实际删掉后${group}：${cmp.problems.join('、')}${related.length ? `。报错：${related.join(' | ')}` : ''}`
}

/**
 * 隔离前黑盒产物模块 Diff：
 * 在临时目录中把通过实删验证的文件模拟移入隔离目录（_deprecated），重跑全部 build 变体，
 * 用打包器真实加载的模块集合与基线模块集合做 diff：
 * - missingModules：基线存在、隔离后消失的业务模块 → 可能误隔离
 * - leakedDeprecated：模拟移入 _deprecated 后反而被打包器反扫加载的模块 → 宽泛 glob 风险
 */
export async function runQuarantineBlackboxCheck({ ws, base, config, goodFiles, run, log }) {
  log(`\n黑盒产物模块 Diff（模拟移入 ${config.quarantine.dirName} 后重跑构建，对比基线模块集）…`)
  ws.setRemoved(new Set())

  const q = config.quarantine
  const central = q.layout === 'central'
  const centralDir = central ? (q.dir ?? `${config.sourceRoots[0]}/${q.dirName}`) : null
  const centralBase = central ? (q.base ?? config.sourceRoots[0]) : null
  const toOf = (file) =>
    central ? posix.join(centralDir, posix.relative(centralBase, file)) : posix.join(posix.dirname(file), q.dirName, posix.basename(file))

  const movedToOrigin = new Map()
  const movedPairs = []
  for (const from of goodFiles) {
    if (isQuarantinedPath(from, config)) continue
    if (central && !from.startsWith(`${centralBase}/`)) continue
    const to = toOf(from)
    const srcAbs = join(ws.dir, from)
    const dstAbs = join(ws.dir, to)
    if (!existsSync(srcAbs) || existsSync(dstAbs)) continue
    mkdirSync(dirname(dstAbs), { recursive: true })
    renameSync(srcAbs, dstAbs)
    movedToOrigin.set(to, from)
    movedPairs.push([srcAbs, dstAbs])
  }

  try {
    rmSync(base.bundlerOutDir, { recursive: true, force: true })
    const res = await runSteps({
      cwd: ws.dir,
      verify: { ...config.verify, test: null },
      run,
      env: base.bundlerEnv,
      log
    })
    const buildOk = Boolean(res.build?.ok)
    const after = collectModules(base.bundlerOutDir, workDirsOf(ws.dir))
    const hasBuilds = buildOk && after.builds > 0
    const missingModules = hasBuilds ? [...base.modules].filter((m) => !after.files.has(m)).sort() : []
    const leakedDeprecated = hasBuilds
      ? [...after.files].filter((m) => movedToOrigin.has(m) || (isQuarantinedPath(m, config) && !base.modules.has(m))).sort()
      : []
    const leakedOriginals = leakedDeprecated.map((m) => movedToOrigin.get(m)).filter(Boolean)
    const passed = hasBuilds && missingModules.length === 0 && leakedDeprecated.length === 0

    if (passed) {
      log(`  黑盒 Diff 通过：基线 ${base.modules.size} 个模块，模拟隔离后 ${after.files.size} 个模块，无业务模块缺失，无 ${q.dirName} 反扫渗入`)
    } else {
      if (!buildOk) log('  黑盒 Diff 失败：模拟移入隔离目录后构建报错')
      else if (after.builds === 0) log(`  黑盒 Diff 失败：模拟移入隔离目录后未采集到打包器（${config.verify.bundler}）模块记录（builds=0），为防漏检暂不隔离`)
      if (missingModules.length > 0) log(`  黑盒 Diff 告警：${missingModules.length} 个基线模块消失（${missingModules.slice(0, 5).join('、')}）`)
      if (leakedDeprecated.length > 0) log(`  黑盒 Diff 拦截：${leakedDeprecated.length} 个隔离文件被反扫进构建（${leakedDeprecated.slice(0, 5).join('、')}），已自动改判 unknown 不隔离`)
    }

    return {
      builds: after.builds,
      buildOk,
      baselineModules: base.modules.size,
      afterModules: after.files.size,
      missingModules,
      leakedDeprecated,
      leakedOriginals,
      passed
    }
  } finally {
    for (const [srcAbs, dstAbs] of movedPairs.reverse()) {
      if (existsSync(dstAbs) && !existsSync(srcAbs)) renameSync(dstAbs, srcAbs)
    }
  }
}
