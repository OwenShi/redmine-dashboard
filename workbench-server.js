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

function unresolvedDiscussions(discussions, currentUser) {
  return discussions.flatMap((discussion) => {
    const notes = (discussion.notes || []).filter((note) => !note.system);
    const first = notes.find((note) => note.resolvable && note.resolved === false);
    if (!first) return [];
    const authored = currentUser && first.author?.id === currentUser;
    const replied = currentUser && notes.some((note) => note.id !== first.id && note.author?.id === currentUser);
    return [{
      id: first.id,
      excerpt: String(first.body || '').trim().slice(0, 240),
      state: authored ? 'self' : replied ? 'replied' : currentUser ? 'unanswered' : 'open',
    }];
  });
}

function createWorkbenchApi(deps) {
  const { redmineUrl, gitlabUrl, gitlabAvailable, redmineGet, gitlabGet, gitlabGetPages,
    simplifyIssue, simplifyMr, getClosedStatusFlags, withCache, sendJson } = deps;
  const repositories = [...new Set((process.env.WORKBENCH_REPOS || '').split(path.delimiter)
    .map((item) => item.trim()).filter(Boolean).map((item) => path.resolve(item)))].slice(0, 12);
  const allowedHosts = new Set((process.env.WORKBENCH_HOSTS || '').split(',')
    .map((host) => host.trim().toLowerCase()).filter(Boolean));

  return async (req, res, url) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: '工作台接口支持 GET' });
    const access = workbenchAccess(req, allowedHosts);
    if (url.pathname === '/api/workbench/config') {
      if (!access) return sendJson(res, 200, { enabled: false });
      return sendJson(res, 200, {
        enabled: true, redmineUrl, gitlabUrl, gitlabAvailable,
        local: access === 'local',
        worktreesConfigured: access === 'local' && repositories.length > 0,
      });
    }
    if (!access) return sendJson(res, 403, { error: '此地址未启用工作台' });

    const query = url.searchParams;
    const force = query.get('force') === '1';
    try {
      switch (url.pathname) {
        case '/api/workbench/worktrees':
          if (access !== 'local') return sendJson(res, 403, { error: '请通过本机地址查看工作区' });
          return sendJson(res, 200, await withCache('wb:worktrees', 15_000, force, () => listWorktrees(repositories)));
        case '/api/workbench/lookup': {
          const id = query.get('id');
          const kind = query.get('kind');
          if (!numericId(id) || !['issue', 'mr'].includes(kind)) {
            return sendJson(res, 400, { error: '请输入有效的工单或 MR 编号' });
          }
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
            return sendJson(res, 200, { kind, issue });
          }
          const project = query.get('project') || '';
          if (!numericId(project) && (project.length > 220 || !PROJECT.test(project))) {
            return sendJson(res, 400, { error: '请输入 GitLab 项目路径或完整 MR 链接' });
          }
          if (!gitlabAvailable) return sendJson(res, 503, { error: '未配置 GitLab' });
          const endpoint = '/projects/' + encodeURIComponent(project) + '/merge_requests/' + id;
          const mr = await withCache('wb:mr:' + project + '!' + id, mrLookupTtl(query), force,
            async () => simplifyMr(await gitlabGet(endpoint)));
          return sendJson(res, 200, { kind, mr });
        }
        case '/api/workbench/discussions': {
          const project = query.get('project');
          const id = query.get('id');
          if (!numericId(project) || !numericId(id)) return sendJson(res, 400, { error: '需要有效的 MR 标识' });
          if (!gitlabAvailable) return sendJson(res, 503, { error: '未配置 GitLab' });
          const endpoint = '/projects/' + project + '/merge_requests/' + id + '/discussions';
          const data = await withCache('wb:discussion:' + project + '!' + id, LIVE_TTL, force, async () => {
            const [discussions, user] = await Promise.all([
              gitlabGetPages(endpoint),
              withCache('wb:gitlab-user', 600_000, false, () => gitlabGet('/user')).catch(() => null),
            ]);
            return unresolvedDiscussions(discussions, user?.id);
          });
          return sendJson(res, 200, { discussions: data });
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

module.exports = { createWorkbenchApi, parseWorktrees, unresolvedDiscussions };
