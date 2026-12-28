# code-audit

前端项目的**删除排查工具**。删除「看起来没人用」的文件、导出或接口之前，用它回答三个问题：

1. **真的没人用吗？** 从入口做可达性分析，检查文件内调用链，排除动态调用与盲区
2. **它是怎么变成没人用的？** 用 git 追溯引入、引用和失去引用的提交
3. **删掉会不会出问题？** 在隔离的临时目录里实际删掉，再和构建、测试基线对比

> 目前支持 Vue 项目（`.vue` 单文件组件及常见全局组件约定）。默认只读、配置驱动、不污染目标仓库（仅 `quarantine --apply` / `restore --apply` 会改动目标工作区）。**手把手瘦身操作手册见 [`docs/quickstart.md`](./docs/quickstart.md)**，完整原理与结果解读见 [`docs/usage.md`](./docs/usage.md)，CI/MCP 接入见 [`docs/ci.md`](./docs/ci.md)。

---

## 核心概念

### 三个排查维度

按 **文件 → 导出 → 接口** 的顺序推进：

| 维度 | 排查单位 | 验证方式 |
|---|---|---|
| 文件 | 单个文件 | 临时目录实删后跑构建与测试，和基线对比（支持 Vite / Webpack / Vue CLI 打包器佐证） |
| 导出 | 文件中的导出名 | 静态可达性 + 构建 tree-shaking 佐证 |
| 接口 | `方法 + 路径模板` | 前端引用/菜单归属 + 覆盖报告，可选交叉核对 Nginx 访问日志 |

### 判定状态与证据等级

状态按「越不敢删越优先」排序，看不准的不判死（完整定义见 `src/core/schema.js`）：

- **不可直接删**：`unknown`（存在动态加载等盲区）、`external`（构建配置等图外引用）、`pending`（未合并分支在用）、`dormant`（引用被注释停用）、`internal`（仅文件内调用，只能去 `export`）、`live`（在用）
- **候选处理**：`test-only`（仅测试引用）、`dead-only-ref`（仅被死代码引用）、`dead`（死代码，可隔离观察后删除）

报告同时标注证据等级（与状态独立，不自动执行删除）：`S`（静态 + 历史 + 实删验证闭环，仅文件/导出可达）、`A`（前端结论充分，接口停用候选最高为 `A`）、`B`（缺部分佐证）、`C`（人工线索）、`D`（存在盲区或冲突，需保留排查）。

---

## 安装与配置

核心需要 Node 18+，`scan`（基于可选依赖 `knip`）需要 Node 20.19+ 或 22.12+。工具装在独立目录或全局，**无需装进被分析项目**。

```bash
# 本地直接运行
npm install
node bin/code-audit.js --help

# 或打包后全局安装（安装后可将下文 node bin/code-audit.js 替换为 code-audit）
npm pack
npm install -g ./code-audit-0.1.0.tgz
```

复制 `profiles/example.js` 为项目配置，至少填写入口与别名：

```js
export default {
  entries: ['src/main.js'],
  testEntries: ['src/**/*.test.js'], // 可选：区分仅测试引用
  aliases: { '@': 'src' },           // 与构建配置保持一致
  scanIgnore: ['src/mock/**'],       // 可选：排除候选
  verify: { build: 'npm run build', test: 'npm test', bundler: 'vite' } // 可选：verify 用
}
```

> 也可以先用 `context` 命令导出脱敏的项目材料，交给大模型生成初始 profile，再人工审核：
> `node bin/code-audit.js context --root ../my-app --out ctx.md`

---

## 常用命令

所有命令默认从目标仓库的 git 提交（默认 `HEAD`，可用 `--rev` 指定）读取代码；输出路径不能位于被分析仓库内，也不会覆盖已有文件。

### 0. 工作区快捷命令（推荐，免记长路径）

复制 `profiles/workspace.example.js` 为 `profiles/workspace.js`（已加入 `.gitignore`），在 `projects` 里配置各项目的 **Git 仓库链接（`repo`）** 或 **本机路径（`root`）**，后续全程只需用 `--project <项目名>`：

#### 日常扫描（只读，不改业务仓库）

