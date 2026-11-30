# Zeta QA #65：Worker UI 反代 · 生产实机验证报告（终版·复验通过）

状态：**验证完成。两项关键路径验收均通过（第一轮 FAIL 的根因 D1 已由 #271 修复并部署，前置登记已由用户补填；本轮全链路实机复验通过，且第一轮已通过面无回退）。**

- 被测对象：todo #65（Worker UI 反代；前置单 #63 后端 PR #268 `fae6772`、#64 前端 PR #269 `c5f23a7`；修复单 #67 JSON 分支改写 PR #271 `3066aec`）
- 被测版本：生产环境部署 `main@edc7984`（GitHub Actions Deploy run #343 在该提交上成功，包含上述三个 PR）
- 验证环境：生产实机 `https://zeta.pama.workers.dev`（非 mock/本地）
- QA 角色：Jim（独立验证，不改代码、不代实现者修 bug；仅提交/终止自有验证作业）
- 第一轮记录：本目录 `report-round1.md`（两项 FAIL，根因与代码定位在案）
- 证据文件：`results-run4-recon.json` / `results-run4-completed.json` / `results-run4-running.json`、`shots/qa065-run4-*.png`（12 张）、`scripts/run4-*.js`（可复跑）
- 报告时间：2026-11-30 17:45（UTC+8）

---

## 一、验收口径（工单原文，逐字）

1. 在 History 页打开一个已完成作业，点击 executor 的 stdout/stderr，能够看到日志正文；
2. 运行中作业经应用 UI 点击日志，同样可达。

观感/版式类要求不进本清单（工单口径），本报告不对其判定。

## 二、验证环境与方法

- **部署版本**：`main@edc7984`（Deploy run #343 成功）。含 #271（`3066aec`）——`spark-history.ts`/`spark-ui.ts` JSON 分支接入 `rewriteSparkWorkerLinksInJson`，配套测试以真实 `allexecutors` JSON 形态为输入。
- **登录方式**：QA 账号（`ZETA_QA_USERNAME`/`ZETA_QA_PASSWORD` 环境变量注入，不落盘），Playwright 生产 `/login` 表单流；API 调用经 `page.evaluate(fetch)` 携带 Bearer。
- **工装**：Playwright（chromium，`~/.qa-harness-zeta018`），headless，显式 `proxy: { server: http_proxy }`；fresh context。
- **验证作业**：SparkPi（`/opt/spark/examples/jars/spark-examples_2.12-3.5.3.jar`）。快作业 args=8（batch 73，约 15s success）验已完成路径；长作业 args=100000（分钟级窗口，batch 74）验运行中路径，取证后终止清理。
- **测量口径**：全部断言基于真实 UI 的 DOM 实测（`a[href*=logPage]` 实际 href、页面 HTML 载体中 `spark:8082`/`/spark-worker` 出现计数）与真实点击后的导航落点（landedUrl）及页面正文（bodyText）。不以「代码看着对」代替实测。

## 三、前置条件核查（本轮全部满足）

| 项 | 状态 | 证据（`results-run4-recon.json`） |
| --- | --- | --- |
| #63/#64/#271 合入并部署 | ✅ | `main@edc7984`，Deploy run #343 成功 |
| 未登录 401 面（部署+拦截回归） | ✅ | `/spark-worker/`、`/spark-worker/logPage/`、`POST /api/spark-worker/session`、`POST /api/spark-history/session` 均 401 JSON `{"error":"Unauthorized"}`（步骤 `unauth-*`） |
| Apollo 登记 Worker UI 发布链接 | ✅ **已补填** | `GET /api/databases` → Apollo `has_worker_ui: true`（步骤 `apollo-registration`）；`POST /api/spark-worker/session` → 204，铸造 `spark_worker_session`（Path=/spark-worker，HttpOnly，SameSite=Lax）（步骤 `spark-worker-session`） |
| Worker UI 最后一跳上游可达 | ✅ | `GET /spark-worker/` → 200 HTML，title「Spark Worker at spark:46827」，3539 字节，载体无 `spark:8082`，静态资源 href 已改写为 `/spark-worker/...`（步骤 `worker-mount-root`） |
| HS 会话铸造 | ✅ | `POST /api/spark-history/session` → 204，同时下发 `spark_history_session` + `spark_worker_session` 两枚 Cookie（步骤 `spark-history-session`） |
| allexecutors JSON 改写（D1 修复实机直证） | ✅ | SHS `allexecutors`（`app-20261130080444-0019`）→ 200，`executorLogs.stdout/stderr` = `/spark-worker/logPage/?appId=...&executorId=0&logType=...`，无 `spark:8082` 残留（步骤 `shs-allexecutors` / `json-rewrite-verdict`） |
| 最后一跳日志正文直达 | ✅ | `GET /spark-worker/logPage/?...logType=stderr` → 200 HTML，`setUIRoot('/spark-worker')`，「Showing 9340 Bytes: 0 - 9340 of 9340」含 executor 启动命令行正文，无 `spark:8082`、无真实发布地址泄漏（步骤 `worker-logpage-direct`） |

