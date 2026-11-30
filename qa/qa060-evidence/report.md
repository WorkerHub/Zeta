# QA #60 · jar 本地上传 —— 生产实机验收签收报告（复核轮）

**结论：最终签收通过（11/11 项 PASS，五项验收全部通过）。**

上一轮因生产 CSP 的 `connect-src 'self'` 拦截浏览器直传 R2，验收项①判为 FAIL。本轮在实现者修复并部署后重跑，①已转绿，且②③④⑤回归全部保持通过。

| 项 | 内容 |
|---|---|
| 生产环境 | `https://zeta.pama.workers.dev` |
| 生产 commit | `3c0e34a`（origin/main，2026-11-30 07:45Z 合并） |
| CI | run `46376129580` · headSha `3c0e34a` · **success** |
| Deploy | run `46376223844` · headSha `3c0e34a` · **success** |
| 验收方式 | 真实浏览器（Playwright + Chrome for Testing）+ 真实 API + 真实 R2 + 真实 Livy/Spark 3.5.3 |
| 测试账号 | `qa@local`（admin），密码取自 `ZETA_QA_PASSWORD`，全程未写入任何证据 |
| Spark 库 | Apollo `ddda2673-29d0-4292-af9f-ea51c0e653c1` |
| 复验时间 | 2026-11-30 07:52Z – 08:05Z（UTC） |
| 证据目录 | `qa/qa060-evidence/`（`results.json`、`logs/`、`shots/`、`scripts/`） |

---

## 一、逐项签收表

### ① 本地上传真实 jar 并提交至 `success` —— **PASS**（上一轮 FAIL，本轮转绿）

| 项 | 内容 |
|---|---|
| **标准** | 在「提交作业」页选「本地上传」，浏览器把本地 jar 直传 R2，再提交作业并最终进入 `success` |
| **测法** | 真实浏览器选择本地文件 `qa60-browser-upload-1796025752444.jar`（每轮追加时间戳条目保证哈希新鲜）→ 监听 R2 PUT → 填入口类 `qa60.SparkProbe` 提交 → 轮询 batch 至终态 → 拉驱动日志 → 再用 `sign` 接口回读 R2 对象与本地文件比对 SHA-256 |
| **结果** | **PASS**。上传就绪（页面出现文件名、无 “Upload failed”）；**R2 PUT = 1 次**；**csp 类失败请求 = 0**；batch_id **67**，状态 `success`（轨迹 `2s:running → 7s:success`）；驱动日志含 `Running Spark version 3.5.3` 与 `QA60_SPARK_SUM=36 elements=8 count=8`、`QA60_PROBE_OK`；R2 对象回读 2710 bytes，SHA-256 `bfc503ee27265b93…` 与本地文件**逐字节一致** |
| **证据** | `shots/qa060-02-item1-upload-ready.png`（上传就绪态）、`shots/qa060-03-item1-batch-list.png`（作业列表最新行 `success`）、`logs/item1-evidence.json`、`logs/item1-r2-object-check.json`、`logs/batch-67-log.json` |

### ② 从「最近上传」复用并提交成功 —— **PASS**

| 项 | 内容 |
|---|---|
| **标准** | 复用已上传的 jar，无需重新传输文件，提交后跑到 `success` |
| **测法** | 打开提交页 → 点选「最近上传」列表中的 `qa60-spark-probe-v2.jar` → 统计该窗口网络请求数 → 提交 → 记录 `sign` 命中的记录 id 并与预置记录比对 → 轮询 batch 至终态 |
| **结果** | **PASS**。点选后**新增网络请求数 = 0**（未重新传输字节）；提交时 `sign` 命中的记录 id `9e04a053-9448-45ad-ab8c-d68295e81092` = 预置记录（同一 id）；batch_id **68**，`success`；日志含 `Running Spark version 3.5.3`、`QA60_SPARK_SUM=36 elements=8 count=8`、`QA60_PROBE_OK` |
| **证据** | `shots/qa060-04-item2-recent-list.png`、`shots/qa060-05-item2-reuse-selected.png`、`shots/qa060-06-item2-batch-list.png`、`logs/item2-submit.json`、`logs/item2-poll.json`、`logs/batch-68-log.json` |

