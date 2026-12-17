# DevFlow 研发工作台 · P1/P2 后续改进提示词汇总

> 生成时间：2026-12-17 11:05
> 适用仓库：`/Users/shiwj/Documents/workspace/个人项目/redmine-dashboard`
> 线上环境：http://172.16.3.177:7788/ · ssh 别名 `win177` · 目录 `C:\redmine-dashboard`
> 当前构建：`b1216.12`（HEAD `85c8e92`，`main` 已提交、未 push，工作区干净）
> 审计报告：`docs/audit-2026-12-16/report.html`（P1/P2 原始条目见第 6 节）

---

## 背景速览

**技术栈**：零依赖 Node HTTP 服务 + Alpine.js 3.14 单页，无构建步骤。
后端 `server.js` / `workbench-server.js` / `review-loop-server.js` / `review-loop-runner.js`；
前端 `index.html` + `board.css` / `board.js`（看板 / 近期动态）+ `workbench.css` / `workbench.js`（工作台 / 自动收敛）。
测试：`node --test tests/review-loop.test.js`（当前 22/22 通过）。
本地预览：`PORT=7799 HOST=127.0.0.1 node start.js`（需后台运行，不要用 `&`）。

**已完成**：P0 全部（去 AI 味主题 token、字号四档 12/13/14/16、`--mute #9aa1a9`、`.conclusion` 合并、页头/页脚/行标签精简、`?` 快捷键面板、「关于」popover、看板折叠列横排胶囊 b1216.12）。

**未完成**：P1-1 ~ P1-5 的大部分（仅 P1-5 做了 `?` 面板）、P2-1 ~ P2-4 的大部分（仅 P2-1 的「一个结论组件」、P2-2 的 `workbenchEntry`/`wbRowSeverity` 部分完成）。

**逐项状态**：

| 项 | 状态 | 说明 |
|---|---|---|
| P1-1 URL 化状态 | ❌ 未做 | 无 `history.replaceState` / `popstate`，刷新与分享不可用 |
| P1-2 移动端抽屉 | ❌ 未做 | 无全屏抽屉、返回按钮、滚动锁定；`<900px` 原样 |
| P1-3 首屏解耦 | ❌ 未做 | 仍 await overview；无 `lookup-batch`、无 stale-while-revalidate |
| P1-4 反馈与确认 | ❌ 未做 | 无确认弹窗、无 ETag、静态无哈希长缓存、state 接口未瘦身 |
| P1-5 可访问性 | 🟡 部分 | 已有 `?` 面板；缺 `aria-controls`、方向键、列表 listbox/aria-current |
| P2-1 三页签 IA | 🟡 部分 | `.conclusion` 已合并；自动收敛未并入工作台，Runner 控件未进设置抽屉 |
| P2-2 规则单一来源 | 🟡 部分 | `workbenchEntry`/`wbRowSeverity` 已抽并单测；`dueClass` 等仍分写两处 |
| P2-3 看板表格视图 | ❌ 未做 | 仍是版本×状态的 51 列横向滚动（29 列折叠） |
| P2-4 工程化 | ❌ 未做 | 无 esbuild / 组件拆分 / 死 CSS 清理 / 默认 127.0.0.1 与写鉴权 |

---

## 通用约定（每批都要遵守）

**部署流程（改完必须执行）**：
1. 本地验证（`node --check` + 单测 + Playwright/curl 实测）；
2. 把 `index.html`「关于」popover 里的构建号推进一位（当前 `b1216.12`）；
3. `ssh win177` 新建 `C:\redmine-dashboard\deploy-backup-<YYYYMMDD-HHMM>` 备份将被覆盖的文件；
4. `scp` 改动文件到 `win177:'C:/redmine-dashboard/'`；
5. 重启必须经计划任务：先 `Stop-Process -Id <当前 pid> -Force`，再 `Start-ScheduledTask -TaskName redmine-board`（直接 `Start-Process` 会被会话回收）；当前监听 pid 以 `Get-NetTCPConnection -LocalPort 7788 -State Listen` 为准；
6. 线上复验（`BASE=http://172.16.3.177:7788/` 跑脚本 / curl / 浏览器截图）；
7. 更新 `docs/audit-2026-12-16/report.html` 对应小节 + 追加 `.workbuddy/memory/<当天>.md`；
8. `git commit`，**不要 push**。

