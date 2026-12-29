---
name: code-audit-converge
description: >-
  Use this skill when auditing frontend workspace projects for dead files/exports/APIs,
  running live-code architecture convergence checks (circular deps, cross-feature imports,
  duplicate/twin functions, over-fragmentation), performing AI secondary semantic verification
  on suspected candidates or blind spots, or executing controlled P2 refactoring with diff-equivalence verification.
---

# `code-audit` & `code-converge` 副手核验与受控治理规程

本技能适用于 **Antigravity（反重力）** 与 **Codex** 等本地编码 Agent。所有命令默认在工具仓库根目录（`/Users/zhangzhe/code/tools/code-audit`）执行，目标业务仓配置在 `profiles/workspace.js` 中。

## 核心角色纪律（严禁违背）

1. **确定性引擎为主，Agent 为辅**：
   - 循环依赖、已验证死代码、MR 增量差集均以工具确定性输出为唯一真值，**严禁跳过工具直接凭印象扫描或点评业务仓**；注意 `exact-clone` 为“AST 结构 100% 一致（已忽略变量名与字符串/数字字面量差异）”，合并前仍须核对常量值与业务边界。
   - Agent 仅在工具明确划定的 **3 个窄切口** 发挥语义能力：① 补齐静态盲区/规则；② 对疑似候选（78%~99% `twin-candidate` 双胞胎、跨模块热点状态耦合）做源码级真伪核验；③ 对缺少单测的重构 `git diff` 做边界等价性挑刺（若切片出现截断提醒，严禁仅凭截断片段直接放行）。
2. **零侵入红线**：
   - 诊断与核验阶段对业务仓库保持 **100% 只读**，所有输出文件必须写在业务仓库之外（如 `reports/` 或系统临时目录）。
   - 未经用户明确指令，不得修改业务仓代码或执行 `quarantine --apply`。

---

## 工作流一：疑似项二次语义核验与盲区补齐（只读核验）

当用户要求“用 AI 复核/分析某项目的体检结果”“看看疑似重复函数/热点准不准”或“补齐扫描盲区”时，按以下 3 步执行：

1. **由确定性主引擎抽取窄切片包**（无需自己全仓翻文件）：
   ```bash
   npm run converge:review-pack -- --project <项目名> --max-items 8
   ```
2. **逐条精读切片（必要时用 `read_file` 查看业务仓对应文件完整上下文），按 4 类标准裁决输出**：
   - `✅ 确认真收敛项`：明确可合并或下沉；**必须标出具体行号与边界差异**（如参数默认值、`null/undefined` 处理、异常返回、私有 Store 耦合点）。
   - `🛡️ 合理业务分叉（建议豁免）`：不同业务流程巧合结构相似或路由约定文件，**不要强行抽象**；直接给出可粘贴到对应 profile `converge.ignore` 的配置片段（`crossFeature` 必须写清 `reason`）。
   - `🔧 规则补丁（消除盲区）`：针对 `blind-spot` 条目，给出 `aliases`、`scanIgnore` 或 `reviewedDynamicLoads` 的精确补丁。
   - `⏸️ 需模块 Owner 拍板`：涉及跨团队业务状态重构，列出阻塞点。
3. **不篡改原始报告**：核验结论直接向用户汇报或另存为补充文档，不手改 `converge.json`。

---

## 工作流二：P2 存量小步受控收敛 + 四重防线验收（改代码时必走）

当用户明确要求动手收敛某项目的循环依赖、空壳、热点下沉或精确克隆时，必须遵守以下 **4 道活代码合并防线**：

1. **先领低风险任务包，并过“合并禁区”拦截**：
   ```bash
   npm run converge:plan -- --project <项目名> --risk low --top 5
   ```
   - 🟢 **允许自动合并**：纯无状态工具函数（日期/金额/正则/数组转换，不碰 Store、接口、DOM、`this`）、纯透传空壳移除、不改逻辑的纯 `import` 解环。
   - 🟡 **仅允许纯平移**：跨模块热点文件下沉至公共目录时，**只挪位置改路径、一字不改内部逻辑**。
   - 🔴 **合并禁区（禁止自动合并）**：读写 Pinia/Vuex 或响应式状态、含接口请求/表单提交/权限状态机判断、或不同业务域“长得像”的流程函数——**宁可保留重复，禁止强行抽象**，直接向用户汇报跳过原因或给出 `ignore` 配置。
2. **单步最小改动 + 禁止“顺手优化”**：
   - 每次仅执行 1 个任务（或用户指定的任务编号），严格对照任务包中的 `人工边界核对清单`。
   - **只做等价搬运，严禁顺手重构或清理无关写法**（如擅自把 `==` 改 `===`、`||` 改 `??` 或删兜底分支）；两处函数的细微常量/默认值差异必须通过显式参数保留原有行为。
3. **无单测纯函数必须先做“新旧输入输出对拍”（特征锁定）**：
   - 合并重复纯函数前，必须针对被合并函数构造一组边界输入（正常值、`null`、`undefined`、`''`、`0`、`NaN`、`[]`、`{}`、异常结构），用临时节点脚本（运行在业务仓外，用完即删）对拍**旧函数与合并后新函数的返回值**，确认 100% 严格一致后才算通过。
4. **硬性验收 + 输出《手工点测清单》（缺一不可，未通过前不得宣布完成）**：
   - **第一重（确定性裁判）**：
     ```bash
     npm run converge:verify -- --project <项目名> --head WORKTREE --test
     ```
     必须确认目标旧债已进入 `resolved` 消除清单、`新增 risk = 0` 且测试基线对比通过（若项目未配单测会显示 `skipped`）。
   - **第二重（无单测 Diff 等价性挑刺）**：
     ```bash
     npm run converge:review-pack -- --project <项目名> --with-diff --max-items 0
     ```
     逐行审视 `git diff` 切片（若出现截断提醒，必须分段核对完整 diff），专门挑刺默认返回值、`null/undefined` 空值输入、错误抛出、以及 Vue 响应式引用/`this` 上下文是否存在偏移。
   - **第三重（交付《最小回归点测清单》）**：结合引用关系，必须用业务语言列出受本次改动影响的 **具体页面/菜单路由** 及 **2~3 个关键手工交互测试点**，交由维护者在浏览器中实测确认后再提交。

---

## 工作流三：死代码与废弃接口安全瘦身（`code-audit`）

当用户排查没人用的文件、导出或后端接口时：

1. 只读扫描：`npm run audit -- --project <项目名> --skip-deprecated`（或 `audit:files` / `audit:api`）。
2. 沙箱实删验证：`npm run verify -- --project <项目名>`。
3. 演练隔离计划：`npm run quarantine -- --project <项目名>`（仅在用户确认且目标仓 `git status` 干净时才可加 `--apply`）。
