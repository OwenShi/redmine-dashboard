'use strict';

const STATUS_ORDER = [
  'reopened',
  'in progress',
  'new',
  'feedback',
  'on hold',
  'mergeable',
  'testable',
  'resolved',
  'verified',
  'closed',
];

const PRIORITY_WEIGHT = {
  immediate: 5, '立刻': 5,
  urgent: 4, '紧急': 4,
  high: 3, '高': 3,
  normal: 2, '普通': 2,
  low: 1, '低': 1,
};

function statusOrderRank(name) {
  const idx = STATUS_ORDER.indexOf(String(name || '').trim().toLowerCase());
  return idx === -1 ? STATUS_ORDER.length : idx;
}

function priorityWeight(name) {
  return PRIORITY_WEIGHT[String(name || '').trim().toLowerCase()] || 0;
}

function calendarDay(date) {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000;
}

function extractMrRefIds(mr) {
  const ids = new Set();
  const title = mr.title || '';
  let m;
  const reRef = /(?:refs?|fix(?:es|ed)?)\s*#?(\d{3,})/gi;
  while ((m = reRef.exec(title))) ids.add(m[1]);
  const reWord = /(?:bug|task)[-_ ]?(\d{4,})/gi;
  while ((m = reWord.exec(title))) ids.add(m[1]);
  for (const tok of String(mr.source_branch || '').split(/[^0-9]+/)) {
    if (tok.length < 5) continue;
    // 跳过 YYYYMMDD 日期片段（如 20261210），避免误匹配 8 位工单
    if (/^20[1-3]\d(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/.test(tok)) continue;
    ids.add(tok);
  }
  return ids;
}

function sortBoardIssues(issues, sortBy) {
  issues.sort((a, b) => {
    if (sortBy === 'priority') {
      const pw = priorityWeight(b.priority) - priorityWeight(a.priority);
      if (pw) return pw;
    } else if (sortBy === 'due') {
      const dueOrder = (a.due_date || '9999-12-31').localeCompare(b.due_date || '9999-12-31');
      if (dueOrder) return dueOrder;
    }
    return (Date.parse(b.updated_on) || 0) - (Date.parse(a.updated_on) || 0) || b.id - a.id;
  });
}

function dashboard() {
  const pipelineRequests = new Map();
  const hasWorkbench = ['127.0.0.1', '[::1]', 'localhost'].includes(location.hostname);
  const dashboardState = {
    // ── 数据 ──
    hasWorkbench,
    tab: hasWorkbench ? 'workbench' : 'board',
    viewRequests: {
      board: { id: 0, loading: false, syncing: false, error: '' },
      recent: { id: 0, loading: false, syncing: false, error: '' },
    },
    mrRequestId: 0,
    user: null,
    overview: null,
    recent: null,
    mrs: [],
    mrStatus: null,   // { available, error, count, openCount, truncated, fetchedAt }
    pipelines: {},    // 'pid!iid' -> { loading, kind, status, id, ref, sha, duration, finishedAt, webUrl }
    mrExpanded: {},   // issue.id -> 是否展开全部 MR
    ciModal: null,
    _mrIndex: null,
    openMenu: '',
    menuIndex: -1,
    shortcutsOpen: false,
    drawerKey: '',
    board: { groups: [], projects: [], statusCounts: {}, attentionCounts: {}, total: 0, linked: 0 },
    attentionShortcuts: [
      { key: 'overdue', label: '已逾期', icon: '#i-warn' },
      { key: 'due', label: '7 天内到期', icon: '#i-cal' },
      { key: 'merge', label: '待合并', icon: '#i-mr', needsMr: true },
      { key: 'draft', label: '草稿 MR', icon: '#i-mr', needsMr: true },
      { key: 'conflict', label: 'MR 冲突', icon: '#i-warn', needsMr: true },
      { key: 'discussion', label: '未解决讨论', icon: '#i-chat', needsMr: true },
    ],

    // ── 偏好（沿用旧 localStorage key，升级不丢折叠偏好）──
    statusScope: localStorage.getItem('rb_scope') || 'open',
    boardDays: localStorage.getItem('rb_board_days') || '90',
    recentDays: localStorage.getItem('rb_days') || '7',
    sortBy: localStorage.getItem('rb_sort') || 'recent',
    search: '',
    filterTracker: '*',
    filterProject: '',
    filterStatus: '',
    filterAttention: '',
    recentProject: '',
    recentTracker: '*',
    recentStatus: '',
    filteredCollapsed: {},
    collapsed: JSON.parse(localStorage.getItem('rb_collapsed') || '{}'),
    collapsedColumns: JSON.parse(localStorage.getItem('rb_collapsed_columns') || '{}'),
    defaultCollapsedStatuses: ['resolved', 'resolve', 'testable'],

    get loading() {
      if (this.tab === 'workbench') return this.wb.loading;
      if (this.tab === 'loop') return false;
      return this.viewRequests[this.tab]?.loading || false;
    },
    get syncing() {
      if (this.tab === 'workbench') return this.wb.loading;
      if (this.tab === 'loop') return false;
      return this.viewRequests[this.tab]?.syncing || false;
    },
    get error() {
      if (this.tab === 'loop') return this.wb.reviewLoop.error || '';
      return this.viewRequests[this.tab]?.error || '';
    },

    async init() {
      if (location.protocol === 'file:') return;
      this.api('/api/user').then((u) => { this.user = u; }).catch(() => {});
      const config = await this.api('/api/workbench/config').catch(() => null);
      if (config) {
        this.hasWorkbench = config.enabled ?? this.hasWorkbench;
        this.tab = this.hasWorkbench ? 'workbench' : 'board';
        if (this.hasWorkbench) this.wb.config = { ...config, local: config.local ?? true };
      }
      this.refreshAll(false);
      // 自动同步：每 5 分钟，仅页面可见时
      setInterval(() => {
        if (document.visibilityState === 'visible') this.refreshAll(false);
      }, 300000);
    },

    switchTab(t) {
      this.tab = t;
      if (t === 'recent' && !this.recent && !this.syncing) this.loadRecent();
      if (t === 'board' && !this.overview && !this.syncing) this.loadOverview();
      if (t === 'workbench' && !this.wb.fetchedAt && !this.syncing) this.refreshWorkbench();
      if (t === 'loop' && this.hasWorkbench) {
        this.loadReviewLoopState();
        this.scheduleReviewLoopRefresh();
      }
    },

    updateDashboardProjection() {
      if (this.tab === 'board') this.board = this.buildBoard();
      if (this.tab === 'workbench') this.updateWorkbenchProjection();
    },

    // ── 数据加载 ──
    loadOverview(force = false) {
      const query = new URLSearchParams({ status: this.statusScope });
      if (this.statusScope !== 'open') query.set('days', this.boardDays || '90');
      return this.loadView('board', 'overview', query, force);
    },

    loadRecent(force = false) {
      return this.loadView('recent', 'recent', new URLSearchParams({ days: this.recentDays }), force);
    },

    async loadView(view, field, query, force) {
      const request = this.viewRequests[view];
      const id = ++request.id;
      request.loading = !this[field];
      request.syncing = true;
      request.error = '';
      if (force) query.set('force', '1');
      try {
        const data = await this.api('/api/' + field + '?' + query);
        if (request.id !== id) return;
        if (view === 'board') {
          this.syncBoardFilters(data);
          // 同步回填工作台开放工单列表，避免重复拉取
          if (this.statusScope === 'open' && this.wb?.fetchedAt) {
            this.wb.mine = Object.values(data.grouped || {}).flatMap((status) => Object.values(status).flat());
          }
        }
        if (view === 'recent') this.syncRecentFilters(data);
        this[field] = data;
      } catch (e) {
        if (request.id === id) {
          request.error = (view === 'board' ? '加载看板失败：' : '加载近期动态失败：') + e.message;
        }
      } finally {
        if (request.id === id) {
          request.loading = false;
          request.syncing = false;
        }
      }
    },

    async loadMrs(force = false) {
      const id = ++this.mrRequestId;
      try {
        const data = await this.api('/api/mrs' + (force ? '?force=1' : ''));
        if (this.mrRequestId !== id) return;
        this.mrStatus = data;
        this.mrs = data.mrs || [];
        this._mrIndex = null;
      } catch (e) {
        if (this.mrRequestId === id) this.mrStatus = { available: false, error: e.message, count: 0 };
      }
    },

    refreshAll(force) {
      if (this.syncing) return;
      if (this.tab === 'workbench') return this.refreshWorkbench(force);
      if (this.tab === 'loop') return this.loadReviewLoopState();
      this.loadMrs(force);
      if (this.hasWorkbench) this.loadReviewLoopState();
      if (this.tab === 'recent') this.loadRecent(force);
      else this.loadOverview(force);
    },

    onScopeChange(scope) {
      this.statusScope = scope;
      localStorage.setItem('rb_scope', this.statusScope);
      this.overview = null;
      this.filteredCollapsed = {};
      if (scope === 'closed' && ['due', 'overdue'].includes(this.filterAttention)) this.filterAttention = '';
      this.loadOverview();
    },

    onBoardDaysChange(days) {
      this.boardDays = days;
      localStorage.setItem('rb_board_days', this.boardDays);
      this.overview = null;
      this.filteredCollapsed = {};
      this.loadOverview();
    },

    onDaysChange(days) {
      this.recentDays = days;
      localStorage.setItem('rb_days', this.recentDays);
      this.recent = null;
      this.loadRecent();
    },

    onSortChange(sort) {
      this.sortBy = sort;
      localStorage.setItem('rb_sort', sort);
      if (!this.overview) return this.loadOverview();
    },

    async api(path) {
      const res = await fetch(path);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'HTTP ' + res.status);
      return data;
    },

    globalKeys(e) {
      if (e.isComposing) return;
      if (e.key === 'Escape') {
        if (this.shortcutsOpen) {
          e.preventDefault();
          this.closeShortcuts();
          return;
        }
        if (this.openMenu) {
          e.preventDefault();
          this.closeMenu();
          return;
        }
        if (this.drawerKey && !this.ciModal && !this.wb.searchOpen && !this.wb.copyFallback) {
          e.preventDefault();
          this.closeDrawer();
          return;
        }
      }
      if (this.ciModal || this.wb.searchOpen || this.wb.copyFallback || this.openMenu || this.drawerKey || this.shortcutsOpen) return;
      if (this.hasWorkbench && e.key.toLowerCase() === 'k' && (e.ctrlKey || e.metaKey) && !e.altKey) {
        e.preventDefault();
        this.openWorkbenchSearch();
        return;
      }
      const tag = (e.target && e.target.tagName) || '';
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || (e.target && e.target.isContentEditable)) return;
      if (e.key === '?' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        this.openShortcuts();
        return;
      }
      if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const target = this.tab === 'workbench' ? this.$refs.wbSearchFilter : this.$refs.search;
        if (!target) return;
        e.preventDefault();
        this._slashGuard = { el: target, prev: target.value, until: performance.now() + 300 };
        target.focus();
        return;
      }
      if (this.tab === 'workbench' && this.wb.section === 'queue' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        if (e.key === 'ArrowDown' || e.key === 'j') {
          e.preventDefault();
          this.stepWorkbench(1);
        } else if (e.key === 'ArrowUp' || e.key === 'k') {
          e.preventDefault();
          this.stepWorkbench(-1);
        }
      }
    },

    openShortcuts() {
      this._shortcutsPrev = document.activeElement;
      this.openMenu = '';
      this.shortcutsOpen = true;
      this.$nextTick(() => this.$refs.shortcutsClose?.focus());
    },
    closeShortcuts() {
      this.shortcutsOpen = false;
      const prev = this._shortcutsPrev;
      this._shortcutsPrev = null;
      if (prev && typeof prev.focus === 'function' && prev.isConnected) prev.focus();
    },

    // ── 自定义 Dropdown 控制器 ──
    toggleMenu(id) {
      if (this.openMenu === id) {
        this.closeMenu();
      } else {
        this.openMenu = id;
        this.menuIndex = -1;
      }
    },
    closeMenu() {
      this.openMenu = '';
      this.menuIndex = -1;
    },
    isMenuOpen(id) {
      return this.openMenu === id;
    },
    pickMenu(fn) {
      fn();
      this.closeMenu();
    },
    onMenuKey(e, items, onPick) {
      if (!items || !items.length) return;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        this.menuIndex = (this.menuIndex + 1) % items.length;
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        this.menuIndex = (this.menuIndex - 1 + items.length) % items.length;
      } else if (e.key === 'Enter' && this.menuIndex >= 0 && this.menuIndex < items.length) {
        e.preventDefault();
        onPick(items[this.menuIndex]);
        this.closeMenu();
      }
    },

    scopeLabel(s) {
      return ({ open: '进行中', '*': '全部', closed: '已关闭' })[s] || s;
    },
    boardDaysLabel(d) {
      return ({ '30': '近 30 天', '90': '近 90 天', '180': '近 180 天', all: '全部' })[String(d)] || '近 90 天';
    },
    recentDaysLabel(d) {
      return `近 ${d} 天`;
    },
    sortLabel(s) {
      return ({ recent: '最近更新', due: '截止日优先', priority: '优先级从高到低' })[s] || '最近更新';
    },
    wbSortLabel(s) {
      return ({ urgency: '紧急优先', due: '截止日优先', priority: '优先级从高到低', recent: '最近更新' })[s] || '紧急优先';
    },
    get wbProjectLabel() {
      if (!this.wb.project) return '全部项目';
      return this.wbProjects.find((p) => p.key === this.wb.project)?.label || '全部项目';
    },
    get wbVersionLabel() {
      if (!this.wb.version) return '全部版本';
      return this.wbVersions.find((v) => v.key === this.wb.version)?.label || '全部版本';
    },
    get boardProjectLabel() {
      if (!this.filterProject) return '所有项目';
      return this.board.projects.find((p) => p.key === this.filterProject)?.name || '所有项目';
    },
    get recentProjectLabel() {
      if (!this.recentProject) return '所有项目';
      return this.recentProjects.find((p) => p.key === this.recentProject)?.name || '所有项目';
    },

    // ── 侧滑详情抽屉（看板 & 近期动态）──
    openDrawer(issue) {
      if (!issue || !issue.id) return;
      this.closeMenu();
      const idStr = String(issue.id);
      const key = 'issue:' + idStr;
      this.wb.items[key] = { ...this.wb.items[key], ...issue };
      this.drawerKey = key;
      if (this.hasWorkbench && !this.wb.reviewLoop.loaded) {
        this.loadReviewLoopState();
      }
      if (this.hasWorkbench && !this.wb.items[key]?.relations) {
        this.readWorkbenchRef({ kind: 'issue', id: idStr }).catch(() => {});
      }
      this.$nextTick(() => this.autoLoadActiveDiscussions(this.drawerEntry));
    },
    closeDrawer() {
      this.drawerKey = '';
    },
    get drawerEntry() {
      if (!this.drawerKey) return null;
      const existing = this.wb.entries.find((entry) => entry.key === this.drawerKey);
      if (existing) return existing;
      const issue = this.wb.items[this.drawerKey];
      if (!issue) return null;
      const mrs = this.mrsFor(issue);
      return workbenchEntry(issue, mrs, this.wbRelations(this.drawerKey), {
        mine: false,
        followed: this.isWorkbenchFollowed({ kind: 'issue', id: String(issue.id) }),
        inQueue: false,
        closed: issue.is_closed === true,
      });
    },

    // ── 看板横向轨道滚动渐隐 ──
    syncTrackFade(el) {
      if (!el || !el.parentElement) return;
      const wrap = el.parentElement;
      const maxScroll = el.scrollWidth - el.clientWidth;
      wrap.dataset.fadeLeft = el.scrollLeft > 4 ? '1' : '0';
      wrap.dataset.fadeRight = maxScroll > 4 && el.scrollLeft < maxScroll - 4 ? '1' : '0';
    },
    syncAllTrackFades() {
      for (const el of document.querySelectorAll('.status-cols')) this.syncTrackFade(el);
    },

    clearSlashGuard() {
      this._slashGuard = null;
    },

    guardSlashBeforeInput(e) {
      const guard = this._slashGuard;
      if (!guard || guard.el !== e.target || performance.now() > guard.until) return;
      if (e.data === '/') {
        e.preventDefault();
        this._slashGuard = null;
      }
    },

    guardSlashInput(e, field) {
      const guard = this._slashGuard;
      this._slashGuard = null;
      if (!guard || guard.el !== e.target || performance.now() > guard.until) return;
      if (e.target.value === guard.prev + '/') {
        e.target.value = guard.prev;
        if (field === 'wb.search') this.wb.search = guard.prev;
        else this.search = guard.prev;
      }
    },

    // ── 工作台联动 ──
    openIssueInWorkbench(issue) {
      if (!this.hasWorkbench || !issue) return;
      this.drawerKey = '';
      this.closeMenu();
      const ref = { kind: 'issue', id: String(issue.id) };
      const key = 'issue:' + ref.id;
      this.wb.items[key] = { ...this.wb.items[key], ...issue };
      this.switchTab('workbench');
      this.wb.scope = 'all';
      this.wb.project = '';
      this.wb.version = '';
      this.wb.role = '';
      this.wb.search = '';
      this.wb.viewId = '';
      this.wb.tag = '';
      this.selectWorkbench({ key, ref, item: this.wb.items[key] });
      this.$nextTick(() => {
        const entry = this.wb.entries.find((item) => item.key === key);
        if (entry) this.showWorkbenchQueue(entry.group);
      });
    },

    async openIssueIdInWorkbench(id) {
      const numId = String(id || '').trim();
      if (!this.hasWorkbench || !numId) return;
      const known = this.workbenchKnownIssue(numId);
      if (known) return this.openIssueInWorkbench(known);
      try {
        const result = await this.readWorkbenchRef({ kind: 'issue', id: numId });
        this.openIssueInWorkbench(result.item);
      } catch (err) {
        this.setWorkbenchNotice('无法打开 #' + numId + '：' + err.message);
      }
    },

    // ── 搜索与筛选 ──
    get searchQuery() { return this.search.trim().toLowerCase().replace(/^#(?=\d)/, ''); },
    matchesSearch(issue, query) {
      return !query || String(issue.subject || '').toLowerCase().includes(query) || String(issue.id).includes(query);
    },
    projectKey(issue) { return String(issue.project_id ?? issue.project ?? ''); },

    syncBoardFilters(overview) {
      if (!Object.prototype.hasOwnProperty.call(overview.trackerCount || {}, this.filterTracker)) this.filterTracker = '*';
      if (!Object.prototype.hasOwnProperty.call(overview.statusCount || {}, this.filterStatus)) this.filterStatus = '';
      if (this.filterProject && !Object.values(overview.grouped || {}).some((statuses) =>
        Object.values(statuses).some((issues) => issues.some((issue) => this.projectKey(issue) === this.filterProject))
      )) this.filterProject = '';
    },

    syncRecentFilters(recent) {
      const issues = recent?.issues || [];
      if (this.recentProject && !issues.some((issue) => this.projectKey(issue) === this.recentProject)) {
        this.recentProject = '';
      }
      if (this.recentTracker !== '*' && !issues.some((issue) => issue.tracker === this.recentTracker)) {
        this.recentTracker = '*';
      }
      if (this.recentStatus && !issues.some((issue) => issue.status === this.recentStatus)) {
        this.recentStatus = '';
      }
    },

    issueAttention(issue, linkedMrs, today) {
      const days = this.daysUntilDue(issue.due_date, today);
      const openTask = this.isOpenTask(issue);
      const openMrs = linkedMrs.filter((mr) => mr.state === 'opened');
      return {
        overdue: openTask && days < 0,
        due: openTask && days >= 0 && days <= 7,
        merge: openMrs.some((mr) => !mr.draft),
        draft: openMrs.some((mr) => mr.draft),
        conflict: openMrs.some((mr) => mr.has_conflicts),
        discussion: openMrs.some((mr) => mr.has_unresolved_discussions),
      };
    },

    buildBoard() {
      const overview = this.overview;
      const groups = new Map();
      const projects = new Map();
      const projectCounts = new Map();
      const rawStatusCounts = {};
      const attentionCounts = {};
      const today = calendarDay(new Date());
      const query = this.searchQuery;
      let total = 0;
      let linked = 0;
      for (const status of Object.keys(overview?.statusCount || {})) rawStatusCounts[status] = 0;

      for (const [version, statuses] of Object.entries(overview?.grouped || {})) {
        for (const [status, issues] of Object.entries(statuses)) {
          for (const issue of issues) {
            const project = this.projectKey(issue);
            if (project) {
              projects.set(project, issue.project || project);
              projectCounts.set(project, (projectCounts.get(project) || 0) + 1);
            }
            if (this.filterProject && this.filterProject !== project) continue;
            if (this.filterTracker !== '*' && this.filterTracker !== issue.tracker) continue;
            if (!this.matchesSearch(issue, query)) continue;

            const mrs = this.mrsFor(issue);
            const attention = this.issueAttention(issue, mrs, today);
            const matchesStatus = !this.filterStatus || this.filterStatus === status;
            const matchesAttention = !this.filterAttention || attention[this.filterAttention];
            if (matchesAttention) rawStatusCounts[status] = (rawStatusCounts[status] || 0) + 1;
            if (matchesStatus) {
              for (const [key, matches] of Object.entries(attention)) {
                if (matches) attentionCounts[key] = (attentionCounts[key] || 0) + 1;
              }
            }
            if (!matchesStatus || !matchesAttention) continue;

            const key = JSON.stringify([project, issue.version_id ?? issue.version ?? version]);
            if (!groups.has(key)) {
              groups.set(key, { key, name: version, project: issue.project, statuses: {}, count: 0 });
            }
            const group = groups.get(key);
            if (!group.statuses[status]) group.statuses[status] = [];
            group.statuses[status].push(issue);
            group.count += 1;
            total += 1;
            if (mrs.length) linked += 1;
          }
        }
      }

      const statusCounts = {};
      for (const st of Object.keys(rawStatusCounts).sort((a, b) => statusOrderRank(a) - statusOrderRank(b))) {
        statusCounts[st] = rawStatusCounts[st];
      }

      const sortedGroups = [...groups.values()].map((group) => {
        const orderedStatuses = {};
        for (const st of Object.keys(group.statuses).sort((a, b) => statusOrderRank(a) - statusOrderRank(b))) {
          const list = group.statuses[st];
          this.sortIssues(list);
          orderedStatuses[st] = list;
        }
        return { ...group, statuses: orderedStatuses };
      }).sort((a, b) => {
        const aNoVer = a.name === '（无版本）' ? 1 : 0;
        const bNoVer = b.name === '（无版本）' ? 1 : 0;
        return aNoVer - bNoVer;
      });

      return {
        groups: sortedGroups,
        projects: [...projects].map(([key, name]) => ({ key, name, count: projectCounts.get(key) || 0 }))
          .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN')),
        statusCounts,
        attentionCounts,
        total,
        linked,
      };
    },

    sortIssues(issues) {
      sortBoardIssues(issues, this.sortBy);
    },

    get recentProjects() {
      const map = new Map();
      const counts = new Map();
      for (const issue of this.recent?.issues || []) {
        const key = this.projectKey(issue);
        if (!key) continue;
        if (!map.has(key)) map.set(key, issue.project || key);
        counts.set(key, (counts.get(key) || 0) + 1);
      }
      return [...map].map(([key, name]) => ({ key, name, count: counts.get(key) || 0 }))
        .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
    },

    get recentTrackers() {
      const set = new Set();
      for (const issue of this.recent?.issues || []) {
        if (issue.tracker) set.add(issue.tracker);
      }
      return [...set];
    },

    get recentStatuses() {
      const set = new Set();
      for (const issue of this.recent?.issues || []) {
        if (issue.status) set.add(issue.status);
      }
      return [...set].sort((a, b) => statusOrderRank(a) - statusOrderRank(b));
    },

    get hasRecentFilters() {
      return Boolean(this.search.trim() || this.recentProject || this.recentTracker !== '*' || this.recentStatus);
    },

    clearRecentFilters() {
      this.clearSearch();
      this.recentProject = '';
      this.recentTracker = '*';
      this.recentStatus = '';
    },

    get recentFiltered() {
      const query = this.searchQuery;
      return (this.recent?.issues || []).filter((issue) =>
        this.matchesSearch(issue, query)
        && (!this.recentProject || this.projectKey(issue) === this.recentProject)
        && (this.recentTracker === '*' || issue.tracker === this.recentTracker)
        && (!this.recentStatus || issue.status === this.recentStatus)
      );
    },

    get recentGroups() {
      const now = new Date();
      const today = calendarDay(now);
      const groups = new Map();
      for (const issue of this.recentFiltered) {
        const date = new Date(issue.updated_on);
        const day = calendarDay(date);
        const key = Number.isFinite(day) ? day : 'unknown';
        if (!groups.has(key)) {
          const label = key === 'unknown' ? '日期未知' : this.activityDayLabel(date, today - day, now.getFullYear());
          groups.set(key, { key, label, issues: [] });
        }
        groups.get(key).issues.push(issue);
      }
      return [...groups.values()];
    },

    activityDayLabel(date, daysAgo, currentYear) {
      if (daysAgo === 0) return '今天';
      if (daysAgo === 1) return '昨天';
      const year = date.getFullYear() === currentYear ? '' : date.getFullYear() + '年';
      return `${year}${date.getMonth() + 1}月${date.getDate()}日`;
    },

    clearSearch() { this.search = ''; this.filteredCollapsed = {}; },
    clearBoardFilters() {
      this.clearSearch();
      this.filterProject = '';
      this.filterTracker = '*';
      this.filterStatus = '';
      this.filterAttention = '';
    },
    toggleBoardFilter(field, value) {
      this[field] = this[field] === value ? '' : value;
      this.filteredCollapsed = {};
    },
    toggleTracker(tr) { this.filterTracker = this.filterTracker === tr ? '*' : tr; },
    get hasQuickFilter() { return Boolean(this.searchQuery || this.filterStatus || this.filterAttention); },
    isVersionCollapsed(group) {
      if (this.hasQuickFilter) return Boolean(this.filteredCollapsed[group.key]);
      return this.collapsed[group.key] ?? this.collapsed[group.name] ?? false;
    },
    toggleCollapse(group) {
      const collapsed = !this.isVersionCollapsed(group);
      if (this.hasQuickFilter) {
        this.filteredCollapsed[group.key] = collapsed;
      } else {
        this.collapsed[group.key] = collapsed;
        localStorage.setItem('rb_collapsed', JSON.stringify(this.collapsed));
      }
    },
    columnKey(groupKey, statusName) {
      return `${groupKey}::${statusName.trim().toLowerCase()}`;
    },
    isColumnCollapsed(group, statusName) {
      const key = this.columnKey(group.key, statusName);
      if (this.hasQuickFilter) return Boolean(this.filteredCollapsed[key]);
      const legacyKey = this.columnKey(group.name, statusName);
      return this.collapsedColumns[key] ?? this.collapsedColumns[legacyKey]
        ?? this.defaultCollapsedStatuses.includes(statusName.trim().toLowerCase());
    },
    toggleColumn(group, statusName) {
      const key = this.columnKey(group.key, statusName);
      const collapsed = !this.isColumnCollapsed(group, statusName);
      if (this.hasQuickFilter) {
        this.filteredCollapsed[key] = collapsed;
      } else {
        this.collapsedColumns[key] = collapsed;
        localStorage.setItem('rb_collapsed_columns', JSON.stringify(this.collapsedColumns));
      }
    },

    // ── MR 关联（三级匹配：分支名精确 → 标题 Refs/Fix #N → 分支数字 token）──
    buildMrIndex(mrs) {
      const byBranch = new Map();
      const byId = new Map();
      const put = (map, key, mr) => {
        if (!map.has(key)) map.set(key, []);
        map.get(key).push(mr);
      };
      for (const mr of mrs) {
        if (mr.source_branch) put(byBranch, mr.source_branch, mr);
        for (const id of this.mrRefIds(mr)) put(byId, id, mr);
      }
      return { byBranch, byId };
    },
    get mrIndex() {
      if (!this._mrIndex) this._mrIndex = this.buildMrIndex(this.mrs);
      return this._mrIndex;
    },
    mrRefIds(mr) {
      return extractMrRefIds(mr);
    },
    mrsFor(issue, idx = this.mrIndex) {
      if (!idx.byBranch.size && !idx.byId.size) return [];
      const found = new Map();
      const key = (mr) => mr.project_id + '!' + mr.iid;
      if (issue.branch && idx.byBranch.has(issue.branch)) {
        for (const mr of idx.byBranch.get(issue.branch)) found.set(key(mr), mr);
      }
      const byId = idx.byId.get(String(issue.id));
      if (byId) for (const mr of byId) found.set(key(mr), mr);
      const stateRank = { opened: 0, locked: 1, merged: 2, closed: 3 };
      return Array.from(found.values()).sort(
        (a, b) => (stateRank[a.state] ?? 9) - (stateRank[b.state] ?? 9) || (a.updated_at < b.updated_at ? 1 : -1)
      );
    },
    // 卡片默认只展示前 4 个（opened 优先），+N 展开——大父任务可能挂几十个 MR
    visibleMrs(issue) {
      const limit = this.mrExpanded[issue.id] ? 200 : 4;
      return this.mrsFor(issue).slice(0, limit);
    },
    hiddenMrCount(issue) {
      return this.mrsFor(issue).length - this.visibleMrs(issue).length;
    },
    toggleMrExpand(issue) {
      this.mrExpanded[issue.id] = !this.mrExpanded[issue.id];
    },
    recentMrs(issue) {
      return this.mrsFor(issue).slice(0, 3);
    },
    mrChipClass(mr) {
      const stateMap = { opened: 'open', merged: 'merged', closed: 'closed', locked: 'locked' };
      return (
        'mr-' + (stateMap[mr.state] || 'open') +
        (mr.draft ? ' mr-draft' : '') +
        (mr.has_unresolved_discussions ? ' has-discussions' : '') +
        (mr.has_conflicts ? ' has-conflict' : '')
      );
    },
    mrMiniClass(mr) {
      const stateMap = { opened: 's-open', merged: 's-merged', closed: 's-closed', locked: 's-open' };
      return (
        (stateMap[mr.state] || 's-open') +
        (mr.draft ? ' s-draft' : '') +
        (mr.has_unresolved_discussions ? ' s-discuss' : '') +
        (mr.has_conflicts ? ' s-conflict' : '')
      );
    },
    mrLabel(mr) {
      if (mr.state === 'opened') return mr.draft ? 'Draft' : '待合并';
      return { merged: '已合并', closed: '已关闭', locked: '已锁定' }[mr.state] || mr.state;
    },
    mrTitle(mr) {
      const parts = [mr.title || '', `${mr.source_branch} → ${mr.target_branch}`];
      if (mr.detailed_merge_status) parts.push(mr.detailed_merge_status);
      if (mr.has_conflicts) parts.push('存在冲突');
      if (mr.has_unresolved_discussions) parts.push('有未解决讨论');
      if (mr.project_path) parts.push(mr.project_path);
      return parts.join('\n');
    },

    // ── CI pipeline（点 CI 弹详情窗：pipeline 先展示，job 明细按需异步加载）──
    pipelineKey(mr) { return mr.project_id + '!' + mr.iid; },
    onCiClick(mr, failedOnly = false) {
      this.ciModal = { mr, st: null, jobs: [], loadingPipeline: false, loadingJobs: false, jobsError: '', failedOnly };
      return this.loadCiModal();
    },
    async loadCiModal(force = false) {
      const modal = this.ciModal;
      if (!modal || modal.loadingPipeline || modal.loadingJobs) return;
      modal.loadingPipeline = true;
      modal.jobs = [];
      modal.jobsError = '';
      const pipeline = await this.loadPipeline(modal.mr, force);
      if (this.ciModal !== modal) return;
      modal.st = pipeline;
      modal.loadingPipeline = false;
      if (!pipeline.id) return;

      modal.loadingJobs = true;
      try {
        const q = 'project_id=' + modal.mr.project_id + '&pipeline_id=' + pipeline.id + (force ? '&force=1' : '');
        const d = await this.api('/api/mr-jobs?' + q);
        modal.jobs = d.jobs || [];
      } catch (e) {
        modal.jobsError = e.message;
      } finally {
        modal.loadingJobs = false;
      }
    },
    closeCiModal() { this.ciModal = null; },
    loadPipeline(mr, force) {
      const key = this.pipelineKey(mr);
      const cur = this.pipelines[key];
      if (pipelineRequests.has(key)) return pipelineRequests.get(key);
      if (!force && cur?.fetchedAt && Date.now() - cur.fetchedAt < 60000) return cur;
      const request = this.fetchPipeline(mr, key, force).finally(() => pipelineRequests.delete(key));
      pipelineRequests.set(key, request);
      return request;
    },
    async fetchPipeline(mr, key, force) {
      this.pipelines[key] = { loading: true, kind: 'loading' };
      try {
        const q = 'project_id=' + mr.project_id + '&iid=' + mr.iid + (force ? '&force=1' : '');
        const p = await this.api('/api/mr-pipeline?' + q);
        const kindMap = {
          success: 'passed', failed: 'failed',
          running: 'running', pending: 'running', created: 'running',
          waiting_for_resource: 'running', preparing: 'running', scheduled: 'running',
          manual: 'info', canceled: 'info', skipped: 'info', none: 'none',
        };
        this.pipelines[key] = {
          loading: false,
          kind: kindMap[p.status] || 'unknown',
          status: p.status,
          id: p.id || null,
          ref: p.ref || '',
          sha: p.sha || '',
          duration: p.duration ?? null,
          finishedAt: p.finished_at || null,
          webUrl: p.web_url || mr.web_url,
          fetchedAt: Date.parse(p.fetchedAt) || Date.now(),
        };
      } catch (e) {
        this.pipelines[key] = { loading: false, kind: 'error', status: e.message };
      }
      return this.pipelines[key];
    },
    get jobCounts() {
      const counts = { failed: 0, running: 0 };
      for (const job of this.ciModal?.jobs || []) {
        if (job.status === 'failed') counts.failed += 1;
        if (job.status === 'running') counts.running += 1;
      }
      return counts;
    },
    get visibleJobs() {
      const jobs = this.ciModal?.jobs || [];
      return this.ciModal?.failedOnly ? jobs.filter((job) => job.status === 'failed') : jobs;
    },
    jobStatusLabel(status) {
      return ({ success: '通过', failed: '失败', running: '运行中', canceled: '已取消', skipped: '已跳过',
        pending: '等待中', manual: '手动执行' })[status] || status;
    },
    jobFailureLabel(reason) {
      return ({ script_failure: '脚本执行失败', runner_system_failure: 'Runner 系统故障',
        stuck_or_timeout_failure: '任务卡住或超时', job_execution_timeout: '任务执行超时' })[reason] || reason;
    },
    ciClass(mr) {
      const st = this.pipelines[this.pipelineKey(mr)];
      return st ? 'ci-' + st.kind : '';
    },
    ciContent(mr) {
      const st = this.pipelines[this.pipelineKey(mr)];
      if (!st) return 'CI';
      const iconMap = { loading: 'i-clockrun', passed: 'i-check', failed: 'i-x', running: 'i-clockrun', info: 'i-dash', none: 'i-dash', error: 'i-warn' };
      const labelMap = { passed: '通过', failed: '失败', running: '运行中', info: '跳过', none: '无CI', error: '查询失败' };
      const use = iconMap[st.kind] || 'i-dash';
      const label = labelMap[st.kind] || '';
      return `<svg class="ic"><use href="#${use}"/></svg>` + (label ? `<span>${label}</span>` : '');
    },
    ciTitle(mr) {
      const st = this.pipelines[this.pipelineKey(mr)];
      if (!st) return '查看 CI 详情';
      if (st.loading) return 'CI 查询中…';
      return 'CI ' + this.ciStateLabel(st) + ' · 点击查看详情';
    },
    ciStateLabel(st) {
      if (!st || st.loading) return '查询中…';
      return ({ passed: '通过', failed: '失败', running: '运行中', info: '跳过/取消', none: '无流水线', error: '查询失败', unknown: '未知' })[st.kind] || '未知';
    },
    jobStatusClass(s) {
      return ({ success: 'job-ok', failed: 'job-fail', running: 'job-run' })[s] || 'job-wait';
    },
    jobIcon(s) {
      return ({ success: '#i-check', failed: '#i-x', running: '#i-clockrun', skipped: '#i-dash', canceled: '#i-dash', manual: '#i-dash' })[s] || '#i-clockrun';
    },
    formatDuration(sec) {
      const s = Math.round(sec);
      const m = Math.floor(s / 60);
      return m > 0 ? `${m} 分 ${s % 60} 秒` : `${s} 秒`;
    },

    // ── 展示辅助 ──
    trackerClass(t) {
      return ({ Bug: 't-bug', Task: 't-task', Feature: 't-feature', Patch: 't-patch' })[t] || 't-task';
    },
    trackerIcon(t) {
      return ({ Bug: '#i-bug', Task: '#i-task', Feature: '#i-feature', Patch: '#i-patch' })[t] || '#i-task';
    },
    issueUrgencyCardClass(issue) {
      const w = priorityWeight(issue?.priority);
      if (w >= 5) return 'is-immediate';
      if (w >= 4) return 'is-urgent';
      return '';
    },
    isHighPriority(priority) {
      return priorityWeight(priority) >= 3;
    },
    openUrl(url) { if (url) window.open(url, '_blank', 'noreferrer'); },

    daysUntilDue(date, today = calendarDay(new Date())) {
      if (!date) return Infinity;
      return Date.parse(date + 'T00:00:00Z') / 86400000 - today;
    },
    isOpenTask(issue) {
      return this.statusScope !== 'closed' && (issue.is_closed === false || (issue.is_closed == null && this.statusScope === 'open'));
    },
    dueClass(issue) {
      if (!this.isOpenTask(issue)) return '';
      const days = this.daysUntilDue(issue.due_date);
      if (days < 0) return 'due-overdue';
      if (days <= 7) return 'due-soon';
      return '';
    },
    formatDueDate(issue) {
      if (!this.isOpenTask(issue)) return issue.due_date;
      const days = this.daysUntilDue(issue.due_date);
      if (days < 0) return `已逾期 ${-days} 天`;
      if (days === 0) return '今天到期';
      if (days === 1) return '明天到期';
      if (days <= 7) return `${days} 天后到期`;
      return issue.due_date;
    },
    formatDate(s) {
      if (!s) return '';
      const d = new Date(s);
      const now = new Date();
      const diff = calendarDay(now) - calendarDay(d);
      if (diff === 0) return '今天';
      if (diff === 1) return '昨天';
      if (diff > 1 && diff < 7) return diff + ' 天前';
      return `${d.getMonth() + 1}/${d.getDate()}`;
    },
    formatDateTime(s) {
      if (!s) return '';
      const d = new Date(s);
      return `${d.getMonth() + 1}-${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    },
    formatSyncTime(s, fallback = '等待') {
      if (!s) return fallback;
      const d = new Date(s);
      if (!Number.isFinite(d.getTime())) return fallback;
      return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    },
    get syncLabel() {
      const main = this.tab === 'recent' ? this.recent : this.overview;
      const t1 = main ? this.formatSyncTime(main.fetchedAt) : '—';
      const t2 = this.mrStatus ? this.formatSyncTime(this.mrStatus.fetchedAt) : '—';
      return '同步 ' + t1 + (t2 !== '—' ? ' · MR ' + t2 : '');
    },
    get footerSyncLabel() {
      const at = this.tab === 'workbench' ? this.wb?.fetchedAt
        : this.tab === 'loop' ? this.wb?.reviewLoop?.fetchedAt
        : this.tab === 'recent' ? this.recent?.fetchedAt
        : this.overview?.fetchedAt;
      const t = this.formatSyncTime(at, '—');
      if ((this.tab === 'board' || this.tab === 'recent') && this.mrStatus?.fetchedAt) {
        return t + ' · MR ' + this.formatSyncTime(this.mrStatus.fetchedAt, '—');
      }
      return t;
    },
    get footerSyncTitle() {
      return '数据截止时间：' + this.footerSyncLabel;
    },
  };
  return Object.defineProperties(dashboardState, Object.getOwnPropertyDescriptors(workbench()));
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { statusOrderRank, priorityWeight, extractMrRefIds, sortBoardIssues };
}
