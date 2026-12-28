# AI 协作工程红线与交付规程（`code-audit` & `code-converge`）

> 本仓库的维护者偏前端业务背景，**不依赖人工逐行审查 Node.js 底层源码**。任何接入本仓库的 AI（Claude / Codex / Antigravity 及后续模型）在修改代码、新增规则或调整 Skill 时，必须无条件遵守以下硬性红线。

---

## 一、四条不可违背的安全红线

1. **默认只读红线（绝不污染业务仓库）**
   - 所有扫描、分析、报告输出功能必须通过 `createSnapshot` / 只读方式访问目标业务仓。
   - 所有输出路径必须经过 `src/core/output.js` 的 `assertOutsideRepo` 校验，严禁在目标业务仓内生成临时文件或报告。
2. **宁可漏报，绝不误删（Fail-Closed）**
   - 静态分析遇到动态路径、未知别名、打包器钩子未触发（如 `builds === 0`）、解析失败等不确定情况，**一律降级为 `unknown` 或拦截失败**，严禁静默放行或判为 `dead`。
   - `exact-clone` 仅代表 AST 结构一致（已忽略变量名与字面量），提示文案与 Skill 中不得将其表述为“无需核对常量即可直接合并”。
3. **禁止静默吞错（No Silent Catch）**
   - **严禁写空 `catch {}` 或静默 `catch { return null }` 把故障伪装成“结果为空”**。
   - 遇到 I/O、Git、子进程或解析异常：要么直接抛出阻断；若业务需要降级返回空值，**必须**将具体错误原因收集到 `warnings` 并在输出/报告中显式提示。
4. **写操作纵深防御与外发脱敏**
   - 唯一允许修改业务仓的模块为 `src/quarantine/apply.js` 与 `src/quarantine/restore.js`：必须默认 dry-run（显式 `--apply` 才写），函数入口内部必须自行断言已跟踪工作区干净、校验符号链接与可逆 UTF-8、且失败可完整回滚，不依赖调用方自觉。
   - 任何可能外发给外部大模型 API 的源码/Diff 片段（`src/converge/ai-verify.js`）必须经过 `redactSnippet` 脱敏（覆盖 URL 主机名/连接串、私有 IP、密钥赋值、Bearer/JWT）；发生字符截断时必须在输出中给出醒目截断警告。

---

## 二、高危文件分级（改动时必须触发专项核对）

- **红灯区（高危：涉及业务仓写入、命令执行、外发脱敏、路径安全）**
  - `src/quarantine/apply.js`、`src/quarantine/restore.js`、`src/quarantine/rewrite.js`
  - `src/verify/workspace.js`、`src/verify/run-command.js`、`src/verify/index.js`
  - `src/core/output.js`、`src/converge/ai-verify.js`
  - **要求**：改动红灯区时，必须补充边界回归测试，并在交付汇报中逐项说明“出错时如何回滚/拦截”。
- **黄灯区（核心判定：影响误报率与漏报率）**
  - `src/collect/scan.js`、`src/rules/`、`src/converge/ast-imports.js`、`src/converge/duplicate-functions.js`、`src/converge/check.js`
  - **要求**：改动黄灯区时，必须先补一条最小复现用例（`test/` 或 `test/fixtures/`），证明改前有缺陷、改后通过。
- **绿灯区（低危：文案、Markdown 报告格式、CLI 帮助信息）**
  - `src/report/`、`src/converge/report.js`、`docs/`

---

## 三、强制交付协议（禁止口头宣布完成）

每次完成代码修改，回复维护者时必须包含以下 4 项内容（使用前端开发者听得懂的白话，不堆砌 Node.js 底层术语）：

1. **改动范围与风险灯级**：贴出 `git diff --stat`，明确标出是否触碰“红灯区/黄灯区”。
2. **新增/修改的回归测试**：说明补了哪条测试来验证本次改动与边界条件。
3. **真实测试结果**：必须实际运行 `npm test` 并贴出真实的通过/失败统计（严禁编造或跳过）。
4. **已知限制与遗留风险**：如果存在截断上限、配置前提或未覆盖边界，必须直说，不得隐瞒。
