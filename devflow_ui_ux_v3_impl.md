# DevFlow UI/UX v3 · 实施修改方案（代码级）

> 配套规范：`devflow_ui_ux_v3.md`（设计口径与验收清单）
> 基线：`main` @ `efd6021`，`node --test tests/review-loop.test.js` 51/51 通过
> 原则：先纯前端 P0 → 少量后端 P1 → 结构与移动端 P2；每批可独立提交、独立回滚。
> 引用行号均为当前 `efd6021` 工作区实测，改完请以实际搜索定位为准。

---

## 0. 批次总览与提交切分

| 批次 | 范围 | 后端改动 | 预估改动面 | 提交建议 |
|---|---|---|---|---|
| **B1** | P0 视觉纪律 + 计数/分桶 + 文案 + 看板逾期 + 抽屉顶栏 | 无 | `index.html` / `workbench.js` / `board.js` / `workbench.css` / `board.css` / `tests` | 1 个 commit（可再拆 CSS 与逻辑两个） |
| **B2** | 统一同步胶囊、看板下拉下沉、评审跟进决策透明区、评论子集修复、长评论展开、简报抽屉、Runner 离线引导、空态 CTA | 2 处（`review-loop-server.js`、`workbench-server.js`） | 上述文件 + `tests` | 3 个 commit：`sync+toolbar` / `loop-evidence` / `brief+runner` |
| **B3** | 移动端覆盖层、Bottom Sheet、看板移动卡片、全局查找空态、sticky 表头、MR 列、结构化字段、CI trace、智能关联 | 3 处（runner/server payload） | 全栈 | 按功能拆 4~5 个 commit |

**每批完成门槛**：`node --check` 全部通过；`node --test tests/review-loop.test.js` 全绿；手工/无头浏览器过一遍对应验收项；`index.html:159` 构建号 +1。

---

# Batch 1 · P0（无后端）

## B1-1 琥珀去噪（编号 / 行内代码）

**文件**：`workbench.css`

```css
/* :312 原：.wb-ref { font-family: var(--mono); color: var(--accent-strong); ... } */
.wb-ref { font-family: var(--mono); color: var(--dim); font-size: 12px; white-space: nowrap; }
a.wb-ref-link { text-decoration: none; }
a.wb-ref-link:hover { color: var(--text); text-decoration: underline; text-underline-offset: 2px; }
```

```css
/* :480-488 原 .wb-inline-code：border + --bg + 琥珀 */
.wb-inline-code {
  padding: 1px 5px;
  border: none;
  border-radius: 4px;
  background: var(--surface-2);
  font-family: var(--mono);
  font-size: 12px;
  color: #d4d8df;
}
```

```css
/* :1241 原 .lp-issue-no：琥珀 */
.lp-issue-no { flex: none; padding: 1px 6px; border: 1px solid var(--line); border-radius: var(--radius-sm); background: var(--surface-2); color: var(--dim); font-size: 12px; line-height: 1.5; }
```

> 保留不动：`.wb-mr-iid`（`:1088` 已 dim）、`.board-issue-no`（`board.css:736` 已 dim）、`.wb-row-reference .wb-ref`（`:302` 已 dim）、`.lp-detail-iid`（`:1468` 已 dim）。

## B1-2 字重收口

- `board.css:324` `.board-group-head`：`font-weight: 700` → `600`
- `workbench.css:62` `.wb-seg-num`：`font-weight: 700` → `600`

## B1-3 按钮四级体系

**`workbench.css`**：

```css
/* :398 .wb-mini-btn：Secondary 化 + 最小高度 */
.wb-mini-btn {
  padding: 2px 7px; min-height: 28px;
  border: 1px solid var(--line); border-radius: var(--radius-sm);
  background: var(--surface-2); color: var(--text);
  font-size: 12px; cursor: pointer;
}
.wb-mini-btn:hover { border-color: var(--line-strong); background: var(--surface-3); }
.wb-mini-btn.danger { background: var(--bad-soft); border-color: rgba(248,113,113,.35); color: var(--bad); }
.wb-mini-btn.danger:hover { border-color: var(--bad-solid); color: var(--bad); }
```

```css
/* :657-671 .wb-loop-primary：描边 → 实心 Primary */
.wb-loop-primary {
  display: inline-flex; align-items: center; justify-content: center;
  padding: 5px 12px; border: 1px solid var(--accent); border-radius: var(--radius-sm);
  background: var(--accent); color: var(--accent-ink);
  font-size: 12px; font-weight: 600; text-decoration: none; cursor: pointer;
}
.wb-loop-primary:hover:not(:disabled) { background: var(--accent-strong); border-color: var(--accent-strong); color: var(--accent-ink); }
.wb-loop-primary:disabled { background: var(--surface-3); border-color: var(--line); color: var(--mute); opacity: 1; cursor: default; }
```

```css
/* :1105-1106 .wb-mini-btn.primary：描边 → 实心 */
.wb-mini-btn.primary { color: var(--accent-ink); border-color: var(--accent); background: var(--accent); font-weight: 600; }
.wb-mini-btn.primary:hover:not(:disabled) { background: var(--accent-strong); border-color: var(--accent-strong); color: var(--accent-ink); }
.wb-mini-btn.primary:disabled { background: var(--surface-3); border-color: var(--line); color: var(--mute); }
```

```css
/* :948-960 .lp-btn：Secondary 深底；新增 .lp-btn.danger；Primary 禁用态 */
.lp-btn {
  display: inline-flex; align-items: center; gap: 5px;
  padding: 5px 10px; border: 1px solid var(--line); border-radius: var(--radius-sm);
  background: var(--surface-2); color: var(--text); font-size: 12px; line-height: 1.4;
  text-decoration: none; cursor: pointer; white-space: nowrap;
  transition: color .12s, border-color .12s, background .12s;
}
.lp-btn:hover:not(:disabled) { border-color: var(--line-strong); background: var(--surface-3); }
.lp-btn.primary { color: var(--accent-ink); border-color: var(--accent); background: var(--accent); font-weight: 600; }
.lp-btn.primary:hover:not(:disabled) { background: var(--accent-strong); border-color: var(--accent-strong); }
.lp-btn.primary:disabled { background: var(--surface-3); border-color: var(--line); color: var(--mute); opacity: 1; }
.lp-btn.danger { background: var(--bad-soft); border-color: rgba(248,113,113,.35); color: var(--bad); }
.lp-btn.danger:hover:not(:disabled) { border-color: var(--bad-solid); color: var(--bad); background: var(--bad-soft); }
.lp-btn:disabled { opacity: .45; cursor: default; }
.lp-btn .ic { width: 13px; height: 13px; }
```

- **删除** `workbench.css:958-959`（`.lp-settings .lp-btn.primary` 的描边覆盖两行）。
- `:1442-1443` `.filter-chip.accent` → 实心：
  ```css
  .filter-chip.accent { background: var(--accent); border-color: var(--accent); color: var(--accent-ink); font-weight: 600; }
  .filter-chip.accent:hover:not(:disabled) { background: var(--accent-strong); border-color: var(--accent-strong); color: var(--accent-ink); }
  .filter-chip.accent:disabled { background: var(--surface-3); border-color: var(--line); color: var(--mute); opacity: 1; }
  ```
- `:1432` `.auth-submit:disabled` → `{ background: var(--surface-3); border-color: var(--line); color: var(--mute); opacity: 1; cursor: default; }`
- `board.css:291` `.filter-chip.active` 保持；`.filter-chip` 是筛选胶囊，不改成深底。

## B1-4 分桶单一来源 + 顶栏单红点

**`workbench.js`**：把分桶规则抽成模块级纯函数（便于单测）并导出。