### ③ 同哈希跳过传输 —— **PASS**

| 项 | 内容 |
|---|---|
| **标准** | 再次选择哈希相同的 jar，后端判 `reused`，不产生字节传输 |
| **测法** | 在同一浏览器窗口重新选择同一文件 → 观察 `POST /api/jars/uploads` 响应体 → 统计该窗口 R2 PUT 次数 |
| **结果** | **PASS**。`POST /api/jars/uploads` → `reused: true`，返回 `record.id = 9e04a053-9448-45ad-ab8c-d68295e81092`（与既有记录同一 id）；**R2 PUT 次数 = 0**；该窗口 create 请求数 = 1 |
| **证据** | `shots/qa060-07-item3-same-hash.png`、`logs/item3-evidence.json` |

### ④ 拦截 >100MB 文件 —— **PASS**（页面层 + 接口层双测）

| 项 | 内容 |
|---|---|
| **标准** | 超过 100MB 上限的文件在页面层被拦下并提示，接口层返回 413，文案一致 |
| **测法** | 页面层：选择 105,906,176 字节（101 MiB）的文件 → 读提示原文、统计该窗口网络请求数、检查提交按钮可用性；接口层：`POST /api/jars/uploads`（size=105906176）看状态码与错误文案 |
| **结果** | **PASS**。页面层：提示原文「文件超过 100MB 上限，请改走 Cbox 或白名单目录。」，**该窗口网络请求数 = 0**（create 请求数 = 0，未发出任何上传请求），提交按钮 `disabled`；接口层：HTTP **413**，文案完全一致 |
| **证据** | `shots/qa060-08-item4-over-limit.png`、`results.json`（`I4-a` / `I4-b` 条目） |

### ⑤ 他人上传记录不可见 —— **PASS**

| 项 | 内容 |
|---|---|
| **标准** | 其他用户的上传记录对本用户不可见：列表不出现、签名接口 404、UI 不显示 |
| **测法** | 管理员建临时账号 → 用其账号上传一条自己的记录（`qa60-other-user.jar`，记录 id `759d2ba2-8624-45d5-abb0-237bf8b475e9`）→ 以 QA 账号查 `GET /api/jars/uploads` → 以 QA 账号对该记录 `POST /api/jars/uploads/:id/sign` → 以 QA 账号打开提交页读「最近上传」DOM → 核对临时账号自己的列表 → 清理临时账号并复验登录失效 |
| **结果** | **PASS**。他人自己的列表 = 1 条（含本人记录）；QA 列表（10 条）**不含**他人记录 `759d2ba2…`；QA 对该记录 `sign` → HTTP **404** `{"error":"Not found"}`；QA 页面「最近上传」**不显示** `qa60-other-user.jar`；清理：`DELETE /api/admin/users` → HTTP 200 `{"message":"User deleted"}`，删除后该账号登录 → HTTP **401** |
| **证据** | `shots/qa060-09-item5-qa-view.png`、`logs/item5-evidence.json`（含 signOther 404 原文）、`results.json`（`I5-0` / `I5` / `I5-cleanup` 条目） |

### 辅助项（非验收项，仅作对照）

| id | 项 | 结果 | 证据 |
|---|---|---|---|
| L0 | QA 账户登录生产站 | PASS（跳转到 `/query`） | `shots/qa060-01-login.png` |
| S0 | 前置：接口层登记同一 jar | PASS（命中既有登记记录 id `9e04a053…`，`complete` 成功） | `logs/seed.json` |
| D1 | 对照：剥掉 SPA 的 CSP 头后同一操作 | PASS（create→PUT→complete→sign→提交全链路发出，batch 69 `success`） | `shots/qa060-10-diag-csp-stripped.png`、`logs/diag-network.json`、`logs/batch-69-log.json` |

---

## 二、上一轮 FAIL 项的回归说明（①）

