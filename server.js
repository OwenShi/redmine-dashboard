#!/usr/bin/env node
/**
 * Redmine 个人看板后端 —— 单文件，零 npm 依赖（仅 Node 内置模块）
 *
 * 聚合「我」的 Redmine 数据，另提供 GitLab MR 列表与 pipeline 按需查询。
 * issue ↔ MR 的关联匹配放在前端完成（两段式渲染，MR 数据不阻塞首屏）。
 * 凭据存在环境变量 / 本地 CLI 配置文件，前端拿不到。
 *
 * 启动：node server.js
 * 访问：http://localhost:7788
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createWorkbenchApi } = require('./workbench-server');
const { createReviewLoopApi } = require('./review-loop-server');
const { createAuth } = require('./auth');

// ────────────────────────────────────────────────────────────
// 配置（环境变量优先）
// ────────────────────────────────────────────────────────────
const REDMINE_URL = (process.env.REDMINE_URL || '').replace(/\/+$/, '');
const REDMINE_API_KEY = process.env.REDMINE_API_KEY || '';
const GITLAB_URL_TMP = (process.env.GITLAB_URL || '').replace(/\/+$/, '');
const GITLAB_TOKEN_TMP = process.env.GITLAB_TOKEN || '';
const { url: GITLAB_URL, token: GITLAB_TOKEN } = resolveGitLab(GITLAB_URL_TMP, GITLAB_TOKEN_TMP);
const PORT = parseInt(process.env.PORT || '7788', 10);
const HOST = process.env.HOST || '0.0.0.0';

const ISSUE_PAGE_SIZE = 100;
const MAX_ISSUE_PAGES = 200;
const REDMINE_CONCURRENCY = 6; // 分页并发上限
const OVERVIEW_CACHE_TTL = 60_000; // Redmine 聚合缓存
const MR_CACHE_TTL = 120_000; // GitLab MR 列表缓存
const PIPELINE_CACHE_TTL = 60_000; // 单个 MR pipeline 按需缓存
const BRANCH_CF_ID = parseInt(process.env.REDMINE_BRANCH_CF_ID || '56', 10) || 56; // Redmine「分支名称」自定义字段

if (!REDMINE_URL || !REDMINE_API_KEY) {
  console.error('\n[错误] 未配置 Redmine：需要 REDMINE_URL 和 REDMINE_API_KEY。');
  console.error('推荐用启动脚本自动读取 redmine CLI 配置：bash start.sh（或双击 Redmine看板.command / start.bat）');
  console.error('或直接：REDMINE_URL=https://你的redmine地址 REDMINE_API_KEY=xxx node server.js\n');
  process.exit(1);
}

// ────────────────────────────────────────────────────────────
// glab CLI 配置读取（GitLab 地址与 token 自动发现，免额外配置）
// ────────────────────────────────────────────────────────────

/** glab CLI 配置文件候选路径（对齐官方文档：docs.gitlab.com/cli/configuration） */
function glabConfigFiles() {
  const home = os.homedir();
  const candidates = [];
  // 显式覆盖：GLAB_CONFIG_FILE（直接指定文件）/ GLAB_CONFIG_DIR（官方目录覆盖）
  if (process.env.GLAB_CONFIG_FILE) candidates.push(process.env.GLAB_CONFIG_FILE);
  if (process.env.GLAB_CONFIG_DIR) candidates.push(path.join(process.env.GLAB_CONFIG_DIR, 'config.yml'));
  // Linux/macOS 遵循 XDG 规范
  if (process.env.XDG_CONFIG_HOME) candidates.push(path.join(process.env.XDG_CONFIG_HOME, 'glab-cli', 'config.yml'));
  if (process.platform === 'win32') {
    // Windows 官方路径是 %LOCALAPPDATA%，Roaming 作为个别版本兜底
    if (process.env.LOCALAPPDATA) candidates.push(path.join(process.env.LOCALAPPDATA, 'glab-cli', 'config.yml'));
    if (process.env.APPDATA) candidates.push(path.join(process.env.APPDATA, 'glab-cli', 'config.yml'));
  } else {
    if (process.platform === 'darwin') {
      candidates.push(path.join(home, 'Library', 'Application Support', 'glab-cli', 'config.yml'));
    }
    candidates.push(path.join(home, '.config', 'glab-cli', 'config.yml'));
  }
  candidates.push(path.join(home, '.glab-cli', 'config.yml')); // 旧版 glab 遗留路径
  return [...new Set(candidates.filter(Boolean))];
}

/**
 * 解析 GitLab 地址与 token。优先级：
 * 1. 环境变量 GITLAB_URL + GITLAB_TOKEN
 * 2. 环境变量 URL + glab 配置里该主机的 token
 * 3. glab 配置里第一个带 token 的主机（api_host 优先于主机名）
 */