```js
// 模块顶部（REVIEW_LOOP_STATUS_META 之后）
const REVIEW_LOOP_ATTENTION_STATUSES = new Set([
  'paused_draft', 'paused_conflict', 'paused_human', 'paused_no_worktree',
  'paused_stale_worktree', 'paused_dirty_worktree', 'paused_max_rounds',
  'paused_rebutted', 'paused_confirm_resolve', 'paused_agent', 'paused_timeout',
  'ci_failed', 'ai_review_failed',
]);
function reviewLoopBucketOf(item) {
  const status = String(item?.status || '');
  if (status === 'converged' || status === 'closed') return 'done';
  if (status === 'disabled' || status === 'paused_cancelled') return 'paused';
  if (REVIEW_LOOP_ATTENTION_STATUSES.has(status)) return 'attention';
  if (status === 'waiting_review' && /已处理过/.test(String(item?.lastReason || ''))) return 'attention';
  if (item?.lastError) return 'attention';
  return 'active';
}
```

替换 `workbench.js:1201-1206`：

```js
reviewLoopBucket(item) { return reviewLoopBucketOf(item); },
```

`reviewLoopCounts`（`:1207-1214`）增加 `paused`：

```js
get reviewLoopCounts() {
  const counts = { all: 0, attention: 0, active: 0, done: 0, paused: 0 };
  for (const item of this.reviewLoopList) {
    counts.all += 1;
    counts[reviewLoopBucketOf(item)] += 1;
  }
  return counts;
},
```

`reviewLoopFilterLabel`（`:1215-1217`）加 `paused: '已暂停'`。

`reviewLoopNeedsAttentionCount`（`:1536-1540`）改为单一来源：

```js
get reviewLoopNeedsAttentionCount() { return this.reviewLoopCounts.attention; },
```

**`index.html`**：

- `:92` 删除灰色 `<span class="tab-count num" ...>`；`:93` 改：
  ```html
  <span class="tab-warn num" x-show="reviewLoopNeedsAttentionCount > 0"
        :title="reviewLoopNeedsAttentionCount + ' 项需处理'" x-text="reviewLoopNeedsAttentionCount"></span>
  ```
- `:907` 后追加第 5 个胶囊：
  ```html
  <button class="lp-filter" type="button" :class="{ active: wb.reviewLoop.filter === 'paused' }" @click="wb.reviewLoop.filter = 'paused'">已暂停 <span class="num" x-text="reviewLoopCounts.paused"></span></button>
  ```
- `:908` `.lp-list` 加 `x-ref="lpList"`。

**`tests/review-loop.test.js`**：引入 `reviewLoopBucketOf`（在 `workbench.js` 导出列表追加）并新增用例：六种状态分别断言 `attention/paused/done/active`，其中 `disabled`、`paused_cancelled` → `paused`，`waiting_review`+`lastReason='已处理过'` → `attention`。

## B1-5 状态色与 Secondary 降级

**`workbench.js`**：

1. `REVIEW_LOOP_STATUS_META`（`:15-36`）tone 对齐 v3 6.3：`queued/running` `attention`→`waiting`；`paused_conflict` `attention`→`danger`；`paused_max_rounds` `danger`→`attention`；`ai_review_failed` `attention`→`danger`。
2. `reviewLoopRowStatus`（`:1274-1303`）：
   - `waiting_review`：`tone: /已处理过/.test(reason) ? 'attention' : 'waiting'`
   - `paused_conflict`：tone `danger`
   - `ai_review_failed`：tone `danger`
   - 分隔符：`Draft，待移除`→`Draft · 待移除`、`有人类评论，待人工处理`→`有人类评论 · 待人工处理`、`合并冲突，待处理`→`合并冲突 · 待处理`、`缺 worktree，待准备`→`缺 worktree · 待准备`、`本地分支落后，待同步`→`本地分支落后 · 待同步`、`已达轮数上限`保持、`AI 已回复不改，待确认`→`AI 已回复不改 · 待确认`、`讨论待确认关闭`保持、`执行异常暂停`保持、`执行超时`保持。
3. `reviewLoopHero`（`:1305-1368`）：
   - `paused_conflict` tone `attention`→`danger`
   - `ai_review_failed` tone `attention`→`danger`
   - `waiting_review` 已处理过：detail 改 `推送新提交后自动继续，或手动重检`
   - `disabled`：detail 改 `恢复后继续巡检`（已一致，确认）
4. 新增 Secondary 动作并移出 Primary：
   ```js
   reviewLoopSecondaryLabel(item) {
     if (!item) return '';
     if (item.status === 'disabled') return '恢复跟进';
     if (item.status === 'waiting_review' && /已处理过/.test(String(item.lastReason || ''))) return '重新检查';
     return '';
   },
   runReviewLoopSecondaryAction(item) {
     if (!item) return;
     if (item.status === 'disabled') return this.toggleReviewLoopItemEnabled(item);
     if (item.status === 'waiting_review' && /已处理过/.test(String(item.lastReason || ''))) return this.runReviewLoopKeyNow(item.key || '');
     return undefined;
   },
   ```
   `reviewLoopPrimaryLabel`（`:1374-1393`）删除 `disabled` 与 `waiting_review` 两个分支；`runReviewLoopPrimaryAction`（`:1394-1406`）同步删除这两个分支。

**`index.html`**（三处模板同步）：

- 评审跟进详情（`:1046-1052` 后追加）：
  ```html
  <button class="lp-btn" type="button"
          x-show="Boolean(reviewLoopSecondaryLabel(reviewLoopSelectedItem))"
          :disabled="Boolean(wb.reviewLoop.busy[reviewLoopSelectedItem.key])"
          @click="runReviewLoopSecondaryAction(reviewLoopSelectedItem)"
          x-text="reviewLoopSecondaryLabel(reviewLoopSelectedItem)"></button>
  ```
- 工作台 MR 卡（`:614` 后）与抽屉 MR 卡（`:1650` 后）追加：
  ```html
  <button class="lp-btn" type="button"
          x-show="Boolean(reviewLoopSecondaryLabel(reviewLoopItem(mr)))"
          :disabled="Boolean(wb.reviewLoop.busy[reviewLoopMrKey(mr)])"
          @click="runReviewLoopSecondaryAction(reviewLoopItem(mr))"
          x-text="reviewLoopSecondaryLabel(reviewLoopItem(mr))"></button>
  ```
  > 注意：工作台/抽屉 MR 卡中 `.wb-loop-primary` 现在是实心琥珀；Secondary 用 `.lp-btn`（深底），两者互斥（`reviewLoopSecondaryLabel` 非空时 `reviewLoopPrimaryLabel` 返回空）。

## B1-6 评审跟进双打 / cwd 泄露 / 默认模型

- `index.html:1107-1108`：删除 `.lp-run-status` 那个 `span`（`reviewLoopRunSummary` 首段已含状态词）。
- `workbench.js:1445`：删除 `if (active.cwd) parts.push(...)`；绝对路径继续只在 `index.html:1121-1123` 折叠区展示。
- `index.html:946`：`<details class="lp-settings" x-init="$el.open = !wb.reviewLoop.loaded">` → `<details class="lp-settings">`（默认闭合）。
- `workbench.js` 新增 computed（放在 `saveReviewLoopSettings` 前）：
  ```js
  get reviewLoopSettingsDirty() {
    const rl = this.wb.reviewLoop;
    const read = (key) => (typeof localStorage !== 'undefined' ? localStorage.getItem(key) : '') || '';
    const storedRunner = read(REVIEW_LOOP_RUNNER_KEY);
    const storedAgy = read(REVIEW_LOOP_MODEL_AGY_KEY);
    const storedClaude = read(REVIEW_LOOP_MODEL_CLAUDE_KEY);
    const runner = ['agy', 'claude'].includes(rl.defaultRunnerChoice) ? rl.defaultRunnerChoice : rl.defaultRunner;
    return runner !== (storedRunner || rl.defaultRunner)
      || String(rl.defaultModels?.agy || '').trim() !== storedAgy
      || String(rl.defaultModels?.claude || '').trim() !== storedClaude;
  },
  ```
