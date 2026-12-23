# 研发工作台（DevFlow）UI/UX 设计规范 v3 · 代码校准版

> **版本：** v3.0（2026-12-23，基于 v2 逐条对照代码修订）
> **基线：** `main` @ `efd6021`；`node --test tests/review-loop.test.js` 51/51 通过；`node --check` 全部通过
> **适用仓库：** `redmine-dashboard`（无构建单页：`index.html` + `workbench.js` + `board.js` + `workbench.css` + `board.css`，Alpine.js 3.14.9）
> **基准视口：** 桌面 `1440×900`；移动断点 `@media (max-width: 900px)`（基准 `390×844`）
> **说明：** v2 由截图推断，部分“现状问题”与代码不符，部分改造量被低估。v3 保留 v2 的方向与结构，逐条用 `文件:行号` 校准，并把需要后端配合的项单独拆出。

---

## 0. 与 v2 的差异摘要（先看这里）

| v2 说法 | 代码事实（efd6021） | v3 处理 |
|---|---|---|
| 顶栏「评审跟进」两个并排裸数字徽章 | 属实：`index.html:92` 灰色 `tab-count`（启用数）+ `:93` 红色 `tab-warn`（需处理数） | 保留，删除灰色计数，只留红色单徽章，且与 `reviewLoopCounts.attention` 同源 |
| 「已推送 已推送」双打 | 属实，但只在评审跟进详情：`index.html:1107-1108` 渲染状态词，`:1109` 的 `reviewLoopRunSummary` 又拼了一次状态词（`workbench.js:1468-1470`） | 删除 `index.html:1107-1108` 的重复 span |
| 看板每个版本重复表头 | 属实：`board-row-head` 在 `x-for group` 内（`index.html:1368-1370`） | 保留为 P2 结构改造，给出实现约束 |
| 默认模型常驻占满左侧栏 | 不准确：已是 `<details x-init="$el.open = !wb.reviewLoop.loaded">`（`index.html:946`），加载完自动收起；真正问题是保存按钮无脏检测 | 保留侧栏，默认闭合 + 脏检测禁用；不迁到头部 |
| 看板总计「进行中」易混 | 属实：`board.js:503-505`、`index.html:117`、`:1189` 均写“进行中” | 统一改“未关闭”；同时修正 v2 4.1/7.2 的内部矛盾 |
| 变化简报整页接管 | 属实：`index.html:831-857` 用 `wb.section==='brief'` 替换队列 | 改右侧抽屉，保留 `section=brief` URL 兼容 |
| `--warn`、`--popover-bg` token | 不存在。现有：`--pri-high #e3b341`、`--pri-urgent #ff7b72`、`--bad #ff9592`、弹层用 `--surface-2` + `--shadow-lg` | 不新增语义重复 token，复用现有变量；仅可选新增 `--shadow-pop` |
| 全站字重仅 400/500/600 | 基本属实，但有两处 700：`board.css:324`（`.board-group-head`）、`workbench.css:62`（`.wb-seg-num`） | 列入 P0 精确修复 |
| 未规划版本禁止 `[-]` | 代码里没有 `[-]`，占位是 `（无版本）`（`server.js:494`） | 改名 `未规划版本`，同步 `board.js:716-717`、`index.html:1395` |
| 看板抽屉 MR 卡片缺「流水线 ↗」 | 不属实：`index.html:547`（工作台）和 `:1583`（抽屉）都已有 | 删除该条 |
| 单 MR 工单隐藏「下一步」卡 | 方向对，但若该 MR 未开启评审跟进，MR 卡只有“未开启跟进”，隐藏后会丢行动指引 | 给出精确判定条件，未开启跟进时保留卡片 |
| 评论勾选修复 / dirty 文件清单 / CI 失败摘要 | 后端均未提供结构化数据：讨论列表只有工作台按需接口；脏文件只有 `lastReason` 文本（最多 6 条、240 字）；CI 只有失败 job 名与链接 | 拆为 P1（复用现有接口/文本）与 P2（扩展 payload） |
| 移动端复用 `.drawer-panel` | `drawerEntry` 只构造工作台 entry（`board.js:547-562`），评审跟进详情完全绑定 `reviewLoopSelectedItem`，复用等于重写两套详情 | 改为“移动端全屏覆盖层”方案，改动小、风险低 |
| 队列数字加 `(+11)` | 底部已有“长期草稿（14 天以上未动）· N 项”折叠区（`index.html:406-410`）；真正的口径冲突是标签计数包含草稿 | 不加 `(+N)`，改为标签计数只统计当前队列活跃项（`workbench.js:875-896`） |
| 筛选与视图徽章显示 `筛选与视图 · 2` | 已有 `wbExtraFilterCount`（`workbench.js:837-839`）只统计 scope/role/viewId，与项目/版本无关 | 保留徽章语义为“弹层内筛选数”，按钮文案改“筛选与视图” |
| 状态矩阵中 `paused_human` 为暖黄 | 现状是红色（`workbench.js:1290`、`:1335`），语义是最高优先人工阻塞 | v3 修正为红色；暖黄只给可自动恢复的等待项 |
| 选中行左侧 2px 琥珀竖条 | 现状工作台选中是中性 `--line-strong` 竖条（`workbench.css:254`）；且与原则 2“琥珀仅品牌/主 CTA/焦点”冲突 | 保持中性竖条；仅状态卡用语义左色条（`workbench.css:1456-1459` 已有） |

---

## 1. 产品定位与信息架构（沿用 v2）

| 主视图 / 弹层 | 入口 | 核心心智定位 | 代码入口 |
|---|---|---|---|
| **工作台** | 顶栏 Tab「工作台」 | 面向工单与个人行动 | `index.html:174` / `workbench.js` |
| **评审跟进** | 顶栏 Tab「评审跟进」 | AI 流水线监工与人工介入 | `index.html:862` / `review-loop-server.js` |
| **看板** | 顶栏 Tab「看板」 | 版本排期与全局扫视 | `index.html:1335` / `board.js` |
| **变化简报** | 工作台工具栏「变化简报」 | 当前筛选范围增量快照（P1 改右侧抽屉） | `index.html:336-339`、`:831-857` |
| **工单抽屉** | 看板行主题 / 移动端详情 | 轻量详情容器（桌面 580px 右滑，移动全屏） | `index.html:1476-1834`、`board.css:533-544`、`:912` |
| **全局查找** | 顶栏「全局查找 ⌘K」或 `⌘K` | 跨视图实体直达 | `index.html:1932-1963`、`workbench.js:2276-2354` |
| **登录页** | `WEB_PASSWORD` 启用时 | 口令认证入口 | `index.html:21-43`、`workbench.css:1386-1432` |

> 本地文件打开（`file://`）时 `hasWorkbench=false`（`board.js:71-75`），工作台/评审跟进/全局查找入口不显示；所有改造必须保持 `hasWorkbench` 门控，不能假定本地模式有 `wb` 数据。

---

## 2. 核心设计原则（修订）

1. **深色中性阶梯**：沿用 `board.css:5-60` 的 token，不另起炉灶。
2. **琥珀色绝对克制（修正 v2 的内部冲突）**：`--accent` 仅用于品牌 `DF`、**当前详情面板内唯一实心主按钮**、队列底边指示条（已有 `workbench.css:1452-1453`）和 `:focus-visible`。**列表选中行使用中性 `--line-strong` 竖条（现状 `workbench.css:254`），不改琥珀**；`wb-focus` 卡片的动作按钮保持 Secondary 描边，因为单 MR 时 MR 状态卡才承担主 CTA（见 5.3）。
3. **每块唯一主操作**：任意卡片/状态卡/弹层最多 1 个实心琥珀主按钮；其余为 Secondary 或 `⋯` 菜单。**同一详情面板跨卡片也只保留 1 个实心琥珀**：若 MR 状态卡有主按钮，`wb-focus` 的“查看失败项/核对讨论”保持描边。
4. **同一事实只出现一次**：身份信息只在标题区一次；单 MR 工单的“下一步”与 MR 状态卡按 5.3 条件去重；独立 MR 卡片隐藏重复英文标题。
5. **高权限操作必须决策透明**：`paused_human` 的待处理评论勾选、`paused_dirty_worktree` 的脏文件清单、`ci_failed` 的失败 job 摘要直接展示；完整路径、命令、日志收进折叠区。
6. **数据与计数全站同源**：顶栏红点 = 评审跟进“需处理” = `reviewLoopBucket(item)==='attention'` 的条数，只能有一个计算源；`disabled`/`paused_cancelled` 不计入。
7. **英文原名保留**：Redmine 状态/类型保持英文（`Reopened / In Progress / New / Feedback / On Hold / Testable / Resolved`，`Bug / Feature / Task / Support / Fault`）。
8. **模板双处同步（新增）**：`index.html` 中工作台详情（`452-829`）与抽屉（`1478-1830`）是两份重复模板，MR 卡片内的评审跟进块也重复（`570-760` 与 `1608-1810`）。任何详情/卡片改动必须同时改两处，验收时两处都要过一遍；能靠 CSS 统一的不改模板。
9. **先前端后接口（新增）**：能用现有 `/api/workbench/discussions`、`diagnostics`、`lastReason` 解决的先做；必须扩接口的（评论子集修复、结构化脏文件、CI trace）单独列 P1/P2，不混在纯样式批次里。

---

## 3. 设计 Token 与基础组件规范

### 3.1 颜色 Token（以代码为准，不新增重复变量）