## 四、逐项签收表（终版）

### ① History 页打开一个已完成作业，点 executor stdout/stderr 能看到日志正文 —— **通过**

| 项 | 标准 | 测法 | 结果 | 证据 |
| --- | --- | --- | --- | --- |
| 1.1 入口 | spark-jobs 页我方作业行（success 徽标）出现「Spark UI」按钮 | 真实 UI：按 Driver Log 抽屉 `#73` 匹配我方行 | ✅ 按钮可见 | `shots/qa065-run4-jobs-row-button.png`；`results-run4-completed.json` 步骤 `row-probe`/`spark-ui-button` |
| 1.2 打开 HS | 点击按钮新标签落在 Zeta 域 HS 该应用页 | 新标签 URL + 标题 + 页面含 appId 断言 | ✅ `https://zeta.pama.workers.dev/spark-history/history/app-20261130093556-0003/jobs/`（「Spark Pi - Spark Jobs」） | `shots/qa065-run4-hs-jobs-completed.png`；步骤 `popup-opened`/`popup-shows-my-app` |
| 1.3 Executors 页 | HS 应用页导航到 Executors 可达 | 点击「Executors」导航后断言 URL/标题 | ✅ `.../executors/`（「Spark Pi - Executors」） | `shots/qa065-run4-hs-executors.png`；步骤 `executors-nav`/`executors-page` |
| 1.4 链接形态（D1 修复点） | Logs 列 stdout/stderr 链接全部为 `/spark-worker/logPage/?...`，页面载体无 `spark:8082` | DOM 实取全部 `a[href*=logPage]` 的 href + HTML 载体计数 | ✅ 2/2 链接为 `/spark-worker/logPage/?appId=app-20261130093556-0003&executorId=0&logType=stdout\|stderr`；`spark:8082` ×0 | 步骤 `executors-log-links`/`links-rewritten-verdict` |
| 1.5 点击 stdout 可达且见正文 | 点击后落在 Zeta 域 `/spark-worker/logPage/` 且渲染日志页 | 真实点击 → 断言 landedUrl 前缀 + bodyText | ✅ 落在 `https://zeta.pama.workers.dev/spark-worker/logPage/?...logType=stdout`；页面渲染「Showing 0 Bytes: 0 - 0 of 0」空日志页（SparkPi executor 的 stdout 本就为空，属 Spark 侧事实，页面渲染正确） | `shots/qa065-run4-logpage-stdout-completed.png`；步骤 `stdout-click` |
| 1.6 点击 stderr 可达且见正文 | 同上，且日志正文非空 | 同上 | ✅ 落在挂载内；「Showing 9341 Bytes: 0 - 9341 of 9341」，正文含 executor 启动命令行、task 0-7 执行日志、直至「Driver commanded a shutdown / RECEIVED SIGNAL TERM」完整闭环 | `shots/qa065-run4-logpage-stderr-completed.png`；步骤 `stderr-click` |

### ② 运行中作业经应用 UI 点击日志，同样可达 —— **通过**

| 项 | 标准 | 测法 | 结果 | 证据 |
| --- | --- | --- | --- | --- |
| 2.1 运行窗口 + appId 回填 | 提交长作业（SparkPi 100000）→ running；运行期拉驱动日志触发 appId 回填 | Livy API 轮询 + 注册表行查询 | ✅ batch 74 → running，回填 `app-20261130093741-0004` | `results-run4-running.json` 步骤 `log-pull-while-running`/`registry-row` |
| 2.2 运行中行入口 | 运行徽标行出现「Spark UI」按钮 | 真实 UI：按 Driver Log 抽屉 `#74` 匹配运行行 | ✅ 按钮可见 | `shots/qa065-run4-jobs-row-running.png`；步骤 `row-probe`/`spark-ui-button` |
| 2.3 运行中应用页 | 点击按钮新标签落在 HS 运行中应用页 | 新标签 URL + 页面含 appId 断言 | ✅ `.../history/app-20261130093741-0004/jobs/`（HS 已拾取运行中应用） | `shots/qa065-run4-hs-jobs-running.png`；步骤 `popup-opened`/`popup-shows-my-app` |
| 2.4 Executors + 链接形态 | 链接全部 `/spark-worker/logPage/?...`，无 `spark:8082` | 同 1.4 | ✅ 2/2 改写；`spark:8082` ×0 | `shots/qa065-run4-hs-executors-running.png`；步骤 `executors-log-links`/`links-rewritten-verdict` |
| 2.5 点击 stdout | 落在 Zeta 域挂载且渲染日志页 | 真实点击 → landedUrl + bodyText | ✅ 落在 `.../spark-worker/logPage/?...logType=stdout`，渲染空日志页（同 1.5 口径） | `shots/qa065-run4-logpage-stdout-running.png`；步骤 `stdout-click` |
| 2.6 点击 stderr 见实时正文 | 落在挂载内且正文为运行中实时日志 | 同上 | ✅ 落在挂载内；「Showing 102400 Bytes: 14579153 - 14681553 of 14681553」，正文为 09:40:36-37 实时任务日志（「Finished task 54373.0 ... Running task 54374.0 ... Got assigned」） | `shots/qa065-run4-logpage-stderr-running.png`；步骤 `stderr-click` |
| 2.7 清理 | 取证后终止自有作业，释放单飞槽位 | `DELETE /livy/batches/74` | ✅ 200 `{"status":"killed"}` | 步骤 `cleanup-kill` |