function resolveGitLab(envUrl, envToken) {
  const hosts = [];
  for (const file of glabConfigFiles()) hosts.push(...parseGlabHosts(file));

  if (envUrl) {
    const hostname = new URL(envUrl).hostname;
    const hit =
      hosts.find((h) => h.token && h.name === hostname) ||
      hosts.find((h) => h.token && h.apiHost === hostname);
    return { url: envUrl, token: envToken || (hit ? hit.token : '') };
  }
  if (envToken) {
    const hit = hosts.find((h) => h.apiHost || h.name);
    if (hit) return { url: `https://${hit.apiHost || hit.name}`, token: envToken };
    return { url: '', token: envToken };
  }
  const hit = hosts.find((h) => h.token && (h.apiHost || h.name));
  if (hit) return { url: `https://${hit.apiHost || hit.name}`, token: hit.token };
  return { url: '', token: '' };
}

/** 解析 glab config.yml 的 hosts: 段（缩进结构固定：条目 4 空格、字段 8 空格） */
function parseGlabHosts(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const hosts = [];
  let inHosts = false;
  let current = null;
  for (const raw of text.split(/\r?\n/)) {
    if (/^hosts:\s*$/.test(raw)) {
      inHosts = true;
      continue;
    }
    if (!inHosts) continue;
    if (/^\S/.test(raw)) break; // hosts: 段结束
    const entry = raw.match(/^ {4}(\S+):\s*$/);
    if (entry) {
      current = { name: entry[1], token: '', apiHost: '' };
      hosts.push(current);
      continue;
    }
    if (!current) continue;
    const token = raw.match(/^ {8}token:\s*(\S+)\s*$/);
    if (token) current.token = token[1];
    const apiHost = raw.match(/^ {8}api_host:\s*(\S+)\s*$/);
    if (apiHost) current.apiHost = apiHost[1];
  }
  return hosts;
}

// ────────────────────────────────────────────────────────────
// HTTP 工具
// ────────────────────────────────────────────────────────────

/** 通用 JSON 请求，根据 URL 协议自动选择 http/https；支持 GET / PUT / POST */
function getJson(urlStr, headers = {}, timeoutMs = 15000, method = 'GET', payload = '') {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    const transport = url.protocol === 'https:' ? https : http;
    const req = transport.request(
      {
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        method,
        path: url.pathname + url.search,
        headers: {
          'User-Agent': 'redmine-dashboard/2.0',
          Accept: 'application/json',
          ...headers,
        },
        timeout: timeoutMs,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => {
          if (res.statusCode >= 400) {
            const error = new Error(`HTTP ${res.statusCode}: ${body.slice(0, 200)}`);
            error.statusCode = res.statusCode;
            reject(error);
            return;
          }
          try {
            resolve({ data: JSON.parse(body), headers: res.headers });
          } catch (e) {
            reject(new Error(`JSON 解析失败: ${e.message}`));
          }
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('请求超时 (15s)')));
    req.end(payload || undefined);
  });
}

/** Redmine REST GET */
async function redmineGet(endpoint, params = {}, timeoutMs = 15000) {
  const qs = new URLSearchParams(params).toString();
  try {
    const { data } = await getJson(`${REDMINE_URL}${endpoint}.json${qs ? '?' + qs : ''}`, {
      'X-Redmine-API-Key': REDMINE_API_KEY,
    }, timeoutMs);
    return data;
  } catch (e) {
    const error = new Error(`Redmine ${e.message}`);
    error.statusCode = e.statusCode;
    throw error;
  }
}

function getText(urlStr, headers = {}, timeoutMs = 15000, maxBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    const transport = url.protocol === 'https:' ? https : http;
    const req = transport.request(
      {
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        method: 'GET',
        path: url.pathname + url.search,
        headers: {
          'User-Agent': 'redmine-dashboard/2.0',
          Accept: 'text/plain, */*',
          ...headers,
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        let bytes = 0;
        res.on('data', (chunk) => {
          if (bytes >= maxBytes) return;
          const remaining = maxBytes - bytes;
          const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
          chunks.push(slice);
          bytes += slice.length;
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode >= 400) {
            const error = new Error(`HTTP ${res.statusCode}: ${text.slice(0, 200)}`);
            error.statusCode = res.statusCode;
            reject(error);
            return;
          }
          resolve(text);
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('请求超时 (15s)')));
    req.end();
  });
}

/** GitLab REST GET，保留分页响应头 */
async function gitlabRequest(endpoint, params = {}) {
  const qs = new URLSearchParams(params).toString();
  try {
    return await getJson(`${GITLAB_URL}/api/v4${endpoint}${qs ? '?' + qs : ''}`, {
      'PRIVATE-TOKEN': GITLAB_TOKEN,
    });
  } catch (e) {
    const error = new Error(`GitLab ${e.message}`);
    error.statusCode = e.statusCode;
    throw error;
  }
}