现有定义在 `board.css:5-60`：

| 用途 | 现有 token | 备注 |
|---|---|---|
| 页面底 / 面板 / 次层 / 选中 / 禁用 | `--bg #111113`、`--surface #18191b`、`--surface-2 #212225`、`--surface-3 #2e3135` | 不变 |
| 线 | `--line-soft #272a2d`、`--line #363a3f`、`--line-strong #43484e` | 不变 |
| 文本 | `--text #edeef0`、`--dim #b0b4ba`、`--mute #9aa1a9` | 不变 |
| 琥珀 | `--accent #dfb25a`、`--accent-strong #eec87f`、`--accent-soft rgba(223,178,90,.14)`、`--accent-ink #1b1409` | 仅品牌/主 CTA/焦点 |
| 危险/失败 | `--bad #ff9592`、`--bad-solid #e5484d`、`--bad-soft rgba(229,72,77,.14)` | 用于故障阻塞、危险按钮 |
| 警告/临期 | `--pri-high #e3b341`、`--pri-urgent #ff7b72` | 不新增 `--warn`；v2 的 `#e5a93c/#f87171` 与现有体系冲突 |
| 进行中/流动 | `--teal #2dd4bf`、`--teal-soft` | 不变 |
| 通过 | `--ok #3dd68c`、`--ok-soft` | 不变 |
| Redmine 状态 | `--st-*`（`board.css:24-39`） | 不变 |

**弹层景深（可选 P2）**：在 `:root` 增加 `--shadow-pop: 0 18px 48px rgba(0,0,0,.68), 0 0 0 1px rgba(255,255,255,.05) inset;`，应用到 `.dd-popover`（`board.css:215`）、`.dd-menu`（`:194`）、`.wb-palette`（`workbench.css:850`）、`.wb-loop-more-menu`（`:1486`）。不新增 `--popover-bg`，弹层底色继续用 `--surface-2`。

### 3.2 字体与字号

- 字体族保持 `board.css:57-58`；数字/编号/分支用 `var(--mono)`。
- **字重**：只允许 400/500/600。现有两处 700 需改为 600：`board.css:324`（`.board-group-head`）、`workbench.css:62`（`.wb-seg-num`）。
- 字号沿用 12/13/14/16/18；例外：`board.css:119` 品牌徽标 10.5px（保留），`workbench.css:1459` `.wb-focus-label` 11px（kicker，保留）。
- `workbench.css:1436-1508` 是 12/23 的覆盖块（`.wb-row-title` 单行、队列选中底条、`.lp-state-card` 等），**改这些选择器时必须确认覆盖关系**，否则旧声明（如 `:282-290` 的 2 行 clamp）会误导。

### 3.3 四级按钮（映射到现有选择器）

| 级别 | 现状问题 | 改动 |
|---|---|---|
| **Primary** 实心琥珀 | `.lp-btn.primary` 已是实心（`workbench.css:956`），但 `.lp-settings .lp-btn.primary` 被覆盖为描边（`:958`）；`.wb-loop-primary` 是描边（`:657-671`）；`.wb-mini-btn.primary` 描边（`:1105-1106`）；`.filter-chip.accent` 描边（`:1442-1443`） | 去掉 `.lp-settings` 描边覆盖；`.wb-loop-primary`、`.wb-mini-btn.primary`、`.filter-chip.accent` 改实心：`background:var(--accent); color:var(--accent-ink); border-color:var(--accent)`；hover `--accent-strong`；disabled `--surface-3` 底 + `--mute` 字（不要只靠 opacity） |
| **Secondary** 深底描边 | `.lp-btn` 透明底（`:948-954`）、`.wb-mini-btn` 透明底（`:398-407`）、`.filter-chip` 透明底（`board.css:285-290`） | 动作按钮 `.lp-btn`/`.wb-mini-btn` 改 `background:var(--surface-2)`；`.filter-chip` 是筛选胶囊，保持透明底，不纳入按钮体系 |
| **Ghost** | 已有 `.lp-quiet`（`:1037-1040`）、`.wb-quiet-link` | 不变；`⋯` 菜单触发器统一用 Ghost |
| **Danger** | `.lp-quiet.danger` 仅红字（`:1039`）；`.wb-mini-btn.danger` 仅 hover 变红（`:405`）；没有 `.lp-btn.danger` | 新增 `.lp-btn.danger`/`.wb-mini-btn.danger`：`background:var(--bad-soft); border-color:rgba(248,113,113,.35); color:var(--bad)`，用于“中止任务”“移除跟进” |

按钮最小高度：桌面 ≥28px（`.wb-mini-btn` 现约 24px，补 `min-height:28px`）；移动 ≥36px（见 8.4）。

### 3.4 浮层、编号、行内代码、长评论

- **编号**：`.wb-ref` 默认琥珀（`workbench.css:312`），只在 `.wb-row-reference .wb-ref` 被覆盖为 dim（`:302`）；`.lp-issue-no` 也是琥珀（`:1241`）；`.wb-inline-code` 琥珀+边框（`:480-488`）。全部改为中性：`.wb-ref { color: var(--dim); }`、`a.wb-ref-link:hover { color: var(--text); text-decoration: underline; }`、`.lp-issue-no { color: var(--dim); }`、`.wb-inline-code { background: var(--surface-2); color: #d4d8df; border: none; }`。**保留** `.wb-mr-iid`（已是 dim，`:1088-1092`）、`.board-issue-no`（已是 dim，`board.css:736-741`）。
- **长评论**：现状服务端 `workbench-server.js:149` 把 `excerpt` 硬截到 240 字，前端 `.wb-disc-body` 无 clamp（`workbench.css:478`），也没有展开按钮。只做前端 4 行 clamp 无法展开被截掉的内容。**P1 方案**：`unresolvedDiscussions` 返回 `excerpt` 提高到 1200 字并加 `truncated` 标记（正文更长时），前端用 `-webkit-line-clamp:4` + Alpine `expandedDiscussions` 集合渲染“展开全文/收起”Ghost 按钮；**不改数据库/接口结构**，仅放宽截断长度。若暂不做服务端，则只能保留现状，不得声称已支持展开。

---

## 4. 全局框架与通用视图

### 4.1 顶栏（`board.css:104-168`、`index.html:72-168`）

- 高度从 `min-height:54px` 改为 `52px`（`board.css:110`）。
- 左：品牌 `DF` + 研发工作台（不变）。
- 中：`工作台 / 评审跟进 / 看板`。**删除** `index.html:92` 的灰色 `tab-count`；只保留 `:93` 的红色 `tab-warn`，并改 `x-show="reviewLoopCounts.attention > 0"`、`x-text="reviewLoopCounts.attention"`、`title="需处理 N 项"`。徽章固定 `min-width:16px`，数字变化不推挤 Tab。
- 右：
  - `全局查找 ⌘K`（不变，`:103-107`）。
  - **统一同步胶囊（新）**：替换 `:146-149` 的图标刷新按钮。文案 `↻ {formatSyncTime(overview.fetchedAt)}`，同步中旋转；点击 `refreshAll(true)`；点击/Hover 弹 `.dd-popover`（复用 `toggleMenu('hdr-sync')`），三行：Redmine `overview.fetchedAt`、GitLab `mrStatus.fetchedAt`、Runner `wb.reviewLoop.runner.lastSeenAt`（`review-loop-server.js:435` 已返回）。数据来源用现有 `syncLabel`（`board.js:1047-1051`）扩展，不新增接口。
  - `关于与状态 ⓘ`（`:150-166`，含退出登录，不变）。
- **移除看板专属下拉**：`hdr-scope`（`:109-126`）与 `hdr-bdays`（`:128-144`）从顶栏移到看板工具栏（见 7.2）。这是顶栏“0 位移”的关键——现状 `tab==='board'` 时多出两个下拉，会挤压右区并让移动端 controls 换行（`board.css:805-825`）。
- **移除散落刷新/时间戳**：
  - 删除页脚 `.footer`（`index.html:1923-1929`）的同步时间与刷新按钮；`footerSyncLabel` 保留给“关于”弹窗数据时间（`:155`）。
  - 删除评审跟进头部 `刷新` 按钮（`index.html:885-888`）。
  - 删除工作台工具栏 `.wb-sync`（`index.html:340`）。
  - 保留两处**局部重试**：工作台警告区“重新同步”（`:351`）、CI 弹窗“重新查询”（`:1913`）——它们是失败重试，不是全局刷新。
- `refreshAll` 目前按 Tab 分发（`board.js:355-363`）：工作台只 `refreshWorkbench`，评审跟进只 `loadReviewLoopState`，看板才三路全刷。统一胶囊需改为“总是刷新三路”：工作台 tab 调 `refreshWorkbench(true)`（内部已拉 overview/recent/mrs/worktrees/roles + `loadReviewLoopState`，见 `workbench.js:468-520`）；其它 tab 调 `loadOverview(true)` + `loadMrs(true)` + `loadReviewLoopState()`，注意避免与 `refreshWorkbench` 内部请求重复。

### 4.2 全局查找面板（`index.html:1932-1963`、`workbench.js:2276-2354`）

