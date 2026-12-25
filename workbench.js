'use strict';

const WORKBENCH_STORAGE = 'rb_workbench_v1';
const LEGACY_REVIEW_LOOP_TOKEN_KEY = 'rb_review_loop_token';
const REVIEW_LOOP_RUNNER_KEY = 'rb_review_loop_runner';
const REVIEW_LOOP_MODEL_AGY_KEY = 'rb_review_loop_model_agy';
const REVIEW_LOOP_MODEL_CLAUDE_KEY = 'rb_review_loop_model_claude';
const REVIEW_LOOP_CLAUDE_FALLBACK_MODELS = [
  { id: 'opus', label: '别名 opus' },
  { id: 'sonnet', label: '别名 sonnet' },
  { id: 'haiku', label: '别名 haiku' },
];
const REVIEW_LOOP_POLL_ACTIVE_STATUSES = new Set(['queued', 'running', 'waiting_ci', 'waiting_pipeline', 'watching']);
const REVIEW_LOOP_STATUS_META = {
  watching: { label: '跟进巡检中', tone: 'waiting' },
  waiting_pipeline: { label: '等待创建流水线', tone: 'waiting' },
  waiting_ci: { label: 'AI 审查 / CI 运行中', tone: 'waiting' },
  waiting_review: { label: '已回复，等待复核', tone: 'waiting' },
  queued: { label: '已入队，等待 Runner', tone: 'waiting' },
  running: { label: 'Runner 处理中', tone: 'waiting' },
  converged: { label: '已通过', tone: 'good' },
  paused_draft: { label: 'Draft 跳过，请去掉 Draft', tone: 'attention' },
  paused_conflict: { label: '合并冲突，已暂停', tone: 'danger' },
  paused_human: { label: '含人类评论，已暂停', tone: 'danger' },
  paused_rebutted: { label: '已回复说明不改，待确认', tone: 'attention' },
  paused_confirm_resolve: { label: '复审已结束，讨论待确认关闭', tone: 'attention' },
  paused_max_rounds: { label: '已达轮数上限，已暂停', tone: 'attention' },
  paused_no_worktree: { label: '缺少 worktree，请准备', tone: 'attention' },
  paused_stale_worktree: { label: '需同步 worktree', tone: 'attention' },
  paused_dirty_worktree: { label: 'worktree 有未提交改动', tone: 'attention' },
  paused_cancelled: { label: '已手动中止', tone: 'neutral' },
  paused_agent: { label: 'Runner 暂停，请核查', tone: 'danger' },
  paused_timeout: { label: 'Runner 超时未回报', tone: 'danger' },
  ci_failed: { label: '代码 CI 失败，已暂停', tone: 'danger' },
  ai_review_failed: { label: 'AI 审查异常，已暂停', tone: 'danger' },
  disabled: { label: '跟进已暂停', tone: 'neutral' },
  closed: { label: 'MR 已结束', tone: 'neutral' },
};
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
const STALE_DRAFT_DAYS = 14;

// 从 paused_dirty_worktree 的 lastReason 里解出 worktree 路径与分支，生成可在终端自行执行的清理命令
function worktreeCleanCommand(lastReason, sourceBranch) {
  const reason = String(lastReason || '');
  const match = reason.match(/worktree\s*[（(]([^()（）]+)[）)]/);
  const path = match ? match[1].trim() : '';
  const branch = String(sourceBranch || '').trim();
  if (!path) return '';
  const lines = [
    'cd ' + JSON.stringify(path),
    'git status --short',
    'git stash push --include-untracked -m "manual stash before review-loop"',
  ];
  if (branch) lines.push('git fetch gitlab ' + branch + ' && git reset --hard FETCH_HEAD');
  return lines.join('\n');
}

// 评审跟进轮询合并：响应里某条暂时缺 issue（缓存过期/上游抖动）时沿用上次的工单主题，
// 避免左栏标题先从工单主题回退成 MR 标题、下个周期再切回来造成闪烁。
function mergeReviewLoopItems(previousItems, nextItems) {
  const previous = previousItems || {};
  const merged = {};
  for (const [key, item] of Object.entries(nextItems || {})) {
    if (item && !item.issue && previous[key] && previous[key].issue) {
      merged[key] = { ...item, issue: previous[key].issue };
    } else {
      merged[key] = item;
    }
  }
  return merged;
}

function detailFromReason(raw, fallback) {
  const text = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!text) return fallback || '';
  return text.length > 68 ? text.slice(0, 67) + '…' : text;
}
const ACTIVE_PIPELINES = new Set(['created', 'waiting_for_resource', 'preparing', 'pending', 'running', 'scheduled']);
const MERGE_CHECKS = new Set(['checking', 'approvals_syncing', 'unchecked', 'preparing']);
const WORKBENCH_GROUPS = [
  { key: 'action', label: '我来处理', empty: '这里没有需要处理的事项', limit: 12 },
  { key: 'waiting', label: '等待跟进', empty: '这里没有等待跟进的事项', limit: 10 },
  { key: 'done', label: '已完成', empty: '当前范围没有已完成事项', limit: 8 },
];
const WORKBENCH_TAGS = {
  ci: { label: 'CI 失败', tone: 'danger' },
  conflict: { label: '合并冲突', tone: 'danger' },
  rebase: { label: '需 rebase', tone: 'attention' },
  review: { label: '评审要求修改', tone: 'attention' },
  discussion: { label: '未解决讨论', tone: 'attention' },
  peerReview: { label: '待我评审', tone: 'attention' },
  dueSoon: { label: '7 天内到期', tone: 'attention' },
  urgent: { label: '高优', tone: 'attention' },
  draft: { label: 'Draft 待转正式', tone: 'attention' },
  draftCi: { label: 'Draft CI 失败', tone: 'attention' },
  draftConflict: { label: 'Draft 冲突', tone: 'neutral' },
  aiLoop: { label: 'AI 跟进', tone: 'waiting' },
  noLoop: { label: '未开启跟进', tone: 'waiting' },
  task: { label: '待推进', tone: 'neutral' },
  running: { label: 'CI 运行中', tone: 'waiting' },
  merge: { label: '待合入', tone: 'waiting' },
  test: { label: '待测试', tone: 'waiting' },
  hold: { label: '已挂起', tone: 'waiting' },
  dependency: { label: '等前置', tone: 'waiting' },
  check: { label: '待核对', tone: 'neutral' },
};
const WB_PRIORITY_RANKS = {
  immediate: 5, '立刻': 5,
  urgent: 4, '紧急': 4,
  high: 3, '高': 3,
  normal: 2, '普通': 2,
  low: 1, '低': 1,
};

function wbCalendarDay(date) {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000;
}

function wbDaysUntilDue(date, today = wbCalendarDay(new Date())) {
  if (!date) return Infinity;
  const ts = Date.parse(date + 'T00:00:00Z');
  if (!Number.isFinite(ts)) return Infinity;
  return ts / 86400000 - today;
}

function wbPriorityRank(priority) {
  return WB_PRIORITY_RANKS[String(priority || '').trim().toLowerCase()] || 0;
}

function wbRowSeverity(entry) {
  if (!entry || entry.isStaleDraft) return '';
  if (entry.urgency >= 3) return 'danger';
  if (entry.urgency >= 1.5 || entry.priorityRank >= 4) return 'warn';
  return '';
}