async function gitlabGet(endpoint, params) {
  const { data } = await gitlabRequest(endpoint, params);
  return data;
}

async function gitlabGetText(endpoint) {
  try {
    return await getText(`${GITLAB_URL}/api/v4${endpoint}`, {
      'PRIVATE-TOKEN': GITLAB_TOKEN,
    });
  } catch (e) {
    const error = new Error(`GitLab ${e.message}`);
    error.statusCode = e.statusCode;
    throw error;
  }
}

/** GitLab REST PUT（仅用于讨论 resolve 等明确写操作，需 token 具备 api scope） */
async function gitlabPut(endpoint, body) {
  const payload = body === undefined ? '' : JSON.stringify(body);
  const headers = { 'PRIVATE-TOKEN': GITLAB_TOKEN };
  if (payload) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = Buffer.byteLength(payload);
  }
  try {
    const { data } = await getJson(`${GITLAB_URL}/api/v4${endpoint}`, headers, 15000, 'PUT', payload);
    return data;
  } catch (e) {
    const error = new Error(`GitLab ${e.message}`);
    error.statusCode = e.statusCode;
    throw error;
  }
}

/** 带并发上限的 map，失败即整体失败 */
function mapLimit(items, limit, fn) {
  return new Promise((resolve, reject) => {
    const results = new Array(items.length);
    let next = 0;
    let done = 0;
    let failed = false;
    const launch = () => {
      if (failed) return;
      if (next >= items.length) {
        if (done === items.length) resolve(results);
        return;
      }
      const idx = next++;
      Promise.resolve(fn(items[idx]))
        .then((r) => {
          results[idx] = r;
          done += 1;
          launch();
        })
        .catch((e) => {
          if (!failed) {
            failed = true;
            reject(e);
          }
        });
    };
    for (let i = 0; i < Math.min(limit, items.length); i += 1) launch();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 单页拉取：Redmine 高负载下偶发超时，放宽到 25s 并重试一次 */
async function fetchIssuePage(params, offset) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await redmineGet('/issues', { ...params, limit: ISSUE_PAGE_SIZE, offset }, 25000);
    } catch (e) {
      if (attempt === 1) throw e;
      await sleep(800);
    }
  }
}

/**
 * Redmine 服务器可能把单页上限压到 25，即使请求 limit=0 也不会返回全部数据。
 * 先拉第一页拿 total_count，剩余页并发拉取（上限 REDMINE_CONCURRENCY），
 * 串行翻页（约 N×RTT）降为约 2×RTT。单页失败自动重试一次。
 */
async function redmineGetAllIssues(params = {}) {
  const first = await fetchIssuePage(params, 0);
  const firstIssues = Array.isArray(first.issues) ? first.issues : [];
  const totalCount = Number(first.total_count);
  const issues = [...firstIssues];

  if (Number.isFinite(totalCount) && firstIssues.length > 0 && issues.length < totalCount) {
    if (totalCount / firstIssues.length > MAX_ISSUE_PAGES) {
      throw new Error(`Redmine 分页异常：total=${totalCount}，单页=${firstIssues.length}`);
    }
    const offsets = [];
    for (let off = firstIssues.length; off < totalCount; off += firstIssues.length) {
      offsets.push(off);
    }
    const pages = await mapLimit(offsets, REDMINE_CONCURRENCY, (off) => fetchIssuePage(params, off));
    for (const page of pages) {
      for (const issue of Array.isArray(page.issues) ? page.issues : []) issues.push(issue);
    }
  }

  const seen = new Set();
  const unique = issues.filter((i) => i && !seen.has(i.id) && seen.add(i.id));
  if (Number.isFinite(totalCount) && unique.length < totalCount) {
    throw new Error(`Redmine 分页不完整：已读取 ${unique.length}/${totalCount} 条 issue`);
  }
  return { issues: unique, total_count: Number.isFinite(totalCount) ? totalCount : unique.length };
}

// ────────────────────────────────────────────────────────────
// 内存缓存
// ────────────────────────────────────────────────────────────

const cache = new Map(); // key -> { at, value }
const pending = new Map();
const MAX_CACHE_ENTRIES = 700;

/** TTL 可以根据已缓存的值计算。手动强刷绕过缓存，失败不写缓存。 */
async function withCache(key, ttl, force, producer, { swr = false } = {}) {
  const hit = cache.get(key);
  if (!force && hit) {
    const maxAge = typeof ttl === 'function' ? ttl(hit.value) : ttl;
    if (Date.now() - hit.at < maxAge) return hit.value;
    if (swr && !pending.has(key)) {
      // stale-while-revalidate：先返回旧值，后台刷新
      Promise.resolve()
        .then(() => withCache(key, ttl, true, producer))
        .catch((err) => console.error('[缓存刷新失败] ' + key + ': ' + err.message));
      return hit.value;
    }
  }
  const active = pending.get(key);
  if (active && (!force || active.force)) return active.promise;

  const request = { force, promise: null };
  request.promise = Promise.resolve().then(producer).then((value) => {
    if (pending.get(key) === request) {
      cache.delete(key);
      cache.set(key, { at: Date.now(), value });
      if (cache.size > MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value);
    }
    return value;
  }).finally(() => {
    if (pending.get(key) === request) pending.delete(key);
  });
  pending.set(key, request);
  return request.promise;
}