```bash
npm run audit          # 全维度：文件 + 导出 + 接口（自动克隆/同步 repo 项目并复用缓存）
npm run audit:files    # 仅文件维度
npm run audit:exports  # 仅导出维度
npm run audit:api      # 仅接口维度 + Nginx 日志汇总

# 只跑单个项目、跳过已有 _deprecated 隔离目录：
npm run audit -- --project <项目名> --skip-deprecated
npm run audit:files -- --project <项目名> --skip-deprecated

# 临时扫描 _deprecated（覆盖配置里的 scanDeprecated: false）或强制重扫：
npm run audit -- --project <项目名> --include-deprecated --fresh
```

#### 从分析到隔离、恢复的完整步骤（前 3 步纯只读，仅 `--apply` 改工作区且不提交）

```bash
# 1) 扫描分析（只读，产物在 reports/api-head/）
npm run audit:files -- --project <项目名> --skip-deprecated

# 2) 实删验证（只读，在临时目录跑构建和测试，确认删掉不影响基线）
npm run verify -- --project <项目名>

# 3) 演练隔离计划（只读，先看要移动哪些文件、改哪些路径）
npm run quarantine -- --project <项目名>

# 4) 正式执行隔离（只改目标工作区：git mv 进 _deprecated + 写头注释 + 更新 README，不建分支不提交）
npm run quarantine -- --project <项目名> --apply

# 后期若已隔离的文件需要重新启用，可放回原位置（同样默认演练，加 --apply 才执行）：
npm run restore -- --project <项目名> --file src/utils/_deprecated/old.js
npm run restore -- --project <项目名> --file src/utils/_deprecated/old.js --apply
```

> 隔离或恢复执行前都会强制检查目标仓库**工作区干净**；执行后不满意可在目标仓库直接 `git reset --hard HEAD` 撤回。

### 1. 文件维度

```bash
# 1) 扫描不可达文件并判定状态
node bin/code-audit.js scan --root ../my-app --profile profiles/my-app.js --out reports/my-app/candidates.json

# 2) 补充 git 引入与失去引用历史（也支持 --file 查单文件）
node bin/code-audit.js history --root ../my-app --profile profiles/my-app.js --in reports/my-app/candidates.json --out reports/my-app/data.json

# 3) 实删验证（不传 --in 时仅试跑基线并缓存；缓存失效时可加 --fresh）
node bin/code-audit.js verify --root ../my-app --profile profiles/my-app.js --in reports/my-app/data.json --out reports/my-app/verified.json

# 4) 生成 Markdown 报告、隔离清单与文件头注释
node bin/code-audit.js report --profile profiles/my-app.js --in reports/my-app/verified.json --out reports/my-app/out

# 5) 隔离验证通过的 dead / dead-only-ref 文件（默认仅打印计划，加 --apply 才改动工作区；不建分支不提交）
node bin/code-audit.js quarantine --root ../my-app --profile profiles/my-app.js --in reports/my-app/verified.json [--apply]
```

### 2. 导出维度

```bash
# 扫描可达文件中未使用的导出（可选 --history 补历史、--verify 核对构建 tree-shaking）
node bin/code-audit.js exports --root ../my-app --profile profiles/my-app.js --history --out reports/my-app/exports.json
node bin/code-audit.js exports-report --in reports/my-app/exports.json --out reports/my-app/exports
```

### 3. 接口维度

在 profile 中配置 `api`（请求规则，写法见 `src/api/rules.js`）及可选的 `menus`（菜单归属，见 `profiles/example.js`）：

```bash
# 扫描接口定义、使用状态、菜单归属与覆盖报告
node bin/code-audit.js api --root ../my-app --profile profiles/my-app.js --history --out reports/my-app/api.json

# 跨项目汇总报告（含带 BOM 的 endpoints.csv）
node bin/code-audit.js api-report --in reports/a/api.json --in reports/b/api.json --out reports/api-report

# 可选：附带 Nginx access.log（文件或目录，支持 .log / .log.gz）交叉核对调用次数与最后调用日期
node bin/code-audit.js api-report --in reports/a/api.json --in reports/b/api.json --nginx-log reports/nginx-logs --prefix /api --out reports/api-report-with-logs
```

### 4. 变更检查、查询与 MCP

