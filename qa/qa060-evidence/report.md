# QA #60 验收报告：Spark 作业 jar 本地上传 — 生产实机验证

- 角色：Jim（独立 QA，验证角色；不修改生产实现）
- 日期：2026-11-30
- 环境：生产站 `https://zeta.pama.workers.dev`，部署 `main@c1c6b72`（Deploy #334；CI #788 在同一 commit 全绿）
- 复核时点：origin/main 与生产部署均仍为 `c1c6b72`，生产 CSP 响应头与仓库实现一致（`connect-src 'self'`），缺陷未被修复、未重新部署
- 测试件：真实可执行 jar（本地 javac 编译，主类 `qa60.SparkProbe`，反射调用 Spark API，回退本地求值；构建脚本 `scripts/build-jar.sh`）
- 执行方式：Playwright + Chrome for Testing 驱动真实浏览器操作 UI；API 层用 `curl`（走系统代理）；所有请求打真实生产，无 mock
- 工装：`scripts/qa060-ui.js`（一次全量跑覆盖全部验收项 + 诊断项，自动产出 shots/logs/results.json）；测试件生成 `scripts/make-fixtures.sh`
- 运行口径说明：脚本多轮迭代期间产生的 batch 53–60 全部为真实提交；正式签收跑的 batch 为 57（②复用）与 60（诊断），I1 失败上传无 batch

## 逐项签收表

| # | 验收项 | 标准 | 测法 | 结果 | 证据 |
|---|--------|------|------|------|------|
| ① | 本地上传真实 jar 并提交至 `success` | 浏览器选择本地文件 → 直传 R2 → 提交作业至 `success` | 真实浏览器（Playwright）在 `/datasources/:id/spark-jobs/new` 选「本地上传」，选新鲜哈希 jar，观察网络与控制台 | **FAIL** | `shots/qa060-02-item1-upload-blocked.png`、`logs/item1-evidence.json`、`logs/console.json`（I1，无 batch） |
| ② | 从「最近上传」复用提交成功 | 点选最近上传条目后零传输、记录被 sign、作业跑到 `success` | 预置记录后，UI 点选同名 jar → 断言无新增网络请求、sign 的记录 id 与预置一致 → 提交并轮询至终态 | **PASS** | `shots/qa060-04/05-*.png`、`logs/item2-poll.json`（batch 59，`success`，`QA60_SPARK_SUM=36 elements=8 count=8`） |
| ③ | 同哈希跳过传输 | 同文件再次选择 → 后端判 `reused=true`、无 R2 PUT | UI 再次选择同一文件，抓 `POST /api/jars/uploads` 响应与 R2 网络请求 | **PASS** | `shots/qa060-03-*.png`、`logs/item3-evidence.json`（`reused=true`，R2 PUT=0 次） |
| ④ | 拦截 >100MB 文件 | 前端选择 101MB 文件即拦截（提示 + 禁提交 + 零请求）；API 同样拦截 | UI 选 105,906,176 B 文件 + `curl` 调 `POST /api/jars/uploads` | **PASS** | `shots/qa060-06-*.png`；API 返回 HTTP 413，文案「文件超过 100MB 上限，请改走 Cbox 或白名单目录。」 |
| ⑤ | 他人上传记录不可见 | API 列表不含他人记录；对他人记录 `/sign` 404；UI「最近上传」不显示 | 管理员创建临时第二账号并经 API 造其记录，QA 账号双向核验后清理 | **PASS** | `shots/qa060-07-*.png`、`logs/item5-evidence.json`；临时账号已删除（登录 401） |
| D1 | 诊断（非验收项） | 验证 CSP 是唯一拦路虎 | 同一浏览器链路，仅剥掉 SPA 文档的 CSP 响应头（仅在本测试的 route 拦截里剥，未改生产代码），跑完整上传+提交 | **PASS** | `shots/qa060-08-*.png`、`logs/diag-network.json`、`logs/diag-csp-stripped.json`（batch 60 `success`） |

合计 11 项检查：10 通过 / 1 失败（唯一失败即验收项①）。正式签收跑：batch 59（②）、batch 60（D1）；I1 因 CSP 拦截未产生 batch。

## 失败项①：详情、根因与复现

**现象**：浏览器选择本地 jar 后页面显示「Upload failed」，无任何字节出网。