- `index.html:974`：`<button class="lp-btn primary" ... @click="saveReviewLoopSettings()">` 加 `:disabled="!reviewLoopSettingsDirty"`。

## B1-7 列表滚动与队列/标签口径

- `workbench.js:1234-1240` `selectReviewLoopItem`：
  ```js
  selectReviewLoopItem(key) {
    this.wb.reviewLoop.selectedKey = key;
    this.$nextTick(() => {
      this.$refs.lpList?.querySelector('.lp-row.selected')?.scrollIntoView({ block: 'nearest' });
    });
  },
  ```
  （移动端 `lpDetail.scrollIntoView` 在 B3 覆盖层方案里删除。）
- `workbench.js:875-896` `wbFilterTags`：遍历条件由 `this.wbVisible` 改为“当前队列的活跃项”口径（与 `group.total` 对齐）：
  ```js
  for (const entry of this.wbVisible) {
    if (entry.group !== this.wb.queue) continue;
    if (entry.isStaleDraft && !this.entryHasReviewLoop(entry)) continue;
    if (this.entryHasReviewLoop(entry)) aiLoopCount += 1;
    for (const tag of entry.tags) counts.set(tag.key, (counts.get(tag.key) || 0) + 1);
  }
  ```
  > 不要直接用 `wbQueueGroups` 的 `activeEntries`：带标签筛选时 `activeEntries` 已被标签过滤，会导致多选计数塌缩。

## B1-8 看板逾期着色（真实 Bug）

**`board.js`**：在 `isOpenTask` 后新增 helper，并改 `dueClass`/`formatDueDate`（`:1010-1024`）：

```js
isOverdueCandidate(issue) {
  const status = String(issue?.status || '');
  if (/^closed$/i.test(status)) return false;
  if (/^resolved$/i.test(status) && Number(issue?.done_ratio || 0) >= 100) return false;
  return true;
},
dueClass(issue) {
  if (!this.isOverdueCandidate(issue)) return '';
  const days = this.daysUntilDue(issue.due_date);
  if (days < 0) return 'due-overdue';
  if (days <= 7) return 'due-soon';
  return '';
},
formatDueDate(issue) {
  if (!this.isOverdueCandidate(issue)) return issue.due_date;
  const days = this.daysUntilDue(issue.due_date);
  if (days < 0) return `${issue.due_date} · 逾期 ${Math.abs(days)} 天`;
  if (days === 0) return '今天到期';
  if (days === 1) return '明天到期';
  if (days <= 7) return `${days} 天后到期`;
  return issue.due_date;
},
```

> `isOpenTask` 保留给 `issueAttention`（快捷筛选计数）使用，不要改它的语义。`due-overdue` 样式已存在（`board.css:466`）。工单详情 `index.html:489`、`:1530` 复用 `dueClass/formatDueDate`，会同步生效。

## B1-9 术语统一

| 位置 | 现状 | 改为 |
|---|---|---|
| `index.html:117` | `{v:'open',l:'进行中'}` | `{v:'open',l:'未关闭'}` |
| `index.html:1189` | `statusScope==='open' ? '进行中'` | `'未关闭'` |
| `board.js:503-505` | `open: '进行中'` | `open: '未关闭'` |
| `index.html:1253` | `所有项目` | `全部项目` |
| `board.js:524-525` | 默认 `'所有项目'`（两处） | `'全部项目'` |
| `index.html:275` | `<span class="dd-val">视图</span>` | `筛选与视图` |
| `server.js:494` | `'（无版本）'` | `'未规划版本'` |
| `board.js:716-717` | `'（无版本）'`（两处） | `'未规划版本'` |
| `index.html:1395` | `group.name === '（无版本）'` | `'未规划版本'` |

> `server.js` 改完注意 `board.js` 排序/展示联动；grep 全仓确认无残留 `（无版本）`。`review-loop-server.js` 中“托管/自动收敛”文案放 B2-9。

## B1-10 单 MR「下一步」去重 + 独立 MR 隐藏重复标题

**`workbench.js`** 新增方法（放在 `reviewLoopItem` 附近）：

```js
wbShowFocus(entry) {
  if (!entry || (!entry.actions.length && !entry.waits.length)) return false;
  const open = (entry.mrs || []).filter((mr) => mr.state === 'opened');
  if (entry.issue && open.length === 1 && this.reviewLoopItem(open[0])) return false;
  return true;
},
```

**`index.html`**：

- `:510` 与 `:1552`：`x-show="entry.actions.length || entry.waits.length"` → `x-show="wbShowFocus(entry)"`。
- `:543` 与 `:1579` `.wb-mr-title` 加 `x-show="Boolean(entry.issue)"`（独立 MR 的 `h3` 已是同一标题；有关联工单时 MR 标题是不同信息，保留）。
- `.wb-focus-button` 保持描边（`workbench.css:428-439`），不改实心。

## B1-11 看板统计条单行

- `index.html:1214`：删除 `<span class="sync-note" ...>`。
- `board.css`：`.stats-bar`（`:224`）`flex-wrap: wrap` → `nowrap`；`.stat-group`（`:236`）加 `flex-wrap: nowrap; overflow-x: auto; min-width: 0; scrollbar-width: none;`（`.stat-group::-webkit-scrollbar { display: none; }`）；`.stat-side`（`:252`）加 `min-width: 0; flex-wrap: nowrap;`。移动端 `@media (max-width:700px)` 的 `.stats-bar { flex-wrap: wrap }`（`:871`）保留覆盖。

## B1-12 抽屉顶栏重构（单行、去重）

**`index.html:1481-1505`** 替换为：

```html
<div class="drawer-bar">
  <div class="wb-detail-reference">
    <a class="wb-ref wb-ref-link" x-show="workbenchEntryUrl(entry)" :href="workbenchEntryUrl(entry)" target="_blank" rel="noreferrer"
       :title="entry.issue ? '在 Redmine 打开 ' + entry.label : '在 GitLab 打开 ' + entry.label" x-text="entry.label"></a>
    <span class="wb-ref" x-show="!workbenchEntryUrl(entry)" x-text="entry.label"></span>
  </div>
  <div class="wb-actions">
    <a class="wb-link wb-action-link" x-show="workbenchEntryUrl(entry)" :href="workbenchEntryUrl(entry)" target="_blank" rel="noreferrer" x-text="entry.issue ? '打开 Redmine' : '打开 GitLab'"></a>
    <button class="filter-chip" type="button" x-show="hasWorkbench && entry.issue" @click="openIssueInWorkbench(entry.issue)">在工作台打开</button>
    <details class="wb-loop-more">
      <summary class="wb-quiet-link" aria-label="更多操作" title="更多操作">⋯</summary>
      <div class="wb-loop-more-menu">
        <button class="wb-quiet-link" type="button" :aria-pressed="isWorkbenchFollowed(entry.ref)" @click="toggleWorkbenchFollow(entry.ref)"
                x-text="isWorkbenchFollowed(entry.ref) ? '取消关注' : '关注'"></button>
        <button class="wb-quiet-link" type="button" @click="copyWorkbenchContext(entry)">复制上下文</button>
      </div>
    </details>
    <button class="modal-close" type="button" aria-label="关闭详情抽屉" @click="closeDrawer()">×</button>
  </div>
</div>
```

**`workbench.css`** 追加：