- 宽度 590px 保持（v2 写 600px，无必要改动）；遮罩 `.wb-overlay` 已有（`workbench.css:840-849`）。
- **空输入态**：现状 `wbSearchMatches`（`workbench.js:2276-2303`）在空 query 时把所有记录 `score=0` 压进前 10 条，不是分组空态。改为：
  - `wb.state` 新增 `recentViews`（localStorage 持久化，最多 5 条，`openWorkbenchResult`/`selectWorkbench` 时写入）；空态显示“最近查看（最多 3 条）”。
  - “待我处理（最多 7 条）”取 `wbQueueGroups` 中 `action` 组的 `activeEntries.slice(0,7)`。
  - 两组用同一 `.wb-result` 行模板；查询非空时恢复现有逻辑。
- **结果行**：在现有 `.wb-ref + .wb-result-copy` 基础上加实体微标（`工单`/`MR`）和状态圆点（工单取 `issueStatusClass(issue.status)`，MR 取 `mrChipClass` 的简化点）；副行继续用现有 `project · version · branch` 拼接（`:1950`）。
- **底部提示**：`.wb-palette-footer`（`workbench.css:885`）增加固定提示 `↑↓ 移动 · ↵ 在工作台打开 · ⌘↵ 打开外部链接 · Esc 关闭`；输入框加 `@keydown.meta.enter`/`ctrl.enter` 调用 `openUrl` 打开 `result.item.web_url || result.item.url`（目前只有 Enter 在工作台打开，`workbench.js:2309-2318`）。
- 键盘选中行已有 `aria-selected` + `--surface-3`（`workbench.css:883`）；左侧竖条如加也用中性 `--line-strong`，不用琥珀。

### 4.3 登录页（`index.html:21-43`、`workbench.css:1386-1432`）

- 已有 autofocus（`x-effect`，`:32`）、卡片 380px（`workbench.css:1397`）、实心琥珀提交按钮（`:1422-1432`）。
- 补：口令显隐按钮（`login.showPassword` 切换 `type`，右侧眼睛图标）；`:disabled` 从 `opacity:.5` 改为 `background:var(--surface-3); border-color:var(--line); color:var(--mute)`（`workbench.css:1432`）。
- `auth-desc` 说明可保留；回车提交已有 `<form @submit.prevent>`。

---

## 5. 工作台（`tab=workbench`）

### 5.1 工具栏与队列计数

- 三队列分段控件已有语义底条（`workbench.css:1452-1453`），保留；标签 `我来处理/等待跟进/已完成`（`workbench.js:79-83`）。
- **口径修正（替代 v2 的 `7 (+11)`）**：
  - 队列数字 `group.total` 只统计活跃项（`workbench.js:897-925` 的 `activeTotal`）；底部折叠区已显示“长期草稿（14 天以上未动）· N 项”（`index.html:406-410`），不需要在数字旁再加 `(+N)`。
  - 真正冲突在标签计数：`wbFilterTags`（`workbench.js:875-896`）遍历 `this.wbVisible`，包含当前队列的 stale 草稿；而队列数字排除 stale。改为只遍历当前队列的 `activeEntries`：
    ```js
    const group = this.wbQueueGroups.find((g) => g.key === this.wb.queue);
    for (const entry of (group?.activeEntries || [])) { ... }
    ```
    并确保 `entryMatchesTags` 对 stale 展开项的行为一致（展开后列表包含 stale，但标签计数仍只算活跃项，UI 上不矛盾）。
- 右区控件顺序保持：搜索（`搜索事项… (/)`）｜项目（默认“全部项目”，`index.html:212`）｜版本｜排序（默认“紧急优先”，`workbench.js:410`）｜**按钮文案 `视图` 改 `筛选与视图`**（`index.html:275`，title/aria 已是“筛选与视图”）｜变化简报（`:336-339`）｜重置（`:334`）。
  - 徽章语义：`wbExtraFilterCount`（`workbench.js:837-839`）只统计弹层内 scope/role/viewId；项目/版本已有独立可见标签，不重复计入，保持现状即可。
- 标签筛选行已有 `全部` 在最左（`index.html:363`），横向滚动样式已有；补右侧 20px 渐隐遮罩可选（P2）。

### 5.2 左侧任务列表（`index.html:372-430`）

- 行高、padding 已按 12/23 修订（`workbench.css:1447` `padding:9px 13px`；标题单行 `:1448`）；选中态 `--surface-2` + 中性竖条（`:254`）保持。
- 主行：标题 + 右侧 `formatDate(entry.updated)`（`index.html:379`）；副行：#编号 + 状态胶囊 + 最多 1 个阻塞标签（`:382-401`）。**注意** `entry.updated` 取 `max(issue.updated_on, mrs.updated_at)`（`workbench.js:329-330`），与看板仅用 `issue.updated_on`（`index.html:1419`）不同源；v2 要求“更新时间口径统一”，需二选一并同步两处（建议统一为 `max(issue.updated_on, 关联 MR updated_at)`，看板也用同一 helper）。
- 底部折叠区已存在（`index.html:406-410`）；展开状态 `wb.staleExpanded`（`workbench.js:412`）。
- 移动端行内不显示“跳工作台”等额外控件（保持现有简化）。

### 5.3 右侧事项详情（`index.html:452-829`，抽屉同构 `1478-1830`）

1. **顶栏**：工作台 `.wb-detail-bar`（`:452-466`）已只保留 `#编号` + 打开 Redmine/GitLab、关注、复制上下文；把 `.wb-detail-bar .wb-link` 从琥珀文字链接（`.wb-link`，`workbench.css:451`）改为 Secondary 按钮样式（背景 `--surface-2` + 边框 `--line`），不要改全局 `.wb-link`（正文里的“查看 ↗”等仍是链接）。
2. **标题与属性区**：已有 `h3` 18px（`workbench.css:347`）、项目/版本 chip 只在 subline 出现一次（`index.html:472-475`）、属性条（`:478-505`）、分支行（`:498-505`）。分支多值现状是 `branch +N` 文本（`workbench.js:1256-1263` 拼字符串进 `<code>`），改为独立 chip + `+N` 按钮弹出/展开完整分支列表（`entry.issue?.branch` 与 `entry.mrs[].source_branch` 去重）；复制按钮保留。
3. **「下一步」卡片去重（精确规则）**：当前 `.wb-focus` 与 MR 卡无条件同屏（`index.html:510` 与 `:536`）。新增计算属性 `wbShowFocus(entry)`：
   ```js
   // 仅当“没有可承担主行动的 MR 状态卡”时才显示独立下一步卡
   wbShowFocus(entry) {
     if (!entry || (!entry.actions.length && !entry.waits.length)) return false;
     const open = entry.mrs.filter((mr) => mr.state === 'opened');
     if (entry.issue && open.length === 1) {
       const loop = this.reviewLoopItem(open[0]);
       // 单 MR 且已开启评审跟进：MR 状态卡有主行动，隐藏下一步卡
       if (loop) return false;
     }
     return true;
   }
   ```
   - 单 MR 但**未开启**评审跟进：保留“下一步”（如“继续准备 Draft MR”），因为 MR 卡此时只有“未开启评审跟进”提示。
   - 多 MR / 无 MR / 有工单级阻塞（逾期、On Hold、依赖等）：保留。
   - `x-show` 从 `entry.actions.length || entry.waits.length` 改为 `wbShowFocus(entry)`（两处：`:510`、`:1552`）。
   - `wb-focus-button` 保持 Secondary 描边（`workbench.css:428-439`），不做实心琥珀（见原则 2/3）。
4. **Merge Request 区块**：
   - 独立 MR 条目（`!entry.issue && entry.mrs.length===1`）隐藏卡片里的 `.wb-mr-title`（`index.html:543`、`:1579`），因为详情 `h3` 已是同一标题；有关联工单时保留（MR 标题与工单主题不同，是有效信息）。
   - 智能关联提示（“检测到关联工单 #165322 · 一键关联”）：**P2**。现状工作台只有 issue→MR 的手动关联（`WB_LINKS`，`workbench.js:181-185`；`wbRelations` 只读 `mr/qa/dependency`，`:761-767`），没有 MR→issue 角色；实现需新增 link role 并让 `buildWorkbenchEntries` 把独立 MR 合并进工单 entry。先不做，避免半成品。
   - 未开启跟进态、已开启态已存在（`:570-760`）；已开启态复用同一套 `reviewLoopHero/PrimaryLabel`，所以 6.x 的按钮降级/颜色修改会自然覆盖两处。
   - **决策透明区只放评审跟进详情**：工作台 MR 卡在 `paused_human`/`paused_dirty_worktree`/`ci_failed` 时，不复制勾选/清单 UI，改为一行摘要 + Secondary 链接“在评审跟进中处理 →”（切 Tab 并 `selectReviewLoopItem(item.key)`）。避免同一交互模板在 3 处重复维护。
   - 讨论列表（`:740-760`）已有；长评论展开依赖 3.4 的 P1 服务端改动。
5. **测试与依赖**、**本机工作区**（`:763-829`）：保持；移动端保持单列（已有 `workbench.css:1294`）。

### 5.4 变化简报（P1 结构改造）

- 现状 `wb.section==='brief'` 整页替换（`index.html:831-857`），URL 参数 `section=brief` 已同步（`board.js:222`、`:252`）。
- 改为右侧抽屉：新增 `wb.briefOpen`（或继续用 `wb.section==='brief'` 控制开关，但队列区不再 `x-show` 隐藏）；复用 `.drawer-overlay/.drawer-panel` 样式（`board.css:533-544`），桌面宽 580px（与工单抽屉一致，不另造 560px），移动全屏（`:912`）。
- 抽屉内保留现有内容与按钮；`保存当前快照` 用 Primary 实心（改 `.filter-chip.accent` 见 3.3），`复制 Markdown 简报` 用 Secondary；`wbSnapshotReady`/`wbBaseline` 逻辑（`workbench.js:2184-2195`）不变。
- 关闭抽屉时保留背后队列/筛选/选中；URL 同步：`section=brief` 映射为抽屉打开，向后兼容旧链接；`showWorkbenchQueue`（`workbench.js:928-937`）重置 `section` 的行为要改为只关抽屉、不重置队列。

