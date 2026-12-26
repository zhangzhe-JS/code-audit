/**
 * code-converge 集中配置表与校验（消除散落魔法数字）
 *
 * 生效优先级：
 *   DEFAULT_CONVERGE_CONFIG（系统默认）
 *     → profile.converge（项目级覆盖）
 *     → CLI 参数（单次临时覆盖）
 */

export const DEFAULT_SHARED_SEGMENTS = Object.freeze([
  'components', 'common', 'shared', 'utils', 'util', 'lib', 'libs',
  'api', 'apis', 'services', 'store', 'stores',
  'hooks', 'composables', 'mixins',
  'constants', 'constant', 'enums', 'types', 'typings', 'models',
  'styles', 'style', 'assets', 'i18n', 'locales', 'icons',
  'directive', 'directives', 'filters', 'plugins',
  'layouts', 'layout', 'router', 'routers', 'routes',
  'bootstrap', 'shims', 'config', 'mock', 'mocks', 'tests', 'test', '__tests__'
])

export const DEFAULT_FEATURE_CONTAINERS = Object.freeze([
  'modules', 'features', 'views', 'pages', 'domains'
])

export const DEFAULT_SPECIAL_FRAGMENT_PATTERNS = Object.freeze([
  /(?:^|\/).*(?:mixin|adapter|helper|codec|mapper|payload|formatter|hook|composable)/i
])

export const DEFAULT_SKIP_DUPLICATE_FN_NAMES = Object.freeze([
  'default', 'data', 'created', 'mounted', 'beforeDestroy', 'beforeUnmount',
  'destroyed', 'unmounted', 'render', 'setup', 'install', 'constructor'
])

export const DEFAULT_GENERIC_SHORT_FN_NAMES = Object.freeze([
  'handler', 'get', 'set', 'init', 'reset', 'clear', 'close', 'open', 'submit', 'cancel', 'confirm'
])

export const DEFAULT_NOISE_SUBJECT_PATTERNS = Object.freeze([
  /^(?:style|chore|build|ci|docs)(?:\([^)]*\))?:/i,
  /\b(?:prettier|eslint|lint(?:\s+fix)?|format(?:ting)?)\b/i,
  /(?:代码格式化|格式化代码|自动格式化)/,
  /^Merge\b/i
])

export const DEFAULT_COCHANGE_IGNORE_PATTERNS = Object.freeze([
  /(?:^|\/)(?:i18n|locales?)\//i
])

export const DEFAULT_CONVERGE_CONFIG = Object.freeze({
  // Git 共变窗口
  days: 180,
  maxCommits: 1000,
  // 大重构截断：'auto' 表示按仓库有效提交 P95 自适应并夹在 [autoMaxFilesMin, autoMaxFilesMax]；也可传具体整数
  maxFilesPerCommit: 'auto',
  autoMaxFilesMin: 15,
  autoMaxFilesMax: 40,
  // 低活跃仓自适应：有效提交数低于该值时，高置信/观察区共变次数门槛自动降 1（不低于 captureMinCochanges）
  lowActivityCommitThreshold: 80,
  // 宽采集底线（写入 converge.json，防止在采集阶段丢数据）
  captureMinCochanges: 2,
  captureMinConfidence: 0.3,
  // 三档分级阈值（high 必看 / watch 观察区 / weak 存档备查）
  tiers: Object.freeze({
    high: Object.freeze({
      minCochanges: 4,
      minConfidence: 0.6,
      crossFeatureMinCochanges: 3,
      crossFeatureMinConfidence: 0.5
    }),
    watch: Object.freeze({
      minCochanges: 3,
      minConfidence: 0.45,
      crossFeatureMinCochanges: 2,
      crossFeatureMinConfidence: 0.4
    })
  }),
  // 跨业务域热点私有文件高亮门槛（仅用于置顶提示，>= 1 条全量保留）
  hotTargetMinFeatures: 2,
  // P0-b 过度拆分 / 碎文件 / 空壳层阈值
  microFileMaxLines: 60,
  singleUseSpecialMaxLines: 200,
  fragmentedParentMinChildren: 3,
  thinWrapperMaxLines: 25,
  // P0-c 跨目录重复造轮子（双胞胎函数）阈值
  duplicateMinLines: 6,
  duplicateMinNodes: 25,
  duplicateStructThreshold: 0.78,
  duplicateMaxClusters: 30,
  // 通用动作名（如 submit/confirm/init）仅在行数 <= genericFnMaxLines 时按样板跳过，避免漏掉大型重复表单提交逻辑
  genericFnMaxLines: 15,
  skipDuplicateFnNames: DEFAULT_SKIP_DUPLICATE_FN_NAMES,
  genericShortFnNames: DEFAULT_GENERIC_SHORT_FN_NAMES,
  // 过滤账单与盲区抽样数量
  auditSampleSize: 5,
  // 业务域一级容器目录名（支持 Next.js 'app'、DDD 'contexts' 等按项目覆盖）
  featureContainers: DEFAULT_FEATURE_CONTAINERS,
  // 公共目录白名单
  sharedSegments: DEFAULT_SHARED_SEGMENTS,
  // 一次性抽象角色路径/文件名匹配正则（支持 RegExp 或字符串）
  specialFragmentPatterns: DEFAULT_SPECIAL_FRAGMENT_PATTERNS,
  // 噪音提交正则（支持 RegExp 或字符串）
  noiseSubjectPatterns: DEFAULT_NOISE_SUBJECT_PATTERNS,
  // 共变分析忽略路径正则（支持 RegExp 或字符串）
  cochangeIgnorePatterns: DEFAULT_COCHANGE_IGNORE_PATTERNS,
  // 工作区 SUMMARY.md 健康告警阈值（可按大仓/小仓调整）
  healthThresholds: Object.freeze({
    hotTargets: 3,
    exactClones: 5,
    avgSpread: 6
  }),
  // 项目级人工豁免白名单（命中项不会静默吞掉，会在报告附录 B 显式列出）
  ignore: Object.freeze({
    thinWrappers: Object.freeze([]),
    singleUseFiles: Object.freeze([]),
    crossFeature: Object.freeze([])
  })
})

