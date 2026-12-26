# `code-converge` 架构收敛总计划（临时路线图）

> 状态：临时总计划汇总，用于对齐阶段目标与推进节奏。
> 核心策略：**先静态体检（P0）→ 再增量止血（P1）→ 最后存量受控收敛（P2）**，全程坚持零侵入目标仓、证据不足不动手、低误报优先。

---

## 一、背景与设计原则

1. **解决的核心痛点（AI 编码技术债）**
   - 跨会话漂移：不同目录反复造轮子（双胞胎/换皮函数）。
   - 过度防御与拆碎：单页面被拆成大量全仓只用一次的微型组件、一次性 Mixin/Adapter/Hook 与纯透传空壳层。
   - 边界腐烂：跨业务域私下引用私有文件、出现同步循环依赖、改动扩散度持续升高。
2. **三条工程铁律**
   - **只读与隔离**：`code-converge` 与 `code-audit`（删除安全审计）心智和入口分离，不污染业务仓，不覆盖旧报告目录。
   - **宁缺毋滥**：区分确定性事实与候选线索（A/B/C 分级），所有盲区与人工豁免项必须显式落报告，绝不静默掩盖。
   - **人拍板、工具给证据**：“删死代码”有客观真值，“合活代码”是架构决策；合并、下沉、解环需由人或评审拍板。

---

## 二、阶段总览与当前进度

### P0：静态体检底座（✅ 已完成）

目标：只出报告不改代码，建立高可信、低误报的确定性扫描雷达，并接入多项目工作区。

- **P0-a 基础体检雷达**（已完成）
  - AST 静态依赖提取（复用 `oxc-parser`，区分运行时引用与 `import type`，补全全局组件、自动导入、`import.meta.glob`、`<script src>`）
  - 通用业务域归属（`profile.menus` + 壳入口穿透 + 目录约定回退）
  - 跨业务域私有引用检测 + 热点下沉候选汇总
  - Git 共变耦合 + 月度扩散趋势（含噪音过滤、大提交自适应截断、重命名衔接 `-M`、临界样本账单）
- **P0-b 过度拆分 / 一次性碎文件 / 空壳转发层**（已完成）
  - 识别被拆碎父文件（`fragmentedParents`）、单处引用碎文件（`singleUseFiles`）、纯透传空壳层（`thinWrappers`）
- **P0-c 跨目录重复造轮子探测**（已完成）
  - 基于归一化 AST 指纹识别 100% 换皮克隆（`exact-clone`）与高相似双胞胎候选（`twin-candidate`）
- **P1-precision 精度加固与多源交叉印证**（已完成）
  - Tarjan SCC 同步循环依赖检测（区分真/假 Barrel 伪环）
  - 复用 `code-audit` 产物（`verified.json` / `files.json` / `<project>.json`），提交号不一致自动跳过并告警
  - A/B/C 多源证据分级 + `aiReviewQueue` Top 10 优先行动队列
  - 4 轮对抗加固（路由表/Store 工厂防误报、Monorepo 路径对齐、根目录 `.d.ts` 与 `tsconfig paths` 兜底等）
- **工作区接入与人工豁免机制**（已完成）
  - 独立入口 `npm run converge`（兼容单仓 `--repo` 与工作区 `profiles/workspace.js`）
  - 输出独立目录 `reports/converge/report-YYYY-MM-DD/` + 多项目横向对比总览 `SUMMARY.md`
  - `profile.converge.ignore` 白名单（`thinWrappers` / `singleUseFiles` / 强制写 `reason` 的 `crossFeature`），命中项在附录 B 显式列出

---

### P1：增量止血（✅ 已完成）

目标：防止人和 AI 在日常迭代中继续制造新的架构债，做到“**旧债不吵人，新债当场拦**”。

