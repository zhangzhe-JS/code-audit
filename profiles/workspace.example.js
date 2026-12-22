/**
 * 工作区配置示例（给 code-audit run / npm run audit* 用）
 *
 * 用法：复制为 profiles/workspace.js（已在 .gitignore 中排除，不会入库），
 * 填好项目链接或本机路径后，即可在 code-audit 仓库里一键批量分析（零侵入业务仓库）：
 *   npm run audit          # 全维度：文件 + 导出 + 接口
 *   npm run audit:api      # 仅接口 + Nginx 日志汇总
 *   npm run audit:files    # 仅文件维度
 *   npm run audit:exports  # 仅导出维度
 *
 * 也可以直接传参细化：
 *   node bin/code-audit.js run --only api,exports --project app-a
 */
export default {
  // 要一起排查和汇总的前端项目列表（每个项目二选一配置 repo 或 root）
  projects: [
    // 方式 1（推荐）：直接配 Git 仓库链接，自动 clone/fetch 到 .cache/repos/<name>（不检出工作区）
    {
      name: 'app-a',
      repo: 'git@gitlab.example.com:team/app-a.git',
      branch: 'master', // 可选，不填默认远端默认分支（origin/HEAD）
      profile: 'profiles/app-a.js'
    },
    // 方式 2：配本机已有仓库路径（严格只读，不改动工作区也不自动 fetch）
    {
      name: 'app-b',
      root: '../app-b',
      profile: 'profiles/app-b.js'
    }
  ],

  // 默认执行的维度（可选：'files' | 'exports' | 'api'；命令行 --only 会覆盖此项）
  tasks: ['api'],

  // 多项目并发数（可选，默认 min(项目数, CPU 核数, 4)；传 1 表示串行）
  // concurrency: 4,

  // repo 方式自动克隆的只读仓库缓存目录（默认 .cache/repos，已在 .gitignore 中排除）
  reposDir: '.cache/repos',

  // 是否在每次运行前自动对 repo 项目执行 git fetch --prune（默认 true；命令行 --no-sync 可跳过）
  sync: true,

  // 各项目扫描结果 JSON 的缓存目录（提交号与规则版本没变时自动复用）
  cacheDir: 'reports/api-head',

  // Nginx access.log 归档目录或文件（可选，仅 api 维度使用，支持 .log / .log.gz，自动合并去重）
  nginxLog: 'reports/nginx-logs',

  // 额外要从 Nginx 日志里剥离的网关前缀（会自动合并各项目 profile.api.prefixes）
  prefixes: ['/api'],

  // 报告输出父目录（每次自动按日期生成 report-YYYY-MM-DD 子目录，不覆盖旧报告）
  outDir: 'reports/api-head',

  // 是否查 git 历史（默认 true）
  history: true,

  // 是否扫描已隔离目录（默认 _deprecated）中的文件（可选；不写则沿用各项目 profile 的 scanDeprecated，默认 true）
  // 设为 false 时文件/导出/接口三维度统一跳过 _deprecated；也可在命令行用 --skip-deprecated / --include-deprecated 临时覆盖
  // scanDeprecated: false
}