## 五、与第一轮（FAIL）的前后对比

第一轮记录见 `report-round1.md`（部署 `main@c5f23a7`，两项 FAIL，根因：JSON 分支不改写 `spark:8082`）。

| 维度 | 第一轮（`c5f23a7`，未修） | 本轮（`edc7984`，#271 已部署） |
| --- | --- | --- |
| Apollo `has_worker_ui` | `false`，worker session 404 | `true`，worker session 204 + Cookie |
| allexecutors `executorLogs`（反代响应） | `http://spark:8082/logPage/?...` 原值 | `/spark-worker/logPage/?...` 已改写 |
| Executors 页 DOM 链接 | `http://spark:8082/...` ×2 | `/spark-worker/...` ×2；`spark:8082` ×0 |
| 点击 stdout | 导航至 `http://spark:8082/...`，浏览器不可达，页面空白 | 落在 `https://zeta.pama.workers.dev/spark-worker/logPage/...`，渲染日志页 |
| 点击 stderr | 同上不可达，无正文 | 落在挂载内，正文 9341 字节（已完成）/ 102400 字节实时尾部（运行中） |
| 401 面 / 会话铸造 / HTML 外壳 | ✅ 已通过 | ✅ 无回退（第三节同项复测通过） |

## 六、残留事项与说明（如实记录，不判入验收项）

1. **D2（appId 回填竞态）**：维持第一轮结论，修复单已在案（归档分支不回填 appId）。本轮 batch 73/74 均在运行期拉日志后正常回填，未触发竞态不利分支；该单与本验收项解耦。
2. **stdout 正文为空（0 Bytes）**：SparkPi executor 只写 stderr，stdout 为空是 Spark 侧事实；日志页正确渲染空态（「Top of Log / End of Log」）。正文验收由 stderr 承担，并与侦察步骤 `worker-logpage-direct`（另一应用 stderr 9340 字节直证）互为印证。
3. **脚本时序说明**：`run4-*-completed/running` 中 `shs-ready` 轮询发生在 HS 会话铸造之前，12 次 401 为脚本产物（真实 UI 路径的会话由行内按钮流铸造，与第一轮口径一致）；popup 内网络事件挂在独立 Page 对象上未被捕获，故 `captured-json` 为空/仅含轮询——链接与正文断言全部来自 DOM 与点击实测，不受影响。
4. **中止尝试**：验收①首轮提交的 batch 72 因脚本在 appId 回填前过早抛错而中止（脚本缺陷，已改为持续轮询），批次本身正常 success；随后 batch 73 全链路通过。batch 72 不进签收表。
5. **日志正文中的内网地址**（如 `livy/172.18.0.4:45801`）为 Spark 自身打印的日志文本，非 UI 生成的链接，不属改写范围。

## 七、证据清单与存放

- `scripts/run4-recon.js` → `results-run4-recon.json` + `shots/qa065-run4-recon-final.png`：401 面、登记、双会话铸造、挂载根、allexecutors 改写、logPage 正文直达
- `scripts/run4-history-completed.js` → `results-run4-completed.json` + `shots/qa065-run4-{jobs-row-button,hs-jobs-completed,hs-executors,logpage-stdout-completed,logpage-stderr-completed}.png`：验收①全链路（batch 73）
- `scripts/run4-running-appui.js` → `results-run4-running.json` + `shots/qa065-run4-{jobs-row-running,hs-jobs-running,hs-executors-running,logpage-stdout-running,logpage-stderr-running}.png`：验收②全链路（batch 74）+ 终止清理
- 第一轮：`report-round1.md`、`results-recon.json`、`results-run2.json`、`results-run3.json`、`shots/qa065-run1/2/3-*.png`
- **存放决定**：本报告与全部证据仅随本会话分支（`tds/conv-01a22bbc-7f86-79f2-b7e0-2d81bfab3e06`）提交推送，**不合并进 `main`**——依今日 `main@923f890` 决定（「QA evidence should not live in the repo; conclusions live in the ticket; evidence artifacts were repo-local only」），qa042/qa060 证据已循例自 main 移除；第一轮证据分支亦未合并，口径一致。

**安全说明**：凭据仅走环境变量，未落盘；真实 Worker UI 上游地址、令牌未写入任何证据文件；证据中不含登录表单填后画面。