function parseDiscussionInline(text, bold, out) {
  const tokens = text.split(/(`[^`\n]+`)/g);
  for (const part of tokens) {
    if (!part) continue;
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      out.push({ type: bold ? 'strongCode' : 'code', text: part.slice(1, -1) });
    } else {
      out.push({ type: bold ? 'strong' : 'text', text: part });
    }
  }
}

function splitTitlePrefix(title) {
  const text = String(title || '').trim();
  const match = text.match(/^((?:【[^】]{1,40}】\s*)+)(.+)$/);
  if (!match) return { prefix: '', body: text };
  const prefix = match[1].trim();
  const body = match[2].trim();
  return body ? { prefix, body } : { prefix: '', body: text };
}

function parseDiscussionTextBlock(raw, out) {
  const cleaned = String(raw || '')
    .replace(/\r\n/g, '\n')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '· ')
    .replace(/\n{2,}/g, '\n')
    .trim();
  if (!cleaned) return;
  const lines = cleaned.split('\n').filter((line) => line.trim() !== '');
  lines.forEach((line, lineIdx) => {
    if (lineIdx > 0) {
      out.push({ type: /^(Desc|Fix|原因|建议|问题)\s*[:：]/i.test(line.trim()) ? 'gap' : 'br', text: '' });
    }
    const parts = line.split(/(\*\*[^*\n]+\*\*)/g);
    for (const part of parts) {
      if (!part) continue;
      if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
        parseDiscussionInline(part.slice(2, -2), true, out);
      } else {
        parseDiscussionInline(part, false, out);
      }
    }
  });
}

function parseDiscussionSegments(raw) {
  const input = String(raw || '').replace(/\r\n/g, '\n');
  if (!input.trim()) return [];
  const fenceRe = /```([^\n`]*)\n?([\s\S]*?)```/g;
  const out = [];
  let cursor = 0;
  let match;
  while ((match = fenceRe.exec(input)) !== null) {
    if (match.index > cursor) {
      const before = input.slice(cursor, match.index);
      const beforeCount = out.length;
      parseDiscussionTextBlock(before, out);
      if (beforeCount > 0 && out.length > beforeCount) {
        out.splice(beforeCount, 0, { type: 'gap', text: '' });
      }
    }
    const lang = (match[1] || '').trim();
    const code = (match[2] || '').replace(/^\n+|\n+$/g, '');
    if (code) out.push({ type: 'codeblock', lang, text: code });
    cursor = match.index + match[0].length;
  }
  if (cursor < input.length) {
    const rest = input.slice(cursor);
    parseDiscussionTextBlock(rest, out);
  }
  return out;
}
const MR_ROLE_LABELS = { author: '创建', assignee: '指派', reviewer: '评审', contributor: '有提交' };
const MERGE_BLOCKERS = {
  not_approved: '等待审批',
  blocked_status: '等待关联事项解除阻塞',
  merge_request_blocked: '等待依赖 MR 合入',
  policies_denied: '等待合并策略通过',
  merge_time: '等待允许合并',
  external_status_checks: '等待外部检查',
  security_policy_violations: '等待安全策略检查',
};
const WB_LINKS = [
  { key: 'mr', label: '关联 MR', kind: 'mr' },
  { key: 'qa', label: '测试工单', kind: 'issue' },
  { key: 'dependency', label: '前置 MR', kind: 'mr' },
];

function readWorkbenchState() {
  try {
    const state = JSON.parse(localStorage.getItem(WORKBENCH_STORAGE) || '{}') || {};
    return {
      follows: Array.isArray(state.follows) ? state.follows : [],
      views: Array.isArray(state.views) ? state.views : [],
      links: state.links || {},
      snapshots: state.snapshots || {},
      recentViews: Array.isArray(state.recentViews) ? state.recentViews.slice(0, 5) : [],
    };
  } catch {
    return { follows: [], views: [], links: {}, snapshots: {}, recentViews: [] };
  }
}

function refKey(ref) {
  return ref.kind === 'issue' ? 'issue:' + ref.id : 'mr:' + ref.project + '!' + ref.id;
}

function issueRef(issue) { return { kind: 'issue', id: String(issue.id) }; }
function mrRef(mr) { return { kind: 'mr', id: String(mr.iid), project: String(mr.project_id) }; }

function recognizeWorkbenchRef(query, config) {
  const value = query.trim();
  const issue = value.match(/^#?([1-9]\d{0,14})$/);
  if (issue) return { kind: 'issue', id: issue[1] };
  const mr = value.match(/^((?:[a-z\d_][a-z\d_.-]*\/)+[a-z\d_][a-z\d_.-]*|[1-9]\d{0,14})!([1-9]\d{0,14})$/i);
  if (mr) return { kind: 'mr', project: mr[1], id: mr[2] };
  if (!/^https?:\/\//i.test(value)) return null;
  try {
    const url = new URL(value);
    for (const [kind, host] of [['issue', config?.redmineUrl], ['mr', config?.gitlabUrl]]) {
      if (!host) continue;
      const base = new URL(host);
      const prefix = base.pathname.replace(/\/+$/, '');
      if (url.origin !== base.origin || !url.pathname.startsWith(prefix + '/')) continue;
      const route = url.pathname.slice(prefix.length);
      if (kind === 'issue') {
        const match = route.match(/^\/issues\/([1-9]\d{0,14})\/?$/);
        if (match) return { kind, id: match[1] };
      } else {
        const match = route.match(/^\/(.+)\/-\/merge_requests\/([1-9]\d{0,14})\/?$/);
        if (match) return { kind, project: decodeURIComponent(match[1]), id: match[2] };
      }
    }
  } catch {
    return null;
  }
  return null;
}

function workbenchEntry(issue, mrs, related, meta) {
  const actions = [];
  const waits = [];
  const attention = [];
  const waitTags = new Set();
  let reviewAction = false;
  const addWait = (key, reason) => { waitTags.add(key); waits.push(reason); };
  const open = mrs.filter((mr) => mr.state === 'opened');
  const closed = issue && (issue.is_closed === true || meta.closed === true);
  const isHold = Boolean(issue && /^on[\s_-]?hold$/i.test(issue.status));
  const dueDays = issue ? wbDaysUntilDue(issue.due_date) : Infinity;
  const priorityRank = issue ? wbPriorityRank(issue.priority) : 0;
  const dependency = related.dependency;
  const qa = related.qa;
  const blocked = related.dependencyRef && dependency?.state !== 'merged';
  if (blocked) {
    addWait('dependency', dependency?.state === 'closed' ? '前置 MR 已关闭，需确认替代方案'
      : dependency ? '等待前置 MR 合入' : '等待核实前置 MR');
  }
  if (!closed && isHold) {
    addWait('hold', '工单已挂起（On Hold）');
  }
  for (const mr of open) {
    const label = '!' + mr.iid + ' ';
    const status = mr.pipeline?.status;
    const reviewOnly = mr.roles?.length === 1 && mr.roles[0] === 'reviewer';
    if (reviewOnly) {
      if (mr.draft) addWait('check', label + '等待转正式');
      else if (status === 'failed') addWait('ci', label + 'CI 失败，等待作者处理');
      else if (mr.has_conflicts || mr.detailed_merge_status === 'need_rebase') addWait('conflict', label + '等作者处理合入阻塞');
      else {
        actions.push(label + '核对评审');
        reviewAction = true;
      }
      continue;
    }
    if (mr.draft) {
      if (status === 'failed') attention.push({ kind: 'draftCi', rank: 1.1, text: label + '草稿 CI 失败', mr });
      if (mr.has_conflicts) attention.push({ kind: 'draftConflict', rank: 0.7, text: label + '草稿有冲突', mr });
      if (mr.detailed_merge_status === 'need_rebase') attention.push({ kind: 'rebase', rank: 0.6, text: label + '草稿需要 rebase', mr });
      if (mr.detailed_merge_status === 'requested_changes') attention.push({ kind: 'review', rank: 1.2, text: label + '有评审修改请求', mr });
      if (mr.has_unresolved_discussions) attention.push({ kind: 'discussion', rank: 1.0, text: label + '有未解决讨论', mr });
      if (!blocked && status === 'success') actions.push(label + '已通过 CI，确认是否转正式');
    } else {
      if (status === 'failed') attention.push({ kind: 'ci', rank: 4, text: label + 'CI 失败', mr });
      if (mr.has_conflicts) attention.push({ kind: 'conflict', rank: 3, text: label + '有冲突', mr });
      if (mr.detailed_merge_status === 'need_rebase') attention.push({ kind: 'rebase', rank: 2, text: label + '需要 rebase', mr });
      if (mr.detailed_merge_status === 'requested_changes') attention.push({ kind: 'review', rank: 2, text: label + '有评审修改请求', mr });
      if (mr.has_unresolved_discussions) attention.push({ kind: 'discussion', rank: 1.5, text: label + '有未解决讨论', mr });
    }
    if (MERGE_BLOCKERS[mr.detailed_merge_status]) addWait('check', label + MERGE_BLOCKERS[mr.detailed_merge_status]);
    if (ACTIVE_PIPELINES.has(status)) addWait('running', label + 'CI 进行中');
    if (!status && !mr.draft && !mr.has_conflicts && !mr.has_unresolved_discussions) addWait('check', label + '待核实 CI');
    if (MERGE_CHECKS.has(mr.detailed_merge_status)) addWait('check', label + 'GitLab 正在检查');
    if (status === 'success' && !mr.draft && ['mergeable', 'can_be_merged'].includes(mr.detailed_merge_status)
      && !mr.has_conflicts && !mr.has_unresolved_discussions) {
      addWait('merge', label + '等待合入');
    }
    if ((status === 'canceled' || status === 'manual') && !blocked) actions.push(label + '确认 CI 是否需要继续');
  }
  if (issue && !closed && !isHold && !/^(testable|resolved|verified)$/i.test(issue.status)) {
    if (dueDays >= 0 && dueDays <= 7) {
      attention.push({
        kind: 'dueSoon',
        rank: 1.5,
        text: dueDays === 0 ? '今天到期' : dueDays === 1 ? '明天到期' : dueDays + ' 天后到期',
      });
    }
  }
  attention.sort((a, b) => b.rank - a.rank);
  actions.unshift(...attention.map((item) => item.text));
  if (related.qaRef && !qa) addWait('test', '等待核实测试工单');
  if (qa && qa.is_closed !== true && !/^(resolved|verified|closed)$/i.test(qa.status)) {
    addWait('test', '测试工单 #' + qa.id + ' · ' + (qa.status || '状态未知'));
  }
  if (issue && !closed && !isHold && !open.length && !qa && !blocked) {
    if (/^(testable|resolved|verified)$/i.test(issue.status)) addWait('test', '等待测试或核对验收');
    else actions.push(mrs.some((mr) => mr.state === 'merged') ? '代码已合入，核对交付状态' : '推进工单');
  }
  if (issue && !closed && !isHold && open.every((mr) => !mr.draft) && !actions.length && !waits.length) actions.push('核对交付状态');
  if (open.length && !actions.length && !waits.length) {
    actions.push(open.every((mr) => mr.draft) ? '继续准备 Draft MR' : '核对合入条件');
  }
  if (dependency?.state === 'closed') actions.push('核对已关闭的前置 MR');

  const primary = issue ? issueRef(issue) : mrRef(mrs[0]);
  const priorityAction = attention[0] || null;
  const urgency = priorityAction?.rank || 0;
  const group = actions.length ? 'action' : waits.length ? 'waiting' : 'done';
  const tags = group === 'action' ? new Set(attention.length ? attention.map((item) => item.kind)
    : [reviewAction ? 'peerReview' : !blocked && open.some((mr) => mr.draft && mr.pipeline?.status === 'success') ? 'draft' : 'task']) : new Set(waitTags);
  if (!closed && !isHold && priorityRank >= 4) tags.add('urgent');
  const updated = [issue?.updated_on, ...mrs.map((mr) => mr.updated_at)].reduce((latest, time) =>
    Math.max(latest, Date.parse(time) || 0), 0);
  const nowMs = meta.nowMs || Date.now();
  const isStaleDraft = Boolean(
    !issue
    && open.length > 0
    && open.every((mr) => mr.draft)
    && !meta.followed
    && updated > 0
    && (nowMs - updated) > STALE_DRAFT_DAYS * 86400_000
  );
  return {
    key: refKey(primary), ref: primary, issue, mrs, qa, dependency,
    title: issue?.subject || mrs[0]?.title || '',
    label: issue ? '#' + issue.id : '!' + mrs[0].iid,
    project: issue?.project || mrs[0]?.project_path || '',
    projectKey: issue ? 'redmine:' + (issue.project_id ?? issue.project) : 'gitlab:' + mrs[0].project_id,
    version: issue?.version || '',
    versionKey: issue?.version ? String(issue.version_id ?? issue.version) : '',
    url: issue?.url || mrs[0]?.web_url || '',
    status: issue?.status || mrs[0]?.state || '',
    updated,
    dueDays,
    priorityRank,
    urgency,
    isStaleDraft,
    priorityAction,
    tags: [...tags].filter((key) => WORKBENCH_TAGS[key]).map((key) => ({ key, ...WORKBENCH_TAGS[key] })),
    roles: [...new Set(mrs.flatMap((mr) => mr.roles || []))],
    mine: meta.mine,
    followed: meta.followed,
    inQueue: meta.inQueue,
    actions, waits,
    group,
  };
}

function snapshotRows(entries) {
  return Object.fromEntries(entries.map((entry) => [entry.key, {
    label: entry.label,
    title: entry.title,
    url: entry.url,
    state: [
      entry.issue ? 'Redmine ' + (entry.issue.status || '未知') : '',
      ...[...entry.mrs].sort((a, b) => a.project_id - b.project_id || a.iid - b.iid)
        .map((mr) => '!' + mr.iid + ' ' + mr.state + (mr.draft ? ' / Draft' : '')
          + (mr.pipeline?.status ? ' / CI ' + mr.pipeline.status + ' #' + mr.pipeline.id : '')),
      entry.qa ? '测试 #' + entry.qa.id + ' ' + entry.qa.status : '',
      entry.dependency ? '前置 !' + entry.dependency.iid + ' ' + entry.dependency.state : '',
      ...[...entry.actions].sort(), ...[...entry.waits].sort(),
    ].filter(Boolean).join(' · '),
  }]));
}

function diffSnapshots(previous, current) {
  return [...new Set([...Object.keys(previous), ...Object.keys(current)])].flatMap((key) => {
    const before = previous[key];
    const after = current[key];
    if (before?.state === after?.state && before?.title === after?.title) return [];
    return [{ key, row: after || before, before, after }];
  });
}

async function eachLimited(items, limit, run) {
  let offset = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (offset < items.length) {
      await run(items[offset++]);
    }
  }));
}

function workbench() {
  let noticeTimer;
  return {
    wb: {
      state: readWorkbenchState(), config: null, mine: [], recent: [], items: {}, failures: {},
      roleMrs: [], commitMrs: [], commitBusy: false, commitAutoTried: false, commitInfo: '',
      entries: [], visible: [], active: null,
      loading: false, initialReady: false, fetchedAt: '', error: '', notice: '', autoNotice: '', failedSources: [], remaining: 0,
      scope: 'all', project: '', version: '', role: '', search: '',
      sort: (typeof localStorage !== 'undefined' && localStorage.getItem('rb_wb_sort')) || 'urgency',
      viewId: '', viewName: '', saveViewOpen: false,
      selected: '', section: 'queue', queue: 'action', tags: [], staleExpanded: false, expanded: {}, worktrees: [], worktreeErrors: [], mobileDetailOpen: false,
      linkKind: 'mr', linkInput: '', linkError: '', linkBusy: false,
      discussions: {}, lastComments: {}, discussionBusy: {}, discussionErrors: {}, expandedDiscussions: {}, branchExpanded: false,
      reviewLoop: {
        loaded: false,
        fetchedAt: '',
        defaultRunner: 'agy',
        defaultMaxRounds: 10,
        aiUser: 'code-ai',
        runner: null,
        items: {},
        busy: {},
        itemErrors: {},
        configOpen: {},
        controlBusy: false,
        error: '',
        filter: 'all',
        selectedKey: '',
        mobileDetailOpen: false,
        humanPick: {},
        discussionSyncedAt: {},
        defaultRunnerChoice: (typeof localStorage !== 'undefined' && localStorage.getItem(REVIEW_LOOP_RUNNER_KEY)) || '',
        defaultModels: {
          agy: (typeof localStorage !== 'undefined' && localStorage.getItem(REVIEW_LOOP_MODEL_AGY_KEY)) || '',
          claude: (typeof localStorage !== 'undefined' && localStorage.getItem(REVIEW_LOOP_MODEL_CLAUDE_KEY)) || '',
        },
        draftRunners: {},
        draftModels: {},
        draftMaxRounds: {},
        etag: '',
        confirm: null,
      },
      searchOpen: false, query: '', searchIndex: 0, searchRemote: null, searchError: '', searchBusy: false, searchId: 0, narrowViewport: false,
      copyFallback: '',
    },
    wbLinkOptions: WB_LINKS,
    wbRoleLabels: MR_ROLE_LABELS,

    initNarrowViewport() {
      if (typeof matchMedia !== 'function') return;
      const mq = matchMedia('(max-width: 700px)');
      this.wb.narrowViewport = mq.matches;
      if (this._narrowMqBound) return;
      this._narrowMqBound = true;
      const onChange = (e) => { this.wb.narrowViewport = e.matches; };
      if (typeof mq.addEventListener === 'function') mq.addEventListener('change', onChange);
      else if (typeof mq.addListener === 'function') mq.addListener(onChange);
    },
    persistWorkbench() {
      try {
        localStorage.setItem(WORKBENCH_STORAGE, JSON.stringify(this.wb.state));
      } catch {
        this.setWorkbenchNotice('浏览器存储不可用，本次修改只在当前页面有效');
      }
    },
    setWorkbenchNotice(message) {
      this.wb.notice = message;
      this.wb.autoNotice = '';
      clearTimeout(noticeTimer);
      noticeTimer = setTimeout(() => { this.wb.notice = ''; }, 3500);
    },
    setWorkbenchAutoNotice(message) {
      // 自动任务（补查提交、后台刷新）走独立通道，避免覆盖用户操作反馈
      if (this.wb.notice) return;
      this.wb.autoNotice = message;
      clearTimeout(this._autoNoticeTimer);
      this._autoNoticeTimer = setTimeout(() => { this.wb.autoNotice = ''; }, 3500);
    },

    async refreshWorkbench(force = false) {
      const wb = this.wb;
      if (wb.loading) return;
      wb.loading = true;
      wb.error = '';
      wb.failedSources = [];
      wb.failures = {};
      const failedSources = wb.failedSources;
      const configPromise = wb.config ? Promise.resolve(wb.config) : this.api('/api/workbench/config');
      const overviewPromise = this.api('/api/overview?status=open' + (force ? '&force=1' : ''));
      const recentPromise = this.api('/api/recent?days=14' + (force ? '&force=1' : ''));
      const worktreesPromise = configPromise.then((settings) => settings.worktreesConfigured
        ? this.api('/api/workbench/worktrees' + (force ? '?force=1' : ''))
        : { worktrees: [], errors: [] });
      const rolesPromise = configPromise.then((settings) => settings.mrRolesAvailable
        ? this.api('/api/workbench/mr-roles' + (force ? '?force=1' : '')) : { entries: [], failedRoles: [] });
      // 评审跟进状态独立轮询，不阻塞队列渲染
      this.loadReviewLoopState();
      try {
        // 首屏只等待快源：config / worktrees / 参与 MR / 近 14 天工单 / MR 列表
        const [configResult, recentResult, treeResult, rolesResult] = await Promise.allSettled([
          configPromise, recentPromise, worktreesPromise, rolesPromise, this.loadMrs(force),
        ]);
        if (configResult.status === 'fulfilled') wb.config = configResult.value;
        else failedSources.push(configResult.reason.message);
        if (recentResult.status === 'fulfilled') wb.recent = recentResult.value.issues;
        else failedSources.push('近 14 天的工单读取失败');
        if (treeResult.status === 'fulfilled') {
          wb.worktrees = treeResult.value.worktrees;
          wb.worktreeErrors = treeResult.value.errors;
        } else if (wb.config?.worktreesConfigured) failedSources.push('本机 worktree 读取失败');
        if (rolesResult.status === 'fulfilled') {
          wb.roleMrs = rolesResult.value.entries || [];
          if (rolesResult.value.failedRoles?.length) {
            failedSources.push('MR ' + rolesResult.value.failedRoles.map((role) => MR_ROLE_LABELS[role]).join('、') + '清单读取失败');
          }
        } else if (wb.config?.mrRolesAvailable) failedSources.push('参与 MR 读取失败');

        // /api/overview 冷缓存可能耗时数秒：后台补入，谁先到先渲染
        this._overviewTask = overviewPromise.then((data) => {
          wb.mine = Object.values(data.grouped || {}).flatMap((status) => Object.values(status).flat());
          if (this.statusScope === 'open') {
            this.syncBoardFilters(data);
            this.overview = data;
          }
          wb.fetchedAt = new Date().toISOString();
          if (typeof this.updateWorkbenchProjection === 'function') this.updateWorkbenchProjection();
          if (this.tab === 'workbench') this.$nextTick(() => this.autoLoadActiveDiscussions());
        }).catch((err) => {
          failedSources.push('Redmine 工单读取失败');
          if (!wb.error && failedSources.length) wb.error = failedSources.join(' · ') + (err ? '：' + err.message : '');
        });

        // 批量 lookup：一次请求取回关注 / 关联 / 活跃 MR，取代逐个 lookup
        const refs = new Map();
        const add = (ref) => refs.set(refKey(ref), { ref });
        for (const ref of wb.state.follows) add(ref);
        for (const links of Object.values(wb.state.links)) {
          for (const ref of Object.values(links)) if (ref) add(ref);
        }
        for (const mr of this.mrSources()) {
          const ref = mrRef(mr);
          const key = refKey(ref);
          const wasOpen = wb.items[key]?.state === 'opened';
          if (mr.state === 'opened' || wasOpen || refs.has(key)) refs.set(key, { ref, mr });
        }
        if (wb.config) {
          const payload = [];
          let index = 0;
          wb.remaining = refs.size;
          for (const { ref, mr } of refs.values()) {
            const item = { index: index++, kind: ref.kind, id: ref.id };
            if (ref.kind === 'mr') {
              item.project = ref.project;
              if (!force) {
                item.sync = true;
                const query = {};
                if (mr?.updated_at) query.updated = mr.updated_at;
                if (mr?.sha) query.head = mr.sha;
                if (mr?.state) query.state = mr.state;
                if (mr?.pipeline?.id) query.pipeline = mr.pipeline.id;
                if (mr?.pipeline?.status) query.pipeline_status = mr.pipeline.status;
                item.query = query;
              } else {
                item.force = true;
              }
            }
            payload.push(item);
          }
          if (payload.length) {
            try {
              const res = await this.api('/api/workbench/lookup-batch', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ refs: payload }),
              });
              for (const result of res.results || []) {
                const source = payload[result.index];
                const ref = source.kind === 'issue'
                  ? { kind: 'issue', id: String(source.id) }
                  : { kind: 'mr', project: String(source.project), id: String(source.id) };
                if (!result.ok) {
                  wb.failures[refKey(ref)] = { ref, message: result.error || '查询失败' };
                  continue;
                }
                const item = result.kind === 'issue' ? result.issue : result.mr;
                const canonical = result.kind === 'issue' ? issueRef(item) : mrRef(item);
                const key = refKey(canonical);
                wb.items[key] = item;
                delete wb.failures[key];
              }
            } catch (err) {
              // 批量失败时标记诊断信息，不阻塞首屏
              failedSources.push('关联事项批量查询失败：' + err.message);
            }
          }
          wb.remaining = 0;
        }
        if (failedSources.length) wb.error = failedSources.join(' · ');
        if (!wb.fetchedAt) wb.fetchedAt = new Date().toISOString();
      } catch (err) {
        wb.error = err.message;
      } finally {
        wb.remaining = 0;
        wb.loading = false;
        wb.initialReady = true;
        this.updateWorkbenchProjection();
        this.$nextTick(() => {
          this.autoLoadActiveDiscussions();
          this.maybeAutoScanWorkbenchCommits();
        });
        this.scheduleReviewLoopRefresh();
      }
    },

    mrSources() {
      const sources = new Map();
      for (const [key, value] of this.workbenchMrSources()) sources.set(key, value.mr);
      for (const mr of this.mrs || []) {
        const key = refKey(mrRef(mr));
        if (!sources.has(key)) sources.set(key, mr);
      }
      return [...sources.values()];
    },

    workbenchMrSources() {
      const sources = new Map();
      const add = (mr, roles) => {
        const key = refKey(mrRef(mr));
        const existing = sources.get(key);
        const updated = Date.parse(mr.updated_at) || 0;
        const previous = Date.parse(existing?.mr.updated_at) || 0;
        const summary = existing && previous >= updated ? existing.mr : mr;
        sources.set(key, { mr: summary, roles: [...new Set([...(existing?.roles || []), ...roles])] });
      };
      for (const mr of this.mrs) add(mr, ['author']);
      for (const entry of this.wb.roleMrs) add(entry.mr, entry.roles);
      for (const mr of this.wb.commitMrs) add(mr, ['contributor']);
      return sources;
    },

    maybeAutoScanWorkbenchCommits() {
      const wb = this.wb;
      if (!wb.config?.commitProject || wb.commitAutoTried || wb.commitBusy || wb.loading) return;
      wb.commitAutoTried = true;
      this.scanWorkbenchCommits({ auto: true });
    },
    async scanWorkbenchCommits({ auto = false } = {}) {
      const wb = this.wb;
      if (!wb.config?.commitProject || wb.commitBusy || wb.loading) return;
      wb.commitBusy = true;
      if (!auto) wb.commitInfo = '';
      try {
        const data = await this.api('/api/workbench/mr-commits');
        wb.commitMrs = data.entries;
        let errors = data.errors;
        await eachLimited(data.entries, 4, async (mr) => {
          try { await this.readWorkbenchRef(mrRef(mr), { sync: true, mr }); }
          catch { errors += 1; }
        });
        wb.commitInfo = '补查 ' + data.entries.length + ' 项' + (errors ? ' · 部分查询失败' : '');
        if (auto) this.setWorkbenchAutoNotice(wb.commitInfo);
        if (data.entries.length && auto) {
          // 自动补查只补充 MR 数据源，不打断当前筛选与选中项
          this.updateWorkbenchProjection();
          this.$nextTick(() => this.autoLoadActiveDiscussions());
        } else if (data.entries.length) {
          wb.scope = 'all';
          wb.project = '';
          wb.version = '';
          wb.role = 'contributor';
          this.wbChangeFilters();
          wb.section = 'queue';
          const first = this.buildWorkbenchEntries().find((entry) => entry.inQueue && entry.roles.includes('contributor'));
          if (first) this.showWorkbenchQueue(first.group);
        }
      } catch (error) {
        wb.commitInfo = error.message;
        if (auto) wb.commitAutoTried = false;
      } finally {
        wb.commitBusy = false;
      }
    },

    async readWorkbenchRef(ref, { force = false, sync = false, mr } = {}) {
      const params = new URLSearchParams({ kind: ref.kind, id: ref.id });
      if (ref.kind === 'mr') {
        params.set('project', ref.project);
        if (sync) {
          params.set('sync', '1');
          if (mr?.updated_at) params.set('updated', mr.updated_at);
          if (mr?.sha) params.set('head', mr.sha);
          if (mr?.state) params.set('state', mr.state);
          if (mr?.pipeline?.id) params.set('pipeline', mr.pipeline.id);
          if (mr?.pipeline?.status) params.set('pipeline_status', mr.pipeline.status);
        }
      }
      if (force) params.set('force', '1');
      const result = await this.api('/api/workbench/lookup?' + params);
      const item = result.kind === 'issue' ? result.issue : result.mr;
      const canonical = result.kind === 'issue' ? issueRef(item) : mrRef(item);
      const key = refKey(canonical);
      this.wb.items[key] = item;
      delete this.wb.failures[key];
      return { key, ref: canonical, item };
    },

    buildWorkbenchEntries() {
      const wb = this.wb;
      const issues = new Map([...wb.recent, ...wb.mine].map((issue) => [refKey(issueRef(issue)), issue]));
      const mine = new Set(issues.keys());
      const followed = new Set(wb.state.follows.map(refKey));
      const sources = this.workbenchMrSources();
      const mrs = new Map([...sources].map(([key, value]) => [key, value.mr]));
      for (const [key, item] of Object.entries(wb.items)) {
        if (key.startsWith('issue:')) {
          if (mine.has(key) || followed.has(key) || key === wb.selected) issues.set(key, item);
        } else {
          const summary = mrs.get(key);
          const summaryUpdated = Date.parse(summary?.updated_at) || 0;
          const detailUpdated = Date.parse(item.updated_at) || 0;
          const changed = summary && summaryUpdated >= detailUpdated
            && (summaryUpdated > detailUpdated || summary.state !== item.state || (summary.sha && summary.sha !== item.sha));
          mrs.set(key, changed ? summary : item);
        }
      }
      for (const [key, mr] of mrs) mrs.set(key, { ...mr, roles: sources.get(key)?.roles || [] });
      const associated = [...mrs].filter(([key]) => sources.has(key) || followed.has(key)).map(([, mr]) => mr);
      const mrIndex = this.buildMrIndex(associated);
      const linked = new Set();
      const entries = [];
      for (const [key, issue] of issues) {
        const matches = new Map(this.mrsFor(issue, mrIndex).map((mr) => [refKey(mrRef(mr)), mr]));
        const related = this.wbRelations(key);
        if (related.mr) {
          const mrKey = refKey(mrRef(related.mr));
          matches.set(mrKey, mrs.get(mrKey) || related.mr);
        }
        for (const mrKey of matches.keys()) linked.add(mrKey);
        const associatedFollow = [...matches.keys()].some((mrKey) => followed.has(mrKey));
        entries.push(workbenchEntry(issue, [...matches.values()], related, {
          mine: mine.has(key), followed: followed.has(key) || associatedFollow,
          inQueue: mine.has(key) || followed.has(key) || associatedFollow,
        }));
      }
      for (const [key, mr] of mrs) {
        const inQueue = !linked.has(key) && (followed.has(key) || (mr.state === 'opened' && sources.has(key)));
        if (inQueue || key === wb.selected) {
          entries.push(workbenchEntry(null, [mr], this.wbRelations(key), { mine: false, followed: followed.has(key), inQueue }));
        }
      }
      return entries;
    },

    wbSortEntries(entries) {
      const sort = this.wb.sort || 'urgency';
      return [...entries].sort((a, b) => {
        if (sort === 'due') {
          const da = Number.isFinite(a.dueDays) ? a.dueDays : Infinity;
          const db = Number.isFinite(b.dueDays) ? b.dueDays : Infinity;
          if (da !== db) return da - db;
          return b.urgency - a.urgency || b.updated - a.updated;
        }
        if (sort === 'priority') {
          if (b.priorityRank !== a.priorityRank) return b.priorityRank - a.priorityRank;
          return b.urgency - a.urgency || b.updated - a.updated;
        }
        if (sort === 'recent') {
          return b.updated - a.updated;
        }
        return b.urgency - a.urgency || b.priorityRank - a.priorityRank || b.updated - a.updated;
      });
    },

    wbRelations(key) {
      const refs = this.wb.state.links[key] || {};
      const find = (ref) => ref && this.wb.items[refKey(ref)];
      return {
        mr: find(refs.mr), qa: find(refs.qa), dependency: find(refs.dependency),
        qaRef: refs.qa, dependencyRef: refs.dependency,
      };
    },

    updateWorkbenchProjection() {
      const wb = this.wb;
      // 首屏正在拉取核心数据源时先不投影：避免 MR 列表先到、工单列表后到导致先渲染 MR 标题行再换成工单主题
      if (wb.loading && !wb.initialReady) return;
      const entries = this.wbSortEntries(this.buildWorkbenchEntries());
      const query = wb.search.trim().toLowerCase().replace(/^#(?=\d)/, '');
      if (wb.scope === 'followed') wb.scope = 'all';
      const visible = entries.filter((entry) => {
        if (!entry.inQueue) return false;
        if (wb.scope === 'mine' && !entry.mine) return false;
        if (wb.project && wb.project !== entry.projectKey) return false;
        if (wb.version && wb.version !== entry.versionKey) return false;
        if (wb.role && !entry.roles.includes(wb.role)) return false;
        if (query) {
          const mrTokens = entry.mrs.flatMap((mr) => ['!' + mr.iid, mr.title, mr.source_branch, mr.project_path]);
          const hay = [
            entry.label, entry.issue?.id, entry.title, entry.project, entry.version,
            entry.issue?.branch, ...mrTokens,
          ].filter(Boolean).join(' ').toLowerCase();
          if (!hay.includes(query)) return false;
        }
        return true;
      });
      wb.entries = entries;
      wb.visible = visible;
      const matchFn = (entry) => entry.group === wb.queue && (
        !wb.tags.length
          ? !entry.isStaleDraft || this.entryHasReviewLoop(entry)
          : this.entryMatchesTags(entry, wb.tags)
      );
      wb.active = wb.selected
        ? entries.find((entry) => entry.key === wb.selected) || null
        : (visible.find(matchFn) || visible.find((entry) => entry.group === wb.queue) || null);
      if (typeof this.syncUrl === 'function') this.syncUrl();
    },
    get wbProjects() {
      const unique = new Map();
      const counts = new Map();
      for (const entry of this.wb.entries) {
        if (!entry.inQueue || !entry.project) continue;
        if (!unique.has(entry.projectKey)) unique.set(entry.projectKey, entry.project);
        counts.set(entry.projectKey, (counts.get(entry.projectKey) || 0) + 1);
      }
      return [...unique].map(([key, label]) => ({ key, label, count: counts.get(key) || 0 }))
        .sort((a, b) => a.label.localeCompare(b.label, 'zh-CN'));
    },
    get wbVersions() {
      const entries = this.wb.entries.filter((entry) => entry.inQueue && entry.versionKey && (!this.wb.project || entry.projectKey === this.wb.project));
      const unique = new Map();
      const nameCount = new Map();
      const counts = new Map();
      for (const entry of entries) {
        counts.set(entry.versionKey, (counts.get(entry.versionKey) || 0) + 1);
        if (!unique.has(entry.versionKey)) {
          unique.set(entry.versionKey, { version: entry.version, project: entry.project });
          nameCount.set(entry.version, (nameCount.get(entry.version) || 0) + 1);
        }
      }
      return [...unique.entries()].map(([key, info]) => ({
        key,
        count: counts.get(key) || 0,
        label: !this.wb.project && (nameCount.get(info.version) || 0) > 1 && info.project
          ? `${info.version} (${info.project})`
          : info.version,
      })).sort((a, b) => a.label.localeCompare(b.label, 'zh-CN', { numeric: true }));
    },
    get wbVisible() { return this.wb.visible; },
    get wbActiveEntry() { return this.wb.active; },
    get wbMobileFilterCount() {
      const wb = this.wb;
      return [wb.project, wb.version, wb.sort !== 'urgency', wb.scope !== 'all', wb.role].filter(Boolean).length;
    },
    get wbExtraFilterCount() {
      return (this.wb.sort !== 'urgency' ? 1 : 0) + (this.wb.scope !== 'all' ? 1 : 0) + (this.wb.role ? 1 : 0);
    },
    get wbActiveList() {
      const group = this.wbQueueGroups.find((item) => item.key === this.wb.queue);
      if (!group) return [];
      return this.wb.staleExpanded ? [...group.activeEntries, ...group.staleEntries] : group.activeEntries;
    },
    wbRowSeverity(entry) {
      return wbRowSeverity(entry);
    },
    entryReviewLoopItem(entry) {
      if (!entry?.mrs?.length) return null;
      const list = entry.mrs.map((mr) => this.reviewLoopItem(mr)).filter(Boolean);
      if (!list.length) return null;
      return list.find((item) => item.enabled) || list[0];
    },
    entryHasReviewLoop(entry) {
      return Boolean(this.entryReviewLoopItem(entry));
    },
    stepWorkbench(delta) {
      const list = this.wbActiveList;
      if (!list.length) return;
      const curKey = this.wbActiveEntry?.key;
      const idx = list.findIndex((item) => item.key === curKey);
      const nextIdx = idx === -1 ? 0 : Math.min(Math.max(idx + delta, 0), list.length - 1);
      const target = list[nextIdx];
      if (!target || target.key === curKey) return;
      this.selectWorkbench(target);
      this.$nextTick(() => {
        document.querySelector('.wb-row.wb-selected')?.scrollIntoView({ block: 'nearest' });
      });
    },
    entryMatchesTags(entry, selected) {
      if (!selected.length) return true;
      if (selected.includes('aiLoop') && this.entryHasReviewLoop(entry)) return true;
      if (selected.includes('noLoop') && !this.entryHasReviewLoop(entry) && (entry.mrs || []).some((mr) => mr.state === 'opened')) return true;
      return entry.tags.some((tag) => selected.includes(tag.key));
    },
    get wbFilterTags() {
      const counts = new Map();
      const selected = this.wb.tags;
      let aiLoopCount = 0;
      let noLoopCount = 0;
      for (const entry of this.wbVisible) {
        if (entry.group !== this.wb.queue) continue;
        if (entry.isStaleDraft && !this.entryHasReviewLoop(entry)) continue;
        if (this.entryHasReviewLoop(entry)) aiLoopCount += 1;
        else if ((entry.mrs || []).some((mr) => mr.state === 'opened')) noLoopCount += 1;
        for (const tag of entry.tags) counts.set(tag.key, (counts.get(tag.key) || 0) + 1);
      }
      const list = [];
      if (aiLoopCount > 0 || selected.includes('aiLoop')) {
        list.push({ ...WORKBENCH_TAGS.aiLoop, key: 'aiLoop', count: aiLoopCount });
      }
      if (noLoopCount > 0 || selected.includes('noLoop')) {
        list.push({ ...WORKBENCH_TAGS.noLoop, key: 'noLoop', count: noLoopCount });
      }
      for (const [key, tag] of Object.entries(WORKBENCH_TAGS)) {
        if (key === 'aiLoop' || key === 'noLoop') continue;
        if (key === 'task' && !selected.includes('task')) continue;
        if (counts.has(key) || selected.includes(key)) {
          list.push({ ...tag, key, count: counts.get(key) || 0 });
        }
      }
      return list;
    },
    get wbQueueGroups() {
      const entries = this.wbVisible;
      const hasQueryOrTag = Boolean(this.wb.search.trim() || this.wb.tags.length);
      return WORKBENCH_GROUPS.map((group) => {
        const matches = entries.filter((entry) => entry.group === group.key);
        let filtered = matches;
        if (group.key === this.wb.queue && this.wb.tags.length) {
          filtered = matches.filter((entry) => this.entryMatchesTags(entry, this.wb.tags));
        }
        const staleEntries = group.key === 'action' && !hasQueryOrTag
          ? filtered.filter((entry) => entry.isStaleDraft && !this.entryHasReviewLoop(entry))
          : [];
        const activeEntries = staleEntries.length
          ? filtered.filter((entry) => !entry.isStaleDraft || this.entryHasReviewLoop(entry))
          : filtered;
        const blocked = matches.filter((entry) => !entry.isStaleDraft && entry.urgency >= 3).length;
        const activeTotal = group.key === 'action'
          ? matches.filter((entry) => !entry.isStaleDraft || this.entryHasReviewLoop(entry)).length
          : matches.length;
        return {
          ...group,
          total: activeTotal,
          filtered: filtered.length,
          blocked,
          staleCount: staleEntries.length,
          entries: activeEntries,
          activeEntries,
          staleEntries,
        };
      });
    },
    goWorkbenchPickMr() {
      this.switchTab('workbench');
      this.showWorkbenchQueue('action');
      this.wb.tags = ['noLoop'];
    },
    showWorkbenchQueue(key) {
      if (this.wb.queue !== key) {
        this.wb.tags = [];
        this.wb.selected = '';
        this.wb.staleExpanded = false;
      }
      this.wb.queue = key;
      this.wb.section = 'queue';
      if (typeof this.syncUrl === 'function') this.syncUrl();
      this.$nextTick(() => this.autoLoadActiveDiscussions());
    },
    setWorkbenchSort(sort) {
      this.wb.sort = sort;
      try { localStorage.setItem('rb_wb_sort', sort); } catch {}
    },
    get hasWorkbenchFilters() {
      const wb = this.wb;
      return Boolean(wb.search.trim() || wb.scope !== 'all' || wb.project || wb.version || wb.role || wb.tags.length);
    },
    clearWorkbenchFilters() {
      const wb = this.wb;
      wb.search = '';
      wb.scope = 'all';
      wb.project = '';
      wb.version = '';
      wb.role = '';
      wb.viewId = '';
      wb.tags = [];
      wb.selected = '';
    },
    filterWorkbenchTag(key) {
      const wb = this.wb;
      if (!key) {
        wb.tags = [];
      } else {
        wb.tags = wb.tags.includes(key) ? wb.tags.filter((item) => item !== key) : [...wb.tags, key];
      }
      wb.selected = '';
      if (typeof this.syncUrl === 'function') this.syncUrl();
    },
    workbenchRowTag(entry) {
      const tags = (entry && entry.tags) || [];
      const loop = this.entryReviewLoopItem(entry);
      if (tags.length) return tags[0];
      if (loop) {
        const meta = this.reviewLoopStatusMeta(loop);
        return { key: 'ai', label: 'AI · ' + meta.label, tone: meta.tone };
      }
      return null;
    },
    toggleWorkbenchQueue(key) { this.wb.expanded[key] = !this.wb.expanded[key]; },
    get wbActiveQueueGroup() {
      return this.wbQueueGroups.find((group) => group.key === this.wb.queue) || null;
    },
    get wbBriefScopeText() {
      const parts = [];
      const group = WORKBENCH_GROUPS.find((g) => g.key === this.wb.queue);
      if (group) parts.push(group.label);
      parts.push(this.wbProjectLabel || '全部项目');
      parts.push(this.wbVersionLabel || '全部版本');
      if (this.wb.role) parts.push((MR_ROLE_LABELS && MR_ROLE_LABELS[this.wb.role]) || this.wb.role);
      if (this.wb.scope === 'mine') parts.push('Redmine 指派给我');
      if (this.wb.scope === 'followed') parts.push('我关注');
      if (this.wb.tags.length) parts.push('标签 ' + this.wb.tags.map((key) => (WORKBENCH_TAGS[key]?.label || key)).join('、'));
      if (this.wb.search.trim()) parts.push('搜索“' + this.wb.search.trim() + '”');
      return parts.join(' · ');
    },
    get wbFailedLookups() { return Object.values(this.wb.failures); },
    worktreesForEntry(entry) {
      if (!entry) return [];
      const branches = new Set([entry.issue?.branch, ...entry.mrs.map((mr) => mr.source_branch)].filter(Boolean));
      return this.wb.worktrees.filter((tree) => branches.has(tree.branch));
    },
    get wbVisibleWorktrees() {
      return this.worktreesForEntry(this.wbActiveEntry);
    },

    closeWorkbenchMobileDetail() { this.wb.mobileDetailOpen = false; },
    selectWorkbench(entry) {
      this.recordRecentView(entry.ref);
      this.wb.selected = entry.key;
      this.wb.linkInput = '';
      this.wb.linkError = '';
      this.wb.section = 'queue';
      if (typeof this.syncUrl === 'function') this.syncUrl();
      if (this.tab !== 'workbench') this.switchTab('workbench');
      if (entry.ref.kind === 'issue' && !this.wb.items[entry.key]?.relations) {
        this.readWorkbenchRef(entry.ref).catch((err) => {
          this.wb.failures[entry.key] = { ref: entry.ref, message: err.message };
        });
      }
      if (typeof matchMedia === 'function' && matchMedia('(max-width: 900px)').matches) {
        this.wb.mobileDetailOpen = true;
      } else {
        this.$nextTick(() => {
          const scroll = this.$refs.wbDetail?.querySelector('.wb-detail-scroll');
          if (scroll) scroll.scrollTop = 0;
          else if (this.$refs.wbDetail) this.$refs.wbDetail.scrollTop = 0;
        });
      }
      this.$nextTick(() => this.autoLoadActiveDiscussions());
    },

    autoLoadActiveDiscussions(entry = this.wbActiveEntry) {
      if (!entry || !entry.mrs?.length) return;
      for (const mr of entry.mrs) {
        if (mr.state !== 'opened' || !mr.has_unresolved_discussions) continue;
        const key = refKey(mrRef(mr));
        if (this.wb.discussions[key] === undefined && !this.wb.discussionBusy[key] && !this.wb.discussionErrors[key]) {
          this.loadWorkbenchDiscussions(mr, false);
        }
      }
    },

    workbenchKnownIssue(id) {
      const target = String(id || '').trim();
      if (!target) return null;
      return this.wb.items['issue:' + target]
        || this.wb.mine.find((item) => String(item.id) === target)
        || this.wb.recent.find((item) => String(item.id) === target)
        || null;
    },

    isWorkbenchFollowed(ref) { return this.wb.state.follows.some((item) => refKey(item) === refKey(ref)); },
    toggleWorkbenchFollow(ref) {
      const follows = this.wb.state.follows;
      const key = refKey(ref);
      if (this.isWorkbenchFollowed(ref)) {
        this.wb.state.follows = follows.filter((item) => refKey(item) !== key);
        delete this.wb.failures[key];
      } else {
        this.wb.state.follows = [...follows, ref];
        this.readWorkbenchRef(ref).catch((err) => { this.wb.failures[key] = { ref, message: err.message }; });
      }
      this.persistWorkbench();
    },

    async saveWorkbenchLink(entry) {
      const wb = this.wb;
      const option = WB_LINKS.find((link) => link.key === wb.linkKind);
      if (wb.linkBusy || !option) return;
      const ref = recognizeWorkbenchRef(wb.linkInput, wb.config);
      if (!ref || ref.kind !== option.kind) {
        wb.linkError = option.kind === 'mr' ? '请输入完整 MR 链接或项目路径!编号' : '请输入 Redmine 工单编号或链接';
        return;
      }
      wb.linkBusy = true;
      wb.linkError = '';
      try {
        const result = await this.readWorkbenchRef(ref);
        if (result.key === entry.key || (option.key === 'dependency' && entry.mrs.some((mr) => refKey(mrRef(mr)) === result.key))) {
          wb.linkError = '关联事项需要与当前事项不同';
          return;
        }
        wb.state.links[entry.key] = { ...wb.state.links[entry.key], [option.key]: result.ref };
        wb.linkInput = '';
        this.persistWorkbench();
      } catch (err) {
        wb.linkError = err.message;
      } finally {
        wb.linkBusy = false;
      }
    },
    clearWorkbenchLink(entry, role) {
      const links = { ...this.wb.state.links[entry.key] };
      delete links[role];
      this.wb.state.links[entry.key] = links;
      this.persistWorkbench();
    },

    async loadWorkbenchDiscussions(mr, force = false) {
      const key = refKey(mrRef(mr));
      const wb = this.wb;
      if (wb.discussionBusy[key]) return;
      wb.discussionBusy[key] = true;
      delete wb.discussionErrors[key];
      try {
        const query = new URLSearchParams({ project: mr.project_id, id: mr.iid });
        if (force) query.set('force', '1');
        const data = await this.api('/api/workbench/discussions?' + query);
        wb.discussions[key] = data.discussions;
        wb.lastComments[key] = data.lastComment || null;
      } catch (err) {
        wb.discussionErrors[key] = err.message;
      } finally {
        wb.discussionBusy[key] = false;
      }
    },

    toggleDiscussionExpanded(id) { this.wb.expandedDiscussions[id] = !this.wb.expandedDiscussions[id]; },
    isDiscussionExpanded(id) { return Boolean(this.wb.expandedDiscussions[id]); },
    isReviewLoopDiscussionCollapsible(d) {
      if (!d) return false;
      const text = String(d.excerpt || '');
      const lineBreaks = (text.match(/\n/g) || []).length;
      return Boolean(d.truncated || text.length > 360 || lineBreaks >= 3 || text.includes('```'));
    },
    workbenchMrKey(mr) { return refKey(mrRef(mr)); },
    reviewLoopMrKey(mr) { return mr ? String(mr.project_id) + '!' + String(mr.iid) : ''; },
    wbDiscussionLabel(state) {
      return ({ self: '我发起 · 未解决', replied: '已回复 · 待复核', unanswered: '我尚未回复', open: '未解决' })[state];
    },
    async reviewLoopApi(apiPath, { method = 'GET', body } = {}) {
      const headers = {};
      const options = { method, headers, credentials: 'same-origin' };
      if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
        options.body = JSON.stringify(body);
      }
      if (method === 'GET') {
        const etag = this.wb.reviewLoop.etag;
        if (etag) headers['If-None-Match'] = etag;
      }
      const res = await fetch(apiPath, options);
      if (res.status === 304) return this._reviewLoopCachedState || null;
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const err = new Error(data.error || 'HTTP ' + res.status);
        err.status = res.status;
        err.data = data;
        if (res.status === 401 && typeof this.handleAuthRequired === 'function') this.handleAuthRequired();
        throw err;
      }
      if (method === 'GET') {
        this.wb.reviewLoop.etag = res.headers.get('etag') || '';
        if (data && data.items) this._reviewLoopCachedState = data;
      }
      return data;
    },
    applyReviewLoopState(data) {
      if (!data) return;
      const rl = this.wb.reviewLoop;
      rl.loaded = true;
      rl.fetchedAt = new Date().toISOString();
      rl.defaultRunner = data.defaultRunner || 'agy';
      rl.defaultMaxRounds = Number(data.defaultMaxRounds) || rl.defaultMaxRounds || 10;
      rl.aiUser = data.aiUser || 'code-ai';
      rl.runner = data.runner || null;
      rl.items = mergeReviewLoopItems(rl.items, data.items);
      rl.error = '';
      if (rl.selectedKey && !rl.items[rl.selectedKey]) rl.selectedKey = '';
      if (!rl.defaultRunnerChoice) rl.defaultRunnerChoice = rl.defaultRunner;
    },
    async loadReviewLoopState() {
      if (!this.hasWorkbench) return;
      if (this._reviewLoopInFlight) return this._reviewLoopInFlight;
      this._reviewLoopInFlight = (async () => {
        try {
          const data = await this.reviewLoopApi('/api/review-loop/state');
          if (data) this.applyReviewLoopState(data);
          this.scheduleReviewLoopRefresh();
        } catch (err) {
          this.wb.reviewLoop.error = err.message;
          this.scheduleReviewLoopRefresh({ failed: true });
        } finally {
          this._reviewLoopInFlight = null;
        }
      })();
      return this._reviewLoopInFlight;
    },
    scheduleReviewLoopRefresh({ failed = false } = {}) {
      if (typeof window === 'undefined') return;
      clearTimeout(this._reviewLoopTimer);
      const pageOpen = this.tab === 'loop';
      const active = Object.values(this.wb.reviewLoop.items || {})
        .some((item) => item.enabled && (REVIEW_LOOP_POLL_ACTIVE_STATUSES.has(item.status) || Boolean(item.humanBatch) || Boolean(item.worktreeRequest) || Boolean(item.worktreeSyncRequest) || Boolean(item.worktreeCleanRequest)));
      if (!pageOpen && !active) return;
      const delay = failed ? 15_000 : (pageOpen ? 5_000 : 20_000);
      this._reviewLoopTimer = setTimeout(() => {
        if (typeof document === 'undefined' || document.visibilityState === 'visible') {
          this.loadReviewLoopState();
        } else {
          this.scheduleReviewLoopRefresh();
        }
      }, delay);
    },
    setReviewLoopBusy(key, flag) {
      this.wb.reviewLoop.busy = { ...this.wb.reviewLoop.busy, [key]: flag };
    },
    get reviewLoopList() {
      return Object.values(this.wb.reviewLoop.items || {})
        .sort((a, b) => (Date.parse(b.updatedAt || b.createdAt || 0) || 0) - (Date.parse(a.updatedAt || a.createdAt || 0) || 0));
    },
    get reviewLoopActiveRun() {
      for (const item of Object.values(this.wb.reviewLoop.items || {})) {
        if (item.activeRun) return { ...item.activeRun, key: item.key, iid: item.iid };
      }
      return null;
    },
    reviewLoopBucket(item) { return reviewLoopBucketOf(item); },
    get reviewLoopCounts() {
      const counts = { all: 0, attention: 0, active: 0, done: 0, paused: 0 };
      for (const item of this.reviewLoopList) {
        counts.all += 1;
        counts[reviewLoopBucketOf(item)] += 1;
      }
      return counts;
    },
    get reviewLoopFilterLabel() {
      return ({ all: '全部', attention: '需处理', active: '处理中', done: '已通过', paused: '已暂停' })[this.wb.reviewLoop.filter || 'all'] || '全部';
    },
    get reviewLoopPageList() {
      const filter = this.wb.reviewLoop.filter || 'all';
      return filter === 'all' ? this.reviewLoopList : this.reviewLoopList.filter((item) => this.reviewLoopBucket(item) === filter);
    },
    get reviewLoopSelectedItem() {
      const rl = this.wb.reviewLoop;
      const list = this.reviewLoopPageList;
      if (rl.selectedKey) {
        const picked = rl.items?.[rl.selectedKey];
        if (picked && list.some((item) => item.key === picked.key)) return picked;
      }
      return list[0] || null;
    },
    get reviewLoopSelectedKey() {
      return this.reviewLoopSelectedItem?.key || '';
    },
    selectReviewLoopItem(key) {
      this.wb.reviewLoop.selectedKey = key;
      if (typeof matchMedia === 'function' && matchMedia('(max-width: 900px)').matches) {
        this.wb.reviewLoop.mobileDetailOpen = true;
      }
      this.$nextTick(() => {
        this.$refs.lpList?.querySelector('.lp-row.selected')?.scrollIntoView({ block: 'nearest' });
      });
    },
    closeReviewLoopMobileDetail() { this.wb.reviewLoop.mobileDetailOpen = false; },
    reviewLoopItemAsMr(item) {
      return item ? { project_id: item.projectId, iid: item.iid } : null;
    },
    reviewLoopIssueLabel(item) {
      const issue = item?.issue;
      if (!issue || !issue.id) return '';
      return '#' + issue.id;
    },
    reviewLoopIssueStatus(item) {
      const issue = item?.issue;
      return issue ? (issue.status || '状态未知') : '';
    },
    issueStatusClass(status) {
      const clean = String(status || '').trim();
      return clean ? 'st-' + clean.replace(/\s+/g, '-') : 'st-unknown';
    },
    wbEntryBranch(entry) {
      if (!entry) return '';
      const branches = [...new Set([entry.issue?.branch, ...(entry.mrs || []).map((mr) => mr.source_branch)].filter(Boolean))];
      if (!branches.length) return '';
      return branches.length > 1 ? branches[0] + ' +' + (branches.length - 1) : branches[0];
    },
    wbEntryBranches(entry) {
      if (!entry) return [];
      return [...new Set([entry.issue?.branch, ...(entry.mrs || []).map((mr) => mr.source_branch)].filter(Boolean))];
    },
    toggleEntryBranches() { this.wb.branchExpanded = !this.wb.branchExpanded; },
    wbEntryTargetBranch(entry) {
      if (!entry) return '';
      const targets = [...new Set((entry.mrs || []).map((mr) => mr.target_branch).filter(Boolean))];
      return targets.length === 1 ? targets[0] : '';
    },
    reviewLoopNeedsWorktreeSync(item) {
      if (!item) return false;
      if (item.worktreeSyncRequest) return true;
      if (item.status === 'paused_stale_worktree') return true;
      return item.status === 'paused_agent'
        && /本地工作(?:区|树)HEAD\s+[0-9a-f]+\s*与远端MR head\s+[0-9a-f]+\s*不一致/i.test(String(item.lastReason || ''));
    },
    reviewLoopRowStatus(item) {
      if (!item) return { tone: 'neutral', label: '未开启' };
      const reason = String(item.lastReason || '').trim();
      const hero = this.reviewLoopHero(item);
      switch (item.status) {
        case 'converged': return { tone: 'good', label: '已通过' };
        case 'closed': return { tone: 'neutral', label: 'MR 已关闭' };
        case 'disabled': return { tone: 'neutral', label: '跟进已暂停' };
        case 'running': return { tone: 'waiting', label: `第 ${item.activeRun?.round || item.round + 1 || 1} 轮执行中` };
        case 'queued': return { tone: 'waiting', label: '已排队，等待执行' };
        case 'watching': return { tone: 'waiting', label: '跟进中' };
        case 'waiting_pipeline': return { tone: 'waiting', label: '等待流水线' };
        case 'waiting_ci': return { tone: 'waiting', label: 'CI / AI 审查中' };
        case 'waiting_review': return { tone: /已处理过/.test(reason) ? 'attention' : 'waiting', label: /已处理过/.test(reason) ? '等待新提交' : '等待下轮复核' };
        case 'paused_draft': return { tone: 'attention', label: 'Draft · 待移除' };
        case 'paused_conflict': return { tone: 'danger', label: /rebase/i.test(reason) ? '需 rebase' : '合并冲突 · 待处理' };
        case 'paused_human': return { tone: 'danger', label: '有人类评论 · 待人工处理' };
        case 'paused_no_worktree': return { tone: 'attention', label: '缺 worktree · 待准备' };
        case 'paused_stale_worktree': return { tone: 'attention', label: '本地分支落后 · 待同步' };
        case 'paused_dirty_worktree': return { tone: 'attention', label: 'worktree 有未提交改动' };
        case 'paused_max_rounds': return { tone: 'attention', label: '已达轮数上限' };
        case 'paused_rebutted': return { tone: 'attention', label: 'AI 已回复不改 · 待确认' };
        case 'paused_confirm_resolve': return { tone: 'attention', label: '讨论待确认关闭' };
        case 'paused_cancelled': return { tone: 'neutral', label: '已手动中止' };
        case 'paused_agent': return { tone: 'danger', label: '执行异常暂停' };
        case 'paused_timeout': return { tone: 'danger', label: '执行超时' };
        case 'ci_failed': return { tone: 'danger', label: 'CI 未通过' };
        case 'ai_review_failed': return { tone: 'danger', label: 'AI 审查异常' };
        default: return { tone: hero.tone, label: hero.label || '跟进状态' };
      }
    },
    reviewLoopHero(item) {
      if (!item) return { tone: 'neutral', label: '未开启', title: '尚未开启评审跟进', detail: '' };
      const reason = String(item.lastReason || '').trim();
      const blockersText = (item.blockers || []).map((b) => b.title).filter(Boolean).join('；');
      const make = (tone, label, title, detail) => ({ tone, label, title, detail: detail || (blockersText ? detailFromReason(blockersText) : '') });
      if (this.reviewLoopNeedsWorktreeSync(item) && item.status !== 'paused_stale_worktree') {
        return make('attention', '需处理', '本地分支落后远端', '同步 worktree 后继续');
      }
      switch (item.status) {
        case 'running':
          return make('waiting', '处理中', `正在执行第 ${item.activeRun?.round || item.round + 1 || 1} 轮`, '');
        case 'queued':
          return make('waiting', '处理中', '已入队，等待 Runner 领取', '');
        case 'watching':
          return make('waiting', '处理中', '等待审查结果', '');
        case 'waiting_pipeline':
          return make('waiting', '处理中', '等待流水线创建', '');
        case 'waiting_ci':
          return make('waiting', '处理中', 'CI 与 AI 审查运行中', '');
        case 'waiting_review':
          if (/已处理过/.test(reason)) return make('attention', '需处理', '当前提交已处理过', '推送新提交后自动继续，或手动重检');
          return make('waiting', '处理中', '等待下一轮复核', '');
        case 'paused_draft':
          return make('attention', '需处理', 'MR 还是 Draft', '移除 Draft 后自动继续');
        case 'paused_conflict': {
          const needRebase = /rebase/i.test(String(item.lastReason || ''));
          return make('danger', '需处理', needRebase ? 'MR 需要 rebase' : 'MR 存在合并冲突', '处理后自动继续');
        }
        case 'paused_human':
          return make('danger', '需处理', '存在人类评论', '可让 AI 修复待处理评论，或到 MR 查看');
        case 'paused_no_worktree':
          return make('attention', '需处理', '本机缺少 worktree', '准备 worktree 后继续');
        case 'paused_stale_worktree':
          return make('attention', '需处理', '本地分支落后远端', '同步 worktree 后继续');
        case 'paused_dirty_worktree':
          return make('attention', '需处理', 'worktree 有未提交改动', '暂存改动后重试，或复制命令自行处理');
        case 'paused_cancelled':
          return make('neutral', '已暂停', '任务已手动中止', '可重新执行');
        case 'paused_agent':
          return make('danger', '已暂停', 'Runner 执行暂停', detailFromReason(reason, '查看最近一次执行记录'));
        case 'paused_rebutted':
          return make('attention', '待确认', 'AI 已回复说明不改', '到 MR 确认是否继续');
        case 'paused_confirm_resolve':
          return make('attention', '待确认', '复审已结束，讨论待关闭', '确认后关闭 code-ai 讨论');
        case 'paused_max_rounds':
          return make('attention', '需处理', '已达轮数上限', '重置轮次后可继续');
        case 'paused_timeout':
          return make('danger', '异常', 'Runner 超时未回报', '清理现场后重新执行');
        case 'converged':
          return make('good', '已通过', '没有未解决讨论，CI 已通过', '');
        case 'ci_failed':
          return make('danger', '需处理', '流水线未通过', '查看失败 job 并修复');
        case 'ai_review_failed':
          return make('danger', '需处理', 'AI 审查任务异常', '查看日志或重试');
        case 'disabled':
          return make('neutral', '已暂停', '跟进已暂停', '恢复后继续巡检');
        case 'closed':
          return make('neutral', '已结束', 'MR 已关闭', '');
        default: {
          const meta = reviewLoopStatusMeta(item);
          return make(meta.tone, '跟进状态', reason || blockersText || meta.label, '');
        }
      }
    },
    reviewLoopBatchCount(item) {
      const human = Math.max(0, Number(item?.diagnostics?.discussions?.humanCount ?? item?.humanCount ?? 0) || 0);
      const ai = Math.max(0, Number(item?.diagnostics?.discussions?.actionableAiCount ?? item?.actionableAiCount ?? 0) || 0);
      return human + ai;
    },
    reviewLoopPrimaryLabel(item) {
      if (!item) return '';
      if (this.reviewLoopNeedsWorktreeSync(item)) return item.worktreeSyncRequest ? '同步 worktree…' : '同步 worktree 并继续';
      if (this.reviewLoopNeedsWorktree(item)) return item.worktreeRequest ? '准备 worktree…' : '准备 worktree';
      if (item.status === 'paused_human') {
        const loaded = this.reviewLoopHumanDiscussions(item);
        if (loaded && loaded.length > 0) {
          const count = this.reviewLoopHumanSelectedIds(item).length;
          return count > 0 ? `修复选中的 ${count} 条评论` : '';
        }
        const fallback = this.reviewLoopBatchCount(item);
        return fallback > 0 ? `修复这 ${fallback} 条评论` : '';
      }
      if (item.status === 'paused_max_rounds') return '重置轮次并继续';
      if (item.status === 'paused_dirty_worktree') return item.worktreeCleanRequest ? '清理并重试…' : '暂存改动并重试';
      if (['paused_agent', 'paused_timeout', 'paused_cancelled'].includes(item.status)) return '重新执行';
      if (item.status === 'paused_confirm_resolve') return '确认已解决并关闭讨论';
      return '';
    },
    async runReviewLoopPrimaryAction(item) {
      if (!item) return;
      const key = item.key || '';
      if (this.reviewLoopNeedsWorktreeSync(item)) return this.syncReviewLoopWorktree(key);
      if (this.reviewLoopNeedsWorktree(item)) return this.prepareReviewLoopWorktree(key);
      if (item.status === 'paused_human') {
        const loaded = this.reviewLoopHumanDiscussions(item);
        if (loaded && loaded.length > 0) {
          const ids = this.reviewLoopHumanSelectedIds(item);
          if (!ids.length) return undefined;
          return this.fixReviewLoopHumanBatch(key, ids);
        }
        return this.fixReviewLoopHumanBatch(key);
      }
      if (item.status === 'paused_max_rounds') return this.resetReviewLoopKey(key);
      if (item.status === 'paused_confirm_resolve') return this.resolveReviewLoopDiscussions(key);
      if (item.status === 'paused_dirty_worktree') return this.cleanReviewLoopWorktree(item);
      if (['paused_agent', 'paused_timeout', 'paused_cancelled'].includes(item.status)) {
        return this.runReviewLoopKeyNow(key);
      }
      return undefined;
    },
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
    reviewLoopExternalActionLabel(item) {
      if (!item) return '';
      if (this.reviewLoopPrimaryLabel(item)) return '';
      if (item.status === 'paused_draft') return '去 MR 移除 Draft';
      if (item.status === 'paused_conflict') return '去 MR 处理冲突';
      if (item.status === 'paused_human') return '去 MR 看讨论';
      if (item.status === 'paused_rebutted') return '去 MR 确认';
      if (item.status === 'ci_failed') return '去 MR 看 CI';
      if (item.status === 'ai_review_failed') return '去 MR 看 AI 审查';
      return '';
    },
    reviewLoopFactsText(item) {
      if (!item) return '';
      const parts = [];
      const ci = this.reviewLoopCoreCiLabel(item).text;
      const ai = this.reviewLoopAiJobLabel(item).text;
      if (ci) parts.push(ci);
      if (ai) parts.push(ai);
      const d = item.diagnostics?.discussions;
      if (d) parts.push(`未解决讨论：AI ${d.aiCount ?? item.aiCount ?? 0} · 人类 ${d.humanCount ?? item.humanCount ?? 0}`);
      parts.push(`${item.runner || 'agy'}${item.model ? ' · ' + item.model : ''} · 第 ${item.round || 0}/${item.maxRounds || 10} 轮`);
      return parts.join('  ·  ');
    },
    reviewLoopTechSummary(item) {
      const count = Array.isArray(item?.runs) ? item.runs.length : 0;
      return count ? `更多操作与技术细节 · 执行记录 ${count} 次` : '更多操作与技术细节';
    },
    reviewLoopActiveMeta(item) {
      const active = item?.activeRun;
      if (!active) return '';
      const parts = [];
      if (active.pid) parts.push(`PID ${active.pid}`);
      else parts.push('进程启动中…');
      parts.push(`第 ${active.round || item.round + 1 || 1}/${item.maxRounds || 10} 轮`);
      if (active.startedAt) {
        parts.push(`开始 ${this.formatDateTime(active.startedAt)}`);
        const elapsedMs = Date.now() - Date.parse(active.startedAt);
        if (Number.isFinite(elapsedMs) && elapsedMs >= 0) parts.push(`已运行 ${this.reviewLoopRunDuration({ durationMs: elapsedMs })}`);
      }
      return parts.join(' · ');
    },
    reviewLoopRunBlockerLabel(blocker) {
      return ({
        dirty_worktree: 'worktree 有未提交改动',
        no_worktree: '缺少 worktree',
        stale_worktree: 'worktree 落后远端',
        timeout: '执行超时',
        cancelled: '已手动中止',
        runner_error: '执行器启动失败',
      })[String(blocker || '')] || '';
    },
    reviewLoopDiffStat(stat) {
      const raw = String(stat || '');
      if (!raw) return '';
      const ins = raw.match(/(\d+)\s+insertion/i);
      const del = raw.match(/(\d+)\s+deletion/i);
      const parts = [];
      if (ins) parts.push('+' + ins[1]);
      if (del) parts.push('−' + del[1]);
      return parts.join(' ');
    },
    reviewLoopRunSummary(run) {
      if (!run) return '';
      const blockerLabel = run.resultStatus === 'paused' ? this.reviewLoopRunBlockerLabel(run.blocker) : '';
      const parts = [blockerLabel ? '已暂停 · ' + blockerLabel : this.reviewLoopRunStatusLabel(run.resultStatus)];
      if (run.finishedAt || run.startedAt) parts.push(this.formatDateTime(run.finishedAt || run.startedAt));
      const duration = this.reviewLoopRunDuration(run);
      if (duration) parts.push(duration);
      const files = Array.isArray(run.changedFiles) ? run.changedFiles.length : 0;
      const diff = this.reviewLoopDiffStat(run.diffStat);
      if (files) parts.push(`${files} 个文件${diff ? '（' + diff + '）' : ''}`);
      else if (run.resultStatus === 'paused') parts.push('未改代码');
      if (run.dirtyAfter) parts.push('执行后仍有未提交改动');
      return parts.filter(Boolean).join(' · ');
    },
    reviewLoopRunFilesText(run) {
      const files = Array.isArray(run?.changedFiles) ? run.changedFiles : [];
      if (!files.length) return '';
      const shown = files.slice(0, 6).map((file) => {
        const path = String(file.path || '');
        const base = path.split('/').pop() || path;
        return `${file.status || ''} ${base}`.trim();
      }).join('、');
      return `改动文件：${shown}${files.length > 6 ? ` 等 ${files.length} 个` : ''}`;
    },
    reviewLoopRunStatusLabel(status) {
      return ({ pushed: '已推送', converged: '已通过', rebutted: '已说明不改', paused: '已暂停' })[status] || status || '已结束';
    },
    reviewLoopRunStatusTone(status) {
      if (status === 'pushed' || status === 'converged') return 'good';
      if (status === 'rebutted') return 'attention';
      if (status === 'paused') return 'attention';
      return 'neutral';
    },
    reviewLoopRunDuration(run) {
      const ms = Number(run?.durationMs);
      if (!Number.isFinite(ms) || ms < 0) return '';
      if (ms < 1000) return '不到 1 秒';
      const totalSec = Math.round(ms / 1000);
      if (totalSec < 60) return `${totalSec} 秒`;
      const mins = Math.floor(totalSec / 60);
      if (mins < 60) return `${mins} 分 ${totalSec % 60} 秒`;
      return `${Math.floor(mins / 60)} 小时 ${mins % 60} 分`;
    },
    wbShowFocus(entry) {
      if (!entry || (!entry.actions.length && !entry.waits.length)) return false;
      const open = (entry.mrs || []).filter((mr) => mr.state === 'opened');
      if (entry.issue && open.length === 1 && this.reviewLoopItem(open[0])) return false;
      return true;
    },
    reviewLoopItem(mr) {
      const key = this.reviewLoopMrKey(mr);
      return key ? (this.wb.reviewLoop.items[key] || null) : null;
    },
    reviewLoopStatusMeta(item) {
      if (!item) return { label: '未开启', tone: 'neutral' };
      return REVIEW_LOOP_STATUS_META[item.status] || { label: item.status || '未知', tone: 'neutral' };
    },
    reviewLoopNeedsWorktree(item) {
      if (!item) return false;
      if (item.worktreeRequest) return true;
      if (item.status === 'paused_no_worktree') return true;
      return item.status === 'paused_agent' && /worktree/i.test(String(item.lastReason || ''));
    },
    reviewLoopNeedsWorktreeClean(item) {
      if (!item) return false;
      if (item.worktreeCleanRequest) return true;
      return item.status === 'paused_dirty_worktree' || (item.status === 'paused_agent' && /dirty_worktree/i.test(String(item.lastReason || '')));
    },
    reviewLoopDirtyCommand(item) {
      return worktreeCleanCommand(item?.lastReason, item?.sourceBranch);
    },
    get reviewLoopManagedCount() {
      return Object.values(this.wb.reviewLoop.items || {}).filter((item) => item.enabled).length;
    },
    get reviewLoopNeedsAttentionCount() {
      return this.reviewLoopCounts.attention;
    },
    isReviewLoopConfigOpen(mr) {
      const key = this.reviewLoopMrKey(mr);
      return Boolean(key && this.wb.reviewLoop.configOpen[key]);
    },
    toggleReviewLoopConfig(mr) {
      const key = this.reviewLoopMrKey(mr);
      if (!key) return;
      this.wb.reviewLoop.configOpen = {
        ...this.wb.reviewLoop.configOpen,
        [key]: !this.wb.reviewLoop.configOpen[key],
      };
    },
    parseDiscussionSegments(raw) {
      return parseDiscussionSegments(raw);
    },
    splitTitlePrefix(title) {
      return splitTitlePrefix(title);
    },
    reviewLoopCoreCiLabel(item) {
      const st = item?.diagnostics?.coreCi?.status;
      if (st === 'success') return { text: 'CI 通过', tone: 'good', url: '' };
      if (st === 'failed') return {
        text: 'CI 未通过' + (item.diagnostics.coreCi.failedJobName ? ` (${item.diagnostics.coreCi.failedJobName})` : ''),
        tone: 'danger',
        url: item.diagnostics.coreCi.failedJobUrl || '',
      };
      if (st === 'running') return { text: 'CI 运行中', tone: 'waiting', url: '' };
      if (st === 'none' || !st) return { text: 'CI 未关联', tone: 'neutral', url: '' };
      return { text: 'CI ' + st, tone: 'neutral', url: '' };
    },
    reviewLoopAiJobLabel(item) {
      const ai = item?.diagnostics?.aiReviewJob;
      if (!ai) return { text: 'AI 审查未核查', tone: 'neutral', url: '' };
      if (ai.status === 'success') return { text: 'AI 审查完成', tone: 'good', url: ai.url || '' };
      if (ai.status === 'failed' || ai.status === 'canceled') return { text: 'AI 审查任务失败', tone: 'attention', url: ai.url || '' };
      if (ai.status === 'skipped_draft') return { text: 'AI 审查已跳过 (Draft)', tone: 'attention', url: ai.url || '' };
      if (['running', 'pending', 'created'].includes(ai.status)) return { text: 'AI 审查运行中', tone: 'waiting', url: ai.url || '' };
      if (ai.status === 'none') return { text: '未配置 AI 审查', tone: 'neutral', url: '' };
      return { text: 'AI 审查 ' + ai.status, tone: 'neutral', url: ai.url || '' };
    },
    isAssigneeCurrentUser(assignee) {
      if (!assignee || !this.user?.name) return false;
      const aTokens = String(assignee).trim().toLowerCase().split(/\s+/).filter(Boolean);
      const uTokens = String(this.user.name).trim().toLowerCase().split(/\s+/).filter(Boolean);
      if (!aTokens.length || !uTokens.length) return false;
      const aSet = new Set(aTokens);
      const uSet = new Set(uTokens);
      const [shorter, longer] = aSet.size <= uSet.size ? [aSet, uSet] : [uSet, aSet];
      for (const tok of shorter) {
        if (!longer.has(tok)) return false;
      }
      return true;
    },
    reviewLoopRunnerChoice(mr) {
      const key = this.reviewLoopMrKey(mr);
      return this.reviewLoopItem(mr)?.runner
        || (key && this.wb.reviewLoop.draftRunners[key])
        || this.wb.reviewLoop.defaultRunnerChoice
        || this.wb.reviewLoop.defaultRunner
        || 'agy';
    },
    reviewLoopDefaultModelLabel(runner) {
      const target = runner === 'claude' ? 'claude' : 'agy';
      const actual = String(this.wb.reviewLoop.runner?.defaultModels?.[target] || '').trim();
      return actual ? `CLI 默认 · ${actual}` : 'CLI 默认（Runner 本机）';
    },
    reviewLoopModelsFor(runner) {
      const target = runner === 'claude' ? 'claude' : 'agy';
      const reported = this.wb.reviewLoop.runner?.models?.[target];
      if (Array.isArray(reported) && reported.length) return reported;
      return target === 'claude' ? REVIEW_LOOP_CLAUDE_FALLBACK_MODELS : [];
    },
    reviewLoopModelOptions(mr) {
      const runner = this.reviewLoopRunnerChoice(mr);
      const list = [...this.reviewLoopModelsFor(runner)];
      const selected = this.reviewLoopModelChoice(mr);
      if (selected && !list.some((item) => item.id === selected)) {
        list.unshift({ id: selected, label: `${selected}（当前列表未含）` });
      }
      return list;
    },
    reviewLoopMaxRoundsChoice(mr) {
      const key = this.reviewLoopMrKey(mr);
      const existing = this.reviewLoopItem(mr);
      if (existing) return Number(existing.maxRounds) || this.wb.reviewLoop.defaultMaxRounds || 10;
      if (key && this.wb.reviewLoop.draftMaxRounds[key] !== undefined) return this.wb.reviewLoop.draftMaxRounds[key];
      return this.wb.reviewLoop.defaultMaxRounds || 10;
    },
    reviewLoopMaxRoundsOptions(mr) {
      const current = this.reviewLoopMaxRoundsChoice(mr);
      const list = [3, 5, 8, 10, 15, 20];
      if (current && !list.includes(current)) list.push(current);
      return list.sort((a, b) => a - b);
    },
    onReviewLoopMaxRoundsChange(mr, raw) {
      const value = Math.min(Math.max(parseInt(raw, 10) || 0, 1), 50);
      if (!value) return;
      const key = this.reviewLoopMrKey(mr);
      const rl = this.wb.reviewLoop;
      const existing = this.reviewLoopItem(mr);
      if (!existing) {
        rl.draftMaxRounds[key] = value;
        return;
      }
      if (Number(existing.maxRounds) === value) return;
      delete rl.itemErrors[key];
      this.setReviewLoopBusy(key, true);
      return this.reviewLoopApi('/api/review-loop/watch', {
        method: 'POST',
        body: { projectId: mr.project_id, iid: mr.iid, maxRounds: value, skipEvaluate: true },
      }).then((data) => {
        this.applyReviewLoopState(data.state);
        this.setWorkbenchNotice('已将最大轮数设为 ' + value);
      }).catch((err) => {
        this.handleReviewLoopWriteError(key, err);
      }).finally(() => {
        this.setReviewLoopBusy(key, false);
      });
    },
    reviewLoopModelChoice(mr) {
      const key = this.reviewLoopMrKey(mr);
      const existing = this.reviewLoopItem(mr);
      if (existing) return existing.model || '';
      if (key && this.wb.reviewLoop.draftModels[key] !== undefined) {
        return this.wb.reviewLoop.draftModels[key];
      }
      const runner = this.reviewLoopRunnerChoice(mr);
      return this.wb.reviewLoop.defaultModels?.[runner] || '';
    },
    handleReviewLoopWriteError(key, err) {
      const rl = this.wb.reviewLoop;
      if (err.data?.state) {
        this.applyReviewLoopState(err.data.state);
        this.scheduleReviewLoopRefresh();
      }
      if (key) rl.itemErrors[key] = err.message;
      if (err.status === 401) {
        if (typeof this.handleAuthRequired === 'function') this.handleAuthRequired();
        return;
      }
      this.setWorkbenchNotice('操作失败：' + err.message);
    },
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
    saveReviewLoopSettings() {
      const rl = this.wb.reviewLoop;
      const runner = ['agy', 'claude'].includes(rl.defaultRunnerChoice) ? rl.defaultRunnerChoice : rl.defaultRunner;
      const agyModel = String(rl.defaultModels?.agy || '').trim();
      const claudeModel = String(rl.defaultModels?.claude || '').trim();
      rl.defaultRunnerChoice = runner;
      rl.defaultModels = { agy: agyModel, claude: claudeModel };
      rl.error = '';
      rl.itemErrors = {};
      try {
        if (typeof localStorage !== 'undefined') localStorage.removeItem(LEGACY_REVIEW_LOOP_TOKEN_KEY);
        localStorage.setItem(REVIEW_LOOP_RUNNER_KEY, runner);
        if (agyModel) localStorage.setItem(REVIEW_LOOP_MODEL_AGY_KEY, agyModel);
        else localStorage.removeItem(REVIEW_LOOP_MODEL_AGY_KEY);
        if (claudeModel) localStorage.setItem(REVIEW_LOOP_MODEL_CLAUDE_KEY, claudeModel);
        else localStorage.removeItem(REVIEW_LOOP_MODEL_CLAUDE_KEY);
      } catch {}
      this.setWorkbenchNotice('已保存默认模型设置');
      this.loadReviewLoopState();
    },
    openReviewLoopConsole() {
      if (this.hasWorkbench) this.switchTab('loop');
    },
    formatRunnerUptime(startedAt) {
      if (!startedAt) return '';
      const ms = Date.now() - Date.parse(startedAt);
      if (!Number.isFinite(ms) || ms < 0) return '';
      const mins = Math.floor(ms / 60_000);
      if (mins < 1) return '<1m';
      if (mins < 60) return `${mins}m`;
      const hours = Math.floor(mins / 60);
      if (hours < 24) return `${hours}h ${mins % 60}m`;
      const days = Math.floor(hours / 24);
      return `${days}d ${hours % 24}h`;
    },
    async toggleRunnerPaused() {
      const rl = this.wb.reviewLoop;
      if (rl.controlBusy) return;
      const nextPaused = !(rl.runner && rl.runner.paused);
      rl.controlBusy = true;
      try {
        const data = await this.reviewLoopApi('/api/review-loop/runner/pause', {
          method: 'POST',
          body: { paused: nextPaused },
        });
        this.applyReviewLoopState(data.state);
        this.setWorkbenchNotice(nextPaused ? '已暂停 Runner 接单' : '已恢复 Runner 接单');
      } catch (err) {
        this.setWorkbenchNotice('操作失败：' + err.message);
      } finally {
        rl.controlBusy = false;
      }
    },
    async cancelRunnerJob() {
      const rl = this.wb.reviewLoop;
      if (rl.controlBusy || !rl.runner?.busyJobId) return;
      rl.controlBusy = true;
      try {
        const data = await this.reviewLoopApi('/api/review-loop/runner/cancel', {
          method: 'POST',
          body: { jobId: rl.runner.busyJobId },
        });
        this.applyReviewLoopState(data.state);
        this.scheduleReviewLoopRefresh();
        this.setWorkbenchNotice('已发送中止指令，等待 Runner 停止任务');
      } catch (err) {
        this.setWorkbenchNotice('中止失败：' + err.message);
      } finally {
        rl.controlBusy = false;
      }
    },
    async restartRunnerProcess() {
      const rl = this.wb.reviewLoop;
      if (rl.controlBusy) return;
      rl.controlBusy = true;
      try {
        const data = await this.reviewLoopApi('/api/review-loop/runner/restart', {
          method: 'POST',
          body: {},
        });
        this.applyReviewLoopState(data.state);
        this.setWorkbenchNotice('已下发重启指令，Runner 空闲后将自动重启');
      } catch (err) {
        this.setWorkbenchNotice('重启失败：' + err.message);
      } finally {
        rl.controlBusy = false;
      }
    },
    async toggleReviewLoop(mr) {
      if (!mr) return;
      const key = this.reviewLoopMrKey(mr);
      const rl = this.wb.reviewLoop;
      if (rl.busy[key]) return;
      const existing = this.reviewLoopItem(mr);
      const nextEnabled = !(existing && existing.enabled);
      delete rl.itemErrors[key];
      this.setReviewLoopBusy(key, true);
      try {
        const runner = this.reviewLoopRunnerChoice(mr);
        const model = this.reviewLoopModelChoice(mr);
        const data = await this.reviewLoopApi('/api/review-loop/watch', {
          method: 'POST',
          body: {
            projectId: mr.project_id,
            projectPath: mr.project_path || '',
            iid: mr.iid,
            title: mr.title || '',
            webUrl: mr.web_url || '',
            sourceBranch: mr.source_branch || '',
            targetBranch: mr.target_branch || '',
            enabled: nextEnabled,
            runner,
            model,
            maxRounds: this.reviewLoopMaxRoundsChoice(mr),
            asyncEvaluate: nextEnabled,
          },
        });
        this.applyReviewLoopState(data.state);
        this.scheduleReviewLoopRefresh();
        this.setWorkbenchNotice(nextEnabled ? '已开启评审跟进，正在后台检查状态…' : '已暂停跟进');
        if (nextEnabled) {
          setTimeout(() => this.loadReviewLoopState(), 2500);
          setTimeout(() => this.loadReviewLoopState(), 6000);
        }
      } catch (err) {
        this.handleReviewLoopWriteError(key, err);
      } finally {
        this.setReviewLoopBusy(key, false);
      }
    },
    async toggleReviewLoopItemEnabled(item) {
      if (!item) return;
      const key = item.key || (String(item.projectId) + '!' + String(item.iid));
      const rl = this.wb.reviewLoop;
      if (rl.busy[key]) return;
      const nextEnabled = !item.enabled;
      delete rl.itemErrors[key];
      this.setReviewLoopBusy(key, true);
      try {
        const data = await this.reviewLoopApi('/api/review-loop/watch', {
          method: 'POST',
          body: {
            projectId: item.projectId,
            iid: item.iid,
            enabled: nextEnabled,
            asyncEvaluate: nextEnabled,
          },
        });
        this.applyReviewLoopState(data.state);
        this.scheduleReviewLoopRefresh();
        this.setWorkbenchNotice(nextEnabled ? '已恢复评审跟进，正在后台检查…' : '已暂停跟进');
        if (nextEnabled) setTimeout(() => this.loadReviewLoopState(), 2500);
      } catch (err) {
        this.handleReviewLoopWriteError(key, err);
      } finally {
        this.setReviewLoopBusy(key, false);
      }
    },
    async onReviewLoopRunnerSelect(mr, runner) {
      if (!mr || !['agy', 'claude'].includes(runner)) return;
      const key = this.reviewLoopMrKey(mr);
      const rl = this.wb.reviewLoop;
      const nextModel = rl.defaultModels?.[runner] || '';
      const existing = this.reviewLoopItem(mr);
      if (!existing) {
        rl.draftRunners[key] = runner;
        rl.draftModels[key] = nextModel;
        return;
      }
      delete rl.itemErrors[key];
      this.setReviewLoopBusy(key, true);
      try {
        const data = await this.reviewLoopApi('/api/review-loop/watch', {
          method: 'POST',
          body: {
            projectId: mr.project_id,
            iid: mr.iid,
            runner,
            model: nextModel,
            skipEvaluate: true,
          },
        });
        this.applyReviewLoopState(data.state);
        this.setWorkbenchNotice('已切换执行器为 ' + runner);
      } catch (err) {
        this.handleReviewLoopWriteError(key, err);
      } finally {
        this.setReviewLoopBusy(key, false);
      }
    },
    async onReviewLoopModelSelect(mr, model) {
      if (!mr) return;
      const key = this.reviewLoopMrKey(mr);
      const rl = this.wb.reviewLoop;
      const nextModel = String(model || '').trim();
      const existing = this.reviewLoopItem(mr);
      if (!existing) {
        rl.draftModels[key] = nextModel;
        return;
      }
      delete rl.itemErrors[key];
      this.setReviewLoopBusy(key, true);
      try {
        const data = await this.reviewLoopApi('/api/review-loop/watch', {
          method: 'POST',
          body: {
            projectId: mr.project_id,
            iid: mr.iid,
            model: nextModel,
            skipEvaluate: true,
          },
        });
        this.applyReviewLoopState(data.state);
        this.setWorkbenchNotice(nextModel ? ('已切换模型为 ' + nextModel) : '已恢复使用默认模型');
      } catch (err) {
        this.handleReviewLoopWriteError(key, err);
      } finally {
        this.setReviewLoopBusy(key, false);
      }
    },
    async runReviewLoopKeyNow(key) {
      if (!key) return;
      const rl = this.wb.reviewLoop;
      if (rl.busy[key]) return;
      delete rl.itemErrors[key];
      this.setReviewLoopBusy(key, true);
      try {
        const data = await this.reviewLoopApi('/api/review-loop/run-now', {
          method: 'POST',
          body: { key },
        });
        this.applyReviewLoopState(data.state);
        if (data.item?.status === 'paused_human') this.refreshReviewLoopDiscussions(data.item);
        this.scheduleReviewLoopRefresh();
        this.setWorkbenchNotice(data.item?.lastReason || '已刷新跟进状态');
      } catch (err) {
        this.handleReviewLoopWriteError(key, err);
      } finally {
        this.setReviewLoopBusy(key, false);
      }
    },
    reviewLoopDiscussionsKey(item) {
      return this.workbenchMrKey(this.reviewLoopItemAsMr(item));
    },
    reviewLoopHumanDiscussions(item) {
      const key = this.reviewLoopDiscussionsKey(item);
      const list = this.wb.discussions[key];
      if (Array.isArray(list)) return list.filter((d) => !d.isAiReview);
      return null;
    },
    reviewLoopHumanSelectedIds(item) {
      const key = this.reviewLoopDiscussionsKey(item);
      const list = this.reviewLoopHumanDiscussions(item) || [];
      const all = list.map((d) => d.discussionId || String(d.id));
      const picked = this.wb.reviewLoop.humanPick[key];
      if (Array.isArray(picked)) return all.filter((id) => picked.includes(id));
      return all;
    },
    toggleReviewLoopHumanPick(item, id) {
      const key = this.reviewLoopDiscussionsKey(item);
      const current = this.reviewLoopHumanSelectedIds(item);
      const next = current.includes(id) ? current.filter((x) => x !== id) : [...current, id];
      this.wb.reviewLoop.humanPick[key] = next;
    },
    refreshReviewLoopDiscussions(item) {
      if (!item || item.status !== 'paused_human') return;
      const mr = this.reviewLoopItemAsMr(item);
      const key = this.workbenchMrKey(mr);
      this.wb.reviewLoop.discussionSyncedAt[key] = String(item.lastCheckedAt || item.updatedAt || '');
      return this.loadWorkbenchDiscussions(mr, true);
    },
    ensureReviewLoopDiscussions(item) {
      if (!item || item.status !== 'paused_human') return;
      const mr = this.reviewLoopItemAsMr(item);
      const key = this.workbenchMrKey(mr);
      if (this.wb.discussionBusy[key]) return;
      const stamp = String(item.lastCheckedAt || item.updatedAt || '');
      const syncedAt = this.wb.reviewLoop.discussionSyncedAt[key];
      const expectedHuman = Math.max(0, Number(item?.diagnostics?.discussions?.humanCount ?? item?.humanCount ?? 0) || 0);
      const cached = this.reviewLoopHumanDiscussions(item);
      const stale = cached === null || (expectedHuman > 0 && cached.length !== expectedHuman) || (stamp && syncedAt !== stamp);
      if (!stale || (syncedAt !== undefined && syncedAt === stamp)) return;
      this.wb.reviewLoop.discussionSyncedAt[key] = stamp;
      this.loadWorkbenchDiscussions(mr, true);
    },
    reviewLoopDirtyPreviewLines(item) {
      const structured = Array.isArray(item?.runs?.[0]?.dirtyFiles) ? item.runs[0].dirtyFiles : [];
      if (structured.length) return structured.slice(0, 6);
      const raw = String(item?.lastReason || '');
      const idx = raw.indexOf('：');
      if (idx < 0) return [];
      return raw.slice(idx + 1).split('；').map((s) => s.trim()).filter(Boolean).slice(0, 6);
    },
    reviewLoopFailureJobText(item) {
      if (item?.status === 'ci_failed') return item?.diagnostics?.coreCi?.failedJobName || '流水线失败';
      const ai = item?.diagnostics?.aiReviewJob;
      return [ai?.name || 'web-ai-review', ai?.status || ''].filter(Boolean).join(' · ');
    },
    reviewLoopFailureJobUrl(item) {
      return item?.status === 'ci_failed' ? (item?.diagnostics?.coreCi?.failedJobUrl || '') : (item?.diagnostics?.aiReviewJob?.url || '');
    },
    async fixReviewLoopHumanBatch(key, discussionIds) {
      if (!key) return;
      const rl = this.wb.reviewLoop;
      if (rl.busy[key]) return;
      delete rl.itemErrors[key];
      this.setReviewLoopBusy(key, true);
      try {
        const data = await this.reviewLoopApi('/api/review-loop/human-batch/fix', {
          method: 'POST',
          body: { key, ...(Array.isArray(discussionIds) && discussionIds.length ? { discussionIds } : {}) },
        });
        this.applyReviewLoopState(data.state);
        this.scheduleReviewLoopRefresh();
        this.setWorkbenchNotice(data.item?.lastReason || '已提交未解决评论批次，等待 Runner 修复');
      } catch (err) {
        this.handleReviewLoopWriteError(key, err);
      } finally {
        this.setReviewLoopBusy(key, false);
      }
    },
    async runReviewLoopNow(mr) {
      if (!mr) return;
      const key = this.reviewLoopMrKey(mr);
      const rl = this.wb.reviewLoop;
      if (rl.busy[key]) return;
      delete rl.itemErrors[key];
      this.setReviewLoopBusy(key, true);
      try {
        if (!this.reviewLoopItem(mr)) {
          const watchData = await this.reviewLoopApi('/api/review-loop/watch', {
            method: 'POST',
            body: {
              projectId: mr.project_id,
              projectPath: mr.project_path || '',
              iid: mr.iid,
              title: mr.title || '',
              webUrl: mr.web_url || '',
              sourceBranch: mr.source_branch || '',
              targetBranch: mr.target_branch || '',
              enabled: true,
              runner: this.reviewLoopRunnerChoice(mr),
              model: this.reviewLoopModelChoice(mr),
              maxRounds: this.reviewLoopMaxRoundsChoice(mr),
              skipEvaluate: true,
            },
          });
          this.applyReviewLoopState(watchData.state);
        }
        const data = await this.reviewLoopApi('/api/review-loop/run-now', {
          method: 'POST',
          body: { key },
        });
        this.applyReviewLoopState(data.state);
        if (data.item?.status === 'paused_human') this.refreshReviewLoopDiscussions(data.item);
        this.scheduleReviewLoopRefresh();
        this.setWorkbenchNotice(data.item?.lastReason || '已刷新跟进状态');
      } catch (err) {
        this.handleReviewLoopWriteError(key, err);
      } finally {
        this.setReviewLoopBusy(key, false);
      }
    },
    async cleanReviewLoopWorktree(item, { confirmed = false } = {}) {
      const key = item && typeof item === 'object' ? item.key : item;
      if (!key) return;
      if (!confirmed) {
        const command = this.reviewLoopDirtyCommand(item && typeof item === 'object' ? item : this.wb.reviewLoop.items?.[key]);
        return this.requestConfirm(
          '将把该 worktree 里所有未提交改动（含未跟踪文件）暂存到 git stash，然后自动重试。暂存后仍可用 git stash pop 取回；若需自行处理，可复制下方命令在终端执行。',
          () => this.cleanReviewLoopWorktree(key, { confirmed: true }),
          { confirmText: '确认暂存并重试', command, commandLabel: '复制到终端自行处理' }
        );
      }
      const rl = this.wb.reviewLoop;
      if (rl.busy[key]) return;
      delete rl.itemErrors[key];
      this.setReviewLoopBusy(key, true);
      try {
        const data = await this.reviewLoopApi('/api/review-loop/worktree/clean', {
          method: 'POST',
          body: { key },
        });
        this.applyReviewLoopState(data.state);
        this.scheduleReviewLoopRefresh();
        this.setWorkbenchNotice('已请求 Runner 暂存未提交改动并重试…');
      } catch (err) {
        this.handleReviewLoopWriteError(key, err);
      } finally {
        this.setReviewLoopBusy(key, false);
      }
    },
    copyReviewLoopCommand() {
      const text = this.wb.reviewLoop.confirm?.command || '';
      if (!text) return;
      this.copyWorkbenchText(text);
    },
    async syncReviewLoopWorktree(key) {
      if (!key) return;
      const rl = this.wb.reviewLoop;
      if (rl.busy[key]) return;
      delete rl.itemErrors[key];
      this.setReviewLoopBusy(key, true);
      try {
        const data = await this.reviewLoopApi('/api/review-loop/worktree/sync', {
          method: 'POST',
          body: { key },
        });
        this.applyReviewLoopState(data.state);
        this.scheduleReviewLoopRefresh();
        this.setWorkbenchNotice('已请求 Runner 同步 worktree，完成后会自动重新入队');
      } catch (err) {
        this.handleReviewLoopWriteError(key, err);
      } finally {
        this.setReviewLoopBusy(key, false);
      }
    },
    async prepareReviewLoopWorktree(key) {
      if (!key) return;
      const rl = this.wb.reviewLoop;
      if (rl.busy[key]) return;
      delete rl.itemErrors[key];
      this.setReviewLoopBusy(key, true);
      try {
        const data = await this.reviewLoopApi('/api/review-loop/worktree/prepare', {
          method: 'POST',
          body: { key },
        });
        this.applyReviewLoopState(data.state);
        this.scheduleReviewLoopRefresh();
        this.setWorkbenchNotice('已请求 Runner 准备 worktree，完成后会自动重新入队');
      } catch (err) {
        this.handleReviewLoopWriteError(key, err);
      } finally {
        this.setReviewLoopBusy(key, false);
      }
    },
    async resolveReviewLoopDiscussions(key) {
      if (!key) return;
      const rl = this.wb.reviewLoop;
      if (rl.busy[key]) return;
      delete rl.itemErrors[key];
      this.setReviewLoopBusy(key, true);
      try {
        const data = await this.reviewLoopApi('/api/review-loop/discussions/resolve', {
          method: 'POST',
          body: { key },
        });
        this.applyReviewLoopState(data.state);
        this.scheduleReviewLoopRefresh();
        this.setWorkbenchNotice(data.item?.lastReason || '已关闭讨论');
      } catch (err) {
        this.handleReviewLoopWriteError(key, err);
      } finally {
        this.setReviewLoopBusy(key, false);
      }
    },
    requestConfirm(message, onConfirm, options = {}) {
      this.wb.reviewLoop.confirm = { message, onConfirm, ...options };
    },
    cancelConfirm() {
      this.wb.reviewLoop.confirm = null;
    },
    confirmReviewLoopAction() {
      const pending = this.wb.reviewLoop.confirm;
      this.wb.reviewLoop.confirm = null;
      if (pending && typeof pending.onConfirm === 'function') pending.onConfirm();
    },
    resetReviewLoopKey(key, { confirmed = false } = {}) {
      if (!key) return;
      if (!confirmed) {
        return this.requestConfirm('重置轮次后该 MR 会重新从第 0 轮开始评审跟进，确定继续？', () => this.resetReviewLoopKey(key, { confirmed: true }));
      }
      return this.performResetReviewLoopKey(key);
    },
    async performResetReviewLoopKey(key) {
      if (!key) return;
      const rl = this.wb.reviewLoop;
      if (rl.busy[key]) return;
      delete rl.itemErrors[key];
      this.setReviewLoopBusy(key, true);
      try {
        const data = await this.reviewLoopApi('/api/review-loop/reset', {
          method: 'POST',
          body: { key },
        });
        this.applyReviewLoopState(data.state);
        this.scheduleReviewLoopRefresh();
        this.setWorkbenchNotice('已重置轮次并恢复跟进');
      } catch (err) {
        this.handleReviewLoopWriteError(key, err);
      } finally {
        this.setReviewLoopBusy(key, false);
      }
    },
    async resetReviewLoop(mr) {
      return this.resetReviewLoopKey(this.reviewLoopMrKey(mr));
    },
    removeReviewLoopItem(key, { confirmed = false } = {}) {
      if (!key) return;
      if (!confirmed) {
        return this.requestConfirm('移除后该 MR 不再评审跟进，可随时重新开启。确定移除？', () => this.removeReviewLoopItem(key, { confirmed: true }));
      }
      return this.performRemoveReviewLoopItem(key);
    },
    async performRemoveReviewLoopItem(key) {
      const rl = this.wb.reviewLoop;
      if (rl.busy[key]) return;
      this.setReviewLoopBusy(key, true);
      try {
        const data = await this.reviewLoopApi('/api/review-loop/watch?key=' + encodeURIComponent(key), {
          method: 'DELETE',
        });
        this.applyReviewLoopState(data.state);
        this.setWorkbenchNotice('已移除跟进项');
      } catch (err) {
        this.handleReviewLoopWriteError(key, err);
      } finally {
        this.setReviewLoopBusy(key, false);
      }
    },
    wbPipelineLabel(status) {
      return ({
        failed: 'CI 失败', success: 'CI 已通过', canceled: 'CI 已取消',
        skipped: 'CI 已跳过', manual: 'CI 待手动执行',
      })[status] || (ACTIVE_PIPELINES.has(status) ? 'CI 进行中' : 'CI 未核实');
    },
    workbenchIssueUrl(id) { return (this.wb.config?.redmineUrl || '') + '/issues/' + id; },
    workbenchEntryUrl(entry) {
      if (!entry) return '';
      return entry.url || (entry.issue ? this.workbenchIssueUrl(entry.issue.id) : (entry.mrs?.[0]?.web_url || ''));
    },

    wbChangeFilters(resetVersion = false) {
      if (resetVersion) this.wb.version = '';
      this.wb.viewId = '';
      this.wb.selected = '';
      this.wb.tags = [];
    },
    saveWorkbenchView() {
      const wb = this.wb;
      const name = wb.viewName.trim();
      if (!name) return;
      const existing = wb.state.views.find((view) => view.name === name);
      const view = { id: existing?.id || String(Date.now()), name, scope: wb.scope, project: wb.project, version: wb.version, role: wb.role };
      wb.state.views = [...wb.state.views.filter((item) => item.id !== view.id), view];
      wb.viewId = view.id;
      wb.viewName = '';
      wb.saveViewOpen = false;
      this.persistWorkbench();
    },
    useWorkbenchView(id) {
      const wb = this.wb;
      const view = wb.state.views.find((item) => item.id === id);
      if (!view) return;
      wb.viewId = view.id;
      wb.scope = view.scope;
      wb.project = view.project;
      wb.version = view.version;
      wb.role = view.role || '';
      wb.selected = '';
      wb.tags = [];
    },
    deleteWorkbenchView(id) {
      const wb = this.wb;
      if (!id) return;
      wb.state.views = wb.state.views.filter((item) => item.id !== id);
      if (wb.viewId === id) wb.viewId = '';
      this.persistWorkbench();
      this.setWorkbenchNotice('已删除视图');
    },
    get wbSnapshotKey() {
      const { scope, project, version, role } = this.wb;
      return JSON.stringify(role ? [scope, project, version, role] : [scope, project, version]);
    },
    get wbBaseline() { return this.wb.state.snapshots[this.wbSnapshotKey]; },
    get wbSnapshotChanges() {
      return this.wbBaseline ? diffSnapshots(this.wbBaseline.rows, snapshotRows(this.wbVisible)) : [];
    },
    get wbSnapshotReady() {
      return Boolean(this.wb.fetchedAt && !this.wb.loading && !this.wb.error
        && !this.wbFailedLookups.length && (!this.wb.config?.gitlabAvailable || this.mrStatus?.available !== false));
    },
    saveWorkbenchSnapshot() {
      if (!this.wbSnapshotReady) return;
      const snapshots = { ...this.wb.state.snapshots };
      delete snapshots[this.wbSnapshotKey];
      snapshots[this.wbSnapshotKey] = { at: new Date().toISOString(), rows: snapshotRows(this.wbVisible) };
      this.wb.state.snapshots = Object.fromEntries(Object.entries(snapshots).slice(-12));
      this.persistWorkbench();
      this.setWorkbenchNotice('已保存当前视图快照');
    },
    copyWorkbenchBrief() {
      const changes = this.wbSnapshotChanges;
      const name = this.wb.state.views.find((view) => view.id === this.wb.viewId)?.name || '当前工作台视图';
      const lines = changes.map(({ row, before, after }) => {
        const label = row.url ? '[' + row.label + '](' + row.url + ')' : row.label;
        if (!before) return '- 新增 ' + label + ' ' + row.title + ' · ' + after.state;
        if (!after) return '- 离开当前范围 ' + label + ' ' + row.title;
        return '- ' + label + ' ' + row.title + ' · ' + before.state + ' → ' + after.state;
      });
      return this.copyWorkbenchText(['## ' + name + '进展', '', ...lines].join('\n'));
    },

    async copyWorkbenchText(text) {
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(text);
          this.setWorkbenchNotice('已复制');
          return;
        }
      } catch {}
      // HTTP 局域网非安全上下文下使用离屏 textarea + execCommand 静默兜底
      try {
        const el = document.createElement('textarea');
        el.value = text;
        el.setAttribute('readonly', '');
        el.style.cssText = 'position:fixed;top:-9999px;left:-9999px;opacity:0;';
        document.body.appendChild(el);
        el.select();
        el.setSelectionRange(0, el.value.length);
        const ok = document.execCommand('copy');
        document.body.removeChild(el);
        if (ok) {
          this.setWorkbenchNotice('已复制');
          return;
        }
      } catch {}
      this.wb.copyFallback = text;
      this.$nextTick(() => this.$refs.wbCopyText?.select());
    },
    copyWorkbenchContext(entry) {
      const lines = [entry.label + ' ' + entry.title, entry.url, entry.status && 'Redmine / MR 状态：' + entry.status];
      for (const mr of entry.mrs) {
        lines.push('MR !' + mr.iid + ' ' + mr.web_url + ' · ' + (mr.source_branch || '分支未知') + ' → ' + mr.target_branch
          + (mr.pipeline?.status ? ' · CI ' + mr.pipeline.status : ''));
      }
      for (const tree of this.worktreesForEntry(entry)) lines.push('工作区：' + tree.path + ' · ' + tree.branch);
      if (entry.qa) lines.push('测试工单：' + entry.qa.url + ' · ' + entry.qa.status);
      if (entry.dependency) lines.push('前置 MR：' + entry.dependency.web_url + ' · ' + entry.dependency.state);
      lines.push(...entry.actions.map((reason) => '待处理：' + reason), ...entry.waits.map((reason) => '等待：' + reason));
      return this.copyWorkbenchText(lines.filter(Boolean).join('\n'));
    },

    openWorkbenchSearch() {
      this.wb.searchOpen = true;
      this.wb.searchIndex = 0;
      this.$nextTick(() => this.$refs.wbSearchInput?.focus());
    },
    closeWorkbenchSearch() {
      this.wb.searchOpen = false;
      this.wb.searchId += 1;
      this.wb.searchBusy = false;
      this.$nextTick(() => this.$refs.wbSearchButton?.focus());
    },
    clearWorkbenchLookup() {
      this.wb.searchRemote = null;
      this.wb.searchError = '';
      this.wb.searchBusy = false;
      this.wb.searchIndex = 0;
      this.wb.searchId += 1;
    },
    get wbCanLookup() { return Boolean(recognizeWorkbenchRef(this.wb.query, this.wb.config)); },
    get wbSearchMatches() {
      const query = this.wb.query.trim().toLowerCase();
      const exact = recognizeWorkbenchRef(this.wb.query, this.wb.config);
      const records = new Map();
      for (const issue of [...this.wb.mine, ...this.wb.recent, ...Object.values(this.overview?.grouped || {}).flatMap((s) => Object.values(s).flat()),
        ...(this.recent?.issues || [])]) records.set(refKey(issueRef(issue)), { ref: issueRef(issue), item: issue });
      for (const { mr } of this.workbenchMrSources().values()) records.set(refKey(mrRef(mr)), { ref: mrRef(mr), item: mr });
      for (const [key, item] of Object.entries(this.wb.items)) {
        records.set(key, { ref: key.startsWith('issue:') ? issueRef(item) : mrRef(item), item });
      }
      const candidates = [];
      for (const [key, { ref, item }] of records) {
        const issue = ref.kind === 'issue';
        const label = (issue ? '#' : '!') + ref.id;
        const title = (issue ? item.subject : item.title) || '';
        const project = (issue ? item.project : item.project_path) || '';
        const branch = ((issue ? item.branch : item.source_branch) || '').toLowerCase();
        const search = [label, title, project, branch].join(' ').toLowerCase();
        const isExact = exact && exact.id === ref.id && exact.kind === ref.kind
          && (!exact.project || exact.project === ref.project || exact.project.toLowerCase() === project.toLowerCase());
        const explicitMr = /^![1-9]\d{0,14}$/.test(query);
        const score = isExact || query === label || (query && query === branch) ? 3
          : explicitMr || exact ? 0 : query && search.includes(query) ? 1 : 0;
        if (!query || score) candidates.push({ key, ref, item, label, title, project, score });
      }
      const result = candidates.sort((a, b) => b.score - a.score).slice(0, 10);
      if (this.wb.searchRemote) {
        return [this.wb.searchRemote, ...result.filter((item) => item.key !== this.wb.searchRemote.key)].slice(0, 10);
      }
      return result;
    },
    get wbSearchRecent() {
      const out = [];
      for (const ref of (this.wb.state.recentViews || [])) {
        const key = refKey(ref);
        const item = this.wb.items[key];
        if (!item) continue;
        const issue = ref.kind === 'issue';
        out.push({ key, ref, item, label: (issue ? '#' : '!') + ref.id,
          title: (issue ? item.subject : item.title) || '',
          project: (issue ? item.project : item.project_path) || '' });
      }
      return out.slice(0, 3);
    },
    get wbSearchTodo() {
      const group = this.wbQueueGroups.find((g) => g.key === 'action');
      return (group?.activeEntries || []).slice(0, 7).map((entry) => ({
        key: entry.key, ref: entry.ref, item: this.wb.items[entry.key] || entry,
        label: entry.label, title: entry.title, project: entry.project || '',
      }));
    },
    wbResultKindLabel(result) {
      return result?.ref?.kind === 'issue' ? '工单' : 'MR';
    },
    wbResultTone(result) {
      if (!result) return 'neutral';
      if (result.ref?.kind === 'issue') {
        const status = result.item?.status || '';
        if (/^(Resolved|Verified|Closed)$/i.test(status)) return 'good';
        if (/^(In Progress|Feedback|Testable)$/i.test(status)) return 'waiting';
        if (/^(Reopened)$/i.test(status)) return 'danger';
        return 'neutral';
      }
      if (result.item?.has_conflicts) return 'danger';
      if (result.item?.draft) return 'neutral';
      if (result.item?.state === 'merged') return 'good';
      return 'waiting';
    },
    shiftWorkbenchSearch(offset) {
      const length = this.wbSearchMatches.length;
      if (length) this.wb.searchIndex = (this.wb.searchIndex + offset + length) % length;
    },
    async submitWorkbenchSearch() {
      const query = this.wb.query.trim();
      const result = this.wbSearchMatches[this.wb.searchIndex];
      if (result || !query) {
        if (result) this.openWorkbenchResult(result);
        return;
      }
      await this.lookupWorkbenchSearch();
    },
    openWorkbenchResultExternal(result) {
      if (!result) return;
      const url = result.item?.web_url || result.item?.url || '';
      if (url) this.openUrl(url);
    },
    async lookupWorkbenchSearch() {
      const wb = this.wb;
      const ref = recognizeWorkbenchRef(wb.query, wb.config);
      if (!ref) {
        wb.searchError = '可远程查找工单编号、完整链接或项目路径!编号';
        return;
      }
      const id = ++wb.searchId;
      wb.searchBusy = true;
      wb.searchError = '';
      try {
        const result = await this.readWorkbenchRef(ref);
        if (id !== wb.searchId) return;
        const issue = ref.kind === 'issue';
        wb.searchIndex = 0;
        wb.searchRemote = { ...result, label: (issue ? '#' : '!') + ref.id,
          title: issue ? result.item.subject : result.item.title,
          project: issue ? result.item.project : result.item.project_path };
      } catch (err) {
        if (id === wb.searchId) wb.searchError = err.message;
      } finally {
        if (id === wb.searchId) wb.searchBusy = false;
      }
    },
    recordRecentView(ref) {
      if (!ref) return;
      const key = refKey(ref);
      const rest = (this.wb.state.recentViews || []).filter((item) => refKey(item) !== key);
      this.wb.state.recentViews = [ref, ...rest].slice(0, 5);
      this.persistWorkbench();
    },
    openWorkbenchResult(result) {
      this.wb.items[result.key] = result.item;
      this.recordRecentView(result.ref);
      this.closeWorkbenchSearch();
      const queued = this.wbVisible.find((entry) => entry.key === result.key);
      if (queued) {
        this.showWorkbenchQueue(queued.group);
        this.wb.tags = [];
      }
      this.selectWorkbench(result);
    },
    trapWorkbenchFocus(event) {
      const targets = [...event.currentTarget.querySelectorAll('input, button, textarea, a[href]')]
        .filter((element) => !element.disabled && element.getClientRects().length);
      const first = targets[0];
      const last = targets[targets.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first?.focus();
      }
    },
  };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    workbench, workbenchEntry, wbCalendarDay, wbDaysUntilDue, wbPriorityRank, wbRowSeverity,
    parseDiscussionSegments, splitTitlePrefix, STALE_DRAFT_DAYS, mergeReviewLoopItems, worktreeCleanCommand, reviewLoopBucketOf,
  };
}