**设计约定（暗色 slate，Radix 风格）**：
- token：`--bg #111113`、`--surface #18191b`、`--surface-2 #212225`、`--surface-3 #2e3135`、`--line #363a3f`、`--line-soft #272a2d`、`--text #edeef0`、`--dim #b0b4ba`、`--mute #9aa1a9`、`--accent #dfb25a`（只给主按钮 / 关键链接 / focus）、`--accent-strong #eec87f`、`--accent-ink #1b1409`；
- 字号只用 **12 / 13 / 14 / 16**（显示型特例除外：stat-hero 20、modal 关闭符 22 等）；
- 不加左色条、渐变、毛玻璃、投影、hover 位移；圆角 4 / 6 / 8 / 12 / pill；
- 结论块只用 `.conclusion` 一套组件。

**常用脚本**（Playwright，路径见 `/tmp/devflow-audit/`）：
`p0-verify.js`（页头/页脚/快捷键/移动端巡检）、`theme-audit.js`（`BASE=… TAG=…` 输出 `census-<TAG>.json`）、`fs-probe.js`、`concl-probe.js`、`concl-mock3.js`、`col-A.js`、`report-check.js`、`p0c-shots.js`。
Chrome for Testing：`/Users/shiwj/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`。

---

## 批次 1 · P1-1 + P1-2（URL 状态 + 移动端抽屉）— 可直接执行

```text
项目：/Users/shiwj/Documents/workspace/个人项目/redmine-dashboard（零依赖 Node + Alpine.js 3.14 单页，无构建步骤）
线上：http://172.16.3.177:7788/（ssh 别名 win177，目录 C:\redmine-dashboard，当前 b1216.12）
前端：index.html / board.css / board.js（dashboard 主控、看板、近期动态）/ workbench.css / workbench.js（工作台、自动收敛）
测试：node --test tests/review-loop.test.js（现 22/22）
本地预览：PORT=7799 HOST=127.0.0.1 node start.js（后台运行，不要用 &）
审计报告：docs/audit-2026-12-16/report.html 第 6 节「P1 · 交互补全」有原始条目

任务：完成 P1-1（URL 化状态）与 P1-2（移动端抽屉）。
P1-1：tab、队列分段（队列 / AI 托管 / 草稿等）、筛选（项目、版本、tag、搜索 q）、选中的 MR/issue 写进 query string；刷新保持、链接可分享、浏览器前进后退可用（history.replaceState + popstate）；默认值不写进地址栏；非法值容错回默认。
P1-2：<900px 详情抽屉改全屏 fixed + 「← 返回」按钮 + 打开时锁 body 滚动 + 返回键/popstate 关闭（与 P1-1 的 selected 参数联动）；同时修「关联 / 测试 / 前置」区块空值时的 x-show 空值报错（曾出现「关联 !undefined」）。
验证：1600 与 390 两视口；直接打开带参 URL 能还原状态；后退能关抽屉；0 pageerror。

规则：改完先本地验证 → 升 index.html「关于」popover 里的构建号 → 177 建 C:\redmine-dashboard\deploy-backup-<YYYYMMDD-HHMM> 备份 → scp 改动文件 → 用计划任务重启（Stop-Process 旧 pid 后 Start-ScheduledTask -TaskName redmine-board，不要直接 Start-Process）→ 线上复验 → 报告对应小节补记录 + .workbuddy/memory/<今天>.md → git commit（不 push）。
设计约定：暗色 slate token（--bg #111113 / --surface #18191b / --surface-2 #212225 / --surface-3 #2e3135 / --line #363a3f / --text #edeef0 / --dim #b0b4ba / --mute #9aa1a9 / --accent #dfb25a 只给主按钮与关键链接）；字号只用 12/13/14/16；不加左色条、渐变、毛玻璃、投影与 hover 位移；结论块只用 .conclusion。
```

---

## 批次 2 · P1-3 + P1-4（首屏解耦 + 反馈与接口）— 可直接执行