### 5.5 评审跟进空态联动（P2）

- 空态卡片（`index.html:1172-1177`）增加 Primary/Secondary 按钮“前往工作台选择 MR →”：`switchTab('workbench')`，队列切 `action`，并加一个临时标签筛选“未开启跟进”（新增 `WORKBENCH_TAGS.noLoop`，在 `wbFilterTags` 中统计有 opened MR 且 `!entryHasReviewLoop(entry)` 的条目；`entryMatchesTags` 特判该 tag）。不引入新的 scope 枚举。

---

## 6. 评审跟进（`tab=loop`）

### 6.1 页面头部（`index.html:863-897`）

- 左侧标题、Runner 状态胶囊、PID/运行时长/主机名已有（`:865-875`）；活动执行单行提示已有（`:876-884`）。
- **Runner 离线引导（P1）**：点击 `Runner 离线` 胶囊弹出 `.dd-popover` 风格浮层，展示并复制命令：
  - 已安装服务：`bash runner-service.sh start`（`runner-service.sh` 用法）
  - 未安装：`bash runner-service.sh install`
  - 直接运行：`node review-loop-runner.js`（需同目录 `.runner.env`，README:178-189）
  - 同时显示 `runner.host`/`lastSeenAt`（数据已有，`review-loop-server.js:435`）。
- 右侧：删除 `刷新`（`:885-888`）；保留 `暂停接单/恢复接单`、`中止任务`（Runner 级，`runner.busyJobId` 存在时显示，`:889-891`）、`重启 Runner`。`默认模型` 不迁到头部（见 6.6）。

### 6.2 左侧栏与分桶（单一计算源）

**现状问题**：`reviewLoopBucket`（`workbench.js:1201-1206`）把 `disabled`、`paused_cancelled`、任意 `paused_*`、`lastError` 都算 attention；而顶栏红点用 `reviewLoopNeedsAttentionCount`（`:1536-1540`）只算 `paused_*` + `ci_failed` + `ai_review_failed`，不算 `disabled`、`lastError`、`waiting_review 已处理过`。两者必然不一致。

**P0 统一实现**（建议抽成模块级纯函数并 export 供测试）：

```js
const REVIEW_LOOP_ATTENTION = new Set([
  'paused_draft', 'paused_conflict', 'paused_human', 'paused_no_worktree',
  'paused_stale_worktree', 'paused_dirty_worktree', 'paused_max_rounds',
  'paused_rebutted', 'paused_confirm_resolve', 'paused_agent', 'paused_timeout',
  'ci_failed', 'ai_review_failed',
]);
reviewLoopBucket(item) {
  const status = String(item?.status || '');
  if (status === 'converged' || status === 'closed') return 'done';
  if (status === 'disabled' || status === 'paused_cancelled') return 'paused';
  if (REVIEW_LOOP_ATTENTION.has(status)) return 'attention';
  if (status === 'waiting_review' && /已处理过/.test(String(item.lastReason || ''))) return 'attention';
  if (item?.lastError) return 'attention';
  return 'active';
}
```

- `reviewLoopCounts` 增加 `paused: 0`；`reviewLoopFilterLabel` 增加 `paused: '已暂停'`；`reviewLoopPageList` 自动按新 bucket 过滤。
- 左侧筛选胶囊新增第 5 个：`全部 / 需处理 / 处理中 / 已通过 / 已暂停`（`index.html:903-906` 后追加；`.lp-filters` 已有横向滚动，`workbench.css:967`）。
- 顶栏红点改为 `get reviewLoopNeedsAttentionCount() { return this.reviewLoopCounts.attention; }`；删除原 filter 逻辑（`:1536-1540`）。`reviewLoopManagedCount`（`:1533-1535`）不再显示在 Tab 上，可留作“关于”弹窗或删除。
- 空态/列表文案：“当前筛选下没有事项”保持不变；`已暂停` 筛选包含 `disabled` 与 `paused_cancelled`。

### 6.3 语义色分级（修正 v2 矩阵）

| 色调 | 状态 | 说明 |
|---|---|---|
| 红 `danger`（`--bad`） | `ci_failed`、`ai_review_failed`、`paused_conflict`、`paused_timeout`、`paused_human`、`paused_agent` | 需要人工或已故障阻塞。**修正 v2**：`paused_human` 与 `ai_review_failed` 保持/改为红色，不降级为黄；`paused_conflict` 由现状 attention 改 danger |
| 黄 `attention`（`--pri-high`） | `paused_draft`、`paused_no_worktree`、`paused_stale_worktree`、`paused_dirty_worktree`、`paused_max_rounds`、`paused_rebutted`、`paused_confirm_resolve`、`waiting_review`（已处理过） | 可预期人工动作/等待，非故障 |
| 青 `waiting`（`--teal`） | `running`、`queued`、`watching`、`waiting_pipeline`、`waiting_ci`、`waiting_review`（正常） | 流动中 |
| 绿 `good`（`--ok`） | `converged` | 已通过 |
| 灰 `neutral`（`--mute`） | `disabled`、`paused_cancelled`、`closed` | 暂停/结束 |

同步修改 `reviewLoopHero`（`workbench.js:1305-1368`）与 `reviewLoopRowStatus`（`:1274-1303`）：
- `paused_conflict` tone `attention` → `danger`；
- `ai_review_failed` tone `attention` → `danger`；
- `paused_human` 保持 `danger`；
- `waiting_review`（已处理过）保持 `attention`；
- `disabled` 保持 `neutral`。

### 6.4 代表状态按钮降级（P0，涉及模板两处）

现状 `reviewLoopPrimaryLabel`（`workbench.js:1374-1393`）对 `disabled` 返回“恢复跟进”、对 `waiting_review`（已处理过）返回“立即检查”，且渲染为 Primary（`index.html:607`、`:1046`、`:1643` 等）。改为 Secondary 动作：

- 新增 `reviewLoopSecondaryLabel(item)`：
  - `disabled` → `恢复跟进`（动作 `toggleReviewLoopItemEnabled`）
  - `waiting_review` 且 `/已处理过/` → `重新检查`（动作 `runReviewLoopKeyNow`）
- `reviewLoopPrimaryLabel` 不再返回这两个文案；`runReviewLoopPrimaryAction` 保留兼容但不再被这两个状态调用。
- 模板：评审跟进状态卡（`index.html:1046-1052`）在 Primary 后追加 Secondary `<button class="lp-btn" x-show="reviewLoopSecondaryLabel(...)">`；工作台 MR 卡（`:607-614`、`:1643-1650`）同样追加 `.wb-loop-primary` 需改为 Secondary 样式？——工作台 MR 卡只有 `wb-loop-primary` 一个按钮位，给 secondary 用 `.lp-btn` 样式并保留 x-show 互斥，或新增 `.wb-loop-secondary`；统一用 `.lp-btn`（它已定义在 workbench.css，工作台可用）。
- 文案：`waiting_review` 已处理过的状态卡 detail 改为“当前提交已处理过 · 推送新提交后自动继续，或手动重检”；`disabled` 改为“跟进已暂停 · 恢复后继续巡检”。

### 6.5 右侧详情：五段式与数据来源

现状结构（`index.html:979-1169`）：A 头部（982-1035）→ B 状态卡（1038-1055）→ 错误行 → 配置区 → D 运行态/最近执行（1094-1112）→ E 折叠技术细节（1114-1165）→ 空态（1171-1177）。**没有 C 决策透明区，也没有讨论列表**。

| 段 | 内容 | 实现与数据来源 |
|---|---|---|
| A 身份区 | `h3` 主题 + `!iid` + `#工单` + 状态胶囊 + MR 英文标题 + 分支 chip；右上 `打开 MR ↗` + `⋯` | 已有（982-1035）；`⋯` 菜单已有（1010-1031） |
| B 状态卡 | 左 3px 语义条 + kicker + 原因 + 下一步 + 唯一主按钮 | 已有 `.conclusion lp-state-card`（1038-1055），但 `.conclusion` 当前没有任何按 tone 着色的左色条（只有 `.lp-state-dot` 圆点，`workbench.css:930-934`）；需新增 `.lp-state-card[data-tone="danger"] { border-left: 3px solid var(--bad); }` 等规则（`attention`→`--pri-high`、`waiting`→`--teal`、`good`→`--ok`、`neutral`→`--mute`），可参考 `.wb-focus` 的写法（`workbench.css:1456-1458`） |
| C 决策透明区（P1） | 按状态显示，见下 | **复用现有接口**：`paused_human` 调 `/api/workbench/discussions?project=<projectId>&id=<iid>`（`workbench-server.js:362-377`，返回 `{id, discussionId, author, isAiReview, excerpt, state}`），按 `isAiReview` 分人类/AI；`paused_dirty_worktree` 从 `item.lastReason` 解析文件预览 + `reviewLoopDirtyCommand(item)`（`workbench.js:42-56`、`:1531`）；`ci_failed`/`ai_review_failed` 用 `item.diagnostics.coreCi.failedJobName/failedJobUrl`（`review-loop-server.js:873-878`）与 `item.blockers`（`:900-965`） |
| D 进展区 | 运行中：AI 正在工作 + 轮次/模型/PID/已运行 + 最近动作 + 右上 Danger `中止任务`；非运行：最近一次执行摘要 + 文件 basename 列表 + `检查于` | 已有（1094-1112）；`reviewLoopActiveMeta` 需删除 `目录 ${active.cwd}`（`workbench.js:1445`）移入 E；`中止任务` 调 `cancelRunnerJob(item.activeRun.jobId)`（当前 `cancelRunnerJob` 只取 `runner.busyJobId`，`workbench.js:1728-1747`，改为可传 jobId，服务端 `:1640-1653` 已支持按 jobId 找 `activeJobId` 对应 entry）；最近执行摘要去重见 6.6；文件清单 `reviewLoopRunFilesText`（`:1482-1490`）目前只在 E 内（`:1140`），在 D 的 `.lp-latest` 下方再渲染一次（工作台 MR 卡已有 `.wb-loop-latest-files`，`index.html:671`） |
| E 折叠区 | 技术细节与执行记录 | 已有（1114-1165），保留 facts/lastReason/完整命令/绝对路径/日志/历史/CI 外链 |

