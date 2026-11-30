# Zeta QA #73 — Master UI 反代 + 登记表单瘦身 生产实机验证报告

- **验证人**：Jim（独立验证，Charter 情形一；不代替实现者修代码）
- **验证日期**：2026-11-30
- **验证版本**：`main@34342e9`（Deploy `#46410040346`，2026-11-30T11:30:59Z 成功，CI `#46410446208` 绿）
  - 该版本包含 #77 修复：PR `#279`（merge `34342e9`，实现提交 `be0b251`）
- **早期证据说明**：验收项 3/4a/4b 曾在 `main@c40373b`（Deploy `#46401707719`）上全量通过；因 #77 修复合入改变部署版本，最终签收前在 `main@34342e9` 上**全量重跑**，本报告以新版本结果为准。
- **生产入口**：不写入本仓库；脚本从 `BASE`/`ZETA_QA_USERNAME`/`ZETA_QA_PASSWORD` 环境变量读取，凭证未落盘、未打印。
- **测试数据源**：Apollo（`ddda2673-29d0-4292-af9f-ea51c0e653c1`，全部 UI flag 为 true）

## 结论

**验收项全部 PASS（66/66 步），无新增缺陷。** 已知缺陷 #77 关闭（用户生产实测确认 + 本验证实机复验一致）。收尾清理闭环完成。证据仅保存在本会话分支，未合并到 `main`。

## 逐项签收表

| # | 验收项 | 结果 | 步骤数 | 关键证据 |
|---|--------|------|--------|----------|
| 1 | 未登录 401 面：4 个挂载（/spark-ui /spark-history /spark-worker /spark-master）+ 3 个 session API 均 401 | PASS | 7 | `results-recon.json` |
| 2 | 登录成功且角色为 admin（qa@local） | PASS | 3 | `results-recon.json` |
| 3 | Apollo 登记：has_spark_ui / has_livy / has_history_server / has_worker_ui / has_master_ui 全 true | PASS | 2 | `results-recon.json` |
| 4 | 已知缺陷 #77 关闭复验（见下节） | PASS | 5 | `results-recon.json`（OBS 项转绿）、`results-master-directions.json` |
| 5 | 瘦身后新表单编辑现有 Spark 数据源并保存（验收项 3） | PASS | 11 | `results-form-edit.json`、`shots/qa073-run2-*.png` |
| 6 | 查询提交（验收项 4a） | PASS | 8 | `results-query-ui.json`、`shots/qa073-run3-*.png` |
| 7 | 作业提交 + 作业列表 + Worker UI 相关跳转（验收项 4b） | PASS | 17 | `results-jobs-ui.json`、`shots/qa073-run4-*.png` |
| 8 | 各 UI 跳转：Query 目标菜单 Spark UI / 作业批次入口；HS REST executor 日志载体 | PASS | 8 | `results-ui-jumps.json`、`shots/qa073-run5-*.png` |
| 9 | Master 两方向跳转：Worker → Master（Back to Master）、Master → Worker | PASS | 7 | `results-master-directions.json`、`shots/qa073-run6-*.png` |

合计 66 步，全部 PASS。

### 各验收项要点

**5. 瘦身表单（11/11）**
- 字段集恰为 10 个：`db-display-name` / `db-description` / `db-provider` / `db-connection-url` / `db-app-token` / `db-spark-ui-url` / `db-spark-jobs-url` / `db-history-server-url` / `db-worker-url` / `db-master-url`；无旧胖字段。
- 7 个连接/链接字段编辑态全部留空，placeholder 均为 "Leave blank to keep the saved value"。
- 未改连接字段时保存按钮不禁用（可直接保存，无需重测连接）。
- 描述加 QA 标记 `[QA073-20261130114443]` 保存 → 落库 → 再次编辑回填正确 → 还原为原空值。

**6. 查询提交（8/8）**
- 探针 200 `{ok:true,kind:"spark"}`；目标切换 Apollo | Default config；连接成功（已连接态，Run enabled）。
- `SELECT 1 AS qa073_one` 结果网格 `qa073_one / 1`；查询历史落库。