// ────────────────────────────────────────────────────────────
// 响应工具
// ────────────────────────────────────────────────────────────

function writeSecurityHeaders(res, contentType) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  // Alpine 通过 Function 求值 x-data 表达式，需要 'unsafe-eval'；静态资源与接口仍限定同源。
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
  if (contentType) res.setHeader('Content-Type', contentType);
}

function sendJson(res, statusCode, data) {
  const body = JSON.stringify(data);
  writeSecurityHeaders(res, 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.writeHead(statusCode);
  res.end(body);
}

function serveStatic(res, filePath, contentType) {
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    // no-store：禁止任何缓存（iOS Safari 对 no-cache 的再验证不总是遵守，导致更新后手机看不到新版本）
    writeSecurityHeaders(res, contentType);
    res.setHeader('Cache-Control', 'no-store');
    res.writeHead(200);
    res.end(data);
  });
}

// ────────────────────────────────────────────────────────────
// 聚合逻辑
// ────────────────────────────────────────────────────────────

/** 读取 issue 的「分支名称」自定义字段，用于前端关联 GitLab MR */
function issueBranch(issue) {
  const fields = Array.isArray(issue.custom_fields) ? issue.custom_fields : [];
  for (const cf of fields) {
    if (!cf) continue;
    const matched = cf.id === BRANCH_CF_ID || cf.name === '分支名称';
    if (!matched) continue;
    const value = Array.isArray(cf.value) ? cf.value[0] : cf.value;
    if (value) return String(value).trim();
  }
  return '';
}

/** 精简 issue 字段，减少传输量 */
function simplifyIssue(issue) {
  return {
    id: issue.id,
    subject: issue.subject,
    tracker: issue.tracker ? issue.tracker.name : '',
    status: issue.status ? issue.status.name : '',
    is_closed: issue.status?.is_closed ?? null,
    priority: issue.priority ? issue.priority.name : '',
    project: issue.project ? issue.project.name : '',
    project_id: issue.project?.id ?? null,
    assignee: issue.assigned_to?.name || '',
    version: issue.fixed_version ? issue.fixed_version.name : '',
    version_id: issue.fixed_version?.id ?? null,
    updated_on: issue.updated_on,
    created_on: issue.created_on,
    due_date: issue.due_date,
    done_ratio: issue.done_ratio || 0,
    branch: issueBranch(issue),
    url: `${REDMINE_URL}/issues/${issue.id}`,
  };
}

/** 把扁平 issue 列表重组成 {版本: {状态: [issue]}} 嵌套结构，并统计汇总 */
function groupByVersionAndStatus(issues, closedStatuses = new Map()) {
  const grouped = Object.create(null);
  const statusCount = Object.create(null);
  const trackerCount = Object.create(null);
  const versionCount = Object.create(null);

  for (const issue of issues) {
    const version = issue.fixed_version ? issue.fixed_version.name : '未规划版本';
    const status = issue.status ? issue.status.name : '未知';
    const tracker = issue.tracker ? issue.tracker.name : '其他';

    if (!grouped[version]) grouped[version] = Object.create(null);
    if (!grouped[version][status]) grouped[version][status] = [];
    const item = simplifyIssue(issue);
    item.is_closed = item.is_closed ?? closedStatuses.get(issue.status?.id) ?? null;
    grouped[version][status].push(item);

    statusCount[status] = (statusCount[status] || 0) + 1;
    trackerCount[tracker] = (trackerCount[tracker] || 0) + 1;
    versionCount[version] = (versionCount[version] || 0) + 1;
  }

  return { grouped, statusCount, trackerCount, versionCount, total: issues.length };
}

async function getClosedStatusFlags(issues) {
  if (!issues.some((issue) => issue.status && issue.status.is_closed == null)) return new Map();
  try {
    return new Map((await fetchIssueStatuses()).map((status) => [status.id, status.is_closed]));
  } catch (err) {
    console.error('[工单状态] 无法读取关闭状态:', err.message);
    return new Map();
  }
}

// ────────────────────────────────────────────────────────────
// GitLab MR
// ────────────────────────────────────────────────────────────

