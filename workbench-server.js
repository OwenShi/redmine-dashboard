'use strict';

const { execFile } = require('child_process');
const path = require('path');
const { promisify } = require('util');

const run = promisify(execFile);
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LOCAL_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i;
const PROJECT = /^(?:[a-z0-9_][a-z0-9_.-]*\/)+[a-z0-9_][a-z0-9_.-]*$/i;
const LIVE_TTL = 60_000;
const MR_SYNC_TTL = 15 * 60_000;
const ROLE_LIST_TTL = 4 * 60_000;
const COMMIT_SCAN_TTL = 60 * 60_000;
const COMMIT_HEAD_TTL = 24 * COMMIT_SCAN_TTL;
const RECENT_MR_DAYS = 180;
const ACTIVE_CI = new Set(['created', 'waiting_for_resource', 'preparing', 'pending', 'running', 'scheduled']);

function numericId(value) {
  return typeof value === 'string' && /^[1-9]\d{0,14}$/.test(value);
}

function mrLookupTtl(query) {
  if (query.get('sync') !== '1') return LIVE_TTL;
  const updated = Date.parse(query.get('updated') || '') || 0;
  const head = query.get('head');
  const state = query.get('state');
  const pipelineId = Number(query.get('pipeline'));
  const pipelineStatus = query.get('pipeline_status');

  return (cached) => {
    const cacheUpdated = Date.parse(cached.updated_at) || 0;
    // 列表可能比最近一次详情查询旧。只有同一版本或更新的列表摘要才能淘汰详情。
    const mrChanged = updated > cacheUpdated
      || (updated >= cacheUpdated && ((head && cached.sha !== head) || (state && cached.state !== state)));
    if (mrChanged || pipelineId > (cached.pipeline?.id || 0)) return 0;
    const active = ACTIVE_CI.has(cached.pipeline?.status)
      || (pipelineId === cached.pipeline?.id && ACTIVE_CI.has(pipelineStatus));
    return active ? LIVE_TTL : MR_SYNC_TTL;
  };
}

function readJsonBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        const err = new Error('请求体过大');
        err.statusCode = 413;
        req.destroy(err);
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          const err = new Error('JSON 请求体必须为对象');
          err.statusCode = 400;
          return reject(err);
        }
        resolve(parsed);
      } catch {
        const err = new Error('JSON 格式无效');
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function workbenchAccess(req, allowedHosts) {
  const host = (req.headers.host || '').toLowerCase();
  const origin = req.headers.origin;
  if (origin && origin !== 'http://' + host && origin !== 'https://' + host) return null;
  if (LOOPBACK.has(req.socket.remoteAddress) && LOCAL_HOST.test(host)) return 'local';
  return allowedHosts.has(host) ? 'intranet' : null;
}

function parseWorktrees(stdout) {
  const records = [];
  let row = null;
  for (const field of stdout.split('\0')) {
    if (field.startsWith('worktree ')) {
      if (row && row.branch && !row.prunable) records.push({ path: row.path, branch: row.branch });
      row = { path: field.slice(9), branch: '', prunable: false };
    } else if (row && field.startsWith('branch refs/heads/')) {
      row.branch = field.slice(18);
    } else if (row && field.startsWith('prunable')) {
      row.prunable = true;
    }
  }
  if (row && row.branch && !row.prunable) records.push({ path: row.path, branch: row.branch });
  return records;
}

async function listWorktrees(repositories) {
  const results = await Promise.allSettled(repositories.map(async (repo) => {
    const { stdout } = await run('git', ['-C', repo, 'worktree', 'list', '--porcelain', '-z'], {
      timeout: 5000, maxBuffer: 512_000, windowsHide: true,
    });
    return parseWorktrees(stdout);
  }));
  const worktrees = new Map();
  const errors = [];
  for (const [index, result] of results.entries()) {
    if (result.status === 'fulfilled') {
      for (const row of result.value) worktrees.set(row.path, row);
    } else {
      errors.push(path.basename(repositories[index]));
    }
  }
  return { worktrees: [...worktrees.values()], errors, configured: repositories.length > 0 };
}

const AI_REVIEW_HEADER_RE = /^\*\*[🔴🟠🟡🟢🔵]\s*\[(?:安全|逻辑|边界|规范)\]/u;

function isCodeAiDiscussion(note, aiUser = 'code-ai') {
  if (!note || note.system) return false;
  const username = (note.author?.username || '').trim();
  if (!aiUser || username !== aiUser) return false;
  return AI_REVIEW_HEADER_RE.test(String(note.body || '').trimStart());
}

function unresolvedDiscussions(discussions, currentUser, aiUser = (process.env.REVIEW_LOOP_AI_USER || 'code-ai').trim() || 'code-ai') {
  return discussions.flatMap((discussion) => {
    const notes = (discussion.notes || []).filter((note) => !note.system);
    const first = notes.find((note) => note.resolvable && note.resolved === false);
    if (!first) return [];
    const authored = currentUser && first.author?.id === currentUser;
    const replied = currentUser && notes.some((note) => note.id !== first.id && note.author?.id === currentUser);
    const last = notes[notes.length - 1];
    return [{
      id: first.id,
      discussionId: discussion.id || '',
      author: first.author?.username || '',
      isAiReview: isCodeAiDiscussion(first, aiUser),
      lastReplyAuthor: last?.id !== first.id ? (last?.author?.username || '') : '',
      lastReplyIsCurrentUser: Boolean(currentUser && last && last.id !== first.id && last.author?.id === currentUser),
      excerpt: String(first.body || '').trim().slice(0, 240),
      state: authored ? 'self' : replied ? 'replied' : currentUser ? 'unanswered' : 'open',
    }];
  });
}

function recentComment(discussions, currentUser) {
  if (!currentUser) return null;
  const cutoff = Date.now() - 2 * 86400_000;
  let recent = null;
  let latest = cutoff;
  for (const discussion of discussions) {
    for (const note of discussion.notes || []) {
      if (note.system || !note.author?.username || note.author.id === currentUser) continue;
      const time = Date.parse(note.created_at);
      if (time > latest) {
        recent = { id: note.id, author: note.author.username, created_at: note.created_at };
        latest = time;
      }
    }
  }
  return recent;
}

function createWorkbenchApi(deps) {
  const { redmineUrl, gitlabUrl, gitlabAvailable, redmineGet, gitlabGet, gitlabGetPages, gitlabSome,
    simplifyIssue, simplifyMr, getClosedStatusFlags, withCache, sendJson } = deps;
  const repositories = [...new Set((process.env.WORKBENCH_REPOS || '').split(path.delimiter)
    .map((item) => item.trim()).filter(Boolean).map((item) => path.resolve(item)))].slice(0, 12);
  const allowedHosts = new Set((process.env.WORKBENCH_HOSTS || '').split(',')
    .map((host) => host.trim().toLowerCase()).filter(Boolean));
  const configuredProject = (process.env.WORKBENCH_COMMIT_PROJECT || '').trim();
  const commitProject = PROJECT.test(configuredProject) ? configuredProject : '';
  const commitEmail = (process.env.WORKBENCH_COMMIT_EMAIL || '').trim().toLowerCase();
  const currentGitLabUser = () => withCache('wb:gitlab-user', 600_000, false, () => gitlabGet('/user'));

  async function findRoleMrs(user, force) {
    const filters = [['assignee', 'assignee_id'], ['reviewer', 'reviewer_id']];
    const results = await Promise.allSettled(filters.map(([role, filter]) =>
      withCache('wb:mr-role:' + role, ROLE_LIST_TTL, force, () =>
        gitlabGetPages('/merge_requests', { scope: 'all', state: 'opened', [filter]: user.id }))));
    const merged = new Map();
    const failedRoles = [];
    for (const [index, result] of results.entries()) {
      const [role] = filters[index];
      if (result.status === 'rejected') {
        failedRoles.push(role);
        continue;
      }
      for (const row of result.value) {
        if (row.draft || row.work_in_progress || row.state !== 'opened') continue;
        const key = row.project_id + '!' + row.iid;
        if (!merged.has(key)) merged.set(key, { mr: simplifyMr(row), roles: row.author?.id === user.id ? ['author'] : [] });
        merged.get(key).roles.push(role);
      }
    }
    return { entries: [...merged.values()], failedRoles };
  }

  async function scanCommitMrs(user, email) {
    const endpoint = '/projects/' + encodeURIComponent(commitProject) + '/merge_requests';
    const since = new Date(Date.now() - RECENT_MR_DAYS * 86400_000).toISOString();
    const rows = await gitlabGetPages(endpoint, { state: 'opened', updated_after: since, order_by: 'updated_at', sort: 'desc' });
    const candidates = rows.filter((mr) => mr.state === 'opened' && !mr.draft && !mr.work_in_progress
      && mr.author?.id !== user.id && !mr.assignees?.some((assignee) => assignee.id === user.id)
      && !mr.reviewers?.some((reviewer) => reviewer.id === user.id));
    const entries = [];
    let errors = 0;
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(4, candidates.length) }, async () => {
      while (cursor < candidates.length) {
        const mr = candidates[cursor++];
        try {
          const readCommits = () => gitlabSome(endpoint + '/' + mr.iid + '/commits',
            (commit) => (commit.author_email || '').trim().toLowerCase() === email);
          const found = mr.sha
            ? await withCache('wb:commit-head:' + mr.project_id + '!' + mr.iid + ':' + mr.sha, COMMIT_HEAD_TTL, false, readCommits)
            : await readCommits();
          if (found) entries.push(simplifyMr(mr));
        } catch (error) {
          if (error.statusCode === 429) {
            cursor = candidates.length;
            errors += 1;
            return;
          }
          errors += 1;
        }
      }
    }));
    return { entries, errors, fetchedAt: new Date().toISOString() };
  }

  async function lookupOne({ kind, id, project = '', sync = false, query = new URLSearchParams(), force = false }) {
    if (kind === 'issue') {
      const issue = await withCache('wb:issue:' + id, LIVE_TTL, force, async () => {
        const result = await redmineGet('/issues/' + id, { include: 'relations' });
        const item = result.issue;
        const relations = (item.relations || []).map((relation) => ({
          id: relation.issue_id === item.id ? relation.issue_to_id : relation.issue_id,
          type: relation.relation_type,
        }));
        const flags = await getClosedStatusFlags([item]);
        return { ...simplifyIssue(item), relations, is_closed: item.status?.is_closed ?? flags.get(item.status?.id) ?? null };
      });
      return { kind, issue };
    }
    if (project && !numericId(project) && (project.length > 220 || !PROJECT.test(project))) {
      const err = new Error('请输入 GitLab 项目路径或完整 MR 链接');
      err.statusCode = 400;
      throw err;
    }
    if (!gitlabAvailable) {
      const err = new Error('未配置 GitLab');
      err.statusCode = 503;
      throw err;
    }
    const endpoint = '/projects/' + encodeURIComponent(project) + '/merge_requests/' + id;
    const ttlQuery = new URLSearchParams(query);
    if (sync) ttlQuery.set('sync', '1');
    const mr = await withCache('wb:mr:' + project + '!' + id, mrLookupTtl(ttlQuery), force,
      async () => simplifyMr(await gitlabGet(endpoint)));
    return { kind, mr };
  }

  async function handleBatch(req, res) {
    const body = await readJsonBody(req).catch((err) => ({ __error: err }));
    if (body.__error) return sendJson(res, body.__error.statusCode || 400, { error: body.__error.message });
    const list = Array.isArray(body.refs) ? body.refs.slice(0, 60) : [];
    const queue = list.slice();
    const results = [];
    const workers = Array.from({ length: Math.min(8, queue.length) }, async () => {
      while (queue.length) {
        const ref = queue.shift();
        const kind = ref && ref.kind;
        const id = ref && String(ref.id || '');
        if (!numericId(id) || !['issue', 'mr'].includes(kind)) {
          results.push({ index: ref && ref.index, ok: false, error: '请输入有效的工单或 MR 编号' });
          continue;
        }
        const project = kind === 'mr' ? String(ref.project || '') : '';
        if (kind === 'mr' && !numericId(project) && (project.length > 220 || !PROJECT.test(project))) {
          results.push({ index: ref && ref.index, ok: false, error: '请输入 GitLab 项目路径或完整 MR 链接' });
          continue;
        }
        try {
          const result = await lookupOne({
            kind, id, project,
            sync: Boolean(ref.sync),
            query: new URLSearchParams(ref.query || {}),
            force: Boolean(ref.force),
          });
          results.push({ index: ref && ref.index, ok: true, ...result });
        } catch (error) {
          results.push({ index: ref && ref.index, ok: false, error: error.message });
        }
      }
    });
    await Promise.all(workers);
    results.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    return sendJson(res, 200, { results });
  }

  return async (req, res, url) => {
    const isBatch = req.method === 'POST' && url.pathname === '/api/workbench/lookup-batch';
    if (req.method !== 'GET' && !isBatch) return sendJson(res, 405, { error: '工作台接口支持 GET' });
    const access = workbenchAccess(req, allowedHosts);
    if (url.pathname === '/api/workbench/config') {
      if (!access) return sendJson(res, 200, { enabled: false });
      return sendJson(res, 200, {
        enabled: true, redmineUrl, gitlabUrl, gitlabAvailable, commitProject, mrRolesAvailable: gitlabAvailable,
        local: access === 'local',
        worktreesConfigured: access === 'local' && repositories.length > 0,
      });
    }
    if (!access) return sendJson(res, 403, { error: '此地址未启用工作台' });
    if (isBatch) {
      try {
        return await handleBatch(req, res);
      } catch (error) {
        if (error.statusCode === 404) return sendJson(res, 404, { error: '找不到该事项，或当前账号无权查看' });
        if (error.statusCode === 401 || error.statusCode === 403) return sendJson(res, 403, { error: '当前账号无法读取该事项，请检查服务凭据与权限' });
        if (error.statusCode === 429) return sendJson(res, 429, { error: '上游服务请求过多，请稍后再试' });
        return sendJson(res, 502, { error: '无法读取上游数据，请重试' });
      }
    }

    const query = url.searchParams;
    const force = query.get('force') === '1';
    try {
      switch (url.pathname) {
        case '/api/workbench/worktrees':
          if (access !== 'local') return sendJson(res, 403, { error: '请通过本机地址查看工作区' });
          return sendJson(res, 200, await withCache('wb:worktrees', 15_000, force, () => listWorktrees(repositories)));
        case '/api/workbench/mr-roles': {
          if (!gitlabAvailable) return sendJson(res, 503, { error: '未配置 GitLab' });
          const user = await currentGitLabUser();
          if (!user?.id) return sendJson(res, 502, { error: '无法辨认当前 GitLab 账号' });
          return sendJson(res, 200, await findRoleMrs(user, force));
        }
        case '/api/workbench/mr-commits': {
          if (!gitlabAvailable || !commitProject) return sendJson(res, 503, { error: '未配置提交补查项目' });
          const user = await currentGitLabUser();
          const email = commitEmail || (user?.email || user?.public_email || '').trim().toLowerCase();
          if (!user?.id || !email) return sendJson(res, 422, { error: '请配置 GitLab 提交邮箱' });
          const data = await withCache('wb:mr-commits', (cached) => cached.errors ? LIVE_TTL : COMMIT_SCAN_TTL,
            false, () => scanCommitMrs(user, email));
          return sendJson(res, 200, data);
        }
        case '/api/workbench/lookup': {
          const id = query.get('id');
          const kind = query.get('kind');
          if (!numericId(id) || !['issue', 'mr'].includes(kind)) {
            return sendJson(res, 400, { error: '请输入有效的工单或 MR 编号' });
          }
          const result = await lookupOne({ kind, id, project: query.get('project') || '', sync: query.get('sync') === '1', query, force });
          return sendJson(res, 200, result);
        }
        case '/api/workbench/discussions': {
          const project = query.get('project');
          const id = query.get('id');
          if (!numericId(project) || !numericId(id)) return sendJson(res, 400, { error: '需要有效的 MR 标识' });
          if (!gitlabAvailable) return sendJson(res, 503, { error: '未配置 GitLab' });
          const endpoint = '/projects/' + project + '/merge_requests/' + id + '/discussions';
          const data = await withCache('wb:discussion:' + project + '!' + id, LIVE_TTL, force, async () => {
            const [discussions, user] = await Promise.all([gitlabGetPages(endpoint), currentGitLabUser().catch(() => null)]);
            const resolved = unresolvedDiscussions(discussions, user?.id);
            const aiCount = resolved.filter((item) => item.isAiReview).length;
            return {
              discussions: resolved,
              aiCount,
              humanCount: resolved.length - aiCount,
              lastComment: recentComment(discussions, user?.id),
            };
          });
          return sendJson(res, 200, data);
        }
        default:
          return sendJson(res, 404, { error: '工作台接口不存在' });
      }
    } catch (error) {
      if (error.statusCode === 404) return sendJson(res, 404, { error: '找不到该事项，或当前账号无权查看' });
      if (error.statusCode === 401 || error.statusCode === 403) {
        return sendJson(res, 403, { error: '当前账号无法读取该事项，请检查服务凭据与权限' });
      }
      if (error.statusCode === 429) return sendJson(res, 429, { error: '上游服务请求过多，请稍后再试' });
      return sendJson(res, 502, { error: '暂时无法读取上游数据，请重试' });
    }
  };
}

module.exports = {
  createWorkbenchApi,
  parseWorktrees,
  unresolvedDiscussions,
  isCodeAiDiscussion,
  workbenchAccess,
};
