# code-audit 使用指南

本文档面向首次接入或日常使用 `code-audit` 的研发同学，涵盖 **环境安装、新项目接入、三大维度排查、结果解读与隔离操作**。

> CI 流水线模板与 MCP 登记方式详见 [docs/ci.md](./ci.md)；所有配置项的完整注释见 [profiles/example.js](../profiles/example.js)。

---

## 1. 环境要求与安装

- **Node.js**：核心命令需要 Node 18+；`scan` / `exports`（依赖可选包 `knip`）需要 **Node 20.19+ 或 22.12+**。
- **独立安装**：工具装在独立目录或全局即可，**不要装进被分析的业务项目**。
- **默认只读**：除 `quarantine --apply` 外，所有命令均从目标仓库的 Git 提交（默认 `HEAD`，可用 `--rev` 指定）读取代码，不修改工作区，也不自动 `git fetch`。

```bash
# 方式 A：本地克隆后直接运行
npm install
node bin/code-audit.js --help

# 方式 B：打包并全局安装（安装后可直接用 code-audit 代替 node bin/code-audit.js）
npm pack
npm install -g ./code-audit-0.1.0.tgz
```

---

## 2. 新项目接入（5 步上手）

### 第 1 步：导出项目材料（可选，用于辅助写配置）

如果项目较复杂，可以先用 `context` 导出脱敏的项目结构材料，交给任意大模型起草初始 profile，再由人工审核：

```bash
code-audit context --root ../my-app --out reports/ctx-my-app.md
```

### 第 2 步：创建项目 Profile

复制示例配置为独立文件（`profiles/` 下除 `example.js` 外均被 `.gitignore` 忽略，**真实项目配置不入库**）：

```bash
cp profiles/example.js profiles/my-app.js
```

按需填写以下核心字段（其余项均有默认值）：

```js
export default {
  // 1. 必填：应用入口与路径别名（与 vite / webpack 配置保持一致）
  entries: ['src/main.js'],
  aliases: { '@': 'src' },

  // 2. 推荐：测试入口与无需排查的目录
  testEntries: ['src/**/*.test.js'],
  scanIgnore: ['src/mock/**'],

  // 3. 实删验证用（跑 verify 时必填）
  verify: {
    build: 'npm run build',
    test: 'npm test',
    bundler: 'vite' // 可选：vite | webpack | vue-cli，用于收集打包器模块证据
  },

  // 4. 接口维度用（跑 api 时必填，写法见下方第 4 步）
  api: {
    version: 1,
    calls: [{ call: 'request({url, method})', defaultMethod: 'GET' }],
    prefixes: ['/api'],
    examples: [{ raw: '/order/list?page=1', expect: 'GET /order/list' }]
  }
}
```

### 第 3 步：确认远程分支与试跑基线

- **同步远程分支**：`scan` 会检查未合并的远程分支以判定 `pending`，工具本身不执行 `git fetch`，建议排查前在目标仓库先执行 `git fetch --prune`。
- **试跑 verify 基线**（不传 `--in` 时只跑基线并写入缓存，验证环境、Node 版本与构建脚本是否能无人值守通过）：

```bash
code-audit verify --root ../my-app --profile profiles/my-app.js
```

### 第 4 步：补齐接口规则（如使用接口维度）

运行一次 `api` 扫描并查看终端输出的**覆盖报告**：

```bash
code-audit api --root ../my-app --profile profiles/my-app.js --out reports/my-app/api.json
```

如果覆盖报告提示存在**未识别的疑似请求**或**动态路径**：
1. 属于真实请求封装 → 补到 `api.calls` / `api.attrs` / `api.consts`；
2. 属于非请求的普通函数（如弹窗提示）→ 加入 `api.ignoreCalls`；
3. 属于动态拼装且人工确认非本地接口 → 记入 `api.reviewedDynamic` 或 `api.manual`。

反复运行直到覆盖报告中的未识别项清零，接口结论才可靠。需要报告里显示「使用菜单」时，再按路由页面入口补齐 `menus` 配置。

### 第 5 步：接入日常流程（可选）

- **合入前风险检查**：在 CI 或本地运行 `code-audit check` 对比分支接口变更（详见 [docs/ci.md](./ci.md)）。
- **AI 编码工具集成**：启动 `code-audit mcp` 让 AI 在改接口/删代码前自动查询影响面。

---

## 3. 三大维度使用与结果解读

> **输出路径规则**：所有 `--out` 路径**不能位于被分析仓库内**，且目标文件已存在或目标目录非空时会直接报错（不会静默覆盖）。重跑时请更换输出目录或先清理旧目录。

### 3.1 文件维度：找出并安全隔离无人使用的文件

**执行链路**：