```bash
# 对比分支接口变更风险（CI 配置示例见 docs/ci.md）
node bin/code-audit.js check --root . --profile profiles/my-app.js --base origin/master [--fail-on risk]

# 在已有结果中查询接口影响、相似接口或文件信息
node bin/code-audit.js query --dir reports/my-app --api "GET /x/{}"

# 启动 MCP stdio 服务（推荐用 --workspace 一键登记所有本地项目并同时启用 code-audit 与 code-converge 工具）
node bin/code-audit.js mcp --workspace profiles/workspace.js
# 或手动指定结果目录与项目：
node bin/code-audit.js mcp --dir reports/my-app [--check ../my-app::profiles/my-app.js]
```

### 5. 架构收敛体检与增量门禁（`code-converge`）

独立入口，用于对**活代码**做确定性架构体检（同步循环依赖、跨业务域私有引用、跨目录重复造轮子、过度拆分/空壳层、Git 共变耦合），默认只读不改动目标仓库：

```bash
# 批量体检 profiles/workspace.js 中全部项目（输出 SUMMARY.md，并自动对比上一份历史报告生成 changes.md）
npm run converge
npm run converge -- --project app-a,app-b             # 仅体检指定项目
npm run converge -- --config <path> --no-sync         # 指定工作区文件 / 跳过远端 fetch

# 单仓模式
node bin/code-converge.js --repo ../my-app --profile profiles/my-app.js --out reports/converge-my-app

# P1 增量架构门禁（只报净新增问题，默认 Soft Gate 不阻断；加 --fail-on risk|warn 开启 CI 硬门禁）
npm run converge:check -- --project app-a --head WORKTREE                      # 本地检查未提交改动（HEAD → WORKTREE）
npm run converge:check -- --project app-a --base origin/master --fail-on risk  # CI / MR 对比目标分支

# P2 存量受控收敛工作流（生成低风险高收益任务包 → 人工/AI 改造 → 验收旧债消除与构建）
npm run converge:plan -- --project app-a --risk low --top 10                   # 生成 P2 任务包（支持 --kind cycle,wrapper,hoist,clone,fragment）
npm run converge:verify -- --project app-a --head WORKTREE [--build] [--test]  # 验收旧债消除、无新增风险并可选跑构建/测试

# AI 二次语义核验外挂（主引擎定真值，AI 仅针对盲区、疑似双胞胎、跨模块热点与重构 Diff 做二次核验）
npm run converge:review-pack -- --project app-a [--with-diff]                  # 模式 A：导出脱敏窄切片包（供反重力/Codex 通过 .agents/skills/code-audit-converge/SKILL.md 本地零 Key 核验）
DEEPSEEK_API_KEY=sk-... npm run converge:ai-verify -- --project app-a          # 模式 B：命令行/CI 调 DeepSeek（或 CONVERGE_AI_BASE_URL 兼容接口）生成辅助复核附表
```

> **在业务仓给 AI 编码工具接入 MCP（源头少造债 + P2 受控收敛，标准 stdio MCP 协议，任意支持 MCP 的客户端通用）**：
> ```json
> {
>   "mcpServers": {
>     "code-audit": {
>       "command": "node",
>       "args": [
>         "<code-audit 绝对路径>/bin/code-audit.js",
>         "mcp",
>         "--workspace",
>         "<code-audit 绝对路径>/profiles/workspace.js"
>       ]
>     }
>   }
> }
> ```
> 建议在业务仓的 AI 规则文件里加入 3 条极简约定：
> 1. 新建工具函数前，先调用 `converge_find_similar` 检查公共目录是否已有现成实现；
> 2. 跨目录新增 `import` 前，先调用 `converge_check_boundary` 确认不越界；
> 3. 改完代码提交前，调用 `converge_check_change` 跑一次未提交增量自检（做存量整理时可先调 `converge_refactor_plan` 领取低风险任务）。

---

## 开发与数据安全

```bash
npm test   # 使用 Node 内置 node --test；未装 knip 或缺少本机 golden 项目时相关用例自动跳过
```

本仓库只存放通用工具代码与最小样例。以下目录已在 `.gitignore` 中排除，**仅留本机、不要入库**：

- `profiles/*`（`profiles/example.js` 除外）
- `reports/`、`test/golden/`、`reference/`