**C 区三种状态的 P1 具体做法**：

1. `paused_human`：
   - 选中该条目时，若 `wb.discussions[mrKey]` 未加载，调用现有 `loadWorkbenchDiscussions(reviewLoopItemAsMr(item), true)`（`workbench.js:1096-1114`）；注意 key 映射：`workbenchMrKey(mr)` 是 `mr:<project>!<iid>`（`refKey`，`:201-203`），而 `reviewLoopSelectedItem.key` 是 `<project>!<iid>`（`reviewLoopMrKey`，`:1116`），不要混用。
   - C 区列出人类评论（`!discussion.isAiReview`），每条复选框默认全选，展示 `@author` + `excerpt`；AI 评论不逐条列（继续由服务端自动纳入批次），在区尾用弱文案注明“另有 N 条 AI 评论将自动处理”。
   - B 区主按钮文案改为 `修复选中的 N 条评论`，N 为已勾选人类评论数；加载中禁用并显示“加载评论中…”，加载失败显示重试并回退为旧行为（按 `diagnostics.discussions.humanCount` 全选）。
   - **接口扩展（P1 唯一必须改后端的评论项）**：`POST /api/review-loop/human-batch/fix`（`review-loop-server.js:1421-1445`）接受可选 `discussionIds: string[]`；`evaluateManagedMr(entry, { fixHumanComments: true, selectedHumanIds })`（`:698`、`:1058-1084`）中：
     ```js
     const snapshot = analyzeDiscussions(discussions, userId, aiUser);
     const human = selectedHumanIds?.length
       ? snapshot.humanItems.filter((i) => selectedHumanIds.includes(i.discussionId))
       : snapshot.humanItems;
     const targets = batchTargetsFromStats({ ...snapshot, humanItems: human });
     ```
     未传 `discussionIds` 时保持旧行为（全选）；传空数组返回 400。`validateHumanBatchThreads` 校验逻辑不变（它基于 batch.items 校验，`batchTargetsFromStats` 已过滤）。同步更新 `workbench.js:1915-1935` 的 `fixReviewLoopHumanBatch(key, discussionIds)` 请求体。
2. `paused_dirty_worktree`：
   - 从 `item.lastReason` 中 `：` 后的预览按 `；` 拆分（runner `describeDirtyPreview` 最多 6 条、总长 240，`review-loop-runner.js:513-515`），展示 `M dmb.js` 等；末尾注明“最多显示 6 项，完整清单见终端命令”。
   - 旁边 Secondary `复制清理命令` 调 `copyReviewLoopCommand()`（命令来自 `reviewLoopDirtyCommand`，`:1531-1533`）；主按钮 `暂存改动并重试` 的二次确认已存在（`cleanReviewLoopWorktree`，`workbench.js:1976-2005`，确认弹窗含 stash 说明和可复制命令），无需重做。
   - **P2 结构化**：runner 在 `dirty_worktree` 报告里加 `run.dirtyFiles = summarizeDirtyEntries(dirty).entries.slice(0,20)`（`review-loop-runner.js:498-511`、`:1515-1527`）；`buildRunRecord`/`sanitizeItem` 透传；前端优先读 `item.dirtyFiles`，回退文本解析。
3. `ci_failed` / `ai_review_failed`：
   - P1：C 区显示 `diagnostics.coreCi.failedJobName`（或 blockers 里 `core_ci_failed`/`pipeline_failed` 的标题）与 `failedJobUrl` 外链；`ai_review_failed` 显示 `diagnostics.aiReviewJob.name/status/url`（`:873-890`）。不承诺“末 3 行报错”，因为当前服务端没有 job trace。
   - P2：`createReviewLoopApi` 已注入 `gitlabGetText`（`server.js:874-883`、`:260-270`）但 `review-loop-server.js` 未使用。评估失败 job 时调用 `/projects/:id/jobs/:job_id/trace` 取末尾非空 3 行（截断 ≤300 字，按 jobId 缓存），写入 `diagnostics.coreCi.failedJobTail`；trace 拉取失败则静默降级为只显示 job 名+链接。

### 6.6 进展区文案与默认模型

- **修复双打**：`reviewLoopRunSummary`（`workbench.js:1468-1480`）首段已是状态词，`index.html:1107-1108` 又单独渲染一次 `reviewLoopRunStatusLabel`。删除 `:1107-1108` 的 span，只保留 `.lp-muted` 摘要；或让 summary 不拼状态词，二选一，推荐删模板里的重复 span（工作台 MR 卡只渲染 summary，无此问题）。
- **格式**：`reviewLoopRunDuration`（`:1501-1511`）已实现“不到 1 秒 / N 秒 / N 分 M 秒 / N 小时 M 分”，保留；`reviewLoopDiffStat`（`:1456-1466`）已输出 `+20 −4`，`reviewLoopRunSummary` 拼成 `2 个文件（+20 −4）`，v2 写 `(+20 −4)` 半角括号，统一用现有中文括号或改 summary 均可，选一种写进验收。
- **绝对路径**：`reviewLoopActiveMeta`（`:1433-1447`）去掉 `目录 ${active.cwd}`；`activeRun.worktreePath/cwd/command/logPath` 只在 E 区显示（已有 `index.html:1121-1123`）。
- **默认模型**：保持侧栏 `<details class="lp-settings">`，但 `x-init="$el.open = false"`（不再按 `!loaded` 自动展开）；`saveReviewLoopSettings`（`workbench.js:1675-1693`）前增加脏检测：`reviewLoopSettingsDirty` 比较当前 `defaultRunnerChoice`/`defaultModels` 与 localStorage 中持久值；未修改时按钮 `disabled`（Primary 的禁用态：`--surface-3` + `--mute`）。去掉 `workbench.css:958-959` 对 `.lp-settings .lp-btn.primary` 的描边覆盖，让它在可点时是实心 Primary。

### 6.7 列表选中滚动与空态

- `selectReviewLoopItem`（`workbench.js:1234-1240`）目前只在移动端滚动详情；桌面补：`this.$nextTick(() => this.$refs.lpList?.querySelector('.lp-row.selected')?.scrollIntoView({ block: 'nearest' }))`，需给 `.lp-list` 加 `x-ref="lpList"`（`index.html:908`）。
- 状态文案分隔符统一：`workbench.js:1288-1299` 的 `Draft，待移除`、`有人类评论，待人工处理` 等中文逗号改 ` · `（`Draft · 待移除`），与 v2 要求一致；`REVIEW_LOOP_STATUS_META`（`:18-35`）同步。
- 空态 CTA 见 5.5。

---

## 7. 看板与工单抽屉（`tab=board`）

### 7.1 统计条（`index.html:1186-1215`、`board.css:224-265`）

- 移除 `.sync-note`（`:1214`），同步时间已进顶栏；`.stats-bar` 桌面端强制单行：`flex-wrap: nowrap`，`.stat-group` 设 `flex-wrap: nowrap; overflow-x: auto; min-width: 0`（状态胶囊可能很多，允许组内横向滚动但不换行）；`stat-hero` 固定不缩。移动端覆盖回 `flex-wrap: wrap`（已有 `board.css:871`）。
- 总计文案：`index.html:1189` 的 `statusScope==='open' ? '进行中'` 改 `'未关闭'`；`scopeLabel`（`board.js:503-505`）的 `open` 映射同步改 `'未关闭'`；下拉选项（`index.html:117`）同步。
- 快捷筛选胶囊已有（`board.js:95-101`），保留；不新增“已逾期”快捷筛选（避免超出 v2 范围）。

### 7.2 工具栏（`index.html:1229-1316`）

- 从左到右：`显示：未关闭 ▾`（从顶栏下沉，含 `未关闭 / 全部 / 已关闭`，值仍是 `open/*/closed`）｜`范围：近 90 天 ▾`（`hdr-bdays` 同步下沉，仅 `statusScope!=='open'` 显示，保留原逻辑）｜搜索框（占位 `搜索编号或标题…（按 / 聚焦）`，移动端去掉提示，见 8.2）｜`项目：全部项目`（`board.js:524-525` 的“所有项目”改“全部项目”，`index.html:1253` 同步）｜`排序：最近更新`｜类型胶囊：**`全部` 移到 DOM 最左**（`index.html:1286-1296`；移动端 `board.css:890` 的 `order:-1` hack 随之删除）｜右侧计数 `N / M 项可见 · K 项挂 MR`（已有 `:1299-1301`）。
- 重置/已选筛选 chips 已有（`:1303-1315`），保留。