/** 精简 MR 字段（关联匹配和徽标展示够用） */
function simplifyMr(mr) {
  const refFull = mr.references && mr.references.full ? String(mr.references.full) : '';
  const pipeline = mr.head_pipeline || mr.pipeline;
  let projectPath = refFull.split('!')[0];
  if (!projectPath && GITLAB_URL && mr.web_url?.startsWith(GITLAB_URL + '/')) {
    projectPath = mr.web_url.slice(GITLAB_URL.length + 1).split('/-/merge_requests/')[0];
  }
  return {
    iid: mr.iid,
    project_id: mr.project_id,
    project_path: projectPath,
    title: mr.title || '',
    author: mr.author?.username || '',
    assignees: (mr.assignees || []).map((user) => user.username).filter(Boolean),
    state: mr.state || 'opened', // opened | merged | closed | locked
    draft: Boolean(mr.draft || mr.work_in_progress),
    has_conflicts: Boolean(mr.has_conflicts),
    has_unresolved_discussions: mr.blocking_discussions_resolved === false,
    detailed_merge_status: mr.detailed_merge_status || mr.merge_status || '',
    source_branch: mr.source_branch || '',
    target_branch: mr.target_branch || '',
    web_url: mr.web_url || '',
    updated_at: mr.updated_at || '',
    sha: mr.sha || '',
    pipeline: pipeline ? { id: pipeline.id, status: pipeline.status, url: pipeline.web_url || '', updated_at: pipeline.updated_at || '' } : null,
  };
}

/**
 * 我创建的 MR：
 * - state=opened 全量分页拉取，避免开放 MR 被近期已合并 MR 挤出前 100 条
 * - state=all 拉取近期 100 条（含近期 merged/closed），合并去重后按 updated_at 倒序
 */
async function fetchMyMrs() {
  if (!GITLAB_URL || !GITLAB_TOKEN) {
    return {
      available: false,
      error: '未配置 GitLab（设置 GITLAB_URL / GITLAB_TOKEN 环境变量，或 glab CLI 登录后自动识别）',
      mrs: [],
      count: 0,
      openCount: 0,
      truncated: false,
      fetchedAt: new Date().toISOString(),
    };
  }
  const [opened, recent] = await Promise.all([
    gitlabGetPages('/merge_requests', {
      scope: 'created_by_me',
      state: 'opened',
      order_by: 'updated_at',
      sort: 'desc',
    }),
    gitlabGet('/merge_requests', {
      scope: 'created_by_me',
      state: 'all',
      order_by: 'updated_at',
      sort: 'desc',
      per_page: 100,
    }),
  ]);
  const merged = new Map();
  // opened 全量结果优先写入，确保其状态字段最新
  for (const mr of Array.isArray(opened) ? opened : []) {
    merged.set(`${mr.project_id}!${mr.iid}`, mr);
  }
  for (const mr of Array.isArray(recent) ? recent : []) {
    const key = `${mr.project_id}!${mr.iid}`;
    if (!merged.has(key)) merged.set(key, mr);
  }
  const mrs = [...merged.values()]
    .map(simplifyMr)
    .sort((a, b) => (Date.parse(b.updated_at) || 0) - (Date.parse(a.updated_at) || 0));
  const openCount = mrs.filter((mr) => mr.state === 'opened').length;
  return {
    available: true,
    count: mrs.length,
    openCount,
    truncated: Array.isArray(recent) && recent.length >= 100,
    mrs,
    fetchedAt: new Date().toISOString(),
  };
}

// ────────────────────────────────────────────────────────────
// API 接口
// ────────────────────────────────────────────────────────────

function resolveOverviewDays(statusScope, rawDays) {
  if (rawDays === 'all' || rawDays === '0') return 'all';
  const parsed = parseInt(rawDays, 10);
  if (statusScope === 'open') {
    return Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 3650) : 'all';
  }
  if (rawDays === undefined || rawDays === '') return 90;
  return Math.min(Math.max(Number.isFinite(parsed) ? parsed : 90, 1), 3650);
}

/** GET /api/overview?status=open|closed|*&days=90&sort=priority&force=1 — 我的 issue 按版本+状态分组 */
async function handleOverview(res, query) {
  const statusScope = query.status || 'open';
  const sort = query.sort === 'priority' ? 'priority' : 'recent';
  const daysKey = resolveOverviewDays(statusScope, query.days);
  const key = `overview:${statusScope}:${sort}:${daysKey}`;
  const staleHit = cache.get(key);
  const result = await withCache(
    key,
    OVERVIEW_CACHE_TTL,
    query.force === '1',
    async () => {
      const params = {
        assigned_to_id: 'me',
        status_id: statusScope,
        sort: sort === 'priority' ? 'priority:desc,updated_on:desc,id:desc' : 'updated_on:desc,id:desc',
      };
      if (daysKey !== 'all') {
        params.updated_on = '>=' + new Date(Date.now() - daysKey * 86400000).toISOString().slice(0, 10);
      }
      const data = await redmineGetAllIssues(params);
      const closedStatuses = statusScope === '*' ? await getClosedStatusFlags(data.issues) : undefined;
      const result = groupByVersionAndStatus(data.issues, closedStatuses);
      result.scope = statusScope;
      result.days = daysKey;
      result.totalCount = data.total_count;
      result.fetchedAt = new Date().toISOString();
      return result;
    },
    { swr: true }
  );
  const stale = staleHit && staleHit.value === result && Date.now() - staleHit.at >= OVERVIEW_CACHE_TTL;
  sendJson(res, 200, stale ? { ...result, stale: true } : result);
}

