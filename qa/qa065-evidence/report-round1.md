# Zeta QA #65：Worker UI 反代 · 生产实机验证报告

状态：**验证完成。关键路径两项验收均未通过（同一根因，生产实测定论）；入口路径与会话铸造通过。命中 Charter 情形一——CI 测试全绿的生产面缺口由本次实机验证捕获，并已定位到代码行。**

- 被测对象：todo #65（Worker UI 反代，前置单 #63 后端 PR #268 `fae6772`、#64 前端 PR #269，QA 起测时部署 `main@c5f23a7`，Deploy run 成功）
- 验证环境：生产实机 `https://zeta.pama.workers.dev`（非 mock/本地）
- QA 角色：Jim（只读测试，不改代码、不代实现者修 bug；仅提交/终止自有验证作业）
- 证据文件：本目录 `results-recon.json`、`results-run2.json`、`results-run3.json`（断言与存证 JSON）、`shots/`（截图）、`scripts/`（复跑脚本）
- 报告时间：2026-11-30 14:35（UTC+8）

---

## 一、验收口径（工单原文，逐字）

1. 在 History 页打开一个已完成作业，点击 executor 的 stdout/stderr，能够看到日志正文；
2. 运行中作业经应用 UI 点击日志，同样可达。

观感/版式类要求不进本清单（工单口径），本报告不对其判定。

## 二、验证环境与方法

- **部署版本**：`main@c5f23a7`（#63 合并提交 `fae6772`、#64 合并提交 `c5f23a7` 之后；CI 与 Deploy run 均成功）。部署面核查：未登录访问 `/spark-worker/`、`/spark-worker/logPage/`、`POST /api/spark-worker/session` 均返回 401 JSON（非 404/SPA 兜底），新路由已生效。
- **登录方式**：QA 账号（ZETA_QA_USERNAME / ZETA_QA_PASSWORD，环境变量注入，不落盘），Playwright 生产 `/login` 表单流；API 调用经 `page.evaluate(fetch)` 携带 Bearer。
- **工装**：Playwright 1.65.1（chromium-1255，`~/.qa-harness-zeta018`），headless Chromium 显式 `proxy: { server: http_proxy }`；fresh context。
- **验证作业**：SparkPi（`/opt/spark/examples/jars/spark-examples_2.12-3.5.3.jar`）。快作业 args=8（约 14s success）验已完成路径（batch 50）；长作业 args=100000（分钟级）验运行中窗口（batch 51，取证后终止清理）。
- **测量口径**：全部断言基于真实 UI 的 DOM 实测（`a[href*=logPage]` 实际 href、页面 HTML 载体检查）与点击后导航结果（landedUrl / bodyText），不以「代码看着对」代替实测。

## 三、前置条件状态（如实记录）

| 项 | 状态 | 证据 |
| --- | --- | --- |
| #63/#64 合入并部署 | ✅ 完成 | `fae6772`/`c5f23a7`，Deploy run 成功；401 面（`results-recon.json` 步骤 `unauth`） |
| Apollo 登记 Worker UI 发布链接 | ❌ **未完成**：`GET /api/databases` 返回 `has_worker_ui: false`；带 Apollo ID 调 `POST /api/spark-worker/session` 返回 404 `Worker UI not configured` | `results-recon.json` 步骤 `datasource` / `worker-session` |
| 会话铸造 | ✅ 通过：`POST /api/spark-history/session` 204，同时铸造 `spark_history_session`（Path=/spark-history）与 `spark_worker_session`（Path=/spark-worker，HttpOnly）两枚 Cookie | `results-recon.json` 步骤 `hs-session` |

**登记未填是 QA 前置动作（用户侧），本报告先行记录；即使补填，最后一跳仍会被下述实现缺口挡住（两项均需解除后复验）。**

## 四、逐项签收表

### ① History 页打开一个已完成作业，点 executor stdout/stderr 能看到日志正文 —— **未通过**