```css
.drawer-bar { flex-wrap: nowrap; }
.drawer-bar .wb-detail-reference { min-width: 0; flex: 1 1 auto; }
.drawer-bar .wb-actions { flex-wrap: nowrap; align-items: center; flex: none; }
.wb-detail-bar .wb-link.wb-action-link,
.drawer-bar .wb-link.wb-action-link {
  display: inline-flex; align-items: center; min-height: 28px; padding: 4px 10px;
  border: 1px solid var(--line); border-radius: var(--radius-sm);
  background: var(--surface-2); color: var(--text); text-decoration: none; white-space: nowrap;
}
.wb-detail-bar .wb-link.wb-action-link:hover,
.drawer-bar .wb-link.wb-action-link:hover { border-color: var(--line-strong); background: var(--surface-3); }
```

**`index.html:459`**（工作台详情顶栏）同样给 `打开 Redmine` 链接加 `wb-action-link` 类，保持两处一致。抽屉正文的 `:1514-1516`（项目/版本）与 `:1521-1536`（属性条）保留，已不再与顶栏重复。

---

# Batch 2 · P1（含少量后端）

## B2-1 统一同步胶囊

- **`index.html:146-149`** 替换为胶囊按钮（`class="sync-pill"`），点击 `refreshAll(true)`，`:disabled="syncing"`，文案 `syncing ? '同步中' : (overview?.fetchedAt ? formatSyncTime(overview.fetchedAt) : '同步')`，`:title="syncDetailTitle"`。
- **`board.js`** 新增 computed：
  ```js
  get syncDetailTitle() {
    const t = (v) => (v ? this.formatSyncTime(v) : '—');
    return 'Redmine ' + t(this.overview?.fetchedAt) + ' · GitLab ' + t(this.mrStatus?.fetchedAt)
      + ' · Runner ' + t(this.wb?.reviewLoop?.runner?.lastSeenAt);
  },
  ```
- **`board.js:355-363`** `refreshAll`：
  ```js
  refreshAll(force) {
    if (this.syncing) return;
    if (this.tab === 'workbench') {
      this.refreshWorkbench(force);
      if (this.hasWorkbench) this.loadReviewLoopState();
      return;
    }
    this.loadMrs(force);
    if (this.hasWorkbench) this.loadReviewLoopState();
    this.loadOverview(force);
  },
  ```
- **删除**：`index.html:885-888`（评审跟进刷新按钮）、`:340`（`.wb-sync`）、`:1923-1929`（页脚）。保留 `:351` 与 `:1913` 的局部重试。
- **`workbench.css`** 新增 `.sync-pill`（`display:inline-flex; align-items:center; gap:6px; min-height:30px; padding:4px 9px; border:1px solid var(--line); border-radius:var(--radius-sm); background:var(--surface-2); color:var(--text); font-size:12px;`）。

## B2-2 看板下拉下沉工具栏

- 将 `index.html:109-126`（`hdr-scope`）与 `:128-144`（`hdr-bdays`）整块移入 `:1229` 的 `.toolbar` 内、搜索框之前；去掉 `x-show="tab==='board'"`（工具栏本身仅在 board 渲染）；`hdr-bdays` 保留 `x-show="statusScope!=='open'"`；选项 `未关闭/全部/已关闭`（B1-9 已改）。
- `:1253` 默认项改“全部项目”；`board.js:524-525` 同步。

## B2-3 评审跟进五段式 C 区（决策透明）

**状态**：`workbench.js` 的 `wb.reviewLoop` 初始化（`:414-433` 附近）增加 `humanPick: {}`。

**方法**：

```js
reviewLoopDiscussionsKey(item) {
  return this.workbenchMrKey(this.reviewLoopItemAsMr(item));
},
reviewLoopHumanDiscussions(item) {
  const key = this.reviewLoopDiscussionsKey(item);
  const list = this.wb.discussions[key];
  if (Array.isArray(list)) return list.filter((d) => !d.isAiReview);
  return null; // 未加载
},
reviewLoopHumanSelectedIds(item) {
  const key = this.reviewLoopDiscussionsKey(item);
  const list = this.reviewLoopHumanDiscussions(item) || [];
  const all = list.map((d) => d.discussionId || String(d.id));
  const picked = this.wb.reviewLoop.humanPick[key];
  if (Array.isArray(picked)) return all.filter((id) => picked.includes(id));
  return all; // 默认全选
},
toggleReviewLoopHumanPick(item, id) {
  const key = this.reviewLoopDiscussionsKey(item);
  const all = (this.reviewLoopHumanDiscussions(item) || []).map((d) => d.discussionId || String(d.id));
  const current = this.reviewLoopHumanSelectedIds(item);
  const next = current.includes(id) ? current.filter((x) => x !== id) : [...current, id];
  this.wb.reviewLoop.humanPick[key] = next;
},
ensureReviewLoopDiscussions(item) {
  if (!item || item.status !== 'paused_human') return;
  const mr = this.reviewLoopItemAsMr(item);
  const key = this.workbenchMrKey(mr);
  if (this.wb.discussions[key] !== undefined || this.wb.discussionBusy[key] || this.wb.discussionErrors[key]) return;
  this.loadWorkbenchDiscussions(mr, true);
},
```

`reviewLoopPrimaryLabel` 的 `paused_human` 分支：

```js
if (item.status === 'paused_human') {
  const loaded = this.reviewLoopHumanDiscussions(item);
  const count = loaded ? this.reviewLoopHumanSelectedIds(item).length : this.reviewLoopBatchCount(item);
  return count > 0 ? `修复选中的 ${count} 条评论` : '';
},
```

`runReviewLoopPrimaryAction` 的 `paused_human` 分支：

```js
if (item.status === 'paused_human') {
  const loaded = this.reviewLoopHumanDiscussions(item);
  const ids = loaded ? this.reviewLoopHumanSelectedIds(item) : undefined;
  if (loaded && !ids.length) return undefined;
  return this.fixReviewLoopHumanBatch(key, ids);
},
```

`fixReviewLoopHumanBatch(key, discussionIds)`（`:1915-1935`）请求体：

```js
body: { key, ...(Array.isArray(discussionIds) && discussionIds.length ? { discussionIds } : {}) },
```

**模板**（`index.html`，插入在 `:1055` 之后、错误行之前）：

```html
<div class="lp-evidence" x-show="['paused_human','paused_dirty_worktree','ci_failed','ai_review_failed'].includes(reviewLoopSelectedItem.status)">
  <!-- paused_human -->
  <template x-if="reviewLoopSelectedItem.status === 'paused_human'">
    <div class="lp-evidence-block">
      <p class="lp-evidence-title">待处理人类评论
        <span class="lp-muted" x-show="reviewLoopHumanDiscussions(reviewLoopSelectedItem)?.length"
              x-text="'· 已选 ' + reviewLoopHumanSelectedIds(reviewLoopSelectedItem).length + ' / ' + reviewLoopHumanDiscussions(reviewLoopSelectedItem).length"></span>
      </p>
      <p class="lp-muted" x-show="wb.discussionBusy[reviewLoopDiscussionsKey(reviewLoopSelectedItem)]">加载评论中…</p>
      <p class="lp-action-reason" x-show="wb.discussionErrors[reviewLoopDiscussionsKey(reviewLoopSelectedItem)]"
         x-text="wb.discussionErrors[reviewLoopDiscussionsKey(reviewLoopSelectedItem)]"></p>
      <template x-for="d in (reviewLoopHumanDiscussions(reviewLoopSelectedItem) || [])" :key="d.discussionId || d.id">
        <label class="lp-evidence-row">
          <input type="checkbox" :checked="reviewLoopHumanSelectedIds(reviewLoopSelectedItem).includes(d.discussionId || String(d.id))"
                 @change="toggleReviewLoopHumanPick(reviewLoopSelectedItem, d.discussionId || String(d.id))">
          <span class="lp-evidence-author mono" x-text="'@' + (d.author || 'reviewer')"></span>
          <span class="lp-evidence-text" x-text="d.excerpt"></span>
        </label>
      </template>
      <p class="lp-muted" x-show="(reviewLoopHumanDiscussions(reviewLoopSelectedItem) || []).length === 0 && !wb.discussionBusy[reviewLoopDiscussionsKey(reviewLoopSelectedItem)]">
        暂无人类评论，可重新检查或到 MR 查看
      </p>
      <p class="lp-muted" x-show="Number(reviewLoopSelectedItem.diagnostics?.discussions?.aiCount || 0) > 0"
         x-text="'另有 ' + (reviewLoopSelectedItem.diagnostics?.discussions?.aiCount || 0) + ' 条 AI 评论将自动处理'"></p>
    </div>
  </template>
  <!-- paused_dirty_worktree -->
  <template x-if="reviewLoopSelectedItem.status === 'paused_dirty_worktree'">
    <div class="lp-evidence-block">
      <p class="lp-evidence-title">未提交改动（预览）</p>
      <template x-for="line in reviewLoopDirtyPreviewLines(reviewLoopSelectedItem)" :key="line">
        <p class="lp-evidence-file mono" x-text="line"></p>
      </template>
      <p class="lp-muted">最多显示 6 项；完整清单见终端清理命令。</p>
    </div>
  </template>
  <!-- ci_failed / ai_review_failed -->
  <template x-if="reviewLoopSelectedItem.status === 'ci_failed' || reviewLoopSelectedItem.status === 'ai_review_failed'">
    <div class="lp-evidence-block">
      <p class="lp-evidence-title" x-text="reviewLoopSelectedItem.status === 'ci_failed' ? '失败 Job' : 'AI 审查 Job'"></p>
      <p class="lp-evidence-file" x-text="reviewLoopFailureJobText(reviewLoopSelectedItem)"></p>
    </div>
  </template>
</div>
```