```text
项目：/Users/shiwj/Documents/workspace/个人项目/redmine-dashboard（零依赖 Node + Alpine.js 3.14 单页，无构建步骤）
线上：http://172.16.3.177:7788/（ssh 别名 win177，目录 C:\redmine-dashboard）
后端：server.js、workbench-server.js、review-loop-server.js、review-loop-runner.js
测试：node --test tests/review-loop.test.js（现 22/22）
本地预览：PORT=7799 HOST=127.0.0.1 node start.js（后台运行）
审计报告：docs/audit-2026-12-16/report.html 第 6 节 P1 条目、附录实测数据（冷缓存 overview 9.0s；/api/review-loop/state 28–32KB 每 5s 全量轮询）

任务：完成 P1-3（首屏解耦）与 P1-4（反馈、接口与静态资源）。
P1-3：工作台首屏不 await /api/overview（独立请求、谁先到先渲染）；overview 冷启动加 stale-while-revalidate（先给旧数据并标记刷新中，后台再更新）；把逐个 lookup 的请求合成一个批量接口（如 POST /api/lookup-batch），不要破坏 review-loop 既有契约与单测。
P1-4：toast/通知按来源区分、并发不互相覆盖；「移除托管」「重置轮次」加二次确认；/api/review-loop/state 瘦身或加 ETag / If-None-Match 返回 304；静态 css/js 加版本串或哈希 + 长缓存（index.html 不缓存）。
验证：冷/热缓存首屏耗时对比、state 接口字节数与 304 命中、单测 22/22、线上复验。

规则：改完先本地验证 → 升 index.html「关于」popover 里的构建号 → 177 建 deploy-backup-<YYYYMMDD-HHMM> 备份 → scp → 用计划任务重启（Stop-Process 旧 pid 后 Start-ScheduledTask -TaskName redmine-board）→ 线上复验 → 报告 + .workbuddy/memory/<今天>.md → git commit（不 push）。
设计约定：沿用现有 slate token 与 12/13/14/16 字号；不加左色条、渐变、毛玻璃、投影。
```

---

## 批次 3 · P1-5 + P2-2（可访问性 + 规则单一来源）— 可直接执行

```text
项目：/Users/shiwj/Documents/workspace/个人项目/redmine-dashboard（零依赖 Node + Alpine.js 3.14 单页）
线上：http://172.16.3.177:7788/（ssh 别名 win177，目录 C:\redmine-dashboard）
前端：index.html / board.css / board.js / workbench.css / workbench.js；后端 server.js、workbench-server.js
测试：node --test tests/review-loop.test.js（现 22/22，已覆盖 workbenchEntry / wbRowSeverity）
审计报告：docs/audit-2026-12-16/report.html 第 6 节 P1-5、P2-2

任务：完成 P1-5 剩余项与 P2-2。
P1-5：.tab 补 aria-controls + 左右方向键切换（role=tablist、aria-selected、? 快捷键面板已有）；工作台队列与看板列表补 aria-current 或 listbox/option 语义；检查焦点顺序与可见焦点环。
P2-2：把逾期 / 挂起 / 下一步 / 紧急度判定收敛为一个纯函数模块，工作台（workbench.js 的 workbenchEntry、wbRowSeverity）与看板（board.js 的 dueClass 等）共用一份，消除「#140235 On Hold 逾期红」这类两边口径冲突；补充对应 node --test 单测。

规则：改完先本地验证 → 升构建号 → 177 建 deploy-backup-<YYYYMMDD-HHMM> 备份 → scp → 计划任务 redmine-board 重启（Stop-Process 旧 pid 后 Start-ScheduledTask）→ 线上复验 → 报告 + .workbuddy/memory/<今天>.md → git commit（不 push）。
```

---

## 批次 4 · P2-3（看板改表格视图）— 可直接执行

```text
项目：/Users/shiwj/Documents/workspace/个人项目/redmine-dashboard（零依赖 Node + Alpine.js 3.14 单页）
线上：http://172.16.3.177:7788/（ssh 别名 win177，目录 C:\redmine-dashboard）
前端：index.html（看板模板约 1313–1430 行）、board.css（.status-col* 约 300–400 行）、board.js（board.groups、isColumnCollapsed 约 721–755 行）
审计报告：docs/audit-2026-12-16/report.html「P2-3 看板改表格视图」，以及 2.x 节「52 列横向滚动」诊断

任务：完成 P2-3 —— 版本内按状态分组为单列表格/分组列表（可排序、可折叠组、组头显示计数与状态色点），替代现在「版本 × 状态」横向 51 列滚动（29 列折叠）。
要求：保留现有 MR chip、CI 按钮、卡片上的工作台入口与侧滑抽屉；桌面端默认表格视图，<900px 可退化为单列卡片；折叠偏好 rb_collapsed_columns 要么迁移要么明确废弃并清理 localStorage 键；不改后端接口语义。
验证：Playwright 在 1600 / 1440 / 390 无横向溢出、0 pageerror、列表交互正常；更新报告该节并补截图。

规则：先本地验证 → 升构建号 → 177 备份 deploy-backup-<YYYYMMDD-HHMM> → scp → 计划任务 redmine-board 重启 → 线上复验 → 报告 + .workbuddy/memory/<今天>.md → git commit（不 push）。
设计约定：slate token、字号 12/13/14/16、无左色条/渐变/毛玻璃/投影。
```