/** 单条工单摘要（供自动收敛页补关联 issue 名称与状态，带 60s 缓存） */
async function redmineGetIssueSummary(id) {
  const key = String(id || '').trim();
  if (!/^[1-9]\d{2,14}$/.test(key)) return null;
  return withCache(`issue-summary:${key}`, OVERVIEW_CACHE_TTL, false, async () => {
    const data = await redmineGet('/issues/' + key);
    const issue = data && data.issue;
    if (!issue) return null;
    let isClosed = issue.status?.is_closed;
    if (isClosed == null) {
      const flags = await getClosedStatusFlags([issue]);
      isClosed = flags.get(issue.status?.id) ?? null;
    }
    return {
      id: String(issue.id),
      subject: issue.subject || '',
      status: issue.status ? issue.status.name : '',
      is_closed: isClosed,
      tracker: issue.tracker ? issue.tracker.name : '',
      url: `${REDMINE_URL}/issues/${issue.id}`,
    };
  });
}

/** GET /api/recent?days=7&force=1 — 近 N 天我更新的 issue（扁平列表，按时间倒序） */
async function handleRecent(res, query) {
  const days = Math.min(Math.max(parseInt(query.days || '7', 10) || 7, 1), 90);
  const result = await withCache(`recent:${days}`, OVERVIEW_CACHE_TTL, query.force === '1', async () => {
    const since = new Date(Date.now() - days * 86400000);
    const sinceStr = since.toISOString().slice(0, 10);
    const data = await redmineGetAllIssues({
      assigned_to_id: 'me',
      status_id: '*',
      updated_on: `>=${sinceStr}`,
      sort: 'updated_on:desc',
    });
    const flags = await getClosedStatusFlags(data.issues);
    return {
      days,
      since: sinceStr,
      total: (data.issues || []).length,
      totalCount: data.total_count,
      fetchedAt: new Date().toISOString(),
      issues: data.issues.map((issue) => ({
        ...simplifyIssue(issue),
        is_closed: issue.status?.is_closed ?? flags.get(issue.status?.id) ?? null,
      })),
    };
  }, { swr: true });
  sendJson(res, 200, result);
}

/** GET /api/mrs?force=1 — 我创建的 GitLab MR 列表（120s 缓存） */
async function handleMrs(res, query) {
  const data = await withCache('mrs', MR_CACHE_TTL, query.force === '1', fetchMyMrs);
  sendJson(res, 200, data);
}

/** GET /api/mr-pipeline?project_id=&iid=&force=1 — 单个 MR 最新 pipeline（按需，60s 缓存） */
async function handleMrPipeline(res, query) {
  const projectId = parseInt(query.project_id, 10);
  const iid = parseInt(query.iid, 10);
  if (!Number.isFinite(projectId) || projectId <= 0 || !Number.isFinite(iid) || iid <= 0) {
    sendJson(res, 400, { error: '需要有效的 project_id 和 iid' });
    return;
  }
  if (!GITLAB_URL || !GITLAB_TOKEN) {
    sendJson(res, 503, { error: '未配置 GitLab token' });
    return;
  }
  const data = await withCache(`pipe:${projectId}:${iid}`, PIPELINE_CACHE_TTL, query.force === '1', async () => {
    const list = await gitlabGet(`/projects/${projectId}/merge_requests/${iid}/pipelines`, {
      per_page: 1,
      sort: 'desc',
    });
    const p = Array.isArray(list) && list[0];
    const fetchedAt = new Date().toISOString();
    if (!p) return { status: 'none', fetchedAt };
    return {
      id: p.id,
      status: p.status,
      duration: typeof p.duration === 'number' ? p.duration : null,
      ref: p.ref || '',
      sha: p.sha || '',
      web_url: p.web_url || '',
      created_at: p.created_at || null,
      started_at: p.started_at || null,
      finished_at: p.finished_at || null,
      fetchedAt,
    };
  });
  sendJson(res, 200, data);
}

async function* gitlabPages(endpoint, params) {
  let page = 1;
  while (true) {
    const { data, headers } = await gitlabRequest(endpoint, { ...params, per_page: 100, page });
    if (!Array.isArray(data)) throw new Error('GitLab 返回了无效的列表');
    yield data;

    const link = (headers.link || '').match(/<([^>]+)>\s*;\s*rel="?next"?(?=\s*(?:,|;|$))/i);
    const next = link ? new URL(link[1], GITLAB_URL).searchParams.get('page') : headers['x-next-page'];
    if (!next) break;
    const nextPage = Number(next);
    if (!Number.isSafeInteger(nextPage) || nextPage <= page) {
      throw new Error('GitLab 返回了无效的分页');
    }
    page = nextPage;
  }
}