function isRelativeGlob(v) {
  return (
    typeof v === 'string' &&
    v.trim() !== '' &&
    !v.startsWith('/') &&
    !v.startsWith('!') &&
    !v.includes('\\') &&
    !v.split('/').includes('..')
  )
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function toRegExp(item, fieldName, errors) {
  if (item instanceof RegExp) return item
  if (typeof item === 'string' && item.length > 0) {
    try {
      return new RegExp(item, 'i')
    } catch (e) {
      errors.push(`${fieldName} 正则无效（${item}）：${e.message}`)
      return null
    }
  }
  errors.push(`${fieldName} 每项必须是 RegExp 或非空正则字符串`)
  return null
}

function checkInt(v, name, min, errors) {
  if (!Number.isInteger(v) || v < min) errors.push(`converge.${name} 必须是 >= ${min} 的整数`)
}

function checkRatio(v, name, errors) {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) {
    errors.push(`converge.${name} 必须是 0 到 1 之间的数字`)
  }
}

/**
 * 合并并校验三层配置（默认 -> profile.converge -> cliOverrides）
 * @param {object|null} [profileOverrides]
 * @param {object|null} [cliOverrides]
 */
export function resolveConvergeConfig(profileOverrides = null, cliOverrides = null) {
  const errors = []
  const layers = [profileOverrides, cliOverrides].filter((x) => x !== null && x !== undefined)

  for (const layer of layers) {
    if (!isPlainObject(layer)) {
      throw new Error('converge 配置必须是对象')
    }
    for (const key of Object.keys(layer)) {
      if (!(key in DEFAULT_CONVERGE_CONFIG)) {
        errors.push(`converge 不认识的配置项：${key}`)
      }
    }
  }

  let merged = {
    ...DEFAULT_CONVERGE_CONFIG,
    tiers: {
      high: { ...DEFAULT_CONVERGE_CONFIG.tiers.high },
      watch: { ...DEFAULT_CONVERGE_CONFIG.tiers.watch }
    },
    ignore: {
      thinWrappers: [...DEFAULT_CONVERGE_CONFIG.ignore.thinWrappers],
      singleUseFiles: [...DEFAULT_CONVERGE_CONFIG.ignore.singleUseFiles],
      crossFeature: [...DEFAULT_CONVERGE_CONFIG.ignore.crossFeature]
    },
    healthThresholds: { ...DEFAULT_CONVERGE_CONFIG.healthThresholds }
  }

  for (const layer of layers) {
    const { tiers, ignore, healthThresholds, ...rest } = layer
    for (const [k, v] of Object.entries(rest)) {
      if (v !== undefined) merged[k] = v
    }
    if (healthThresholds !== undefined) {
      if (!isPlainObject(healthThresholds)) {
        errors.push('converge.healthThresholds 必须是对象，如 { hotTargets: 3, exactClones: 5, avgSpread: 6 }')
      } else {
        for (const hKey of Object.keys(healthThresholds)) {
          if (!(hKey in DEFAULT_CONVERGE_CONFIG.healthThresholds)) {
            errors.push(`converge.healthThresholds 不认识的字段：${hKey}（仅支持 hotTargets、exactClones、avgSpread）`)
            continue
          }
          if (healthThresholds[hKey] !== undefined) {
            merged.healthThresholds[hKey] = healthThresholds[hKey]
          }
        }
      }
    }
    if (ignore !== undefined) {
      if (!isPlainObject(ignore)) {
        errors.push('converge.ignore 必须是对象，如 { thinWrappers: [...], singleUseFiles: [...], crossFeature: [...] }')
      } else {
        for (const iKey of Object.keys(ignore)) {
          if (iKey !== 'thinWrappers' && iKey !== 'singleUseFiles' && iKey !== 'crossFeature') {
            errors.push(`converge.ignore 不认识的字段：${iKey}（仅支持 thinWrappers、singleUseFiles、crossFeature）`)
            continue
          }
          if (ignore[iKey] !== undefined) {
            merged.ignore[iKey] = ignore[iKey]
          }
        }
      }
    }
    if (tiers !== undefined) {
      if (!isPlainObject(tiers)) {
        errors.push('converge.tiers 必须是对象，如 { high: {...}, watch: {...} }')
      } else {
        for (const tKey of Object.keys(tiers)) {
          if (tKey !== 'high' && tKey !== 'watch') {
            errors.push(`converge.tiers 不认识的档位：${tKey}（仅支持 high、watch）`)
            continue
          }
          if (!isPlainObject(tiers[tKey])) {
            errors.push(`converge.tiers.${tKey} 必须是对象`)
            continue
          }
          for (const fKey of Object.keys(tiers[tKey])) {
            if (!(fKey in DEFAULT_CONVERGE_CONFIG.tiers[tKey])) {
              errors.push(`converge.tiers.${tKey} 不认识的字段：${fKey}`)
              continue
            }
            if (tiers[tKey][fKey] !== undefined) {
              merged.tiers[tKey][fKey] = tiers[tKey][fKey]
            }
          }
        }
      }
    }
  }

  checkInt(merged.days, 'days', 0, errors)
  checkInt(merged.maxCommits, 'maxCommits', 1, errors)
  if (merged.maxFilesPerCommit !== 'auto') {
    checkInt(merged.maxFilesPerCommit, 'maxFilesPerCommit', 2, errors)
  }
  checkInt(merged.autoMaxFilesMin, 'autoMaxFilesMin', 2, errors)
  checkInt(merged.autoMaxFilesMax, 'autoMaxFilesMax', merged.autoMaxFilesMin, errors)
  checkInt(merged.lowActivityCommitThreshold, 'lowActivityCommitThreshold', 0, errors)
  checkInt(merged.captureMinCochanges, 'captureMinCochanges', 2, errors)
  checkRatio(merged.captureMinConfidence, 'captureMinConfidence', errors)
  checkInt(merged.hotTargetMinFeatures, 'hotTargetMinFeatures', 1, errors)
  checkInt(merged.microFileMaxLines, 'microFileMaxLines', 5, errors)
  checkInt(merged.singleUseSpecialMaxLines, 'singleUseSpecialMaxLines', 10, errors)
  checkInt(merged.fragmentedParentMinChildren, 'fragmentedParentMinChildren', 2, errors)
  checkInt(merged.thinWrapperMaxLines, 'thinWrapperMaxLines', 5, errors)
  checkInt(merged.duplicateMinLines, 'duplicateMinLines', 3, errors)
  checkInt(merged.duplicateMinNodes, 'duplicateMinNodes', 10, errors)
  checkRatio(merged.duplicateStructThreshold, 'duplicateStructThreshold', errors)
  checkInt(merged.duplicateMaxClusters, 'duplicateMaxClusters', 1, errors)
  checkInt(merged.genericFnMaxLines, 'genericFnMaxLines', 0, errors)
  checkInt(merged.auditSampleSize, 'auditSampleSize', 0, errors)
  checkInt(merged.healthThresholds.hotTargets, 'healthThresholds.hotTargets', 1, errors)
  checkInt(merged.healthThresholds.exactClones, 'healthThresholds.exactClones', 1, errors)
  if (typeof merged.healthThresholds.avgSpread !== 'number' || !Number.isFinite(merged.healthThresholds.avgSpread) || merged.healthThresholds.avgSpread <= 0) {
    errors.push('converge.healthThresholds.avgSpread 必须是 > 0 的数字')
  }

  for (const tKey of ['high', 'watch']) {
    const t = merged.tiers[tKey]
    checkInt(t.minCochanges, `tiers.${tKey}.minCochanges`, 2, errors)
    checkRatio(t.minConfidence, `tiers.${tKey}.minConfidence`, errors)
    checkInt(t.crossFeatureMinCochanges, `tiers.${tKey}.crossFeatureMinCochanges`, 2, errors)
    checkRatio(t.crossFeatureMinConfidence, `tiers.${tKey}.crossFeatureMinConfidence`, errors)
  }

  if (!Array.isArray(merged.sharedSegments) || !merged.sharedSegments.every((s) => typeof s === 'string' && s.trim() !== '')) {
    errors.push('converge.sharedSegments 必须是非空字符串数组')
  }
  if (!Array.isArray(merged.featureContainers) || merged.featureContainers.length === 0 || !merged.featureContainers.every((s) => typeof s === 'string' && s.trim() !== '')) {
    errors.push('converge.featureContainers 必须是非空字符串数组')
  }
  for (const fnListKey of ['skipDuplicateFnNames', 'genericShortFnNames']) {
    if (!Array.isArray(merged[fnListKey]) || !merged[fnListKey].every((s) => typeof s === 'string' && s.trim() !== '')) {
      errors.push(`converge.${fnListKey} 必须是字符串数组`)
    }
  }

  const specialFragmentPatterns = Array.isArray(merged.specialFragmentPatterns)
    ? merged.specialFragmentPatterns.map((p) => toRegExp(p, 'converge.specialFragmentPatterns', errors)).filter(Boolean)
    : (errors.push('converge.specialFragmentPatterns 必须是数组'), [])

  const noiseSubjectPatterns = Array.isArray(merged.noiseSubjectPatterns)
    ? merged.noiseSubjectPatterns.map((p) => toRegExp(p, 'converge.noiseSubjectPatterns', errors)).filter(Boolean)
    : (errors.push('converge.noiseSubjectPatterns 必须是数组'), [])

  const cochangeIgnorePatterns = Array.isArray(merged.cochangeIgnorePatterns)
    ? merged.cochangeIgnorePatterns.map((p) => toRegExp(p, 'converge.cochangeIgnorePatterns', errors)).filter(Boolean)
    : (errors.push('converge.cochangeIgnorePatterns 必须是数组'), [])

  for (const k of ['thinWrappers', 'singleUseFiles']) {
    if (!Array.isArray(merged.ignore[k]) || !merged.ignore[k].every(isRelativeGlob)) {
      errors.push(`converge.ignore.${k} 必须是相对仓库根目录的路径或 glob 字符串数组（不能以 / 或 ! 开头，不能含 ..）`)
    }
  }
  const normalizedCrossFeatureIgnore = []
  if (!Array.isArray(merged.ignore.crossFeature)) {
    errors.push('converge.ignore.crossFeature 必须是数组，如 [{ from: "src/a/**", target: "src/b/**", reason: "..." }]')
  } else {
    merged.ignore.crossFeature.forEach((rule, idx) => {
      const at = `converge.ignore.crossFeature[${idx}]`
      if (!isPlainObject(rule)) {
        errors.push(`${at} 必须是对象，如 { from, target, reason }`)
        return
      }
      for (const rk of Object.keys(rule)) {
        if (!['from', 'target', 'reason'].includes(rk)) {
          errors.push(`${at} 不认识的字段：${rk}（仅支持 from、target、reason）`)
        }
      }
      if (!isRelativeGlob(rule.from)) errors.push(`${at}.from 必须是相对仓库根目录的路径或 glob 字符串`)
      if (!isRelativeGlob(rule.target)) errors.push(`${at}.target 必须是相对仓库根目录的路径或 glob 字符串`)
      if (typeof rule.reason !== 'string' || rule.reason.trim() === '') {
        errors.push(`${at}.reason 必须填写非空豁免理由（会显式写入报告附录）`)
      }
      if (isRelativeGlob(rule.from) && isRelativeGlob(rule.target) && typeof rule.reason === 'string' && rule.reason.trim() !== '') {
        normalizedCrossFeatureIgnore.push(Object.freeze({
          from: rule.from.trim(),
          target: rule.target.trim(),
          reason: rule.reason.trim()
        }))
      }
    })
  }

  if (errors.length > 0) {
    throw new Error(`converge 配置有误：\n- ${errors.join('\n- ')}`)
  }

  return Object.freeze({
    ...merged,
    tiers: Object.freeze({
      high: Object.freeze({ ...merged.tiers.high }),
      watch: Object.freeze({ ...merged.tiers.watch })
    }),
    sharedSegments: Object.freeze([...merged.sharedSegments]),
    featureContainers: Object.freeze([...merged.featureContainers]),
    skipDuplicateFnNames: Object.freeze([...merged.skipDuplicateFnNames]),
    genericShortFnNames: Object.freeze([...merged.genericShortFnNames]),
    specialFragmentPatterns: Object.freeze(specialFragmentPatterns),
    noiseSubjectPatterns: Object.freeze(noiseSubjectPatterns),
    cochangeIgnorePatterns: Object.freeze(cochangeIgnorePatterns),
    healthThresholds: Object.freeze({ ...merged.healthThresholds }),
    ignore: Object.freeze({
      thinWrappers: Object.freeze([...merged.ignore.thinWrappers]),
      singleUseFiles: Object.freeze([...merged.ignore.singleUseFiles]),
      crossFeature: Object.freeze(normalizedCrossFeatureIgnore)
    })
  })
}
