# Zeta QA #42：编辑器字体修复复测报告（JetBrains Mono + 无 CSP 回归）

状态：**复测完成，3/3 验收项通过（9/9 项含支撑项全部 PASS）。**

## 验证对象与口径（工单 #42）

#39 首轮生产验证判定打回（代码编辑器 `.cm-line` 渲染 = Courier，根因 @codemirror/view 基础主题 `.cm-scroller { font-family: monospace }` 覆盖）；#41（PR #245）以 `.cm-editor .cm-scroller { font-family: var(--font-mono) }` 高特异性覆盖修复。本单为修复后的复测，范围仅三点，不做全量回归：

- ① 代码编辑器（CodeMirror `.cm-line`）CDP 渲染字体 = JetBrains Mono（isCustomFont:true）；
- ② 无 CSP 回归：控制台 connect-src / font-src 报错为 0；
- ③ 字体仍同源 /assets/* 加载、无 data:、无 Google 域名请求。

预期内不计数项（沿用 #39 口径）：Cloudflare challenge 的 script-src 拦截（本次未出现）；未登录态 `/api/auth/refresh` 401 探测（登录页预期行为，非 CSP 报错）。

## 验证环境与方法

- 生产站：`https://zeta.pama.workers.dev`（同 #18/#22/#39 口径）。
- 被测部署：`main@12c4649`（PR #245 合并后的 Deploy 产物）——部署面结构核验确认生产 CSS 含 #41 修复规则（见下节）。
- 登录方式：QA 账户用户名/密码（ZETA_QA_USERNAME / ZETA_QA_PASSWORD 项目级 secret 注入构建 shell），Playwright 走生产 `/login` 表单流（`POST /api/auth/login` 200 → SPA `navigate('/query')`）。非一次性令牌，可重跑；凭据全程脱敏、不落盘（登录页截图取在填入凭据之前）。
- 工装：Playwright 1.65.1（`~/.qa-harness-zeta018`）+ Chrome for Testing（chromium-1255）；走系统代理访问生产；fresh context（无历史 SW/缓存）。
- 字体测量时序（#39 v1 教训：swap 回退窗口伪象）：测量前显式 `await document.fonts.ready` + 双 rAF，并轮询 JetBrains Mono face 至无悬挂 `loading` 的终态，然后才执行 CDP 测量。
- rendered font：CDP `CSS.getPlatformFontsForNode`（即 DevTools Computed → Rendered Fonts 的数据源）；每次测量前重新 `DOM.getDocument`（防陈旧节点）；测量首行 + 前 5 条 `.cm-line`。
- 控制台捕获：页面 console 之外，另以 browser 级 CDP `Target.setAutoAttach(flatten)` 挂 `service_worker` 目标并启用 `Runtime.enable`/`Log.enable`（SW 上下文 CSP 拦截也能捕获）；网络捕获 context 级（含 SW 发起请求），字体以 `resourceType=font` + `.woff2?` 双口径收集并补 `requestfinished` body 完成证据。
- 证据文件：`results.json`（断言与原始捕获）、`scripts/qa042-phase2.js`、`shots/qa042-*.png`。

## 部署面结构核验（curl，先于浏览器）

| 检查 | 结果 | 摘录 |
| --- | --- | --- |
| 生产 CSS 含 #41 修复规则 | 通过 | `assets/index-B0-f7EWd.css` 命中 `.cm-editor .cm-scroller{font-family:var(--font-mono)}`（vendor CSS 不含 CodeMirror 规则，符合打包分区） |
| `--font-mono` token 值 | 通过 | `--font-mono:"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace;` |
| CSS 无 data: 内联字体 | 通过 | 两份 CSS `data:font\|url(data:` 命中 = 0 |
| CSP 响应头 | 与 #39 记录一致 | `… style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; … connect-src 'self'; …`（Google 域白名单死配置仍在——#38 评审已留档后续收口另开单，非本单范围） |
| 字体资产直取 | 通过（沿用 #39 记录，hash 未变） | `/assets/jetbrains-mono-latin-400-normal-V6pRDFza.woff2` 200 `font/woff2` |

## 复测对照（#39 v1 → 本单）

| 面 | #39 v1（打回轮） | 本单（#41 修复后） |
| --- | --- | --- |
| `.cm-line` rendered fonts | `[{"familyName":"Courier","postScriptName":"Courier","isCustomFont":false,"glyphCount":47}]` → FAIL | `[{"familyName":"JetBrains Mono","postScriptName":"JetBrainsMono-Regular","isCustomFont":true,"glyphCount":8}]` → PASS |
| `.cm-scroller` computed fontFamily | （未单独留证；基础主题 `monospace` 生效） | `"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace`（#41 规则生效的直接证据） |
| `.cm-editor` computed fontFamily | `"JetBrains Mono", monospace`（继承自外层内联，未落到 scroller） | `"JetBrains Mono", monospace`（不变） |
| `.cm-line` computed fontFamily | （未留证） | `"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace` |

修复机理与证据吻合：`.cm-editor .cm-scroller`（特异性 0,2,0）压过 @codemirror/view 运行时注入的 `.cm-scroller { font-family: monospace }`（0,1,0），`.cm-content`/`.cm-line` 无自身 font-family、继承 scroller——computed 值与 rendered fonts 均已落到 JetBrains Mono。

## 逐项结论（本单三条验收项）

复现：`node qa/qa042-evidence/scripts/qa042-phase2.js`（需 ZETA_QA_USERNAME/ZETA_QA_PASSWORD secret；fresh context → `/login` 表单登录 → `/query` → `document.fonts.ready` + face 终态 → CDP rendered fonts + 网络/控制台/SW 捕获）。

| # | 断言 | 结论 | 期望 / 实际（关键输出摘录） |
| --- | --- | --- | --- |
| ① | 代码面 CodeMirror `.cm-line` 渲染字体 = JetBrains Mono（CDP rendered fonts，isCustomFont:true） | **通过** | 期望 JBM isCustomFont:true / 实际 `.cm-line`（'SELECT 1'，1 行全部行均测）：`[{"familyName":"JetBrains Mono","postScriptName":"JetBrainsMono-Regular","isCustomFont":true,"glyphCount":8}]`；重试 1 次即命中（首测即 JBM，无 fallback 迹象）；`.cm-scroller` computed = `"JetBrains Mono", ui-monospace, …`。截图 `shots/qa042-query-final.png` 字形印证（无衬线等宽，非 Courier 衬线） |
| ② | 控制台（页面+SW 双上下文）无 CSP 回归：connect-src / font-src 报错 = 0 | **通过** | 期望 0 / 实际 connect-src 类 = 0、font-src 类 = 0；本次会话全部 console 条目仅 1 条：`Failed to load resource: 401`（登录前 `/api/auth/refresh` 未登录探测，预期内，非 CSP）；buckets = `{"expected-401-403-probe":1}` |
| ③ | 字体仍同源 /assets/* 加载、无 data:、无 Google 域名请求 | **通过** | 字体请求 4 条全部同源 `/assets/*` 200 `font/woff2` 且 body 完成：`inter-latin-400/500/600` + `jetbrains-mono-latin-400-normal-V6pRDFza.woff2`；`fonts.googleapis.com/gstatic` 命中 = 0；data: 请求 = 0；`requestfailed` = []；部署面 CSS `data:` 内联字体 = 0 |

## 支撑证据（非验收项，如实留证）

- 登录前置：`POST /api/auth/login` 200，落地 `/query`，编辑器可见；首轮空编辑器补字 'SELECT 1'（触发自动保存，不运行查询），第 2/3 轮 notebook 已有内容未补字。共执行 3 轮（第 1 轮发现自设支撑检查逻辑过严，修正后重跑两轮，三轮验收项结果一致）。
- JetBrains Mono face 终态：12 个 @fontsource face（400/500 × 子集），latin-400 = `loaded`，其余子集 `unloaded`（未被渲染文本命中，浏览器不发起加载，属正常终态）；无悬挂 `loading`；`document.fonts.ready` 已 resolve。
- SW：注册成功同源 `/sw.js`（第 3 轮捕获时点为 `activating`，仍在激活流程中；控制台捕获已覆盖 SW 目标）。
- 正文（范围外观察）：可见 sans 元素（SPAN "Zeta"）rendered = `Inter Medium / Inter-Medium / isCustomFont:true`（Inter 自托管渲染正常，未定级）。
- 等宽第二面（范围外观察）：Query 页可见区域无 `[class*=font-mono]` 元素（#39 曾有运行标签一处，本次布局下无），不构成测量面。
- API 流量：`/api/auth/refresh`(401 未登录探测) → `/api/auth/register-status`(200) → `/api/auth/login`(200) → `/api/profile/theme-color`、`/api/databases`、`/api/notebooks`(GET/POST)、runs 查询，全部正常。

## 范围外观察（如实记录，不定级、不计入结论）

- CSP 头仍含 `https://fonts.gstatic.com`（font-src）与 `https://fonts.googleapis.com`（style-src）死配置——#38 评审已留档"后续收口另开单"，与 #39 报告一致，非本单范围、无报错。
- Query 页数据源下拉显示 "Select data …"（未选择数据源）——不影响字体验证，未做进一步操作（范围约束：不跑查询）。

## 结论

**3/3 验收项通过。** #39 首轮打回项（编辑器 `.cm-line` 渲染 Courier）在 #41 修复部署后已消除：代码编辑器真实渲染字体为 JetBrains Mono（isCustomFont:true），无 CSP 回归，字体仍全量同源加载。