新增三个小 helper：

```js
reviewLoopDirtyPreviewLines(item) {
  const raw = String(item?.lastReason || '');
  const idx = raw.indexOf('：');
  if (idx < 0) return [];
  return raw.slice(idx + 1).split('；').map((s) => s.trim()).filter(Boolean).slice(0, 6);
},
reviewLoopFailureJobText(item) {
  const ci = item?.diagnostics?.coreCi;
  const ai = item?.diagnostics?.aiReviewJob;
  if (item?.status === 'ci_failed') return [ci?.failedJobName || '流水线失败', ci?.failedJobUrl ? '查看 ↗' : ''].filter(Boolean).join(' · ');
  return [ai?.name || 'web-ai-review', ai?.status || '', ai?.url ? '查看 ↗' : ''].filter(Boolean).join(' · ');
},
reviewLoopFailureJobUrl(item) {
  return item?.status === 'ci_failed' ? (item?.diagnostics?.coreCi?.failedJobUrl || '') : (item?.diagnostics?.aiReviewJob?.url || '');
},
```

模板中的“查看 ↗”改为 `<a class="wb-link" :href="reviewLoopFailureJobUrl(reviewLoopSelectedItem)" target="_blank" rel="noreferrer">查看 ↗</a>`（无 url 时隐藏）。

`x-effect` 触发加载：给 `.lp-detail-inner`（`index.html:981`）加 `x-effect="reviewLoopSelectedItem && ensureReviewLoopDiscussions(reviewLoopSelectedItem)"`。

**CSS**（`workbench.css` 追加）：

```css
.lp-evidence { display: grid; gap: 8px; }
.lp-evidence-block { display: grid; gap: 5px; padding: 10px 12px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--surface-2); }
.lp-evidence-title { margin: 0; font-size: 12px; font-weight: 600; color: var(--text); }
.lp-evidence-row { display: grid; grid-template-columns: 16px 110px minmax(0, 1fr); gap: 8px; align-items: start; font-size: 12px; color: var(--dim); cursor: pointer; }
.lp-evidence-author { color: var(--mute); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.lp-evidence-text { color: var(--dim); overflow-wrap: anywhere; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
.lp-evidence-file { margin: 0; font-size: 12px; color: var(--text); overflow-wrap: anywhere; }
```

**状态卡左色条**（`workbench.css` 追加）：

```css
.lp-state-card[data-tone="danger"] { border-left: 3px solid var(--bad); }
.lp-state-card[data-tone="attention"] { border-left: 3px solid var(--pri-high); }
.lp-state-card[data-tone="waiting"] { border-left: 3px solid var(--teal); }
.lp-state-card[data-tone="good"] { border-left: 3px solid var(--ok); }
.lp-state-card[data-tone="neutral"] { border-left: 3px solid var(--mute); }
```

## B2-4 评论子集修复（后端）

**`review-loop-server.js`**：

1. `evaluateManagedMr` 签名（`:698`）：
   ```js
   async function evaluateManagedMr(entry, { forceDispatch = false, fixHumanComments = false, humanDiscussionIds = null } = {}) {
   ```
2. `:1058-1062` 的 `fixHumanComments` 块：
   ```js
   if (fixHumanComments) {
     const snapshot = analyzeDiscussions(discussions, userId, aiUser);
     const picked = Array.isArray(humanDiscussionIds) && humanDiscussionIds.length
       ? new Set(humanDiscussionIds.map((v) => String(v || '').trim()).filter(Boolean))
       : null;
     const humanItems = picked ? snapshot.humanItems.filter((item) => picked.has(item.discussionId)) : snapshot.humanItems;
     const targets = batchTargetsFromStats({ ...snapshot, humanItems });
     ...
   ```
3. 路由 `:1421-1445`：解析并校验：
   ```js
   let humanDiscussionIds = null;
   if (body.discussionIds !== undefined) {
     if (!Array.isArray(body.discussionIds) || !body.discussionIds.length
       || body.discussionIds.some((v) => typeof v !== 'string' || !v.trim())) {
       return sendJson(res, 400, { error: 'discussionIds 需要是非空的评论 ID 数组' });
     }
     humanDiscussionIds = body.discussionIds;
   }
   ...
   await evaluateManagedMr(entry, { fixHumanComments: true, humanDiscussionIds });
   ```
4. 测试（`tests/review-loop.test.js`）：沿用现有 human-batch 测试的 mock 结构，新增：
   - 传 `discussionIds: [human-1]` 时 `pendingJob.targetDiscussions` / `humanBatch.count` 只含该人类评论（+ AI 评论若存在，按现有 `batchTargetsFromStats` 行为断言）；
   - 传 `[]` 或非数组 → 400；
   - 不传 → 与旧用例完全一致。

> 说明：`batchTargetsFromStats` 仍会把 `actionableAiItems` 并入批次，所以“修复选中的 N 条”只统计人类评论；`lastReason` 里的总条数会含 AI，这是现有设计，保持一致。

## B2-5 长评论 4 行展开

- **`workbench-server.js:149`**：
  ```js
  const body = String(first.body || '').trim();
  const excerpt = body.slice(0, 1200);
  // 返回对象增加：
  excerpt,
  truncated: body.length > 1200,
  ```
  （`tests` 中若有断言 excerpt 240 的需同步检查，`grep -n "240" tests` 确认。）
- **`workbench.css`**：
  ```css
  .wb-disc-body.is-clamped { display: -webkit-box; -webkit-line-clamp: 4; -webkit-box-orient: vertical; overflow: hidden; }
  ```
- **`workbench.js`**：状态 `wb.expandedDiscussions = {}`；方法：
  ```js
  toggleDiscussionExpanded(id) { this.wb.expandedDiscussions[id] = !this.wb.expandedDiscussions[id]; },
  isDiscussionExpanded(id) { return Boolean(this.wb.expandedDiscussions[id]); },
  ```