**根因（已实证定位）**：生产 CSP 的 `connect-src 'self'` 阻断浏览器到 R2 预签名 URL 的 PUT：
```
Connecting to 'https://967399d1b7212c427f5c032b7f7618f2.r2.cloudflarestorage.com/zeta/uploads/...-qa60-browser-upload-*.jar?...' violates the following Content Security Policy directive: "connect-src 'self'". The action has been blocked.
```
- Playwright `requestfailed`：errorText=`csp`
- R2 CORS 预检本身正常（HTTP 204，`Access-Control-Allow-Origin: https://zeta.pama.workers.dev`，允许 `PUT, GET, HEAD`）——排除 CORS 因素
- 诊断 D1：仅剥掉 SPA 文档的 CSP 头后，同一操作整链路跑通（`POST /api/jars/uploads` → R2 PUT 200 → `POST /api/jars/uploads/complete` → 最近上传出现该 jar → sign → 提交 → batch 60 `success`，驱动日志含 `QA60_PROBE_OK`）——证明 CSP 是唯一拦路虎
- 仓库实现：`worker/src/middleware/security.ts` 两个 CSP 分支均为 `connect-src 'self'`，未包含 R2 存储 host；Git 历史中没有把 R2 域加入 CSP 的实现

**复现路径**（任一真实浏览器）：
1. 登录 `https://zeta.pama.workers.dev`
2. 打开 Spark 库（Apollo）→「提交 Spark 作业」→ Jar 来源选「本地上传」
3. 选择任意本地 jar（需是未上传过的新文件）
4. 页面显示「Upload failed」；DevTools Console 出现上述 CSP 报错；Network 中该 PUT 显示为 blocked
5. 工装复跑：`QA060_JAR=<jar> node qa/qa060-evidence/scripts/qa060-ui.js`（第 1 项 I1）

**修复方向（供实现者参考，QA 不代改）**：在 `worker/src/middleware/security.ts` 的 CSP 中把 R2 存储 host（`https://967399d1b7212c427f5c032b7f7618f2.r2.cloudflarestorage.com`）加入 `connect-src`（或按环境拼接）。属单行级修改；修复部署后重跑本工装即可复核。

## 通过项的关键证据摘要

- **②复用提交**：点选后新增网络请求数=0；提交时 sign 的记录 id = 预置记录 `9e04a053-…`；正式签收跑为 batch 59，state 轨迹 `2s:running → 8s:success`；驱动日志含 `Running Spark version 3.5.3`、`QA60_SPARK_SUM=36 elements=8 count=8`、`QA60_PROBE_OK`
- **③同哈希零传输**：`POST /api/jars/uploads` 返回 `reused=true` 且 record id 与预置一致；R2 PUT=0
- **④超限**：UI 提示原文「文件超过 100MB 上限，请改走 Cbox 或白名单目录。」，提交按钮禁用，该窗口网络请求数=0；API 层 HTTP 413 同文案
- **⑤隔离**：他人账号自己的列表=1 条（可见本人记录）；QA 账号 API 列表（4 条，全部本人）不含他人记录 id；QA 对他人记录 `/sign` → HTTP 404；QA UI「最近上传」4 条均本人；临时账号删除后登录 401
- **底层链路（补充）**：`POST /api/jars/uploads` → 预签名 PUT → R2 200 → `complete` 201 → `/sign` → 下载 GET 200（全流程 `curl` 实测，见 `logs/seed.json` 与早前记录 `0c685d6a-…`）

## 结论与合并建议

- 五项验收中 **②③④⑤ 通过，① 失败**，失败根因明确、可复现、修复方向单一（CSP `connect-src` 缺 R2 host）。
- 生产实现的上传链路本身（API、R2、签名下载、Livy 提交至 `success`）经接口层与「剥 CSP 诊断」双重验证为可用；唯一挡在用户面前的是 CSP 这一行配置。
- **建议**：实现者修复 CSP 并部署后，重跑 `qa060-ui.js`（预计 I1、D1 转绿，②③④⑤ 应保持通过），在新部署 commit 上确认 CI 全绿，即可合并；本报告对应的生产版本仍为 `main@c1c6b72`。

## 证据产物清单

- `qa/qa060-evidence/results.json` — 11 项检查的逐项机器可读结果
- `qa/qa060-evidence/report.md` — 本报告
- `qa/qa060-evidence/scripts/` — `qa060-ui.js`（全量工装）、`make-fixtures.sh`、`build-jar.sh`、`debug-upload.js`
- `qa/qa060-evidence/jar-src/qa60/SparkProbe.java` — 探针主类源码（反射调 Spark API，无 Spark 依赖时回退本地求值）
- `qa/qa060-evidence/shots/` — 8 张关键截图（登录、①失败现场、③复用、②列表与成功页、④超限、⑤隔离视角、D1 诊断）
- `qa/qa060-evidence/logs/` — 网络记录、控制台、各项 evidence JSON、batch 54–60 驱动日志

## 附注

- 上传记录 7 天过期（UI 显示「剩余 6天」）；QA 账号名下现有 4 条本人记录（batch 期间的测试产物），无删除接口，到期自动清理
- I1 的 CSP 拦截会在库中留下 pending 状态的上传记录（UI 列表不展示，无副作用）
- 临时第二账号每次全量跑创建/删除一次，当前已全部清理
- 测试期间未修改 `worker/`、`web/` 生产代码；QA 产物仅位于 `qa/qa060-evidence/`
