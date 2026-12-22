# 前端项目瘦身实战手册（从配置到隔离、恢复）

本文档面向日常使用 `code-audit` 做代码瘦身的同学，按**实际操作顺序**列出每一步命令、检查点和撤回方法，无需记忆长路径。

> 更详细的原理、证据等级（`S/A/B/C/D`）与全部参数见 [docs/usage.md](./usage.md)；CI 与 MCP 接入见 [docs/ci.md](./ci.md)。

---

## 一、首次接入配置（只需做一次）

### 1. 安装依赖

在 `code-audit` 仓库根目录执行（需要 Node 20.19+ 或 22.12+；**工具独立运行，无需装进业务仓库**）：

```bash
npm install
```

### 2. 配置目标项目

1. 复制项目规则模板并按项目修改（入口 `entries`、别名 `aliases`、构建测试命令 `verify` 等）：
   ```bash
   cp profiles/example.js profiles/<项目名>.js
   ```
   > 也可以先跑 `node bin/code-audit.js context --root <业务仓库路径> --out reports/ctx.md` 导出项目结构，交给大模型起草初始 profile 再人工核对。

2. 复制工作区配置模板为 `profiles/workspace.js`（已在 `.gitignore` 中，只留本机、不入库）：
   ```bash
   cp profiles/workspace.example.js profiles/workspace.js
   ```
   在 `projects` 中登记你的本地仓库（`root`）和对应的 `profile`：
   ```js
   export default {
     projects: [
       {
         name: 'my-app',                      // 后面所有命令里 --project 用这个名字
         root: '/绝对路径/my-app',             // 本地仓库路径（严格只读）
         profile: 'profiles/my-app.js'        // 该项目的规则配置
       }
     ],
     cacheDir: 'reports/api-head',
     outDir: 'reports/api-head',
     history: true,
     // 可选：默认跳过已隔离的 _deprecated 目录（也可运行时用 --skip-deprecated / --include-deprecated 临时切换）
     scanDeprecated: false
   }
   ```

---

## 二、每次瘦身前的准备（在业务仓库，10 秒）

开始前先切到**业务仓库**做三件事，保证绝对安全：

```bash
cd /你的业务仓库路径

# 1) 确认工作区干净（没有未提交的改动）
git status

# 2) 切一个专门的瘦身分支，不动主开发分支
git checkout -b chore/code-audit-cleanup

# 3) 同步远程分支信息（让工具识别同事未合并分支在用的文件，避免误隔离）
git fetch --prune
```

---

## 三、文件维度瘦身全流程（4 步）

以下 4 步全部在 **`code-audit` 仓库根目录** 执行。**前 3 步纯只读，不会改动业务仓库任何文件。**

> 把下面命令中的 `<项目名>` 替换为 `profiles/workspace.js` 里的 `name`（例如 `finicr-web`）。

### 第 1 步：扫描分析（只读）

```bash
npm run audit:files -- --project <项目名> --skip-deprecated --fresh
```

- **做了什么**：读取业务仓库 `HEAD` 提交的源码，从入口做静态可达性分析，叠加动态加载、注释引用、图外引用、未合并分支规则，并追溯每个候选文件的 git 引入与失去引用历史。
- **看哪里**：打开生成的报告 `reports/api-head/report-<今天日期>/<项目名>/report.md`（若跑了全维度，路径在 `report-<日期>/files/<项目名>/report.md`）。
- **怎么看结果**：
  - `dead` / `dead-only-ref`：下一步要实删验证并隔离的候选文件。
  - `unknown` / `external` / `pending` / `dormant` / `test-only`：工具会自动保护不动，扫一眼确认没有漏配 `entries` 或 `aliases` 即可。

---

### 第 2 步：实删验证（只读，耗时几分钟）

```bash
npm run verify -- --project <项目名>
```

- **做了什么**：自动读取第 1 步产出的 `reports/api-head/<项目名>.files.json`，把代码导出到**系统临时目录**并克隆 `node_modules`，实际删掉 `dead` / `dead-only-ref` 候选后运行 `profile` 中配置的构建和测试命令，和基线对比。
  - 若项目有多个客户/环境构建变体，可在 `profile` 的 `verify.build` 里写成数组（例如 `['pnpm run build:ci', 'pnpm run build:nanshang', 'pnpm run build:guangfa']`），自动逐个跑通并合并模块图。
  - 配置了 `verify.bundler`（如 `'vite'`）时，实删通过后还会自动在临时目录里**模拟移入 `_deprecated/` 再跑一次黑盒构建 Diff**：核对真实打包模块集合与基线完全一致——一旦发现基线业务模块缺失或 `_deprecated/` 被宽泛 glob 反扫渗入，会自动改判 `unknown` 拦截，在真正隔离前就把风险挡住。
- **结果**：写入 `reports/api-head/<项目名>.verified.json`。删掉后会导致构建报错、测试失败或打包器冲突的文件，会自动改判为 `unknown`，后续不会隔离。

---

### 第 3 步：演练隔离计划（只读）

```bash
npm run quarantine -- --project <项目名>
```

- **做了什么**：读取 `verified.json`，在终端打印完整隔离计划，**不改动任何文件**。
- **核对重点**：
  - 哪些文件会被移进 `_deprecated`（默认就近隔离：`src/a/b.js → src/a/_deprecated/b.js`）；
  - 哪些文件被跳过及原因；
  - 同组隔离文件之间要修正的相对 `import` 路径，以及要新建/追加的 `README.md`。