#### P1-a：MR / CI 增量门禁（`code-converge check`）✅ 已完成
- **机制**：新增 [src/converge/check.js](file:///Users/zhangzhe/code/tools/code-audit/src/converge/check.js) 与 `code-converge check`（`npm run converge:check`），对比 `base..head`（支持 `head = WORKTREE` 扫描未提交改动），按无行号稳定键计算净新增问题：
  - 新增同步循环依赖 / 新增语法解析报错 → `risk`
  - 新增跨业务域私有引用 → `warn`（支持 `--cross-feature-risk` 升级为 `risk`）
  - 新增 100% 精确克隆函数 / 新增过度拆分父文件 → `warn`
  - 新增纯透传空壳层 / 碎片父文件恶化 → `info`
- **防摩擦设计**：
  - 自动尊重 `profile.converge.ignore` 白名单；
  - 默认 **Soft Gate**（仅输出提醒，不强行阻断），传 `--fail-on risk|warn` 开启 CI 硬门禁；
  - 自动统计本次顺手消除的存量架构债（`resolved`）。

#### P1-b：接入 MCP（`src/mcp/`），让编码 AI 事前查重 + 事后自检 ✅ 已完成
- **定位**：新增 [src/mcp/converge-tool.js](file:///Users/zhangzhe/code/tools/code-audit/src/mcp/converge-tool.js) 并接入 [src/mcp/server.js](file:///Users/zhangzhe/code/tools/code-audit/src/mcp/server.js) 与 `code-audit mcp --workspace profiles/workspace.js`：
  - `converge_check_boundary`：写代码/加 import 前查业务域归属与跨模块私有引用风险（支持尚未新建的虚拟路径）；
  - `converge_find_similar`：写新工具函数前按名称/关键词查仓内已有函数（公共目录与导出函数优先），防重复造轮子；
  - `converge_check_change`：改完代码后秒级自检（默认 `HEAD → WORKTREE`，无需 commit）。

#### P1-c：文档与 4 仓基线校准 ✅ 已完成
- 已跑出 4 仓正式基线报告 `reports/converge/report-2026-12-26/SUMMARY.md`，并将 `error-state/*.vue` 路由约定错误页豁免写入对应本机 profile 的 `converge.ignore.thinWrappers`（在附录 B 显式记录）；
- 已将 `npm run converge`、`npm run converge:check`、`code-audit mcp --workspace`（含业务仓 AI 3 句话规则模板）与 `profile.converge` 补齐至 `README.md` 与 `profiles/example.js`。

---

### P2：存量小范围受控收敛（✅ 工具链逻辑已全部完成，可进入业务仓试点）

目标：在增量已经止血的前提下，逐步消化高价值存量债，**绝不搞全自动大手术**。

1. **多项目趋势账本（`changes.md`）✅ 已完成**
   - `npm run converge` 自动对比上一份 `reports/converge/report-*` 目录生成 `changes.md`，并在 `SUMMARY.md` 展示跨项目净新增与消除趋势。
2. **结构化收敛任务包（`code-converge plan` + MCP `converge_refactor_plan`）✅ 已完成**
   - [src/converge/plan.js](file:///Users/zhangzhe/code/tools/code-audit/src/converge/plan.js)：按低风险高收益排序输出 5 类任务（`cycle` / `wrapper` / `hoist` / `clone` / `fragment`），每条任务附带涉及文件、可执行步骤、人工边界核对清单与验收命令；
   - 支持 `npm run converge:plan -- --project <name> --risk low --top 10` 及 MCP `converge_refactor_plan` 供编码 AI 领取。
3. **受控验收闭环（`code-converge verify`）✅ 已完成**
   - [src/converge/verify.js](file:///Users/zhangzhe/code/tools/code-audit/src/converge/verify.js)：默认对比 `HEAD → WORKTREE` 验收目标旧债确实进入 `resolved` 且无新增 `risk`，可选 `--build` / `--test` 复用 `src/verify/run-command.js` 执行项目构建与测试（缺单测时显式标记 `skipped` 并提示人工核对逻辑等价）。

---

## 三、待决风险与纪律清单

- **测试基线不足的应对**：业务 Vue 仓普遍缺单测，P2 试点优先选纯函数工具、无状态组件和纯透传壳，暂不碰重业务状态耦合的深水区。
- **避免过度抽象**：长得像但分属不同业务域、未来注定分叉的业务函数，宁可留两份也不强行合并（可写进 `ignore` 并备注理由）。
- **保持零侵入**：所有扫描与报告产出严格留在 `code-audit` 仓内，不向业务仓写入临时文件或修改 Git 状态。