### 7.3 版本分区与表格

- 版本头已有 `▼ 版本名 项目 N 项`（`index.html:1357-1365`）；无版本占位 `（无版本）`（`server.js:494`）改 `未规划版本`，同步 `board.js:716-717`、`index.html:1395` 等判断（代码中仅这三处引用该占位串，`workbench.js`/`board.css` 无硬编码）。
- 单列 Sticky 表头（P2）：现状每个版本内各渲染一次 `.board-row-head`（`index.html:1368-1370`），且不 sticky。改造约束：把表头提到版本循环外渲染一次，`position: sticky; top: 52px`（顶栏高度），并保持与 `.board-row` 相同列宽（`board.css:337-345` 的 7 列）；由于 `.board-rows` 有 `overflow-x:auto`（`board.css:336`），表头不能放进 `.board-rows` 内，否则 sticky 失效；移动端继续 `display:none`（`board.css:749`、`:995`）。属于结构改造，放 P2。
- 逾期与临期（**P0，真实 Bug**）：`dueClass`（`board.js:1010-1015`）对 `days<0` 返回 `''`，导致 `.due-overdue`（`board.css:466`）从未生效；`formatDueDate`（`:1017-1024`）对逾期也只返回原日期。改为：
  ```js
  isOverdueCandidate(issue) {
    // 非 Closed，且（非 Resolved 或进度 < 100%）
    const status = String(issue?.status || '');
    if (/^closed$/i.test(status)) return false;
    if (/^resolved$/i.test(status) && Number(issue?.done_ratio || 0) >= 100) return false;
    return true;
  }
  dueClass(issue) {
    if (!this.isOverdueCandidate(issue)) return '';
    const days = this.daysUntilDue(issue.due_date);
    if (days < 0) return 'due-overdue';
    if (days <= 7) return 'due-soon';
    return '';
  }
  formatDueDate(issue) {
    if (!this.isOverdueCandidate(issue)) return issue.due_date;
    const days = this.daysUntilDue(issue.due_date);
    if (days < 0) return `${issue.due_date} · 逾期 ${Math.abs(days)} 天`;
    if (days === 0) return '今天到期';
    if (days === 1) return '明天到期';
    if (days <= 7) return `${days} 天后到期`;
    return issue.due_date;
  }
  ```
  `isOpenTask`（`:1008-1010`）依赖 `statusScope`，不能直接用于此规则（切换“全部/已关闭”时会改变判定）；新增上述 helper。`formatDueDate` 在工单详情也复用（`index.html:489`、`:1530`），逾期文案会同步生效。
- 跳工作台快捷图标（`:1397-1399`、`board.css:410-420`）：现状 `opacity:.72` 常显且位于主题列最右；P2 改为默认 `opacity:0`，`.board-row:hover .card-wb-btn, .board-row:focus-within .card-wb-btn { opacity:1 }`，并保留 `:focus-visible` 可见性（键盘用户）；“紧贴标题文字”需要把按钮移入标题流，会牵动 project chip 换行，建议只做 hover 显隐，不做 500px 重排。
- MR 列：`visibleMrs` 默认 `limit=4`（`board.js:819-822`），`x-show="mrExpanded[issue.id] || mrsFor(issue).length > 4"`（`index.html:1435`）。改 2：`limit = 2`、条件 `> 2`，`hiddenMrCount` 自动跟随；`title` 提示已存在。CI 按钮 `.ci-btn`（`board.css:513-525`）加明确描边：`border:1px solid var(--line); border-radius: var(--radius-sm);`，保留状态色。警告图标 tooltip 已有 `title="有未解决讨论"` / `title="存在冲突"`（`index.html:1427`、`:1428`），保留。

### 7.4 工单抽屉（`index.html:1476-1834`、`board.css:533-544`、`:912`）

- **顶栏重构**：现状 `.drawer-bar`（`index.html:1481-1505`）包含 ref + 状态胶囊 + MR 标签 + 项目 + 版本 + 打开链接 + 在工作台打开 + 关注 + 复制上下文 + ×，宽度 580px 下容易折行，且状态/项目/版本在正文（`:1514-1516`、`:1521-1536`）重复。改为：
  - 左：仅 `#编号`（中性 `.wb-ref`）。
  - 右：`打开 Redmine/GitLab`（Secondary）、`在工作台打开`、`⋯` 菜单（关注/复制上下文收进去）、最右固定 `×`（`.modal-close`）。
  - 正文保留一次项目/版本/状态/属性条；顶栏不再渲染。
  - 抽屉顶栏与工作台详情顶栏共用同一布局类名 `.wb-detail-bar` 或给 `.drawer-bar` 套同样样式，保证单行；`flex-wrap: nowrap`，窄屏允许 `⋯` 菜单收拢。
- **正文**：MR 卡已有 `流水线 ↗`（`:1583`），不补；分支 `+N` 改为可点击展开（复用 5.3 的分支组件）；“下一步”无行动按钮时（如“继续准备 Draft MR”）按 5.3 规则与 MR 卡合并或给明确原因+按钮（当前 `.wb-focus` 只渲染按钮当 `priorityAction.kind` 为 ci/conflict/discussion，其余只有文字，见 `:517-527`；可在 MR 卡已有 `开启跟进` 时隐藏 focus，见 5.3）。
- 抽屉内 MR 卡片与工作台 MR 卡是重复模板（`:1572-1830` 对应 `:536-761`），所有修改双处同步。

---

## 8. 移动端（`@media (max-width: 900px)`）

### 8.1 列表 → 全屏详情覆盖层（替代 v2 的“复用 drawer-panel”）

**不采用复用 `.drawer-panel` 的原因**：`drawerEntry`（`board.js:547-562`）只接受工作台 entry；评审跟进详情（`index.html:979-1169`）绑定 `reviewLoopSelectedItem` 和大量 `wb.reviewLoop.*` 状态，搬进抽屉等于重写两套详情。采用“覆盖层”方案改动最小：

- **工作台**：不能用 `wb.selected` 判断——`wb.active` 在未选中时会自动兜底为列表第一项（`workbench.js:799-801`），移动端一进页面就会误开覆盖层。新增显式状态 `wb.mobileDetailOpen = false`，`selectWorkbench` 在窄屏时置 `true`（替代原来的 `scrollIntoView`，`:1016-1017`）；`closeWorkbenchMobileDetail()` 置 `false` 并保留 `wb.selected`/队列/筛选。`≤900px` 时 `.wb-detail { display:none }`，`.wb-layout.wb-mobile-detail-open` 时覆盖：
  ```css
  @media (max-width: 900px) {
    .wb-detail { display: none; }
    .wb-layout.wb-mobile-detail-open .wb-detail {
      display: flex; position: fixed; inset: 0; z-index: 110;
      background: var(--surface); border-radius: 0; overflow: hidden;
    }
  }
  ```
  详情顶栏加 `← 返回列表` 按钮（仅移动端显示）。
- **评审跟进**：`≤900px` 时 `.lp-detail { display: none }`；新增 `wb.reviewLoop.mobileDetailOpen=false`，`selectReviewLoopItem` 窄屏时置 `true`；`.lp.mobile-detail-open .lp-detail { display:flex; position:fixed; inset:0; z-index:110; ... }`，详情头部加 `← 返回列表` 置 `false`。`reviewLoopSelectedItem` 仍自动取第一项（桌面用），但移动端未点击前不显示详情，消除“列表 + 详情”纵向拼接和双空态。
- 同步删除/改写移动端旧的 `scroll-margin-top`、`max-height: 360px/46dvh` 等纵向拼接规则（`workbench.css:1127-1136`、`:1245-1256`）；列表在覆盖层模式下可占满剩余高度。
- 详情覆盖层打开时建议 `body` 加 `overflow:hidden`（可选）。

### 8.2 首屏减负与 Bottom Sheet 筛选

- 现状移动端各下拉/弹层已通过 CSS 变成底部面板（`board.css:838-865` 对 `.dd-menu`/`.dd-popover` 设 `position:fixed; bottom:...`），无需新造 Bottom Sheet 组件。
- 目标首屏 3 层：顶栏（移走看板下拉后 controls 只剩查找/同步/关于）→ 主 Tab（在顶栏内第二行）→ 搜索 + `筛选 (N)` + 横向胶囊。
- **工作台 ≤700px**：隐藏 `.wb-controls` 内的项目/版本/排序/筛选与视图/变化简报按钮（保留搜索、重置）；新增 `筛选 (N)` 按钮打开一个底部 `.dd-popover`（复用样式），内部复用同一批控件绑定（项目、版本、排序、事项范围、MR 角色、个人视图、变化简报入口），`N` 统计非默认项（`wb.project/wb.version/wb.sort!=='urgency'/wb.scope/wb.role/wb.viewId` 等）；搜索框占位去掉 `(/)`（通过 `isNarrowViewport` 绑定 placeholder，`workbench.js` 增加 matchMedia 监听）。
- **看板 ≤700px**：隐藏工具栏内各 `.dd` 与 `.filter-group`，保留搜索 + `筛选 (N)` 按钮 + 统计条横向滚动胶囊；底部面板内复用显示范围、时间范围、项目、排序、类型、快捷筛选。`N` 统计 `statusScope!=='open'`、`boardDays!=='90'`、`filterProject`、`filterTracker!=='*'`、`filterStatus`、`filterAttention`、`search` 等。
- 搜索框占位：`board.js`/`workbench.js` 提供窄屏判断，`index.html:190` 的 `搜索事项… (/)` 与 `:1234` 的 `搜索编号或标题…（按 / 聚焦）` 在窄屏不显示快捷键提示。