**7. 作业提交 + Worker UI 跳转（17/17）**
- 页面提交最小 SparkPi（`spark-examples_2.12-3.5.3.jar` / `SparkPi` / args `8`），批次 **#77** 跑到 `success`，appId `app-20261130114605-0000` 回填。
- Driver Log 抽屉头 `#77` 确认为本轮批次；行内 Spark UI 按钮经 `/spark-history/history/<appId>/jobs/` 打开 History Server 应用页。
- Executors 页 2 条 executor 日志链接；`/spark-worker/logPage/?appId=…&executorId=0&logType=stdout` 经反代可达且有正文。
- `/spark-worker/` 根 HTML 无裸 `spark:8081`/`spark:8082`；Master 链接已改写为 `/spark-master/`。
- `/spark-ui/` 可达（`spark-sql-service - Spark Jobs`）。

**8. 各 UI 跳转（8/8）**
- Query 页目标菜单含 Spark UI 入口，点击后新标签打开 `/spark-ui/jobs/` 有内容。
- 目标菜单含作业批次入口，点击跳转 `.../spark-jobs` 列表渲染 50 行。
- HS REST `/spark-history/api/v1/applications/<appId>/allexecutors` 返回 `executorLogs` 字段，链接值已改写为 `/spark-worker/logPage/?…`（stdout/stderr 各一条），fetch 可达。

**9. Master 两方向（7/7，真实点击）**
- Worker UI 存在「Back to Master」链接，点击后落到 `/spark-master/`，标题 "Spark Master at spark://spark:7077"，总览正文（Alive Workers: 1 等）。
- Master 页存在指向 Worker 的链接（`/spark-worker/`），点击后回到 Worker UI（标题 "Spark Worker at spark:36443"）。

## 已知缺陷 #77 — 关闭记录

- **用户生产实测确认修复生效**：`/spark-master` 打开 Master 总览正常；Master 页点 Worker 链接能到 Worker 页。
- **本验证实机复验一致**：
  - 未登录 `GET /spark-master/` 401（预期行为）。
  - 已登录：`POST /api/spark-master/session` 204；`GET /spark-master/` 200；Worker→Master、Master→Worker 两方向真实点击均 PASS。
- **修复内容**（`be0b251`）：`spark-ui.ts` / `spark-history.ts` 的会话铸造同时签发 `spark_master_session`（`Path=/spark-master`），裸 `<a href>` 跳转不再缺会话而 401。本验证实测 `POST /api/spark-worker/session` 后 `/spark-master` Path 下即有 `spark_master_session`。
- **历史特征化证据**（修复前，供对照）：`results-master-defect-characterisation.json` —— 已登录下 `/spark-master/` 返回上游 409 `machine_cooldown` 且冷却时间戳陈旧固定。

## 观察（非缺陷，不阻塞签收）

1. **HS REST 需先铸会话**：`/spark-history/api/v1/...` 在未持有 `spark_history_session` 时返回 401 —— 与产品的挂载级会话模型一致（Cookie 按挂载 Path 限定），按产品流程先 `POST /api/spark-history/session` 即可，非遗漏。
2. **上游机器瞬态冷却**：探针/Livy 偶发 `machine_cooldown`（409/500，`retryAfterSeconds` 变动），属上游瞬态；脚本以 `waitForSparkMachine` 轮询等待规避，非产品缺陷。
3. **Driver Log 抽屉头异步加载**：截图瞬间显示 "Loading…"，随后正常显示 `#<batchId>`；仅取证时机问题。

## 清理闭环

- 自建作业 #76、#77：`DELETE /api/databases/:id/livy/batches/:batchId` 均 200；终态均为 `killed`；全库 active 作业数 **0**。
- 数据源描述已还原为原空值（`""`）。
- 未合并任何内容到 `main`；证据仅在本会话分支。

## 证据清单

- `scripts/`（8 个）：`qa073-lib.js`（共享库）、`qa073-1-recon.js`、`qa073-1b-master-recheck.js`、`qa073-2-form-edit.js`、`qa073-3-query-ui.js`、`qa073-4-jobs-ui.js`、`qa073-5-ui-jumps.js`、`qa073-6-master-directions.js`
- `results-*.json`（7 个）：recon / master-defect-characterisation / form-edit / query-ui / jobs-ui / ui-jumps / master-directions
- `shots/`（21 张）：run1–run6 关键截图
- 运行方式：`NODE_PATH=~/.qa-harness-zeta018/node_modules node qa/qa073-evidence/scripts/<script>.js`（Playwright 1.65.1 工装；`BASE`、`ZETA_QA_USERNAME`、`ZETA_QA_PASSWORD` 走环境变量）