```bash
# 1) 静态扫描与状态判定
code-audit scan --root ../my-app --profile profiles/my-app.js --out reports/my-app/candidates.json

# 2) 补充 Git 引入、引用时间线与失去引用记录
code-audit history --root ../my-app --profile profiles/my-app.js --in reports/my-app/candidates.json --out reports/my-app/data.json

# 3) 临时目录实删验证（复用基线缓存，缓存失效可加 --fresh）
code-audit verify --root ../my-app --profile profiles/my-app.js --in reports/my-app/data.json --out reports/my-app/verified.json

# 4) 生成可读报告与文件头注释
code-audit report --profile profiles/my-app.js --in reports/my-app/verified.json --out reports/my-app/out
```

**怎么查看结果**（`reports/my-app/out/` 下生成 3 类产物）：

| 文件 | 用途 | 怎么看 |
|---|---|---|
| `report.md` | 主排查报告 | 先看顶部**状态汇总**，再看清单表格与每项详情（包含证据、引用、Git 历史、实删验证结果、证据等级与阻断项） |
| `quarantine-table.md` | 隔离清单表格 | 可直接贴入隔离目录 README 或评审单 |
| `headers/<路径>.txt` | 单文件头注释 | 供人工或 `quarantine` 写入已隔离文件顶部，记录引入与失去引用的提交 |

**9 种状态怎么处理**（按「越不敢删越优先」排序）：

| 状态 | 含义 | 处理建议 |
|---|---|---|
| `unknown` | 存在动态加载、打包器加载冲突等盲区 | **保留并排查**；人工确认安全后可写入 `reviewedDynamicLoads` 放行 |
| `external` | 被构建配置、`index.html` 等图外文件引用 | **保留**，不可删 |
| `pending` | 其他未合并分支正在使用或修改该文件 | **暂不删**，待相关分支合入或废弃后再查 |
| `dormant` | 引用被注释掉（可能是临时停用） | **人工确认**业务是否还要恢复，不直接删 |
| `internal` | 仅文件内部调用（主要出现在导出维度） | 只能去掉 `export`，不删文件 |
| `live` | 正常在用 | **保留** |
| `test-only` | 仅被测试入口引用 | 与测试同学确认是否连同旧测试一起清理 |
| `dead-only-ref` | 仅被其他死代码引用 | 随死代码成组隔离观察后删除 |
| `dead` | 入口不可达且无盲区 | **隔离候选**（建议经 `verify` 通过、证据等级达 `S` 后隔离） |

**安全隔离（`quarantine`）**：

```bash
# 先演练：只打印隔离计划，不改动任何文件
code-audit quarantine --root ../my-app --profile profiles/my-app.js --in reports/my-app/verified.json

# 确认无误后执行：仅改目标工作区（默认就近移至 _deprecated/ 并加头注释），不建分支、不提交
code-audit quarantine --root ../my-app --profile profiles/my-app.js --in reports/my-app/verified.json --apply
```

- 执行前要求目标仓库**工作区干净**且 `HEAD` 与分析时的提交一致。
- `--apply` 只动工作区，由开发人员审阅 `git status` / `git diff` 后自行提交；如发现误判，在提交前直接 `git checkout` / `git restore` 即可完整撤回。

---

### 3.2 导出维度：清理在用文件中没人用的导出

**执行链路**：

```bash
# 扫描可达文件中未使用的导出（可选 --history 查历史，--verify 核对构建 tree-shaking）
code-audit exports --root ../my-app --profile profiles/my-app.js --history --verify --out reports/my-app/exports.json

# 生成 Markdown 与 CSV 报告
code-audit exports-report --in reports/my-app/exports.json --out reports/my-app/exports-out
```

**怎么查看结果**（`reports/my-app/exports-out/`）：
- `report.md`：按状态分组，明确给出操作建议。
- `exports.csv`：带 UTF-8 BOM，可用 Excel 直接打开筛选和分配给对应同学。
- **重点区分**：
  - `internal`：文件内部还在调用，**只能去掉 `export` 关键字，不能删除声明**；
  - `dead` / `dead-only-ref`：外部内部均未使用，可考虑删除声明；
  - 若开启 `--verify` 时 tree-shaking 实际保留了该导出，证据等级会降为 `D`（冲突），需先排查副作用或隐式引用，不可直接删。

---

### 3.3 接口维度：梳理前端接口使用与停用候选

**执行链路**：

```bash
# 1) 逐个项目扫描接口（建议加 --history 追溯停用历史）
code-audit api --root ../app-a --profile profiles/app-a.js --history --out reports/app-a/api.json
code-audit api --root ../app-b --profile profiles/app-b.js --history --out reports/app-b/api.json

# 2) 跨项目汇总报告（可同时传多个 --in）
code-audit api-report --in reports/app-a/api.json --in reports/app-b/api.json --out reports/api-report

# 3) 推荐：附带生产/测试环境 Nginx access.log 交叉核对（支持 .log / .log.gz，自动去重）
code-audit api-report \
  --in reports/app-a/api.json \
  --in reports/app-b/api.json \
  --nginx-log reports/nginx-logs \
  --prefix /api \
  --out reports/api-report-with-logs
```