---

### 第 4 步：执行隔离 & 验收提交

确认第 3 步计划无误后，加 `--apply` 执行：

```bash
npm run quarantine -- --project <项目名> --apply
```

- **安全机制**：执行前强制校验业务仓库**工作区干净**且 **`HEAD` 与分析提交一致**；中途报错自动回滚；执行完成**只改工作区，不建分支、不提交**。
- **自动完成 4 件事**：
  1. 用 `git mv` 移进 `_deprecated`（保留 git 历史，已暂存）；
  2. 在每个文件顶部写入头注释备注（原路径、移入日期/分支、引入和失去引用历史）；
  3. 自动修正同组隔离文件之间的相对路径；
  4. 新建或追加对应 `_deprecated/README.md` 清单表格。

切回**业务仓库**验收并提交：

```bash
cd /你的业务仓库路径

# 1) 查看改动
git status
git diff

# 2) （可选）本地再跑一次构建兜底
pnpm run build:ci   # 按项目实际构建命令替换
```

- **确认无误后建议分两次提交**（避免小文件改名+加注释合在一次提交里被 git 识别为删旧建新）：
  ```bash
  # 先提交已暂存的 git mv 改名
  git commit -m "chore: 隔离无引用文件至 _deprecated"

  # 再提交头注释、相对路径修正和 README 更新
  git add -A && git commit -m "chore: 补充隔离文件头注释与 README 清单"
  ```
- **提交前如果不满意想撤回**：
  ```bash
  git reset --hard HEAD
  ```
  （若新建了未跟踪的 `_deprecated/README.md`，按 `git status` 提示删除即可）

---

## 四、后期恢复：把已隔离的文件放回原位置

观察期内如果某个 `_deprecated` 文件发现业务还需要使用，在 `code-audit` 根目录运行 `restore`：

```bash
# 1) 先演练（只读，查看会恢复到哪个原路径、改哪些相对路径）
npm run restore -- --project <项目名> --file src/utils/_deprecated/old.js

# 2) 确认无误后执行恢复（只改业务仓库工作区，不提交）
npm run restore -- --project <项目名> --file src/utils/_deprecated/old.js --apply
```

- **自动完成 4 件事**：
  1. 优先读取文件头注释里的 `原路径：...`（没有则按目录结构反推，也可加 `--to <目标路径>` 手动指定）；
  2. 用 `git mv` 移回原路径（保留 git 历史）；
  3. 自动移除顶部隔离头注释（不动普通 JSDoc），把相对 `import` 路径改回原位置；
  4. 自动在对应 `_deprecated/README.md` 的 `## 已恢复` 下登记恢复日期与路径。
- 一次恢复多个文件可重复传 `--file` 或用逗号分隔：`--file a.js,b.js`。
- 同样只改工作区、不提交；审完 `git status` / `git diff` 再自己提交，反悔了 `git reset --hard HEAD` 即可撤回。

---

## 五、其他维度与日常查询（按需使用）

```bash
# 全维度一次扫描（文件 + 导出 + 接口）
npm run audit -- --project <项目名> --skip-deprecated

# 仅导出维度（找出在用文件中没人用的导出，区分 internal 只去 export 与 dead 可删）
npm run audit:exports -- --project <项目名> --skip-deprecated

# 仅接口维度（跨项目汇总 + Nginx 日志核对，生成 endpoints.csv 给后端对齐下线）
npm run audit:api -- --skip-deprecated

# 临时把 _deprecated 也纳入扫描（覆盖 workspace.js 里的 scanDeprecated: false）
npm run audit -- --project <项目名> --include-deprecated

# 在已有缓存中秒查单个文件或接口的影响面
node bin/code-audit.js query --dir reports/api-head --file "src/..."
node bin/code-audit.js query --dir reports/api-head --api "GET /order/{}"
```

---

## 六、命令速查表

| 阶段 | 命令（在 `code-audit` 目录执行） | 是否改动业务仓库 |
|---|---|---|
| 1. 扫描分析 | `npm run audit:files -- --project <项目名> --skip-deprecated --fresh` | 否（只读） |
| 2. 实删验证 | `npm run verify -- --project <项目名>` | 否（临时目录） |
| 3. 隔离演练 | `npm run quarantine -- --project <项目名>` | 否（只读） |
| 4. 执行隔离 | `npm run quarantine -- --project <项目名> --apply` | 仅工作区（不提交） |
| 5. 恢复演练 | `npm run restore -- --project <项目名> --file <路径>` | 否（只读） |
| 6. 执行恢复 | `npm run restore -- --project <项目名> --file <路径> --apply` | 仅工作区（不提交） |

### 常见提示速查

- **报错「工作区有没提交的改动」**：在业务仓库先 `git status` 清理或提交改动，再执行 `--apply`。
- **报错「当前的提交不是分析时的提交」**：业务仓库在扫描后有新提交，重新从第 1 步 `audit:files` 跑一遍即可。
- **想清理旧缓存重来**：直接删除 `reports/api-head/` 下的旧文件即可（都是生成的报告和缓存，注意别误删 `reports/nginx-logs/`）。