---

## 批次 5 · P2-1（三页签信息架构）— 先出方案，确认后实施

```text
项目：/Users/shiwj/Documents/workspace/个人项目/redmine-dashboard（零依赖 Node + Alpine.js 3.14 单页）
线上：http://172.16.3.177:7788/（ssh 别名 win177，目录 C:\redmine-dashboard）
相关代码：board.js（tab 状态、scheduleReviewLoopRefresh、快捷键 globalKeys）、workbench.js（自动收敛页数据与轮询）、index.html 四个页签
审计报告：docs/audit-2026-12-16/report.html 第 6 节「P2-1 三页签 IA」

任务：为 P2-1 出改造方案（先不动代码）：把「自动收敛」并入工作台（队列顶部段控加「AI 托管」或侧栏分区），把 Runner 控制 / Token / 模型选择移入「设置」抽屉，保留看板与近期动态；结论块继续只用 .conclusion。
方案需列出：涉及的状态与文件、与已计划的 P1-1 URL 参数的关系、轮询与快捷键影响、分步迁移与回滚方式、验收标准。
我确认方案后再实施；不要先删旧页签。改完的验证与部署规则：升构建号 → 177 备份 → scp → 计划任务 redmine-board 重启 → 线上复验 → 报告 + memory → git commit（不 push）。
```

---

## 批次 6 · P2-4（工程化）— 先出方案，确认后实施

```text
项目：/Users/shiwj/Documents/workspace/个人项目/redmine-dashboard（零依赖 Node + Alpine.js 3.14 单页，目前无构建步骤）
线上：http://172.16.3.177:7788/（ssh 别名 win177，目录 C:\redmine-dashboard，直接 node server.js 读根目录静态文件）
前端：index.html（约 1980 行）/ board.css / board.js / workbench.css / workbench.js；后端 server.js 等
审计报告：docs/audit-2026-12-16/report.html 第 6 节「P2-4 工程化」

任务：为 P2-4 出方案（先不动代码）：拆分 Alpine 组件（dashboard / workbench / board / recent / loop）到独立源文件；引入最小构建（esbuild，仅打包不引框架）产出 dist，index.html 引用产物；清理死 CSS 与废弃 DOM；server.js 默认绑定 127.0.0.1、写接口强制鉴权（REVIEW_LOOP_TOKEN 或同等），同步更新 README。
产出：目录结构、构建命令、新的 177 部署步骤、风险与回滚。我确认后再实施；实施时先本地验证 → 升构建号 → 177 备份 → scp → 计划任务 redmine-board 重启 → 线上复验 → 报告 + memory → git commit（不 push）。
```

---

## 建议执行顺序

1. 批次 1（P1-1 + P1-2，路由层一起做）；
2. 批次 2（P1-3 + P1-4，纯收益、不改语义）；
3. 批次 3（P1-5 + P2-2）；
4. 批次 4（P2-3，改动最大）；
5. 批次 5（P2-1，先方案）；
6. 批次 6（P2-4，最后）。

## 注意事项

- `main` 比 `origin/main` 领先 1 个提交（`85c8e92`，未 push），新对话开工前先 `git status` 确认工作区干净。
- 批次 3 的「方向键切换」要改 `board.js` 的 `globalKeys`，注意别和已有的 `k` / `j` / `/` / `?` 冲突。
- 批次 4 的 51 列现状是「版本 × 状态」重复渲染造成的，改造前先读 `board.js` 的 `board.groups` 结构与 `statusCounts` 聚合，别只改模板。
- 批次 5、6 已写成「先出方案」，避免新对话直接大改。
- 每批完成后都记得推进 `index.html`「关于」popover 的构建号（`b1216.12` → 下一位）。