- **`index.html`**（两处：`:756` 工作台、`:1792` 抽屉）：
  - `.wb-disc-body` 加 `:class="{ 'is-clamped': discussion.truncated && !isDiscussionExpanded(discussion.id) }"`。
  - 在 `.wb-discussion` 内、`.wb-disc-body` 后追加（锚点内用 span 避免非法嵌套）：
    ```html
    <span class="wb-quiet-link" role="button" tabindex="0" x-show="discussion.truncated"
          @click.prevent.stop="toggleDiscussionExpanded(discussion.id)"
          @keydown.enter.prevent.stop="toggleDiscussionExpanded(discussion.id)"
          x-text="isDiscussionExpanded(discussion.id) ? '收起' : '展开全文'"></span>
    ```

## B2-6 变化简报改右侧抽屉

- **`index.html`**：
  - `:831` `x-if="wb.section === 'brief'"` 整块移出队列区，改为在 `container` 末尾（`:1921` 附近）渲染：
    ```html
    <div class="drawer-overlay" x-show="wb.section === 'brief'" x-cloak @click.self="wb.section = 'queue'">
      <aside class="drawer-panel" role="dialog" aria-modal="true" aria-label="变化简报">
        <div class="drawer-bar">
          <div class="wb-detail-reference"><span class="wb-ref">变化简报</span></div>
          <div class="wb-actions"><button class="modal-close" type="button" aria-label="关闭变化简报" @click="wb.section = 'queue'">×</button></div>
        </div>
        <div class="drawer-scroll"><section class="wb-brief">…原内容…</section></div>
      </aside>
    </div>
    ```
  - 队列区（`:355`）的 `x-if="wb.section === 'queue'"` 改为始终渲染（删除该 `x-if` 或恒真），背后队列不再被替换。
  - 工具栏按钮 `:336-339` 逻辑不变（`wb.section` 切换即开合抽屉）；文案仍“变化简报”。
- **`workbench.js:928-937`** `showWorkbenchQueue` 里的 `this.wb.section = 'queue'` 保留（切队列时关闭抽屉，符合预期）；`syncUrl`（`board.js:222`）不变，旧 `section=brief` 链接仍可直达抽屉。
- **`workbench.css`**：`.wb-brief` 去掉 `border/radius/background`（抽屉已提供容器）；`@media` 下的移动端 `.wb-brief` 规则同步清理。

## B2-7 分支 `+N` 可展开

- **`workbench.js`**：
  ```js
  wbEntryBranches(entry) {
    if (!entry) return [];
    return [...new Set([entry.issue?.branch, ...(entry.mrs || []).map((mr) => mr.source_branch)].filter(Boolean))];
  },
  ```
  状态 `wb.branchExpanded = false`，方法 `toggleEntryBranches() { this.wb.branchExpanded = !this.wb.branchExpanded; }`。
- **`index.html:498-505` 与 `:1540-1547`**：`wbEntryBranch(entry)` 文本改为：
  ```html
  <template x-for="br in (wb.branchExpanded ? wbEntryBranches(entry) : wbEntryBranches(entry).slice(0, 1))" :key="br">
    <span class="wb-branch-chip"><svg class="ic ic-s"><use href="#i-mr"/></svg><code x-text="br"></code></span>
  </template>
  <button class="wb-mini-btn" type="button" x-show="wbEntryBranches(entry).length > 1"
          @click="toggleEntryBranches()"
          x-text="wb.branchExpanded ? '收起' : '+' + (wbEntryBranches(entry).length - 1)"></button>
  ```
  复制分支按钮保留（复制全部或首个，保持现有 `entry.issue?.branch || entry.mrs[0]?.source_branch`）。

## B2-8 Runner 离线引导

- **`index.html:865-870`**：把 `.lp-runner-pill` 包进 `<div class="dd">`，`@click="toggleMenu('lp-runner')"`，下方 `.dd-popover`：
  ```html
  <div class="dd-popover" role="dialog" aria-label="启动 Runner" x-show="isMenuOpen('lp-runner')" x-cloak>
    <p class="wb-muted">本机 Runner 未上报心跳（最近 <span class="mono" x-text="wb.reviewLoop.runner?.lastSeenAt ? formatDateTime(wb.reviewLoop.runner.lastSeenAt) : '从未'"></span>）。在项目目录执行：</p>
    <div class="wb-cmd-row"><code class="mono">bash runner-service.sh start</code><button class="wb-mini-btn" type="button" @click="copyWorkbenchText('bash runner-service.sh start')">复制</button></div>
    <div class="wb-cmd-row"><code class="mono">bash runner-service.sh install</code><button class="wb-mini-btn" type="button" @click="copyWorkbenchText('bash runner-service.sh install')">复制</button></div>
    <div class="wb-cmd-row"><code class="mono">node review-loop-runner.js</code><button class="wb-mini-btn" type="button" @click="copyWorkbenchText('node review-loop-runner.js')">复制</button></div>
    <p class="wb-muted">首次使用需在项目目录创建 `.runner.env`（REVIEW_LOOP_TOKEN / REVIEW_LOOP_URL）。</p>
  </div>
  ```
  仅在 `!runner?.online` 时点击弹层；在线时保持纯展示胶囊。`copyWorkbenchText` 已存在。

## B2-9 术语（服务端文案）

`review-loop-server.js` 中把“托管/自动收敛”替换为“跟进”：

| 行 | 原文 | 改后 |
|---|---|---|
| 749 | `MR 已处于 ${mr.state} 状态，已停止托管` | `…已停止跟进` |
| 952 | `去掉 Draft 标记并触发新流水线后继续自动收敛` | `…后继续跟进` |
| 972 | `MR 仍为 Draft，已暂停自动收敛；…` | `MR 仍为 Draft，已暂停跟进；…` |
| 982 | `…已暂停自动收敛；…` | `…已暂停跟进；…` |
| 1362 | `已手动暂停托管` | `已手动暂停跟进` |
| 1366 | `已启用托管，正在检查状态` | `已开启跟进，正在检查状态` |
| 1377 | `已开启托管，正在检查 CI 与讨论状态…` | `已开启跟进，正在检查 CI 与讨论状态…` |
| 1406/1424 | `未找到该托管 MR` | `未找到该跟进 MR` |
| 1425 | `托管已暂停，请先恢复托管` | `跟进已暂停，请先恢复跟进` |

改完 grep `托管|自动收敛` 确认 `review-loop-server.js` 清零（`tests` 仅注释含该词，不影响断言）。

## B2-10 空态 CTA + “未开启跟进”标签

- **`workbench.js`**：`WORKBENCH_TAGS` 增加 `noLoop: { label: '未开启跟进', tone: 'waiting' }`；`wbFilterTags`：
  ```js
  let noLoopCount = 0;
  for (const entry of this.wbVisible) {
    if (entry.group !== this.wb.queue) continue;
    if (entry.isStaleDraft && !this.entryHasReviewLoop(entry)) continue;
    if (this.entryHasReviewLoop(entry)) aiLoopCount += 1;
    else if ((entry.mrs || []).some((mr) => mr.state === 'opened')) noLoopCount += 1;
    ...
  }
  // 列表构建循环里跳过 noLoop（像 task 一样按需显示）：
  if (key === 'noLoop') continue;
  // 在 aiLoop 之后 push：
  if (noLoopCount > 0 || selected.includes('noLoop')) list.push({ ...WORKBENCH_TAGS.noLoop, key: 'noLoop', count: noLoopCount });
  ```
  `entryMatchesTags` 增加：
  ```js
  if (selected.includes('noLoop') && !this.entryHasReviewLoop(entry) && (entry.mrs || []).some((mr) => mr.state === 'opened')) return true;
  ```
  新增方法：
  ```js
  goWorkbenchPickMr() {
    this.switchTab('workbench');
    this.showWorkbenchQueue('action');
    this.wb.tags = ['noLoop'];
  },
  ```