**怎么查看结果**（`reports/api-report/`）：
- `report.md`：汇总概况、覆盖报告摘要、Nginx 日志命中统计（尤其是**非「在用」候选但日志有真实流量**的告警列表），以及按结论分组的接口明细。
- `endpoints.csv`：带 UTF-8 BOM，Excel 直接打开，包含接口方法、路径、结论、证据等级、使用菜单、涉及项目、历史信息、Nginx 调用次数与最后调用日期，方便发给后端共同确认下线。

**5 类接口结论怎么看**：

| 结论 | 含义 | 处理建议 |
|---|---|---|
| `在用` | 至少一个项目中有业务调用（附带使用菜单） | **保留** |
| `C 保留` | 标记为 SDK 内部调用的接口 | **保留** |
| `C 高风险` | 存在未合并分支使用、动态路径/方法算不出、或图外引用 | **保留并排查**，禁止直接下线 |
| `B 需审核` | 存在规则覆盖缺口、部分项目未查历史、或历史证据较弱 | 补齐规则/历史或人工核对后再决定 |
| `A 前端停用候选` | 所有参与扫描的前端项目均确认未使用且历史/覆盖完整 | **前端可清理调用代码**；后端下线前必须结合完整业务周期的生产网关日志确认（外部系统/脚本调用前端不可见） |

---

## 4. 证据等级（`S / A / B / C / D`）怎么看

报告中的**证据等级**与**状态**相互独立：状态回答「看起来是什么情况」，证据等级回答「当前证据链是否闭环、还缺什么阻断项」。**工具不会因为等级高就自动删除代码。**

| 等级 | 含义 | 文件维度 | 导出维度 | 接口维度 |
|---|---|---|---|---|
| **S** | 证据闭环完整 | 静态 `dead`/`dead-only-ref` + 历史完整 + 实删构建与测试均通过 | 静态未使用 + 历史 + tree-shaking 已摇掉 + 实删验证通过 | 不可达（前端无法证明无外部/后端调用） |
| **A** | 前端结论充分 | 缺实删验证（或 `live` 保留） | 有历史与 tree-shaking 佐证，缺实删验证 | `A 前端停用候选`（后端下线仍需生产访问日志） |
| **B** | 证据不完整 | 缺历史或验证步骤不全 | 缺历史或 tree-shaking 证据 | 存在覆盖缺口、缺历史或弱证据 |
| **C** | 人工线索 | 仅作辅助参考 | 仅作辅助参考 | 仅作辅助参考 |
| **D** | 存在盲区或冲突 | 处于风险状态，或实删验证发现回归 | 处于风险状态，或 tree-shaking 仍保留该导出 | 存在分支/动态调用/图外使用不确定性 |

> 实操原则：**先看状态，再看证据等级与阻断项**。凡是 `D` 级一律保留排查；文件隔离优先处理 `S` 级；接口下线必须以「前端 `A` 级 + 生产网关日志无流量 + 后端确认无外部调用」为准。

---

## 5. 改前风险检查与结果查询

### 5.1 合并前检查接口变更（`check`）

```bash
code-audit check --root ../my-app --profile profiles/my-app.js --base origin/master --fail-on risk
```

- 可通过 `--index reports/other-app/api.json` 传入其他项目的接口结果，识别「本仓库删了但别的项目还在用」的情况。
- 风险等级：`risk`（要处理，如在用函数改了接口地址或解析失败） / `warn`（要确认） / `info`（仅提示）。

### 5.2 在已有结果中快速查询（`query`）

```bash
# 查某个接口在哪些项目、哪些菜单被使用
code-audit query --dir reports/my-app --api "GET /order/{}"

# 查相似接口或单文件详情
code-audit query --dir reports/my-app --similar "/order/list"
code-audit query --dir reports/my-app --file "src/api/order.js"
```

### 5.3 给 AI 编码工具使用（`mcp`）

```bash
code-audit mcp --dir reports/my-app --check ../my-app::profiles/my-app.js
```

接入方式与可用工具（`api_impact`、`file_info`、`similar_apis`、`check_change`）详见 [docs/ci.md](./ci.md)。

---

## 6. 常见问题

1. **报错「输出路径在被分析仓库里」或「输出目录不为空」**
   - 工具强制禁止把报告写进目标仓库，也禁止覆盖已有报告。请把 `--out` 指向仓库外部的新路径。
2. **报错找不到 `knip` 或 Node 版本不满足**
   - `scan` / `exports` 需要 Node 20.19+ 或 22.12+，并在 `code-audit` 目录执行过 `npm install`（确保可选依赖 `knip` 安装成功）。
3. **为什么某个明显没用的文件被判成 `unknown`？**
   - 查看 `report.md` 里该文件的「证据」一栏：常见原因包括同目录存在变量拼接的 `import(path)`、打包器构建时加载了该模块、或动态组件 `:is="var"`。人工确认与该文件无关后，可在 profile 的 `reviewedDynamicLoads` 中写明理由放行。
4. **为什么 `pending` 没有看到同事刚推的新分支？**
   - 工具默认只读、不联网 `git fetch`。在目标仓库执行 `git fetch --prune` 后重跑即可。