### 8.3 看板移动端卡片（`board.css:747-799`）

- **底行流式排布**：现状 grid-template-areas 固定 `"priority due progress"`（`:757`），当优先级为 Normal（`x-show` 隐藏）或截止日为空时，进度仍占第 3 列，出现右侧悬空 `0%`。改为移动端 `.board-row.issue-card` 用 flex 流式：
  ```css
  .board-rows .board-row.issue-card {
    display: flex; flex-wrap: wrap; align-items: center;
    column-gap: 10px; row-gap: 5px; padding: 10px 12px;
  }
  .board-rows .board-tracker { order: 1; }
  .board-rows .board-updated { order: 2; margin-left: auto; }
  .board-rows .board-subject { order: 3; flex: 1 1 100%; flex-wrap: wrap; }
  .board-rows .board-prio, .board-rows .board-due, .board-rows .board-progress { order: 4; }
  .board-rows .board-mrs { order: 5; flex: 1 1 100%; flex-wrap: wrap; }
  ```
  隐藏字段自动收起，不再留空格；`board-subject` 内的顺序保持 `issue-no`、项目 chip、标题、跳工作台按钮（移动端该按钮改为隐藏，见下）。
- **版本头胶囊**：`.v-name` 在 ≤700px 下从 `flex: 1 1 120px`（`:896`）改为 `flex: 0 1 auto; width: fit-content; max-width: 65%;`，让项目名与计数紧随其后。
- **隐藏卡片内跳工作台图标**：≤900px `.board-rows .board-subject .card-wb-btn { display: none; }`（现有 `:775` 的 30px 规则删除）；全屏抽屉顶栏已有“在工作台打开”（`:1497`）。
- 抽屉全屏已有（`board.css:912`）。

### 8.4 触控尺寸与输入

- 最小高度 ≥36px：补齐 `.mr-main`/`.ci-btn`/`.mr-chip.mr-more`（当前移动端 34px，`board.css:790-793`）→ 36px；`.filter-chip` 已 36px；`.wb-mini-btn` 已 36px；`.lp-btn` 已 38/40px；`.wb-row` 无需。
- 输入框字号 16px 已有：`workbench.css:1151`、`board.css:719`；全局查找输入见 `workbench.css:860-866`（检查移动端覆盖，补 16px）。
- 验收：`document.documentElement.scrollWidth === window.innerWidth`（390×844，三个 Tab + 抽屉/覆盖层）。

---

## 9. 键盘交互与术语

### 9.1 快捷键（按现状校准）

| 快捷键 | 现状 | 计划 |
|---|---|---|
| `⌘K` | 已实现，仅 `hasWorkbench`（`board.js:431`） | 保持 |
| `?` | 已实现（`:431-434`），面板 `index.html:1974-1987` | 面板补充新快捷键说明 |
| `Esc` | 已实现（`:406-424`） | 增加关闭移动端详情覆盖层/简报抽屉 |
| `← / →` | Tab 内 `onTabKeydown` 已实现（`board.js:267-281`） | 保持 |
| `↑ / ↓ / j / k` | 仅工作台队列（`board.js:444-451`，`stepWorkbench`） | 评审跟进列表补 `stepReviewLoop`（需 `lpList` ref + 选中项滚动）；看板不强行做 |
| `/` | 工作台/看板搜索框（`:436-450`）；评审跟进没有搜索框，`$refs.search` 不存在时无动作 | 不要在文档声称评审跟进支持 `/`；若需要，P2 给评审跟进左栏加搜索框后再绑定 |

### 9.2 术语词表（含代码落点）

| 场景 | 规范用词 | 现状/改动 |
|---|---|---|
| 功能名 | 评审跟进 | 已是 |
| 开启/暂停/恢复/移除 | 开启跟进 / 暂停跟进 / 恢复跟进 / 移除跟进 | 前端已是；`review-loop-server.js` 的 `lastReason` 仍写“托管/自动收敛”（`:749`、`:952`、`:972`、`:982`、`:1362-1377`），P1 改文案，注意测试 `tests/review-loop.test.js:523` 断言 `/未关闭/`，不要破坏 |
| 分桶 | 需处理 / 处理中 / 已通过 / 已暂停 | 新增“已暂停”（6.2） |
| 看板总计 | 未关闭 | `board.js:503-505`、`index.html:117`、`:1189` |
| 项目下拉默认 | 全部项目 | 看板 `board.js:524-525`、`index.html:1253` 由“所有项目”改 |
| 工作台筛选入口 | 筛选与视图 | `index.html:275` 按钮文案由“视图”改 |
| 无目标版本 | 未规划版本 | `server.js:494` 的 `（无版本）` 及 `board.js:716-717`、`index.html:1395` 同步；代码中无 `[-]` |
| 状态/类型（英文） | 保持英文 | 不改 |

---

## 10. 落地批次（按代码依赖重排）

### Batch 1 · P0 纯前端、低风险（可一次提交）

| 项 | 代码证据 | 改动 |
|---|---|---|
| 琥珀去噪 | `workbench.css:312`、`:480-488`、`:1241` | `.wb-ref`/`.lp-issue-no`/`.wb-inline-code` 改中性（3.4） |
| 字重收口 | `board.css:324`、`workbench.css:62` | 700 → 600 |
| 按钮体系 | `workbench.css:657-671`、`:1105-1106`、`:1442-1443`、`:958-959`、`:1432` | Primary 实心、Secondary 深底、Danger 新样式、登录禁用态；`.wb-mini-btn` 最小高度 28 |
| 顶栏单红点 | `index.html:92-93`、`workbench.js:1536-1540` | 删除灰色计数；红点改为 `reviewLoopCounts.attention`；先完成 6.2 分桶 |
| 分桶与“已暂停” | `workbench.js:1201-1206`、`:1215-1217`、`index.html:903-906` | 按 6.2 精确实现；新增第 5 胶囊；抽纯函数导出测试 |
| 状态色与降级 | `workbench.js:1274-1368`、`:1374-1393` | 冲突/AI 失败改 danger；`paused_human` 保持 danger；`disabled`/`waiting_review` 改 Secondary（模板 `index.html:1046-1052`、`:607-614`、`:1643-1650`） |
| 评审跟进双打 + 路径 | `index.html:1107-1109`、`workbench.js:1445` | 删重复状态 span；运行态去掉 `目录 cwd` |
| 默认模型 | `index.html:946`、`workbench.js:1675-1693` | 默认闭合 + 脏检测禁用 + 去描边覆盖 |
| 列表滚动/文案 | `workbench.js:1234-1240`、`:1288-1299`、`index.html:908` | `lpList` ref + `scrollIntoView({block:'nearest'})`；逗号改 `·` |
| 队列/标签口径 | `workbench.js:875-896` | 标签计数只算当前队列 `activeEntries` |
| 看板逾期 | `board.js:1010-1024` | 新增 `isOverdueCandidate`，修复 `dueClass`/`formatDueDate` |
| 术语/抽屉顶栏 | `index.html:117`、`:275`、`:1189`、`:1253`、`:1281-1305`、`:1481-1505`；`board.js:503-505`、`:524-525`；`server.js:494` | 未关闭/全部项目/筛选与视图/未规划版本；抽屉顶栏单行 + 去重 |
| 单 MR focus 去重 | `index.html:510`、`:1552`、`workbench.js` 新增 `wbShowFocus` | 按 5.3 条件；独立 MR 隐藏 `.wb-mr-title`（`:543`、`:1579`） |
| 看板统计单行 | `index.html:1214`、`board.css:224-265` | 移除 sync-note，桌面 nowrap，组内横向滚动 |

**验收**：`node --test tests/review-loop.test.js` 仍 51/51；`node --check` 全过；手工/无头浏览器检查工作台详情与抽屉两处模板、评审跟进 5 个胶囊、看板逾期标红（构造 `due_date` 过去且未完成工单）。

### Batch 2 · P1 决策透明与结构改造（需要少量后端改动）

| 项 | 依赖 | 改动 |
|---|---|---|
| 统一同步胶囊 | 无后端 | `index.html:146-149` 替换为胶囊 + popover；删除 `:885-888`、`:340`、页脚 `:1922-1929`；扩展 `refreshAll` |
| 顶栏下移看板下拉 | 无后端 | `index.html:109-144` 移到工具栏（含“范围”）；工具栏默认项改“全部项目” |
| 评审跟进五段式 C 区 | 复用 `/api/workbench/discussions` | `paused_human` 评论勾选 + B 按钮联动；`paused_dirty_worktree` 文件预览 + 复制命令；`ci_failed`/`ai_review_failed` job 名+链接 |
| 评论子集修复接口 | **后端** | `review-loop-server.js:1421-1445`、`:1058-1084` 支持 `discussionIds`；`workbench.js:1915-1935` 传参 |
| 长评论 4 行展开 | **后端小改** | `workbench-server.js:149` excerpt 240→1200 + `truncated`；前端 clamp + 展开 |
| 变化简报抽屉 | 无后端 | `index.html:831-857` 改抽屉；保留 `section=brief` URL；`workbench.js:928-937` 调整 |
| 抽屉/详情对齐 | 无后端 | 抽屉顶栏 `⋯` 菜单收拢关注/复制；分支 `+N` 可展开；MR 卡与工作台同步 |
| Runner 离线引导 | 无后端 | `index.html:865-870` 胶囊点击弹命令浮层 |
| 空态 CTA + `noLoop` 标签 | 无后端 | `index.html:1172-1177` + `workbench.js` 标签计算 |
| 术语后端文案 | 无后端 | `review-loop-server.js` 中“托管/自动收敛”改“跟进”，跑单测确认 |