- **`index.html:1172-1177`** 空态卡片增加按钮：
  ```html
  <button class="lp-btn primary" type="button" x-show="!reviewLoopList.length" @click="goWorkbenchPickMr()">前往工作台选择 MR →</button>
  ```

---

# Batch 3 · P2（结构 / 移动端 / 抛光）

## B3-1 移动端全屏详情覆盖层

- **`workbench.js`**：`wb` 初始状态加 `mobileDetailOpen: false`；`selectWorkbench` 的 `:1016-1017` 改为：
  ```js
  if (typeof matchMedia === 'function' && matchMedia('(max-width: 900px)').matches) {
    this.wb.mobileDetailOpen = true;
  }
  ```
  新增：
  ```js
  closeWorkbenchMobileDetail() { this.wb.mobileDetailOpen = false; },
  ```
- **`workbench.css`**（在 `@media (max-width:900px)` 内）：
  ```css
  .wb-detail { display: none; }
  .wb-layout.wb-mobile-detail-open .wb-detail {
    display: flex; position: fixed; inset: 0; z-index: 110;
    background: var(--surface); border-radius: 0; overflow: hidden;
  }
  .wb-mobile-back { display: inline-flex; }
  ```
  桌面默认 `.wb-mobile-back { display: none; }`。
- **`index.html`**：`.wb-layout` 加 `:class="{ 'wb-mobile-detail-open': wb.mobileDetailOpen }"`；`.wb-detail-bar`（`:452`）最左加：
  ```html
  <button class="lp-btn wb-mobile-back" type="button" @click="closeWorkbenchMobileDetail()">← 返回列表</button>
  ```
- **评审跟进**：`wb.reviewLoop` 加 `mobileDetailOpen: false`；`selectReviewLoopItem` 窄屏置 `true`（删除原 `scrollIntoView`）；新增 `closeReviewLoopMobileDetail()`；`.lp-layout` 加 `:class="{ 'mobile-detail-open': wb.reviewLoop.mobileDetailOpen }"`；`.lp-detail-head`（`:982`）最左加 `← 返回列表` 按钮；CSS 同构：
  ```css
  .lp-detail { display: none; }
  .lp.mobile-detail-open .lp-detail { display: flex; position: fixed; inset: 0; z-index: 110; background: var(--surface); border-radius: 0; overflow: hidden; }
  ```
  移动端旧拼接规则（`workbench.css:1127-1136` 的 `.lp-side { max-height: 360px }`、`:1245-1256` 的 `max-height: min(48dvh,460px)`、`scroll-margin-top`）删除/改写。
- 覆盖层打开时可选 `body` 锁滚动；`Esc` 在 `board.js:406-424` 增加关闭移动端覆盖层分支（优先于其他）。

## B3-2 移动端首屏减负 + Bottom Sheet 筛选

- **`board.js`**：新增 `narrowViewport: false`（`matchMedia('(max-width: 700px)')` 监听），模板里用 `narrowViewport` 切 placeholder：
  - `index.html:193` → `:placeholder="narrowViewport ? '搜索事项…' : '搜索事项… (/)'"`
  - `index.html:1234` → `:placeholder="narrowViewport ? '搜索编号或标题…' : '搜索编号或标题…（按 / 聚焦）'"`
- **工作台 ≤700px**：`.wb-controls` 内各 `.dd`、`筛选与视图`、`变化简报`、`重置` 加 `class="wb-mobile-hide"`（CSS `@media (max-width:700px){ .wb-mobile-hide{display:none} }`），新增按钮：
  ```html
  <button class="filter-chip wb-mobile-filter" type="button" @click="toggleMenu('wb-filter-sheet')">
    筛选<span x-show="wbMobileFilterCount > 0" x-text="' (' + wbMobileFilterCount + ')'"></span>
  </button>
  ```
  底部 `.dd-popover`（`x-show="isMenuOpen('wb-filter-sheet')"`）内放项目/版本/排序/事项范围/MR 角色/个人视图/变化简报入口（复用同一批 `wb.*` 绑定，不复制逻辑：可将原 `.dd` 块移入该 popover，桌面用 CSS 展示在工具栏——更简单的是移动端 popover 内直接复用原控件 DOM 的同一份模板，桌面隐藏该 popover 按钮）。
  `wbMobileFilterCount`：
  ```js
  get wbMobileFilterCount() {
    const wb = this.wb;
    return [wb.project, wb.version, wb.sort !== 'urgency', wb.scope !== 'all', wb.role, wb.viewId].filter(Boolean).length;
  },
  ```
- **看板 ≤700px**：工具栏 `.dd` 与 `.filter-group` 加 `brd-mobile-hide`，新增 `筛选 (N)` 按钮 + 底部 popover 承载 显示/范围/项目/排序/类型/快捷筛选；`brdMobileFilterCount` 统计 `statusScope!=='open'`、`boardDays!=='90'`、`filterProject`、`filterTracker!=='*'`、`filterStatus`、`filterAttention`、`search`。
- 底部面板样式直接复用 `board.css:838-865` 的 `.dd-menu/.dd-popover` 移动端 fixed 规则。

## B3-3 看板移动端卡片