| 环节 | 结论 | 关键实测 |
| --- | --- | --- |
| 应用 UI 行内「Spark UI」按钮 | ✅ | batch 50（success，appId `app-20261130062517-0001`）行内按钮可见（`shots/qa065-run2-jobs-row-button.png`） |
| HS 会话 + 新标签打开 | ✅ | `POST /api/spark-history/session` 204 → 新标签 `/spark-history/history/app-20261130062517-0001/jobs/` 正常渲染（`shots/qa065-run2-hs-jobs-completed.png`） |
| Executors 页导航 | ✅ | `/spark-history/history/app-20261130062517-0001/executors/` 正常加载（`shots/qa065-run2-hs-executors.png`） |
| **Logs 列 stdout/stderr 链接** | ❌ | DOM 实测 2 个链接均为**未改写**的 `http://spark:8082/logPage/?appId=app-20261130062517-0001&executorId=0&logType=stdout|stderr`；页面 HTML `spark:8082` ×2、`/spark-worker` ×0（`results-run2.json` 步骤 `executors-log-links`） |
| **点击 stdout 看正文** | ❌ | 浏览器实际导航到 `http://spark:8082/logPage/?...`，页面空白（title 空、body 空），无任何日志正文（`shots/qa065-run2-stdout-click-result.png`、`results-run2.json` 步骤 `stdout-click`） |

### ② 运行中作业经应用 UI 点击日志，同样可达 —— **未通过**（同一根因）

| 环节 | 结论 | 关键实测 |
| --- | --- | --- |
| 运行中行 appId 回填 → 按钮 | ✅ | batch 51 运行期拉驱动日志（`archived:false`，Livy 路径）→ 注册表回填 `app-20261130062947-0002` → 运行徽标行「Spark UI」按钮可见（`shots/qa065-run3-jobs-row-running.png`） |
| HS 会话 + 运行中应用页 | ✅ | session 204 → `/spark-history/history/app-20261130062947-0002/jobs/` 正常渲染（HS 已拾取运行中应用，`shots/qa065-run3-hs-jobs-running.png`） |
| Executors 页 + 链接 + 点击 | ❌ | 同①：2 个链接均为未改写 `http://spark:8082/logPage/?...`；点击导航到不可达主机、无正文（`results-run3.json`、`shots/qa065-run3-stdout-click-result.png`） |
| 清理 | ✅ | 终止 batch 51 → 200 `{"status":"killed"}`（`results-run3.json` 步骤 `cleanup-kill`） |

## 五、失败根因（生产实测定论 + 代码定位）

**根因：两个反代的 JSON 分支不改写 `spark:8082`，而 executor 日志链接的真实载体正是 REST JSON，不是 HTML。**

1. **载体链路（生产实测）**：Executors 表格由前端 JS 渲染——页面 JS `formatLogsCells` 从 REST 端点 `/api/v1/applications/<appId>/allexecutors` 响应的 `executorLogs` 字段（`stdout`/`stderr`）直接拼接 `<a href>`。侦察实捕：经 Zeta 反代返回的 allexecutors JSON 中 `executorLogs` 仍为 `http://spark:8082/logPage/?...` 原值（`results-recon.json`）。
2. **代码定位（`main@c5f23a7`）**：
   - `worker/src/routes/spark-history.ts:412-427`（JSON 分支）：仅做 history 源站 origin/fullBase 替换，**从未调用 `rewriteSparkWorkerLink`**；
   - `worker/src/routes/spark-ui.ts:418-432`（JSON 分支）：同样只替换 `ui_url` origin；
   - 对比 HTML 分支：`spark-history.ts:96` `rewriteHistoryUrl` 内含 `rewriteSparkWorkerLink` 调用——HTML 载体的改写是生效的（本次实测 HS 应用页/Executors 页外壳与导航全部正常，即 HTML 半边工作）。