**验收**：新增单测覆盖 `reviewLoopBucket` 纯函数、`human-batch/fix` 子集过滤（传 2 个 id 只修复 2 条；空数组 400；不传保持旧行为）；mock 状态截图覆盖 `paused_human`/`paused_dirty_worktree`/`ci_failed`。

### Batch 3 · P2 结构/移动端/抛光

| 项 | 改动 |
|---|---|
| 移动端全屏覆盖层 | 8.1 工作台 + 评审跟进；隐藏旧纵向拼接规则；返回按钮 |
| 移动端 Bottom Sheet 筛选 | 8.2 单按钮 + 复用 `.dd-popover` 底部样式；占位去快捷键提示 |
| 看板移动端卡片 | 8.3 flex 流式、版本胶囊 fit-content、隐藏卡片跳转图标 |
| 触控尺寸 | 8.4 mr-main/ci-btn/mr-more 36px |
| 全局查找空态 | 4.2 最近查看/待我处理分组、微标+状态点、`⌘↵`、底部提示 |
| 看板单列 sticky 表头 | 7.3 约束：表头移出 `.board-rows`、top 52px、移动隐藏 |
| MR 列 2 个 + CI 描边 + 悬浮图标 | 7.3；`board.js:819-822`、`index.html:1435`、`board.css:513-525`、`:410-420` |
| 结构化脏文件 `dirtyFiles` | 6.5 P2：runner 报告 + server 透传 |
| CI trace 末 3 行 | 6.5 P2：复用 `gitlabGetText` + jobId 缓存 |
| 智能关联 MR→工单 | 5.3 P2：新增 link role + entry 合并，需补测试 |
| 弹层投影 token | 3.1 可选 `--shadow-pop` |

---

## 11. 验收清单（可测断言）

**设计纪律**
- [ ] 全站无 `font-weight:700`；无 11px 以下可读文本（品牌徽标除外）。
- [ ] 搜索 `.wb-ref`/`.lp-issue-no`/`.wb-inline-code` 的计算色：分别为 `--dim`/`--dim`/`#d4d8df`，无琥珀、无边框。
- [ ] 同一详情面板内实心琥珀按钮 ≤1；`wb-focus-button` 不是实心琥珀。
- [ ] 列表选中行竖条为 `--line-strong`，不是 `--accent`。

**计数与状态**
- [ ] 顶栏红点数字 === `reviewLoopCounts.attention` === 左侧“需处理”胶囊数字（同一 DOM 渲染后比对）。
- [ ] 构造 `disabled`、`paused_cancelled`、`converged`、`waiting_review(已处理过)`、`ci_failed`、`paused_human` 六种 item：红点只计 `ci_failed`、`paused_human`、`waiting_review(已处理过)`；`disabled`/`paused_cancelled` 落在“已暂停”；`converged` 落在“已通过”。
- [ ] 工作台队列数字与标签计数：展开长期草稿前后，同一队列的标签计数不跳变（因为只统计 `activeEntries`）。

**工作台 / 抽屉**
- [ ] 单 MR + 已开启评审跟进：`.wb-focus` 不渲染；单 MR 未开启跟进：`.wb-focus` 渲染；多 MR：渲染。
- [ ] 独立 MR 详情：`.wb-mr-title` 不渲染；有关联工单：渲染。
- [ ] 抽屉顶栏在 580px 宽不换行（`scrollWidth <= clientWidth` 且高度单行）；正文状态/项目/版本只出现一次。
- [ ] 工作台与抽屉的同一 MR 卡片改动一致（两处截图比对）。

**看板**
- [ ] 逾期未完成工单截止日计算色为 `--pri-urgent` 且文案含“逾期 N 天”；`Resolved + 100%` 的历史截止日为 `--mute` 无逾期文案。
- [ ] 1440×900 下 `.stats-bar` 高度为单行（`getBoundingClientRect().height` 接近单行高度，无第二行折行）。
- [ ] 无版本分组标题显示“未规划版本”，页面不出现“（无版本）”或“[-]”。
- [ ] 看板类型胶囊 DOM 第一个是“全部”。

**评审跟进**
- [ ] `paused_human` 进入详情自动拉讨论；C 区人类评论默认全选；取消 1 条后按钮变“修复选中的 N-1 条评论”；POST body 含 `discussionIds` 且服务端只把所选人类评论放进 `batch.items`（检查 state 的 `humanBatch` 或 pendingJob 长度；测试中可直接断言）。
- [ ] `paused_dirty_worktree` C 区显示文件预览；“复制清理命令”复制内容与 `worktreeCleanCommand` 一致；主按钮点击先出确认弹窗（已有）。
- [ ] `ci_failed` C 区显示失败 job 名且外链等于 `diagnostics.coreCi.failedJobUrl`。
- [ ] 运行中卡片有 Danger“中止任务”，点击请求的 `jobId` 等于该条 `activeRun.jobId`；卡片不显示绝对路径。
- [ ] 进展行只出现一次状态词（如“已推送 · 12-22 11:10 · …”，不是“已推送 已推送”）。
- [ ] 左侧点选第 10 项时 `.lp-row.selected` 在 `.lp-list` 可视区内（`scrollIntoView nearest`）。
- [ ] “默认模型”初始闭合；未改动时“保存设置”为禁用态；改动后可点且为实心琥珀。

**移动端（390×844）**
- [ ] 工作台/评审跟进首屏是列表；点击条目出现全屏覆盖层；返回后保留筛选与滚动位置。
- [ ] 工作台/看板顶部控件 ≤3 层；`筛选 (N)` 打开底部面板。
- [ ] 看板卡片无悬空 `0%`：隐藏优先级/截止日时进度左对齐紧随前项。
- [ ] `document.documentElement.scrollWidth === window.innerWidth`（三 Tab + 打开抽屉/覆盖层）。
- [ ] 可点控件高度 ≥36px（`mr-main`、`ci-btn`、`mr-more` 重点抽查）。

**自动化基线**
- [ ] `node --test tests/review-loop.test.js` 全绿；新增 bucket / 子集修复 / 脏文件解析测试通过。
- [ ] `node --check server.js workbench-server.js review-loop-server.js review-loop-runner.js board.js workbench.js` 全过。
- [ ] 更新“关于”弹窗构建号（当前 `b1216.24`，`index.html:159`）。

---

## 12. 附录：重复模板与后端字段速查

### 12.1 必须双处同步的模板位置

| 模板 | 工作台详情 | 抽屉 |
|---|---|---|
| 详情顶栏 | `index.html:452-466` | `index.html:1481-1505` |
| 标题/属性/分支 | `468-505` | `1507-1551` |
| 下一步卡片 | `510-534` | `1552-1570` |
| MR 区块 | `536-761` | `1572-1830` |
| MR 卡内评审跟进块 | `570-760` | `1608-1810` |
| 测试与依赖 / 工作区 | `763-829` | `1799-1829` |

> 12/23 修订时已出现过“工作台改了、抽屉漏了”的风险；P0 每项改完都要在两处搜索同名 class/文案确认。

### 12.2 后端现有字段与缺口

| 前端需要 | 现有来源 | 缺口 |
|---|---|---|
| 人类/AI 未解决评论列表 | `GET /api/workbench/discussions`（`workbench-server.js:362-377`）→ `unresolvedDiscussions`（`:134-153`） | 无；但 excerpt 240 字；评审跟进详情未调用 |
| 修复全部评论批次 | `POST /api/review-loop/human-batch/fix` `{key}`（`review-loop-server.js:1421-1445`） | 不支持子集选择（P1 加 `discussionIds`） |
| 脏文件清单 | `item.lastReason` 文本（runner `describeDirtyPreview`，最多 6 条/240 字） | 无结构化数组（P2 `dirtyFiles`） |
| 清理命令 | `worktreeCleanCommand(lastReason, sourceBranch)`（`workbench.js:42-56`） | 无 |
| CI 失败 job 名/链接 | `item.diagnostics.coreCi.failedJobName/failedJobUrl`（`review-loop-server.js:873-878`）；`blockers[].title/url`（`:900-965`） | 无报错摘要/trace（P2 用 `gitlabGetText`，已注入 `server.js:874-883`） |
| AI 审查失败信息 | `diagnostics.aiReviewJob.name/status/url`（`:879-885`） | 无日志摘要 |
| 运行中任务 jobId | `item.activeRun.jobId`（`:1831-1845`）；`/api/review-loop/runner/cancel` 按 jobId 找 `activeJobId`（`:1640-1653`） | 前端 `cancelRunnerJob` 目前只传 `runner.busyJobId`，需支持传 item jobId |
| Runner 最近心跳 | `runner.lastSeenAt`（`:435`） | 无 |
| 默认模型脏检测 | localStorage 持久键（`workbench.js:1675-1693`） | 前端比较即可 |