`board.css` 的 `@media (max-width:900px)`（`:747-799`）把 `.board-rows .board-row.issue-card` 的 grid-template-areas 改为 flex：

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
.board-rows .board-subject .card-wb-btn { display: none; }
```

版本头 `.v-name`（`board.css:896`）：`flex: 1 1 120px` → `flex: 0 1 auto; width: fit-content; max-width: 65%;`。

## B3-4 触控尺寸

- `board.css:790-793`：`.mr-main`、`.ci-btn`、`.mr-chip.mr-more` 的 `min-height: 34px` → `36px`。
- 全局查找输入移动端字号 16px（`workbench.css:860` 附近 `@media` 补 `.wb-palette-input input { font-size: 16px; }`）。

## B3-5 全局查找空态与键盘

- **`workbench.js`**：`wb.state` 增加 `recentViews: []`（`readWorkbenchState` 读取、`persistWorkbench` 持久化，最多 5 条）；`openWorkbenchResult`/`selectWorkbench` 写入（`refKey` + kind）。
- `wbSearchMatches`（`:2276-2303`）：`if (!query)` 时不再走 `score=0` 全量，改为返回分组结构；模板 `:1941-1953`：
  - 空输入：渲染“最近查看”最多 3 条 + “待我处理”取 `wbQueueGroups` 中 `action` 组 `activeEntries.slice(0,7)`（复用同一 `.wb-result` 行模板）。
  - 非空：保持现有逻辑。
- 结果行加实体微标（`工单`/`MR`）与状态点：`.wb-result` 内 `.wb-ref` 前加 `<span class="wb-kind-tag" x-text="result.ref.kind === 'issue' ? '工单' : 'MR'"></span>` 与 `<span class="wb-tone-dot" :data-tone="resultStatusTone(result)"></span>`（新增 `resultStatusTone`：issue 用 `issueStatusClass` 映射 tone，MR 用 `mrChipClass` 简化）。
- 输入框 `@keydown.meta.enter` / `@keydown.ctrl.enter`：`openUrl(result.item.web_url || result.item.url)`。
- `.wb-palette-footer`（`:1955`）加固定提示：`<p class="wb-muted">↑↓ 移动 · ↵ 在工作台打开 · ⌘↵ 打开外部链接 · Esc 关闭</p>`。

## B3-6 看板单列 Sticky 表头（P2 结构）

- 把 `index.html:1368-1370` 的 `.board-row-head` 从 `x-for group` 内提到版本循环外（`<template x-if="overview">` 顶部，仅渲染一次）；外层加 `.board-head-wrap { position: sticky; top: 52px; z-index: 20; background: var(--surface); }`。
- 表头不在 `.board-rows` 内（其 `overflow-x:auto` 会破坏 sticky），列宽沿用 `board.css:337-345` 的 7 列；移动端继续 `display:none`（`board.css:749`、`:995`）。
- 与 `.board-row` 的 12px padding 对齐（`board.css:352` 已由 12/23 修复，确认无 12px 错位）。

## B3-7 MR 列 / CI / 悬浮图标

- `board.js:819-822` `visibleMrs` 默认 `limit = 2`；`index.html:1435` `x-show="mrExpanded[issue.id] || mrsFor(issue).length > 2"`。
- `board.css:513-525` `.ci-btn` 加 `border: 1px solid var(--line); border-radius: var(--radius-sm);`（保留状态色与 hover）。
- `board.css:410-420` `.card-wb-btn` 默认 `opacity: 0`；`.board-row:hover .card-wb-btn, .board-row:focus-within .card-wb-btn { opacity: 1; }`（移动端 `display:none` 见 B3-3）。不做“紧贴标题”重排。

## B3-8 结构化脏文件（后端）

- `review-loop-runner.js:1515-1527` 的 `dirty_worktree` 报告：`run: { ...baseRun(), worktreePath, dirtyFiles: summarizeDirtyEntries(dirty).entries.slice(0, 20) }`。
- `review-loop-server.js` `buildRunRecord`（`:446-486`）增加 `dirtyFiles: sanitizeDirtyFiles(extra.dirtyFiles)`（新函数，格式 `{ status, path }` 或直接保留 porcelain 行 `string[]`，≤20 条）；`sanitizeItem`（`:500-518`）在条目级别保留 `dirtyFiles`（或仅放 run 里，前端读 `item.runs[0].dirtyFiles`）。前端 `reviewLoopDirtyPreviewLines` 优先读结构化字段，回退现有文本解析。

## B3-9 CI trace 末 3 行（后端）

- `review-loop-server.js` 已注入 `gitlabGetText`（`server.js:874-883`）但未使用。新增 `fetchFailedJobTail(projectId, jobId)`：调 `gitlabGetText('/projects/'+projectId+'/jobs/'+jobId+'/trace')`，取末尾非空 3 行、截断 300 字，按 jobId 缓存（TTL 60s）。
- 评估 MR 时（`diagnostics.coreCi` 构造 `:873-878` 附近）若有 `failedJobId`（`matchedPipeline`/`pipelineFailedJob` 现有对象带 `id`，确认后写入）则异步补 `failedJobTail`；失败静默降级。
- C 区模板（B2-3）在 `ci_failed` 时显示 `failedJobTail`（`<pre class="lp-tech-line mono">`）。

## B3-10 智能关联 MR → 工单（后端/前端，可选）

- 现状仅 issue→MR 手动关联（`WB_LINKS`，`workbench.js:181-185`；`wbRelations` 只读 `mr/qa/dependency`）。若做：
  - `wbRelations` 增加 `issue` 角色；`buildWorkbenchEntries`（`:696-736`）遍历独立 MR 时，用 `extractIssueIds`（`review-loop-server.js:212-226`）或前端 `extractMrRefIds` 解析 `#\d+`，命中 `wb.items['issue:'+id]` 则合并进对应工单 entry。
  - MR 卡顶部提示条“检测到关联工单 #165322 · 一键关联”，点击写入 `wb.state.links[mrKey].issue`。
  - 需补 `tests`：标题/分支命中时合并，未命中不合并；解除后恢复独立条目。
- 优先级最低，可单独评估是否值得做。

---

# 验证方案

## 自动检查（每批）

```bash
cd "/Users/shiwj/Documents/workspace/个人项目/redmine-dashboard"
for f in server.js workbench-server.js review-loop-server.js review-loop-runner.js board.js workbench.js; do node --check "$f" || echo "FAIL $f"; done
node --test tests/review-loop.test.js
```

新增单测建议（B1/B2/B3 各自补齐）：

1. `reviewLoopBucketOf`：六状态矩阵（见 B1-4）。
2. `human-batch/fix` 子集：传 1 个 id 只修复 1 条人类评论；空数组 400；不传保持旧行为。
3. `unresolvedDiscussions` excerpt 截断：>1200 字时 `truncated=true`。
4. `worktreeCleanCommand` 不变；`reviewLoopDirtyPreviewLines` 文本解析（若抽纯函数可测）。
5. 看板 `isOverdueCandidate`/`dueClass`/`formatDueDate`：Closed / Resolved+100% / 逾期 / 7 天内 / 无截止日。

## 手工 / 无头浏览器检查（对应 v3 §11）

- **顶栏**：1440×900 下三 Tab 切换，Tab 按钮水平位置不位移；红点 === 左侧“需处理”胶囊；`disabled` 项不告警。
- **评审跟进**：构造 6 种状态 item（mock 或真实数据），检查 5 个胶囊、状态色、Secondary 降级、C 区三态、双打消失、绝对路径只在折叠区、默认模型默认闭合且未改时保存禁用。
- **工作台**：单 MR 已开启跟进 → 无 `.wb-focus`；单 MR 未开启 → 有；独立 MR 无 `.wb-mr-title`；抽屉与工作台 MR 卡一致；简报开抽屉后队列仍在。
- **看板**：逾期标红 + “逾期 N 天”；`Resolved 100%` 不标红；统计条单行；无“（无版本）”；类型胶囊“全部”在最左；MR 列 2 个 + `+N`。
- **移动端 390×844**：工作台/评审跟进首屏列表、点击进覆盖层、返回保留筛选；看板卡片无悬空 `0%`；`scrollWidth === innerWidth`。
- **回归**：`hasWorkbench=false`（`file://` 打开）不报错、工作台入口不显示；`?` 快捷键面板与 `⌘K` 正常。

## 部署提醒（沿用既有流程）

1. 更新 `index.html:159` 构建号（`b1216.24` → 下一位）。
2. 本地验证通过后，按 `docs/audit-2026-12-16/NEXT-P1-P2-prompts.md` 的部署步骤（备份 → 覆盖 → 计划任务重启 → 线上复验），**不要 push**，除非用户明确要求。
3. 每批完成后追加 `.workbuddy/memory/2026-12-23.md`。

---

# 风险与回滚

| 风险 | 影响 | 缓解 |
|---|---|---|
| 分桶改动导致红点数变化 | 用户可能觉得“需处理变少/变多” | 属预期修正（`disabled`/`paused_cancelled` 移出）；在提交说明与“已暂停”胶囊中体现 |
| 实心琥珀按钮变多 | 同屏多个主按钮 | 遵守 `wbShowFocus` 去重与 6.4 Secondary 降级；验收检查每块 ≤1 个实心琥珀 |
| 抽屉顶栏改单行 | 窄屏 580px 溢出 | 桌面 `nowrap` + `⋯` 收拢；移动端保留 `board.css:917-924` 的换行规则（移动端允许换行，`@media` 内恢复 `flex-wrap: wrap`） |
| 评论子集修复与 AI 评论混批 | 用户以为只修勾选 | 按钮文案与 C 区说明“另有 N 条 AI 评论将自动处理”明确告知；`lastReason` 总条数含 AI |
| 简报抽屉改动 `wb.section` | 旧 URL `section=brief` 失效 | 保留 `wb.section` 语义与 URL 同步，仅改渲染容器 |
| 移动端覆盖层 `z-index` 与抽屉/弹层冲突 | 遮挡异常 | 统一 `z-index: 110`（低于 `.wb-overlay` 120、`.dd-menu` 95/130 的移动端 bottom sheet 需确认层级，必要时覆盖层用 105） |
| 后端子集修复改动评估流程 | 影响既有自动修复测试 | 保留不传参时的原路径；新增测试覆盖默认行为不变 |

**回滚**：每批一个 commit，回滚即 `git revert <sha>`；无数据库迁移、无状态文件结构变更（`dirtyFiles` 仅新增可选字段，旧前端忽略）。