async function gitlabGetPages(endpoint, params) {
  const items = new Map();
  for await (const page of gitlabPages(endpoint, params)) {
    for (const item of page) items.set(item.id, item);
  }
  return [...items.values()];
}

async function gitlabSome(endpoint, match) {
  for await (const page of gitlabPages(endpoint)) {
    if (page.some(match)) return true;
  }
  return false;
}

/** GET /api/mr-jobs?project_id=&pipeline_id=&force=1 — 某条流水线的 job 列表（按需，60s 缓存） */
async function handleMrJobs(res, query) {
  const projectId = parseInt(query.project_id, 10);
  const pipelineId = parseInt(query.pipeline_id, 10);
  if (!Number.isFinite(projectId) || projectId <= 0 || !Number.isFinite(pipelineId) || pipelineId <= 0) {
    sendJson(res, 400, { error: '需要有效的 project_id 和 pipeline_id' });
    return;
  }
  if (!GITLAB_URL || !GITLAB_TOKEN) {
    sendJson(res, 503, { error: '未配置 GitLab token' });
    return;
  }
  const data = await withCache(`jobs:${projectId}:${pipelineId}`, PIPELINE_CACHE_TTL, query.force === '1', async () => {
    const list = await gitlabGetPages(`/projects/${projectId}/pipelines/${pipelineId}/jobs`);
    const jobs = list
      .map((j) => ({
        id: j.id,
        name: j.name || '',
        stage: j.stage || '',
        status: j.status || '',
        duration: typeof j.duration === 'number' ? j.duration : null,
        failure_reason: j.failure_reason || '',
        web_url: j.web_url || '',
      }))
      .sort((a, b) => a.id - b.id);
    return { jobs };
  });
  sendJson(res, 200, data);
}

async function fetchIssueStatuses() {
  return withCache('issue-statuses', OVERVIEW_CACHE_TTL, false, async () => {
    const data = await redmineGet('/issue_statuses', { limit: 0 });
    return data.issue_statuses || [];
  });
}

/** GET /api/meta — 状态/tracker 元信息，供前端配色与分组用 */
async function handleMeta(res) {
  const [statuses, trackers] = await Promise.all([
    fetchIssueStatuses(),
    redmineGet('/trackers', { limit: 0 }),
  ]);
  sendJson(res, 200, {
    statuses: statuses.map((s) => ({ name: s.name, is_closed: s.is_closed })),
    trackers: (trackers.trackers || []).map((t) => ({ name: t.name })),
    redmineUrl: REDMINE_URL,
  });
}

/** GET /api/user — 当前用户信息 */
async function handleUser(res) {
  const data = await redmineGet('/users/current');
  const u = data.user || {};
  sendJson(res, 200, {
    id: u.id,
    login: u.login,
    name: `${u.firstname || ''} ${u.lastname || ''}`.trim(),
    redmineUrl: REDMINE_URL,
  });
}

// ────────────────────────────────────────────────────────────
// HTTP 服务
// ────────────────────────────────────────────────────────────

function isLocalRequest(req) {
  const host = String(req.headers.host || '').toLowerCase();
  const ip = String(req.socket?.remoteAddress || '');
  const loopback = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
  return loopback && /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(host);
}

const auth = createAuth({
  password: process.env.WEB_PASSWORD || '',
  runnerToken: process.env.REVIEW_LOOP_TOKEN || '',
  sessionSecret: process.env.WEB_SESSION_SECRET || '',
  secureCookie: process.env.WEB_COOKIE_SECURE === '1',
  isLocalRequest,
});
const authEnabled = auth.authEnabled();

const handleWorkbench = createWorkbenchApi({
  redmineUrl: REDMINE_URL, gitlabUrl: GITLAB_URL, gitlabAvailable: Boolean(GITLAB_URL && GITLAB_TOKEN),
  redmineGet, gitlabGet, gitlabGetPages, gitlabSome, simplifyIssue, simplifyMr, getClosedStatusFlags, withCache,
  sendJson: (res, status, data) => sendJson(res, status, data),
  isLocalRequest,
});
const reviewLoop = createReviewLoopApi({
  gitlabAvailable: Boolean(GITLAB_URL && GITLAB_TOKEN),
  gitlabGet,
  gitlabGetPages,
  gitlabGetText,
  gitlabPut,
  redmineGetIssueSummary,
  auth,
  sendJson: (res, status, data) => sendJson(res, status, data),
});

