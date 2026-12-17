/**
 * 证据等级描述结论是否形成证据闭环，不替代 status，也不自动授权删除。
 * 报告生成时计算，保证已有的扫描 JSON 仍可读取。
 */
export const EVIDENCE_GRADES = ['S', 'A', 'B', 'C', 'D']
export const API_FRONTEND_CANDIDATE = 'A 前端停用候选'

const RISKY = new Set(['unknown', 'external', 'pending', 'dormant'])
const DELETE_CANDIDATES = new Set(['dead', 'dead-only-ref'])

const dimension = (level, reasons = []) => ({ level, reasons })
const result = (grade, action, dimensions, blockers = []) => ({ grade, action, dimensions, blockers, summary: blockers[0] ?? '证据链已满足当前动作的要求' })

/** 文件维度：S 需要静态结论、历史与真实删除后的构建/测试验证。 */
export function assessFile(item) {
  const hasHistory = Boolean(item.history?.introduced?.hash)
  const history = hasHistory ? dimension('high', ['已查到文件引入提交']) : dimension('unknown', ['缺少文件引入提交'])
  const verificationGaps = []
  if (!item.verify) verificationGaps.push('尚未做真实删除验证')
  else if (!item.verify.steps) verificationGaps.push('验证结果未记录实际执行的步骤，请重新运行 verify')
  else {
    for (const [step, label] of [['build', '构建'], ['test', '测试']]) {
      const outcome = item.verify.steps[step]
      if (!outcome) verificationGaps.push(`未执行${label}对比`)
      else if (!outcome.baselineOk || !outcome.currentOk) verificationGaps.push(`${label}在基线或实删后未成功`)
    }
  }
  const verified = item.verify?.passed === true && verificationGaps.length === 0
  const build = item.verify?.passed === false
    ? dimension('conflict', ['删除后构建或测试对比发现回归'])
    : verified
      ? dimension('high', ['基线和实删后的构建及测试均成功，基线对比通过'])
      : dimension(item.verify?.steps ? 'partial' : 'unknown', verificationGaps)
  const dimensions = {
    coverage: dimension('high', ['入口 import 图已扫描']),
    directness: dimension('high', ['由静态引用关系判定']),
    history,
    build,
    runtime: dimension('unknown', ['未采集运行时使用证据']),
    external: dimension('unknown', ['未采集生产侧证据'])
  }
  if (RISKY.has(item.status) || item.verify?.passed === false) return result('D', '保留并排查', dimensions, ['存在无法静态确认的引用或删除验证冲突'])
  if (DELETE_CANDIDATES.has(item.status)) {
    if (verified && hasHistory) return result('S', '文件删除候选', dimensions)
    if (hasHistory) return result('A', '文件删除候选', dimensions, verificationGaps)
    return result('B', '文件删除候选', dimensions, [...history.reasons, ...verificationGaps])
  }
  if (item.status === 'live') return result('A', '保留', dimensions)
  return result('B', '保留或人工确认', dimensions, ['当前状态不支持直接删除'])
}

/** 导出维度：tree-shaking 只能佐证；S 仍需要真实删除验证。 */
export function assessExport(item) {
  const removed = item.evidence?.some((e) => e.rule === 'bundler-removed')
  const rendered = item.evidence?.some((e) => e.rule === 'bundler-rendered')
  const verified = item.verify?.passed === true
  const dimensions = {
    coverage: dimension('high', ['入口导出引用已扫描']),
    directness: dimension('high', ['由导入和导出关系判定']),
    history: item.history ? dimension('high', ['已查询 Git 历史']) : dimension('unknown', ['未查询 Git 历史']),
    build: rendered ? dimension('conflict', ['tree-shaking 保留该导出']) : removed ? dimension('partial', ['tree-shaking 已摇掉该导出']) : verified ? dimension('high', ['删除后构建和测试与基线一致']) : dimension('unknown', ['未取得打包或删除验证证据']),
    runtime: dimension('unknown', ['未采集运行时使用证据']),
    external: dimension('unknown', ['未采集生产侧证据'])
  }
  if (RISKY.has(item.status) || rendered || item.verify?.passed === false) return result('D', '保留并排查', dimensions, ['构建或静态分析存在冲突/未知项'])
  if (DELETE_CANDIDATES.has(item.status)) {
    if (item.history && removed && verified) return result('S', '导出删除候选', dimensions)
    if (item.history && removed) return result('A', '导出删除候选', dimensions, ['tree-shaking 仅是佐证，尚未做真实删除验证'])
    return result('B', '导出删除候选', dimensions, ['缺少历史或 tree-shaking 证据'])
  }
  return result(item.status === 'live' ? 'A' : 'B', '保留或人工确认', dimensions, item.status === 'live' ? [] : ['当前状态不支持直接删除'])
}

/** 接口维度：A 级候选的证据范围限于前端停用。 */
export function assessApiRow({ verdict, entries, coverageIssues }) {
  const risky = entries.some((e) => RISKY.has(e.status))
  const historyComplete = entries.length > 0 && entries.every((e) => e.historyTraced && e.history && !e.history.weak)
  const dimensions = {
    coverage: coverageIssues.length ? dimension('partial', coverageIssues) : dimension('high', ['规则覆盖报告无缺口']),
    directness: dimension('high', ['由静态调用和定义关系判定']),
    history: historyComplete ? dimension('high', ['每个项目都有明确历史证据']) : dimension('partial', ['部分项目未完成或未查到历史']),
    build: dimension('unknown', ['接口报告未包含所有构建入口的产物证据']),
    runtime: dimension('unknown', ['未采集生产网关访问日志']),
    external: dimension('unknown', ['外部系统和脚本调用前端不可见'])
  }
  if (risky || verdict === 'C 高风险') return result('D', '保留并排查', dimensions, ['存在分支、动态调用或图外使用的不确定性'])
  if (verdict === '在用' || verdict === 'C 保留') return result('A', '保留', dimensions)
  if (verdict === API_FRONTEND_CANDIDATE && coverageIssues.length === 0) {
    return result('A', '前端停用候选', dimensions, ['后端下线待确认：缺少覆盖完整业务周期的生产访问日志'])
  }
  return result('B', '人工审核', dimensions, coverageIssues.length ? coverageIssues : ['历史、规则覆盖或调用范围尚未闭环'])
}