3. **为何 CI 没拦住**：#63 的改写测试覆盖的是合成 HTML 与裸字符串，未用真实 SHS `allexecutors` JSON 喂 JSON 分支；真实载体是 JSON，测试对象错位。这正是 Charter 情形一（CI 覆盖不到的生产实机验证）要捕获的缺口。
4. **修复方向（供实现者参考，非 QA 决定）**：JSON 分支对响应体做 `spark:8082` 宿主改写（body 级 replaceAll 或解析后按值改写均可），两处（spark-ui.ts / spark-history.ts）同构修改；补一条以真实 allexecutors JSON 形态为输入的测试。

## 六、缺陷与观察记录（不判入验收项）

- **D1（实现缺口，随验收项判 FAIL）**：如上第五节。→ 已开修复单。
- **D2（appId 回填竞态，影响入口路径可用性）**：注册表 `app_id` 仅在「Livy 路径拉日志」时回填（`worker/src/routes/livy.ts:699-704`）；而 detail/list 端点在作业终态 sighting 时触发 `waitUntil(archiveDriverLog)`（`livy.ts:642-644`），归档分支**只存日志体、不回填 appId**（`livy.ts:376-405`），且归档后的日志读取直接走归档分支、跳过回填（`livy.ts:679-690`）。复现实证：batch 49 运行期从未拉日志，终态后两次拉日志（200、98 行、含 app ID 行）appId 仍为 null——归档赢了竞态后 appId 永久缺失，该作业永远不出现「Spark UI」按钮。真实用户若在运行期打开过日志抽屉（batch 50/51 实证）则正常。建议：`archiveDriverLog` 存日志体时同步用 `extractAppIdFromDriverLog` 回填。→ 已开修复单。
- **D3（环境项，非缺陷）**：Worker UI 发布链接登记未填（第三节）；解除后 `/spark-worker` 才能真正到达上游。
- **运维观察**：批次 38-43 的 Livy 日志已过 600s 保留窗（拉取 404），appId 均未回填，其行内无 Spark UI 按钮——与 #48 报告的保留窗观察一致。

## 七、通过的变更面（如实记录）

1. `/spark-worker` 反代路由已部署，未登录 401 JSON 面（非 404/SPA 兜底）。
2. HS 会话铸造同时下发两枚 Cookie（含 `spark_worker_session`，HttpOnly、Path=/spark-worker），机制生效。
3. HTML 载体改写生效：HS 应用页外壳、导航、Executors 页在 `/spark-history` 挂载下全部可达、可导航。
4. 运行中/已完成作业的入口路径（应用 UI 行内按钮 → HS）全链路可用（依赖 appId 已回填，见 D2）。

## 八、复验条件与计划

两项验收的通过需要同时解除：

1. **用户**：把 8082 Worker UI 发布链接填入 Apollo 登记（`has_worker_ui` → true）；
2. **实现**：D1 修复（JSON 分支改写）按合并硬规矩（关口先出 → 当前 HEAD 分支 CI 全绿 → 再合并）部署；
3. （可选，建议同批）D2 修复：归档时回填 appId。

解除后复验口径与本次完全一致：复跑 `scripts/run2-history-completed.js`（已完成路径）与 `scripts/run3-running-appui.js`（运行中路径），预期 DOM 链接变为 `/spark-worker/logPage/?...`，点击可见非空日志正文；届时补签收表终版。

## 九、证据清单

- `scripts/run1-recon.js` → `results-recon.json`：登录、部署 401 面、`has_worker_ui=false`、worker-session 404、HS session 204 + 双 Cookie、SHS allexecutors JSON 实捕（executorLogs 未改写）、批次/日志保留窗状态
- `scripts/run2-history-completed.js` → `results-run2.json` + `shots/qa065-run2-*.png`（4 张）：验收①全链路
- `scripts/run3-running-appui.js` → `results-run3.json` + `shots/qa065-run3-*.png`（4 张）：验收②全链路 + 终止清理
- 安全说明：凭据仅走环境变量；含登录表单填后画面的截图已在提交前删除；真实 Worker UI 地址/令牌未落入任何证据文件