const server = http.createServer(async (req, res) => {
  let url;
  try {
    const rawUrl = String(req.url || '/');
    // 以 // 开头的路径会被当作协议相对 URL 导致解析失败，按普通路径处理
    url = new URL(rawUrl.startsWith('//') ? '/' + rawUrl.replace(/^\/+/, '') : rawUrl, `http://localhost:${PORT}`);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
    return;
  }
  const query = Object.fromEntries(url.searchParams);

  try {
    if (url.pathname === '/api/auth/status'
      || url.pathname === '/api/auth/login'
      || url.pathname === '/api/auth/logout') {
      if (await auth.handleAuthRoute(req, res, url)) return;
    }
    if (url.pathname.startsWith('/api/review-loop/')) {
      // review-loop 自行区分浏览器会话与 Runner Token（/runner/* 不走会话校验）
      await reviewLoop.handleRequest(req, res, url);
      return;
    }
    if (url.pathname.startsWith('/api/')) {
      if (!auth.isAuthenticated(req)) {
        return sendJson(res, 401, { error: '未登录或会话已过期', authRequired: true });
      }
      if (req.method !== 'GET' && !auth.checkOrigin(req)) {
        return sendJson(res, 403, { error: '请求来源无效' });
      }
    }
    if (url.pathname.startsWith('/api/workbench/')) {
      await handleWorkbench(req, res, url);
      return;
    }
    switch (url.pathname) {
      case '/':
      case '/index.html':
        serveStatic(res, path.join(__dirname, 'index.html'), 'text/html; charset=utf-8');
        break;
      case '/tokens.css':
        serveStatic(res, path.join(__dirname, 'tokens.css'), 'text/css; charset=utf-8');
        break;
      case '/primitives.css':
        serveStatic(res, path.join(__dirname, 'primitives.css'), 'text/css; charset=utf-8');
        break;
      case '/board.css':
        serveStatic(res, path.join(__dirname, 'board.css'), 'text/css; charset=utf-8');
        break;
      case '/loop.css':
        serveStatic(res, path.join(__dirname, 'loop.css'), 'text/css; charset=utf-8');
        break;
      case '/board.js':
        serveStatic(res, path.join(__dirname, 'board.js'), 'application/javascript; charset=utf-8');
        break;
      case '/workbench.js':
        serveStatic(res, path.join(__dirname, 'workbench.js'), 'application/javascript; charset=utf-8');
        break;
      case '/workbench.css':
        serveStatic(res, path.join(__dirname, 'workbench.css'), 'text/css; charset=utf-8');
        break;
      case '/vendor/alpine-collapse.min.js':
        serveStatic(res, path.join(__dirname, 'vendor', 'alpine-collapse.min.js'), 'application/javascript; charset=utf-8');
        break;
      case '/vendor/alpine.min.js':
        serveStatic(res, path.join(__dirname, 'vendor', 'alpine.min.js'), 'application/javascript; charset=utf-8');
        break;
      case '/api/overview':
        await handleOverview(res, query);
        break;
      case '/api/recent':
        await handleRecent(res, query);
        break;
      case '/api/mrs':
        await handleMrs(res, query);
        break;
      case '/api/mr-pipeline':
        await handleMrPipeline(res, query);
        break;
      case '/api/mr-jobs':
        await handleMrJobs(res, query);
        break;
      case '/api/meta':
        await handleMeta(res);
        break;
      case '/api/user':
        await handleUser(res);
        break;
      default:
        sendJson(res, 404, { error: 'Not Found', path: url.pathname });
    }
  } catch (err) {
    console.error(`[${url.pathname}] 错误:`, err.message);
    sendJson(res, 502, { error: err.message });
  }
});

server.listen(PORT, HOST, () => {
  reviewLoop.startPolling();
  console.log(`\n  Redmine 个人看板已启动`);
  console.log(`  ────────────────────────────`);
  console.log(`  本地:   http://localhost:${PORT}`);
  console.log(`  内网:   http://${HOST}:${PORT}`);
  console.log(`  Redmine: ${REDMINE_URL}`);
  console.log(`  GitLab:  ${GITLAB_URL || '未配置'} (token ${GITLAB_TOKEN ? '已配置' : '未配置，MR 状态不可用'})`);
  console.log(`  Auth:    ${authEnabled ? '已启用管理员登录（WEB_PASSWORD）' : '未配置 WEB_PASSWORD，API 访问受本机来源限制'}`);
  console.log(`  Loop:    默认执行器 ${process.env.REVIEW_LOOP_DEFAULT_RUNNER || 'agy'} · 最大 ${process.env.REVIEW_LOOP_MAX_ROUNDS || 10} 轮 (Runner Token ${process.env.REVIEW_LOOP_TOKEN ? '已配置' : '未配置，仅本机可写'})`);
  console.log(`  ────────────────────────────\n`);
});

process.on('SIGINT', () => { reviewLoop.releaseStateLock?.(); process.exit(0); });
process.on('SIGTERM', () => { reviewLoop.releaseStateLock?.(); process.exit(0); });