**根因（上一轮已定位）**：生产 CSP 为 `connect-src 'self'`，未放行 R2 账号 host，浏览器在出网前拦截了到 `967399d1b7212c427f5c032b7f7618f2.r2.cloudflarestorage.com` 的 PUT，控制台报 `errorText=csp`、页面显示 `Upload failed`。R2 侧 CORS 预检本身正常（HTTP 204，`Access-Control-Allow-Origin: https://zeta.pama.workers.dev`）。

**修复核对（`3c0e34a`）**：`worker/src/middleware/security.ts` 的两个 CSP 分支改用 `r2Host(env)` 精确放行 R2 host（未用通配符），R2 未配置时 fail-closed 保持 `'self'`。

**生产响应头实测值（2026-11-30T08:01:35Z，`curl -sI https://zeta.pama.workers.dev/`）**：

```
content-security-policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com;
font-src 'self' https://fonts.gstatic.com; img-src 'self' data:;
connect-src 'self' https://967399d1b7212c427f5c032b7f7618f2.r2.cloudflarestorage.com;
frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'
```

与上一轮实测的差异仅为 `connect-src` 增加 `https://967399d1b7212c427f5c032b7f7618f2.r2.cloudflarestorage.com`。

**回归实测结果**：本轮浏览器控制台**无任何 CSP 违规消息**（`logs/console.json` 中不存在 `Content Security Policy` 条目），R2 PUT 1 次成功，作业跑到 `success`——①由 FAIL 转 PASS。

---

## 三、证据卫生

- 所有预签名参数（`X-Amz-Signature`、`X-Amz-Credential`）在落盘前统一替换为 `<redacted>`（工装 `redactDeep()`），实测残留 **0** 处。
- access token（完整 JWT）在落盘前统一替换为 `<redacted-access-token>`，实测残留 **0** 处；`"token"` 字段值均为占位符。
- 密码命中 **0** 处。
- 作业列表页会把带签名的 Jar URL 渲染到页面上，**截图前由 QA 侧在页面 DOM 内脱敏**（只改测试页 DOM，未改生产代码/响应），原始页面内容仍以脱敏后的证据留存。
- `logs/` 下 14 个 JSON + `results.json` 全部可解析校验通过。

## 四、遗留观察项（不影响本次签收）

1. **作业列表页直接展示完整预签名 GET URL**（含签名，`X-Amz-Expires=3600`）。该列表对所有登录用户可见，其中也包含其他用户提交的作业行。此为 jar 分发的既有展示方式，不属本单五项验收范围，但预签名直链暴露面建议实现者评估。
2. **jar 上传记录 7 天过期且无删除接口**，QA 账号名下现累积 10 条测试记录（含前几轮遗留），到期自动清理。
3. **`reused` 语义**：同 `(filename, size, sha256)` 再选会命中复用、返回既有记录且不产生 `upload_url`；因此「首次上传」用例每轮必须换哈希（工装内 `freshJarFrom()` 已内置）。

## 五、复跑方法

```bash
export https_proxy=http://127.0.0.1:7890 http_proxy=http://127.0.0.1:7890   # 本机访问生产需走系统代理
bash qa/qa060-evidence/scripts/make-fixtures.sh                              # 生成测试件（jar / 101MB 超限件 / 他人账号件）
QA060_JAR=<jar> QA060_BIG=<101MB-file> QA060_OTHER_JAR=<other.jar> \
  node qa/qa060-evidence/scripts/qa060-ui.js
```

脚本自检点：`node --check qa/qa060-evidence/scripts/qa060-ui.js`；产物 `qa/qa060-evidence/results.json`（11 项 `pass`）、`logs/`、`shots/`。

---

## 六、签收意见

五项验收（①本地上传直传并提交成功、②最近上传复用、③同哈希跳过传输、④>100MB 拦截、⑤他人记录不可见）**全部通过**，无失败项、无放水项；CI 与 Deploy 在同一 commit `3c0e34a` 上均为 success。**QA 签收通过。**
