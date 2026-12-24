# `code-converge` P0-a 轻量设计稿

> 定位：在当前 `code-audit` 仓库内以**独立目录 + 独立 CLI 入口**落地架构收敛扫描器第一阶段（P0-a），零新增依赖、只读不改目标仓，保持 `code-audit`「删除安全审计」心智纯净。

## 1. 目录结构与边界

```text
bin/
  code-converge.js           # 独立 CLI 入口（与 code-audit 隔离）
src/converge/
  config.js                  # 集中配置表与校验（消除散落魔法数字）
  index.js                   # 主入口：串联快照、归属、共变、跨业务域检测
  cochange.js                # 维度一：Git 共变耦合 + 月度扩散趋势 + 过滤账单
  feature-ownership.js       # 通用业务域归属（profile.menus + 壳入口穿透 + 目录约定）
  cross-feature.js           # 维度二：跨业务域私有引用检测 + 解析盲区统计
  report.js                  # 生成 converge.json + converge-report.md
test/
  converge.test.js           # 单元测试（临时 git 仓，与现有测试体系一致）
```

**三层配置覆盖链**：`DEFAULT_CONVERGE_CONFIG`（系统默认）→ `profile.converge`（项目级覆盖）→ CLI 参数（单次临时覆盖）。

---

## 2. 防写死与防静默遗漏机制

1. **宽进、分级、严出**：
   - 跨业务域引用：`>= 1` 条全量记录，无截断；`>= hotTargetMinFeatures` 仅作置顶高亮。
   - 共变关系：宽采集底线（默认 `>= 2` 次且 `>= 30%`）全量写入 `converge.json`，按 **高置信（`high`）/ 观察区（`watch`）/ 弱信号（`weak`）** 三档贴标；Markdown 默认只展示 `high + watch`，加 `--show-all` 可展开弱信号。
2. **按仓库自适应阈值**：
   - `maxFilesPerCommit` 默认 `'auto'`：按仓库候选提交文件数的 **P95** 自适应并夹在 `[15, 40]` 区间，避免一刀切误杀习惯大提交的团队。
   - **低活跃仓自适应**：有效提交 `< 80` 条时，高置信与观察区共变次数门槛自动降 1 档（不低于宽采集底线）。
3. **过滤账单（临界样本审计）**：
   - 每次过滤不仅报告总数，还列出**最接近截断线的大重构提交样本**，一眼可核对是否误杀正常需求提交。
4. **显式盲区清单（Coverage / Blind Spots）**：
   - 显式列出 `unassigned` 未归属文件、无法解析的本地/别名代码 `import`、动态拼接 `import(...)`，杜绝静默遗漏。

---

## 3. CLI 用法

```bash
node bin/code-converge.js \
  --repo /path/to/repo \
  --profile /path/to/profile.js \
  --out /path/to/output-dir \
  [--rev HEAD] [--days 180] [--max-files auto] [--show-all]
```
默认只读：输出目录必须位于目标仓库之外（复用 `assertOutsideRepo` + `assertEmptyDir`）。
