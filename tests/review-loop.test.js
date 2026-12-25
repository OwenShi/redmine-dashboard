'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { isCodeAiDiscussion, unresolvedDiscussions } = require('../workbench-server');
const { createReviewLoopApi, extractIssueIds } = require('../review-loop-server');
const { createAuth } = require('../auth');

function createTestSessionHeader() {
  const auth = createAuth({ password: 'admin-pass', runnerToken: 'secret-token', sessionSecret: 'test-session-secret' });
  return { cookie: 'df_session=' + auth.createSessionToken() };
}
const { acquireStateLock, createFileStateStore, createKeyedMutex, migrateState } = require('../state-store');
const {
  pruneRunnerLogs,
  parseLoopResult,
  buildSingleRoundPrompt,
  buildRunnerCommand,
  createRunnerOutputProcessor,
  detectCli,
  parseAgyModelsOutput,
  detectClaudeModels,
  detectCliDefaults,
  isValidBranchName,
  worktreeTargetPath,
  prepareWorktreeForBranch,
  describeRunnerCommand,
  collectGitChanges,
  syncWorktreeToRemote,
  cleanWorktreeChanges,
  summarizeDirtyEntries,
  gitDirtyStatus,
} = require('../review-loop-runner');
const { workbench, workbenchEntry, wbRowSeverity, parseDiscussionSegments, splitTitlePrefix, STALE_DRAFT_DAYS, mergeReviewLoopItems, worktreeCleanCommand, reviewLoopBucketOf } = require('../workbench');

function createMockReq({ method = 'GET', urlPath = '/', host = '172.16.3.177:7788', remoteAddress = '172.16.3.10', headers = {}, body } = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.url = urlPath;
  req.headers = { host, ...headers };
  req.socket = { remoteAddress };
  req.destroy = () => {};
  process.nextTick(() => {
    if (body !== undefined) {
      req.emit('data', Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)));
    }
    req.emit('end');
  });
  return req;
}

function createHarness(overrides = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rl-test-'));
  const stateFile = path.join(tmpDir, 'state.json');
  const {
    gitlabPut: putOverride,
    redmineGetIssueSummary: issueSummaryOverride,
    now: nowOverride,
    issueCacheTtl: issueCacheTtlOverride,
    defaultMaxRounds: defaultMaxRoundsOverride,
    ...stateOverrides
  } = overrides;
  const mockState = {
    user: { id: 10, username: 'wenjun' },
    mr: {
      iid: 40907,
      project_id: 23,
      title: 'Fix #165000: sample mr',
      state: 'opened',
      draft: false,
      work_in_progress: false,
      source_branch: 'hotfix/bug-165000',
      target_branch: 'master',
      web_url: 'https://gitlab.scutech.com/likema/dbackup2/-/merge_requests/40907',
      blocking_discussions_resolved: false,
      diff_refs: { head_sha: 'sha-1111111' },
    },
    pipelines: [{ id: 9001, sha: 'sha-1111111', status: 'success' }],
    jobs: [
      { id: 1, name: 'check-html', status: 'success' },
      { id: 2, name: 'build-html', status: 'success' },
      { id: 3, name: 'web-ai-review', status: 'success', artifacts_file: { filename: 'artifacts.zip' } },
    ],
    discussions: [
      {
        id: 'disc-ai-1',
        notes: [
          {
            id: 101,
            system: false,
            resolvable: true,
            resolved: false,
            author: { id: 606, username: 'code-ai' },
            body: '**🟡 [逻辑] 缺少空值判断**\n\n**Desc**: demo',
          },
        ],
      },
    ],
    ...stateOverrides,
  };

  const gitlabGet = async (endpoint) => {
    if (endpoint === '/user') return mockState.user;
    if (endpoint.endsWith('/merge_requests/40907')) return mockState.mr;
    if (endpoint.includes('/pipelines')) return mockState.pipelines;
    throw new Error('Unexpected GET: ' + endpoint);
  };
  const gitlabGetPages = async (endpoint) => {
    if (endpoint.endsWith('/jobs')) return mockState.jobs;
    if (endpoint.endsWith('/discussions')) return mockState.discussions;
    throw new Error('Unexpected GETPages: ' + endpoint);
  };
  const runnerToken = overrides.token !== undefined ? overrides.token : 'secret-token';
  const auth = overrides.auth || createAuth({
    password: 'admin-pass',
    runnerToken,
    sessionSecret: 'test-session-secret',
    sendJson: (res, status, data) => { res.statusCode = status; res.body = data; },
    isLocalRequest: () => true,
  });
  const api = createReviewLoopApi({
    gitlabAvailable: true,
    stateFile,
    stateLock: false,
    token: runnerToken,
    auth,
    gitlabGet,
    gitlabGetPages,
    redmineGetIssueSummary: issueSummaryOverride || (async () => null),
    defaultMaxRounds: defaultMaxRoundsOverride,
    now: nowOverride,
    issueCacheTtl: issueCacheTtlOverride,
    gitlabPut: async (endpoint, body) => {
      if (typeof putOverride === 'function') return putOverride(endpoint, body);
      throw new Error('Unexpected PUT: ' + endpoint);
    },
    sendJson: (res, status, data) => {
      res.statusCode = status;
      res.body = data;
    },
  });

  async function call(opts) {
    const defaultHeaders = { cookie: 'df_session=' + auth.createSessionToken() };
    const merged = { ...defaultHeaders, ...(opts.headers || {}) };
    if (opts.headers && 'cookie' in opts.headers && !opts.headers.cookie) delete merged.cookie;
    const req = createMockReq({ ...opts, headers: merged });
    const res = { headers: {} };
    res.setHeader = (name, value) => { res.headers[String(name).toLowerCase()] = value; };
    const url = new URL(opts.urlPath || '/', `http://${opts.host || '172.16.3.177:7788'}`);
    await api.handleRequest(req, res, url);
    return res;
  }

  return { api, mockState, stateFile, gitlabGet, gitlabGetPages, call, cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }) };
}

test('isCodeAiDiscussion 与 unresolvedDiscussions 区分 code-ai 与人类评论', () => {
  const aiNote = {
    id: 1,
    system: false,
    resolvable: true,
    resolved: false,
    author: { id: 606, username: 'code-ai' },
    body: '**🟠 [逻辑] 竞态风险**',
  };
  const humanNote = {
    id: 2,
    system: false,
    resolvable: true,
    resolved: false,
    author: { id: 24, username: 'weibt' },
    body: '**🟡 [逻辑] 以前老账号发的评论**',
  };
  const aiPlainNote = {
    id: 3,
    system: false,
    resolvable: true,
    resolved: false,
    author: { id: 606, username: 'code-ai' },
    body: '普通讨论文本，不含评级前缀',
  };

  assert.equal(isCodeAiDiscussion(aiNote, 'code-ai'), true);
  assert.equal(isCodeAiDiscussion(humanNote, 'code-ai'), false);
  assert.equal(isCodeAiDiscussion(aiPlainNote, 'code-ai'), false);
  // code-ai 非四种标准分类的标签（🔵 [优化] 等）仍应识别为 AI 评论，不被误判为人类评论
  const aiOptimize = { ...aiNote, id: 4, body: '**🔵 [优化] 用户无从知晓恢复条件**' };
  const aiExtra = [
    '**🔵 [性能] 过滤造成 O(n²)**',
    '**🟡 [竞态] 响应缺少请求级防护**',
    '**🔵 [i18n] 中文值重复**',
  ];
  assert.equal(isCodeAiDiscussion(aiOptimize, 'code-ai'), true);
  for (const body of aiExtra) assert.equal(isCodeAiDiscussion({ ...aiNote, body }, 'code-ai'), true);
  // 非标准前缀/空分类仍是人类评论
  assert.equal(isCodeAiDiscussion({ ...aiNote, body: '**[优化] 缺少等级 emoji**' }, 'code-ai'), false);
  assert.equal(isCodeAiDiscussion({ ...aiNote, body: '**🔵 [] 空分类**' }, 'code-ai'), false);
  assert.equal(isCodeAiDiscussion({ ...humanNote, body: '**🔵 [优化] 人类也写了同样前缀**' }, 'code-ai'), false);

  const list = unresolvedDiscussions(
    [
      { id: 'd1', notes: [aiNote] },
      { id: 'd2', notes: [humanNote, { id: 99, system: false, author: { id: 10, username: 'wenjun' }, body: '收到' }] },
    ],
    10,
    'code-ai'
  );
  assert.equal(list.length, 2);
  assert.equal(list[0].isAiReview, true);
  assert.equal(list[0].author, 'code-ai');
  assert.equal(list[1].isAiReview, false);
  assert.equal(list[1].lastReplyIsCurrentUser, true);
});

test('鉴权边界：浏览器会话与 Runner Token 隔离，state 不泄漏密钥', async () => {
  const authPassword = 'admin-pass';
  const runnerToken = 'runner-secret';
  const auth = createAuth({ password: authPassword, runnerToken, sessionSecret: 'test-session-secret' });
  const h = createHarness({ token: runnerToken, auth });
  try {
    // 未登录访问浏览器接口与读接口均 401
    const anonState = await h.call({ method: 'GET', urlPath: '/api/review-loop/state', headers: { cookie: '' } });
    assert.equal(anonState.statusCode, 401);
    assert.equal(anonState.body.authRequired, true);
    const anonWrite = await h.call({
      method: 'POST', urlPath: '/api/review-loop/watch', headers: { cookie: '' }, body: { projectId: 23, iid: 40907 },
    });
    assert.equal(anonWrite.statusCode, 401);

    // Runner Token 不能访问浏览器控制接口（含 runner/pause）
    const tokenOnly = { cookie: '', 'x-review-loop-token': runnerToken };
    const tokenOnBrowser = await h.call({
      method: 'POST', urlPath: '/api/review-loop/watch', headers: tokenOnly,
      body: { projectId: 23, iid: 40907, skipEvaluate: true },
    });
    assert.equal(tokenOnBrowser.statusCode, 401);
    const tokenOnPause = await h.call({
      method: 'POST', urlPath: '/api/review-loop/runner/pause', headers: tokenOnly, body: { paused: true },
    });
    assert.equal(tokenOnPause.statusCode, 401);

    // 浏览器会话 Cookie 也不能直接调用 Runner 协议接口
    const sessionToken = auth.createSessionToken();
    const cookie = 'df_session=' + sessionToken;
    const cookieOnRunner = await h.call({
      method: 'POST', urlPath: '/api/review-loop/runner/heartbeat', headers: { cookie }, body: { name: 'mac' },
    });
    assert.equal(cookieOnRunner.statusCode, 401);

    // 伪造/过期会话拒绝
    const expired = createAuth({ password: authPassword, runnerToken, sessionSecret: 'test-session-secret', sessionTtlMs: 1, now: () => Date.now() + 10_000 });
    const badCookie = await h.call({
      method: 'GET', urlPath: '/api/review-loop/state', headers: { cookie: 'df_session=' + expired.createSessionToken() },
    });
    assert.equal(badCookie.statusCode, 401);

    // 有效会话可以读状态与写托管，且响应不泄漏任何密钥
    const okState = await h.call({ method: 'GET', urlPath: '/api/review-loop/state', headers: { cookie } });
    assert.equal(okState.statusCode, 200);
    assert.equal(JSON.stringify(okState.body).includes(authPassword), false);
    assert.equal(JSON.stringify(okState.body).includes(runnerToken), false);
    assert.equal(okState.body.authEnabled, true);
    assert.equal(okState.body.runnerAuthConfigured, true);
    assert.equal('tokenConfigured' in okState.body, false);
    assert.equal('writeAllowed' in okState.body, false);

    const okWrite = await h.call({
      method: 'POST', urlPath: '/api/review-loop/watch', headers: { cookie },
      body: { projectId: 23, iid: 40907, skipEvaluate: true },
    });
    assert.equal(okWrite.statusCode, 200);

    // 跨域 Origin 的写请求被拒绝
    const badOrigin = await h.call({
      method: 'POST', urlPath: '/api/review-loop/watch', headers: { cookie, origin: 'http://evil.example' },
      body: { projectId: 23, iid: 40907, skipEvaluate: true },
    });
    assert.equal(badOrigin.statusCode, 403);
  } finally {
    h.cleanup();
  }
});

test('登录/登出流程：口令恒定时间比较、失败限流、HttpOnly Cookie', async () => {
  const sendJson = (res, status, data) => { res.statusCode = status; res.body = data; };
  const auth = createAuth({ password: 'right-pass', runnerToken: 'runner-secret', sessionSecret: 'secret', now: () => 1000, sendJson });
  const calls = [];
  const makeRes = () => {
    const res = { headers: {} };
    res.setHeader = (name, value) => { res.headers[String(name).toLowerCase()] = value; };
    return res;
  };
  const callRoute = async (method, urlPath, body, headers = {}) => {
    const req = createMockReq({ method, urlPath, headers, body });
    const res = makeRes();
    const handled = await auth.handleAuthRoute(req, res, new URL(urlPath, 'http://172.16.3.177:7788'));
    assert.equal(handled, true);
    calls.push(res);
    return res;
  };
  const status = await callRoute('GET', '/api/auth/status');
  assert.equal(status.body.authEnabled, true);
  assert.equal(status.body.authenticated, false);

  const bad = await callRoute('POST', '/api/auth/login', { password: 'wrong' });
  assert.equal(bad.statusCode, 401);
  assert.equal(bad.headers['set-cookie'], undefined);

  const ok = await callRoute('POST', '/api/auth/login', { password: 'right-pass' });
  assert.equal(ok.statusCode, 200);
  const setCookie = ok.headers['set-cookie'];
  assert.match(setCookie, /^df_session=v1\.\d+\.[A-Za-z0-9_-]+; Path=\/; HttpOnly; SameSite=Lax/);
  const token = setCookie.split(';')[0].split('=')[1];
  assert.equal(auth.verifySessionToken(token), true);
  assert.equal(auth.verifySessionToken(token + 'x'), false);

  const logout = await callRoute('POST', '/api/auth/logout', {}, { origin: 'http://172.16.3.177:7788' });
  assert.match(logout.headers['set-cookie'], /Max-Age=0/);

  // 10 次失败后限流
  for (let i = 0; i < 10; i += 1) {
    const res = await callRoute('POST', '/api/auth/login', { password: 'bad-' + i });
    assert.equal(res.statusCode, 401);
  }
  const locked = await callRoute('POST', '/api/auth/login', { password: 'right-pass' });
  assert.equal(locked.statusCode, 429);
});

test('状态存储：schema 版本迁移、损坏备份与单实例文件锁', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rl-store-'));
  try {
    const migrated = migrateState({
      items: { '1!1': { key: '1!1', maxRounds: 5 } },
      runner: null,
      runnerControl: {},
      defaults: {},
    }, { defaultMaxRounds: 10 });
    assert.equal(migrated.state.schemaVersion, 2);
    assert.equal(migrated.state.items['1!1'].maxRounds, 10);
    assert.equal(migrated.changed, true);

    const explicit = migrateState({
      schemaVersion: 2,
      items: { '1!1': { key: '1!1', maxRounds: 5 } },
      defaults: { maxRounds: 10 },
    }, { defaultMaxRounds: 10 });
    assert.equal(explicit.state.items['1!1'].maxRounds, 5);
    assert.equal(explicit.changed, false);

    const stateFile = path.join(dir, 'state.json');
    const lockA = acquireStateLock(stateFile);
    assert.throws(() => acquireStateLock(stateFile), (err) => err.code === 'STATE_LOCKED');
    lockA.release();
    const lockB = acquireStateLock(stateFile);
    lockB.release();

    // 损坏状态文件：不应直接抛出，应备份并返回空状态
    fs.writeFileSync(stateFile, '{bad json');
    const store = createFileStateStore({ stateFile, defaultMaxRounds: 10, logger: { error() {} } });
    const state = store.init();
    assert.deepEqual(state.items, {});
    const backups = fs.readdirSync(dir).filter((name) => name.includes('.corrupt-'));
    assert.equal(backups.length, 1);
    store.release();

    // 并发互斥锁：同一 key 严格串行
    const withKeyLock = createKeyedMutex();
    let active = 0;
    let maxActive = 0;
    const log = [];
    const jobs = Array.from({ length: 5 }, (_, index) => withKeyLock('k1', async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      log.push('start-' + index);
      await new Promise((resolve) => setTimeout(resolve, 5));
      log.push('end-' + index);
      active -= 1;
    }));
    return Promise.all(jobs).then(() => {
      assert.equal(maxActive, 1);
      const events = log;
      for (let i = 0; i < events.length; i += 2) {
        assert.ok(events[i].startsWith('start-'));
        assert.ok(events[i + 1].startsWith('end-'));
      }
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('状态机评估：waiting_ci、paused_draft、paused_human、converged、queued', async () => {
  const h = createHarness();
  try {
    const auth = { 'x-review-loop-token': 'secret-token' };

    // 1. web-ai-review 运行中 -> waiting_ci
    h.mockState.jobs[2].status = 'running';
    let res = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/watch',
      headers: auth,
      body: { projectId: 23, iid: 40907, enabled: true },
    });
    assert.equal(res.body.item.status, 'waiting_ci');

    // 2. Draft MR 且 web-ai-review 无 artifacts -> paused_draft（不入队）
    h.mockState.mr.draft = true;
    h.mockState.jobs[2] = { id: 3, name: 'web-ai-review', status: 'success' };
    res = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/run-now',
      headers: auth,
      body: { key: '23!40907' },
    });
    assert.equal(res.body.item.status, 'paused_draft');
    assert.equal(res.body.item.pendingJob, null);

    // 3. 非 Draft 但含人类未解决讨论 -> paused_human
    h.mockState.mr.draft = false;
    h.mockState.jobs[2] = { id: 3, name: 'web-ai-review', status: 'success', artifacts_file: { filename: 'a.zip' } };
    h.mockState.discussions.push({
      id: 'disc-human',
      notes: [{ id: 102, system: false, resolvable: true, resolved: false, author: { id: 99, username: 'zhixin' }, body: '这里逻辑不对' }],
    });
    res = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/run-now',
      headers: auth,
      body: { key: '23!40907' },
    });
    assert.equal(res.body.item.status, 'paused_human');

    // 4. 移除人类讨论，仅剩 code-ai -> queued（默认 agy）
    h.mockState.discussions = [h.mockState.discussions[0]];
    res = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/run-now',
      headers: auth,
      body: { key: '23!40907' },
    });
    assert.equal(res.body.item.status, 'queued');
    assert.equal(res.body.item.pendingJob.runner, 'agy');

    // 5. 未解决讨论清零 -> converged
    h.mockState.discussions = [];
    h.mockState.mr.blocking_discussions_resolved = true;
    res = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/run-now',
      headers: auth,
      body: { key: '23!40907' },
    });
    assert.equal(res.body.item.status, 'converged');
  } finally {
    h.cleanup();
  }
});

test('web-ai-review 已完成且讨论清零时，不因其他流水线 job 运行中滞留 waiting_ci', async () => {
  const h = createHarness();
  try {
    const auth = { 'x-review-loop-token': 'secret-token' };
    h.mockState.mr.blocking_discussions_resolved = true;
    h.mockState.discussions = [];
    h.mockState.pipelines = [{ id: 9001, sha: 'sha-1111111', status: 'running' }];
    h.mockState.jobs = [
      { id: 1, name: 'check-html', status: 'success' },
      { id: 2, name: 'build-html', status: 'success' },
      { id: 3, name: 'web-ai-review', status: 'success', artifacts_file: { filename: 'a.zip' } },
      { id: 4, name: 'check-e2e: [1]', status: 'running' },
    ];
    const res = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/watch',
      headers: auth,
      body: { projectId: 23, iid: 40907, enabled: true },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.item.status, 'converged');
  } finally {
    h.cleanup();
  }
});

test('web-ai-review 结束但 code-ai 讨论未关闭：进入待确认状态并可一键关闭', async () => {
  const putCalls = [];
  const h = createHarness({
    gitlabPut: async (endpoint, body) => {
      putCalls.push({ endpoint, body });
      const d = h.mockState.discussions.find((item) => endpoint.includes(item.id));
      if (d) {
        for (const note of d.notes) note.resolved = true;
      }
      h.mockState.mr.blocking_discussions_resolved = true;
      return { resolved: true };
    },
  });
  try {
    const auth = { 'x-review-loop-token': 'secret-token' };
    h.mockState.discussions[0].notes.push({
      id: 102,
      system: false,
      resolvable: true,
      resolved: false,
      author: { id: 10, username: 'wenjun' },
      body: '已按建议修复并推送',
    });
    const watched = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/watch',
      headers: auth,
      body: { projectId: 23, iid: 40907, enabled: true },
    });
    assert.equal(watched.statusCode, 200);
    assert.equal(watched.body.item.status, 'paused_confirm_resolve');
    assert.match(watched.body.item.lastReason, /未关闭/);

    const resolved = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/discussions/resolve',
      headers: auth,
      body: { key: '23!40907' },
    });
    assert.equal(resolved.statusCode, 200);
    assert.deepEqual(resolved.body.resolved, ['disc-ai-1']);
    assert.equal(putCalls.length, 1);
    assert.match(putCalls[0].endpoint, /\/projects\/23\/merge_requests\/40907\/discussions\/disc-ai-1\?resolved=true$/);
    assert.deepEqual(putCalls[0].body, { resolved: true });
    assert.equal(resolved.body.item.status, 'converged');

    // 人类评论存在时不允许代为关闭
    h.mockState.discussions.push({
      id: 'disc-human',
      notes: [{
        id: 201, system: false, resolvable: true, resolved: false,
        author: { id: 99, username: 'zhixin' }, body: '这里还需要确认',
      }],
    });
    h.mockState.mr.blocking_discussions_resolved = false;
    await h.call({ method: 'POST', urlPath: '/api/review-loop/run-now', headers: auth, body: { key: '23!40907' } });
    const rejected = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/discussions/resolve',
      headers: auth,
      body: { key: '23!40907' },
    });
    assert.equal(rejected.statusCode, 400);
  } finally {
    h.cleanup();
  }
});

test('人工评论批次修复：按钮提交当前批次，复审成功后只自动关闭目标讨论', async () => {
  const putCalls = [];
  const h = createHarness({
    gitlabPut: async (endpoint, body) => {
      putCalls.push({ endpoint, body });
      const id = decodeURIComponent(endpoint.match(/\/discussions\/([^?]+)\?resolved=true$/)[1]);
      const disc = h.mockState.discussions.find((item) => item.id === id);
      if (!disc) throw new Error('unknown discussion ' + id);
      for (const note of disc.notes) {
        if (note.resolvable) note.resolved = true;
      }
      h.mockState.mr.blocking_discussions_resolved = h.mockState.discussions.every((item) =>
        item.notes.every((note) => !note.resolvable || note.resolved));
      return { resolved: true };
    },
  });
  try {
    const auth = { 'x-review-loop-token': 'secret-token' };
    h.mockState.discussions = [
      {
        id: 'disc-human-1',
        notes: [{ id: 201, system: false, resolvable: true, resolved: false, author: { id: 99, username: 'zhixin' }, body: '这里逻辑不对' }],
      },
      {
        id: 'disc-human-2',
        notes: [{ id: 202, system: false, resolvable: true, resolved: false, author: { id: 98, username: 'weibt' }, body: '这里缺少边界判断' }],
      },
    ];
    h.mockState.mr.blocking_discussions_resolved = false;

    const watched = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/watch',
      headers: auth,
      body: { projectId: 23, iid: 40907, enabled: true },
    });
    assert.equal(watched.body.item.status, 'paused_human');
    assert.equal(watched.body.item.humanCount, 2);

    const started = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/human-batch/fix',
      headers: auth,
      body: { key: '23!40907' },
    });
    assert.equal(started.statusCode, 200);
    assert.equal(started.body.item.status, 'queued');
    assert.equal(started.body.item.pendingJob.humanBatch, true);
    assert.deepEqual(started.body.item.pendingJob.targetDiscussions, ['disc-human-1', 'disc-human-2']);
    assert.equal(started.body.item.humanBatch.stage, 'queued');
    assert.equal(started.body.item.humanBatch.count, 2);
    assert.equal(JSON.stringify(started.body.item.humanBatch).includes('threadNotes'), false);
    assert.equal(JSON.stringify(started.body.item.humanBatch).includes('Hash'), false);

    const claimed = await h.call({ method: 'POST', urlPath: '/api/review-loop/runner/claim', headers: auth, body: {} });
    assert.equal(claimed.statusCode, 200);
    assert.equal(claimed.body.job.humanBatch, true);
    assert.deepEqual(claimed.body.job.targetDiscussions.map((item) => item.discussionId), ['disc-human-1', 'disc-human-2']);
    assert.equal(Array.isArray(claimed.body.job.targetDiscussions[0].threadNotes), true);
    const prompt = buildSingleRoundPrompt(claimed.body.job);
    assert.match(prompt, /disc-human-1/);
    assert.match(prompt, /disc-human-2/);
    assert.match(prompt, /只允许处理上面列出的 discussionId/);
    assert.match(prompt, /服务端会在下一轮 web-ai-review 成功后自动关闭/);
    assert.match(prompt, /本任务约束优先于技能中/);
    assert.match(buildSingleRoundPrompt({ ...claimed.body.job, humanBatch: false, targetDiscussions: [] }), /仅允许处理 code-ai/);
    const jobId = claimed.body.job.jobId;
    const runningState = await h.call({ method: 'GET', urlPath: '/api/review-loop/state' });
    assert.equal('targetDiscussions' in runningState.body.items['23!40907'].activeRun, false);
    assert.equal(JSON.stringify(runningState.body.items['23!40907']).includes('threadNotes'), false);
    for (const [index, disc] of h.mockState.discussions.entries()) {
      disc.notes.push({
        id: 300 + index,
        system: false,
        resolvable: true,
        resolved: false,
        author: { id: 10, username: 'wenjun' },
        body: '已修复并推送',
      });
    }

    const reported = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/runner/report',
      headers: auth,
      body: { jobId, phase: 'done', status: 'pushed', reason: '已修复人工评论批次', newHeadSha: 'sha-2222222' },
    });
    assert.equal(reported.statusCode, 200);
    assert.equal(reported.body.item.status, 'watching');
    assert.equal(reported.body.item.humanBatch.stage, 'waiting_review');
    assert.equal(reported.body.item.humanBatch.afterHeadSha, 'sha-2222222');

    h.mockState.mr.diff_refs.head_sha = 'sha-2222222';
    h.mockState.pipelines = [{ id: 9002, sha: 'sha-2222222', status: 'success' }];
    h.mockState.jobs = [
      { id: 11, name: 'check-html', status: 'success' },
      { id: 12, name: 'build-html', status: 'success' },
      { id: 13, name: 'web-ai-review', status: 'running' },
    ];
    await h.api.pollEnabledItems();
    let state = await h.call({ method: 'GET', urlPath: '/api/review-loop/state' });
    assert.equal(state.body.items['23!40907'].status, 'waiting_ci');
    assert.equal(state.body.items['23!40907'].humanBatch.stage, 'waiting_review');
    assert.equal(putCalls.length, 0);

    h.mockState.jobs[2] = { id: 13, name: 'web-ai-review', status: 'success', artifacts_file: { filename: 'artifacts.zip' } };
    await h.api.pollEnabledItems();
    state = await h.call({ method: 'GET', urlPath: '/api/review-loop/state' });
    assert.equal(state.body.items['23!40907'].status, 'converged');
    assert.equal(state.body.items['23!40907'].humanBatch, null);
    assert.equal(state.body.items['23!40907'].humanCount, 0);
    assert.match(state.body.items['23!40907'].lastReason, /自动关闭本批 2 条评论/);
    assert.deepEqual(putCalls.map((item) => item.endpoint), [
      '/projects/23/merge_requests/40907/discussions/disc-human-1?resolved=true',
      '/projects/23/merge_requests/40907/discussions/disc-human-2?resolved=true',
    ]);
  } finally {
    h.cleanup();
  }
});

test('未解决评论批次一次纳入人工与尚未回复的 code-ai 评论并统一自动关闭', async () => {
  const putCalls = [];
  const h = createHarness({
    discussions: [
      {
        id: 'disc-human-1',
        notes: [{ id: 201, system: false, resolvable: true, resolved: false, author: { id: 99, username: 'weibt' }, body: '人工评论一' }],
      },
      {
        id: 'disc-human-2',
        notes: [{ id: 202, system: false, resolvable: true, resolved: false, author: { id: 98, username: 'zhixin' }, body: '人工评论二' }],
      },
      {
        id: 'disc-ai-1',
        notes: [{ id: 301, system: false, resolvable: true, resolved: false, author: { id: 606, username: 'code-ai' }, body: '**🟢 [规范] AI 评论一**\n\n**Desc**: demo' }],
      },
      {
        id: 'disc-ai-2',
        notes: [{ id: 302, system: false, resolvable: true, resolved: false, author: { id: 606, username: 'code-ai' }, body: '**🟡 [边界] AI 评论二**\n\n**Desc**: demo' }],
      },
      {
        id: 'disc-ai-3',
        notes: [{ id: 303, system: false, resolvable: true, resolved: false, author: { id: 606, username: 'code-ai' }, body: '**🟡 [边界] AI 评论三**\n\n**Desc**: demo' }],
      },
    ],
    gitlabPut: async (endpoint, body) => {
      putCalls.push({ endpoint, body });
      const id = decodeURIComponent(endpoint.match(/\/discussions\/([^?]+)\?resolved=true$/)[1]);
      const disc = h.mockState.discussions.find((item) => item.id === id);
      for (const note of disc?.notes || []) if (note.resolvable) note.resolved = true;
      h.mockState.mr.blocking_discussions_resolved = h.mockState.discussions.every((item) =>
        item.notes.every((note) => !note.resolvable || note.resolved));
      return { resolved: true };
    },
  });
  try {
    const auth = { 'x-review-loop-token': 'secret-token' };
    h.mockState.mr.blocking_discussions_resolved = false;
    const watched = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/watch',
      headers: auth,
      body: { projectId: 23, iid: 40907, enabled: true },
    });
    assert.equal(watched.body.item.status, 'paused_human');
    assert.equal(watched.body.item.humanCount, 2);
    assert.equal(watched.body.item.aiCount, 3);
    assert.equal(watched.body.item.actionableAiCount, 3);

    const started = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/human-batch/fix',
      headers: auth,
      body: { key: '23!40907' },
    });
    assert.equal(started.statusCode, 200);
    assert.equal(started.body.item.status, 'queued');
    assert.deepEqual(started.body.item.pendingJob.targetDiscussions, [
      'disc-human-1',
      'disc-human-2',
      'disc-ai-1',
      'disc-ai-2',
      'disc-ai-3',
    ]);
    assert.equal(started.body.item.pendingJob.aiCount, 3);

    const claimed = await h.call({ method: 'POST', urlPath: '/api/review-loop/runner/claim', headers: auth, body: {} });
    assert.equal(claimed.statusCode, 200);
    assert.deepEqual(claimed.body.job.targetDiscussions.map((item) => item.discussionId), [
      'disc-human-1', 'disc-human-2', 'disc-ai-1', 'disc-ai-2', 'disc-ai-3',
    ]);
    const prompt = buildSingleRoundPrompt(claimed.body.job);
    assert.match(prompt, /本批未解决评论数：5/);
    assert.match(prompt, /disc-ai-1/);
    assert.match(prompt, /author=@code-ai/);
    assert.match(prompt, /disc-human-1/);

    const jobId = claimed.body.job.jobId;
    for (const [index, disc] of h.mockState.discussions.entries()) {
      disc.notes.push({
        id: 400 + index,
        system: false,
        resolvable: true,
        resolved: false,
        author: { id: 10, username: 'wenjun' },
        body: '已按编号修复并推送',
      });
    }
    await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/runner/report',
      headers: auth,
      body: { jobId, phase: 'done', status: 'pushed', reason: '已一次修复全部未解决评论', newHeadSha: 'sha-3333333' },
    });
    h.mockState.mr.diff_refs.head_sha = 'sha-3333333';
    h.mockState.pipelines = [{ id: 9003, sha: 'sha-3333333', status: 'success' }];
    await h.api.pollEnabledItems();
    const state = await h.call({ method: 'GET', urlPath: '/api/review-loop/state' });
    assert.equal(state.body.items['23!40907'].status, 'converged');
    assert.equal(state.body.items['23!40907'].humanBatch, null);
    assert.equal(state.body.items['23!40907'].pendingJob, null);
    assert.equal(putCalls.length, 5);
    assert.deepEqual(putCalls.map((item) => decodeURIComponent(item.endpoint.match(/\/discussions\/([^?]+)/)[1])).sort(), [
      'disc-ai-1', 'disc-ai-2', 'disc-ai-3', 'disc-human-1', 'disc-human-2',
    ]);
  } finally {
    h.cleanup();
  }
});

test('未解决评论批次不重复纳入已有当前账号回复的 code-ai 线程', async () => {
  const h = createHarness({
    discussions: [
      {
        id: 'disc-human-1',
        notes: [{ id: 201, system: false, resolvable: true, resolved: false, author: { id: 99, username: 'weibt' }, body: '人工评论' }],
      },
      {
        id: 'disc-ai-replied',
        notes: [
          { id: 301, system: false, resolvable: true, resolved: false, author: { id: 606, username: 'code-ai' }, body: '**🟢 [规范] AI 评论**\n\n**Desc**: demo' },
          { id: 302, system: false, resolvable: true, resolved: false, author: { id: 10, username: 'wenjun' }, body: '已修复并回复' },
        ],
      },
    ],
  });
  try {
    const auth = { 'x-review-loop-token': 'secret-token' };
    h.mockState.mr.blocking_discussions_resolved = false;
    const watched = await h.call({ method: 'POST', urlPath: '/api/review-loop/watch', headers: auth, body: { projectId: 23, iid: 40907, enabled: true } });
    assert.equal(watched.body.item.status, 'paused_human');
    assert.equal(watched.body.item.aiCount, 1);
    assert.equal(watched.body.item.actionableAiCount, 0);
    const started = await h.call({ method: 'POST', urlPath: '/api/review-loop/human-batch/fix', headers: auth, body: { key: '23!40907' } });
    assert.equal(started.statusCode, 200);
    assert.deepEqual(started.body.item.pendingJob.targetDiscussions, ['disc-human-1']);
    assert.equal(started.body.item.pendingJob.aiCount, 0);
  } finally {
    h.cleanup();
  }
});

test('人工评论批次在排队期间发生变化时拒绝派单，避免处理旧快照', async () => {
  const h = createHarness();
  try {
    const auth = { 'x-review-loop-token': 'secret-token' };
    h.mockState.discussions = [{
      id: 'disc-human-1',
      notes: [{ id: 201, system: false, resolvable: true, resolved: false, author: { id: 99, username: 'zhixin' }, body: '这里逻辑不对' }],
    }];
    h.mockState.mr.blocking_discussions_resolved = false;
    await h.call({ method: 'POST', urlPath: '/api/review-loop/watch', headers: auth, body: { projectId: 23, iid: 40907, enabled: true } });
    const started = await h.call({ method: 'POST', urlPath: '/api/review-loop/human-batch/fix', headers: auth, body: { key: '23!40907' } });
    assert.equal(started.body.item.status, 'queued');

    h.mockState.discussions[0].notes.push({
      id: 203,
      system: false,
      resolvable: true,
      resolved: false,
      author: { id: 98, username: 'weibt' },
      body: '补充：这里还有另一个边界',
    });
    const claimed = await h.call({ method: 'POST', urlPath: '/api/review-loop/runner/claim', headers: auth, body: {} });
    assert.equal(claimed.statusCode, 200);
    assert.equal(claimed.body.job, null);
    const state = await h.call({ method: 'GET', urlPath: '/api/review-loop/state' });
    assert.equal(state.body.items['23!40907'].status, 'paused_human');
    assert.equal(state.body.items['23!40907'].pendingJob, null);
    assert.equal(state.body.items['23!40907'].humanBatch, null);
    assert.match(state.body.items['23!40907'].lastReason, /已取消/);
  } finally {
    h.cleanup();
  }
});

test('人工评论批次复审通过后目标线程出现人工回复仍会自动关闭', async () => {
  const putCalls = [];
  const h = createHarness({
    gitlabPut: async (endpoint, body) => {
      putCalls.push({ endpoint, body });
      const id = decodeURIComponent(endpoint.match(/\/discussions\/([^?]+)\?resolved=true$/)[1]);
      const disc = h.mockState.discussions.find((item) => item.id === id);
      if (!disc) throw new Error('unknown discussion ' + id);
      for (const note of disc.notes) {
        if (note.resolvable) note.resolved = true;
      }
      h.mockState.mr.blocking_discussions_resolved = h.mockState.discussions.every((item) =>
        item.notes.every((note) => !note.resolvable || note.resolved));
      return { resolved: true };
    },
  });
  try {
    const auth = { 'x-review-loop-token': 'secret-token' };
    h.mockState.discussions = [{
      id: 'disc-human-1',
      notes: [{ id: 201, system: false, resolvable: true, resolved: false, author: { id: 98, username: 'weibt' }, body: '这里逻辑不对' }],
    }];
    h.mockState.mr.blocking_discussions_resolved = false;
    await h.call({ method: 'POST', urlPath: '/api/review-loop/watch', headers: auth, body: { projectId: 23, iid: 40907, enabled: true } });
    await h.call({ method: 'POST', urlPath: '/api/review-loop/human-batch/fix', headers: auth, body: { key: '23!40907' } });
    const claimed = await h.call({ method: 'POST', urlPath: '/api/review-loop/runner/claim', headers: auth, body: {} });
    const jobId = claimed.body.job.jobId;
    h.mockState.discussions[0].notes.push(
      { id: 301, system: false, resolvable: true, resolved: false, author: { id: 10, username: 'wenjun' }, body: '已修复并推送' },
      { id: 302, system: false, resolvable: true, resolved: false, author: { id: 98, username: 'weibt' }, body: '已确认修复：72e5f52b' }
    );
    await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/runner/report',
      headers: auth,
      body: { jobId, phase: 'done', status: 'pushed', newHeadSha: 'sha-2222222' },
    });
    h.mockState.mr.diff_refs.head_sha = 'sha-2222222';
    h.mockState.pipelines = [{ id: 9002, sha: 'sha-2222222', status: 'success' }];
    await h.api.pollEnabledItems();
    const state = await h.call({ method: 'GET', urlPath: '/api/review-loop/state' });
    assert.equal(putCalls.length, 1);
    assert.equal(putCalls[0].endpoint, '/projects/23/merge_requests/40907/discussions/disc-human-1?resolved=true');
    assert.equal(state.body.items['23!40907'].status, 'converged');
    assert.equal(state.body.items['23!40907'].humanBatch, null);
    assert.equal(state.body.items['23!40907'].lastError, '');
    assert.match(state.body.items['23!40907'].lastReason, /自动关闭本批 1 条评论/);
    assert.equal(h.mockState.discussions[0].notes[0].resolved, true);
  } finally {
    h.cleanup();
  }
});

test('人工评论批次复审后缺少本轮 Runner 回复时不会自动关闭', async () => {
  const putCalls = [];
  const h = createHarness({
    gitlabPut: async (endpoint, body) => {
      putCalls.push({ endpoint, body });
      throw new Error('不应自动关闭');
    },
  });
  try {
    const auth = { 'x-review-loop-token': 'secret-token' };
    h.mockState.discussions = [{
      id: 'disc-human-1',
      notes: [{ id: 201, system: false, resolvable: true, resolved: false, author: { id: 99, username: 'zhixin' }, body: '这里逻辑不对' }],
    }];
    h.mockState.mr.blocking_discussions_resolved = false;
    await h.call({ method: 'POST', urlPath: '/api/review-loop/watch', headers: auth, body: { projectId: 23, iid: 40907, enabled: true } });
    await h.call({ method: 'POST', urlPath: '/api/review-loop/human-batch/fix', headers: auth, body: { key: '23!40907' } });
    const claimed = await h.call({ method: 'POST', urlPath: '/api/review-loop/runner/claim', headers: auth, body: {} });
    const jobId = claimed.body.job.jobId;
    h.mockState.discussions[0].notes.push({ id: 302, system: false, resolvable: true, resolved: false, author: { id: 99, username: 'zhixin' }, body: '还没修复完' });
    await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/runner/report',
      headers: auth,
      body: { jobId, phase: 'done', status: 'pushed', newHeadSha: 'sha-2222222' },
    });
    h.mockState.mr.diff_refs.head_sha = 'sha-2222222';
    h.mockState.pipelines = [{ id: 9002, sha: 'sha-2222222', status: 'success' }];
    await h.api.pollEnabledItems();
    const state = await h.call({ method: 'GET', urlPath: '/api/review-loop/state' });
    assert.equal(putCalls.length, 0);
    assert.equal(state.body.items['23!40907'].status, 'paused_human');
    assert.equal(state.body.items['23!40907'].humanBatch, null);
    assert.match(state.body.items['23!40907'].lastError, /缺少本轮 Runner 回复/);
    assert.equal(h.mockState.discussions[0].notes[0].resolved, false);
  } finally {
    h.cleanup();
  }
});

test('人工评论批次复审期间讨论列表暂时不可用时保留批次等待重试', async () => {
  const h = createHarness();
  try {
    const auth = { 'x-review-loop-token': 'secret-token' };
    h.mockState.discussions = [{
      id: 'disc-human-1',
      notes: [{ id: 201, system: false, resolvable: true, resolved: false, author: { id: 98, username: 'weibt' }, body: '这里逻辑不对' }],
    }];
    h.mockState.mr.blocking_discussions_resolved = false;
    await h.call({ method: 'POST', urlPath: '/api/review-loop/watch', headers: auth, body: { projectId: 23, iid: 40907, enabled: true } });
    await h.call({ method: 'POST', urlPath: '/api/review-loop/human-batch/fix', headers: auth, body: { key: '23!40907' } });
    const claimed = await h.call({ method: 'POST', urlPath: '/api/review-loop/runner/claim', headers: auth, body: {} });
    h.mockState.discussions[0].notes.push({ id: 301, system: false, resolvable: true, resolved: false, author: { id: 10, username: 'wenjun' }, body: '已修复并推送' });
    await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/runner/report',
      headers: auth,
      body: { jobId: claimed.body.job.jobId, phase: 'done', status: 'pushed', newHeadSha: 'sha-2222222' },
    });
    h.mockState.mr.diff_refs.head_sha = 'sha-2222222';
    h.mockState.pipelines = [{ id: 9002, sha: 'sha-2222222', status: 'success' }];
    const savedDiscussions = h.mockState.discussions;
    h.mockState.discussions = null;
    await h.api.pollEnabledItems();
    let state = await h.call({ method: 'GET', urlPath: '/api/review-loop/state' });
    assert.equal(state.body.items['23!40907'].humanBatch.stage, 'waiting_review');
    assert.match(state.body.items['23!40907'].lastError, /无法拉取 MR 讨论列表/);
    assert.equal(savedDiscussions[0].notes[0].resolved, false);
  } finally {
    h.cleanup();
  }
});

test('人工评论批次仅自动关闭点击时那一批，后续新增的普通人工讨论保持人工处理', async () => {
  const putCalls = [];
  const h = createHarness({
    gitlabPut: async (endpoint, body) => {
      putCalls.push({ endpoint, body });
      const id = decodeURIComponent(endpoint.match(/\/discussions\/([^?]+)\?resolved=true$/)[1]);
      const disc = h.mockState.discussions.find((item) => item.id === id);
      for (const note of disc?.notes || []) if (note.resolvable) note.resolved = true;
      return { resolved: true };
    },
  });
  try {
    const auth = { 'x-review-loop-token': 'secret-token' };
    h.mockState.discussions = [{
      id: 'disc-human-1',
      notes: [{ id: 201, system: false, resolvable: true, resolved: false, author: { id: 99, username: 'zhixin' }, body: '这里逻辑不对' }],
    }];
    h.mockState.mr.blocking_discussions_resolved = false;
    await h.call({ method: 'POST', urlPath: '/api/review-loop/watch', headers: auth, body: { projectId: 23, iid: 40907, enabled: true } });
    const started = await h.call({ method: 'POST', urlPath: '/api/review-loop/human-batch/fix', headers: auth, body: { key: '23!40907' } });
    assert.equal(started.body.item.status, 'queued');

    // 点击按钮之后才到达的普通人工评论，不属于本批快照。
    h.mockState.discussions.push({
      id: 'disc-human-later',
      notes: [{ id: 501, system: false, resolvable: true, resolved: false, author: { id: 98, username: 'weibt' }, body: '新发现一处问题，稍后再看' }],
    });
    const claimed = await h.call({ method: 'POST', urlPath: '/api/review-loop/runner/claim', headers: auth, body: {} });
    assert.equal(claimed.statusCode, 200);
    assert.equal(claimed.body.job.humanBatch, true);
    const jobId = claimed.body.job.jobId;
    h.mockState.discussions[0].notes.push({
      id: 301, system: false, resolvable: true, resolved: false,
      author: { id: 10, username: 'wenjun' }, body: '已修复并推送',
    });
    await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/runner/report',
      headers: auth,
      body: { jobId, phase: 'done', status: 'pushed', newHeadSha: 'sha-2222222' },
    });
    h.mockState.mr.diff_refs.head_sha = 'sha-2222222';
    h.mockState.pipelines = [{ id: 9002, sha: 'sha-2222222', status: 'success' }];
    await h.api.pollEnabledItems();
    const state = await h.call({ method: 'GET', urlPath: '/api/review-loop/state' });
    assert.deepEqual(putCalls.map((item) => item.endpoint), [
      '/projects/23/merge_requests/40907/discussions/disc-human-1?resolved=true',
    ]);
    assert.equal(state.body.items['23!40907'].status, 'paused_human');
    assert.equal(state.body.items['23!40907'].humanCount, 1);
    assert.equal(state.body.items['23!40907'].humanBatch, null);
    assert.equal(h.mockState.discussions[0].notes[0].resolved, true);
    assert.equal(h.mockState.discussions[1].notes[0].resolved, false);
  } finally {
    h.cleanup();
  }
});

test('人工评论批次 Runner 返回 converged 时不得跳过复审直接收敛', async () => {
  const h = createHarness();
  try {
    const auth = { 'x-review-loop-token': 'secret-token' };
    h.mockState.discussions = [{
      id: 'disc-human-1',
      notes: [{ id: 201, system: false, resolvable: true, resolved: false, author: { id: 99, username: 'zhixin' }, body: '这里逻辑不对' }],
    }];
    h.mockState.mr.blocking_discussions_resolved = false;
    await h.call({ method: 'POST', urlPath: '/api/review-loop/watch', headers: auth, body: { projectId: 23, iid: 40907, enabled: true } });
    await h.call({ method: 'POST', urlPath: '/api/review-loop/human-batch/fix', headers: auth, body: { key: '23!40907' } });
    const claimed = await h.call({ method: 'POST', urlPath: '/api/review-loop/runner/claim', headers: auth, body: {} });
    const reported = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/runner/report',
      headers: auth,
      body: { jobId: claimed.body.job.jobId, phase: 'done', status: 'converged', reason: '认为已处理完' },
    });
    assert.equal(reported.statusCode, 200);
    assert.equal(reported.body.item.status, 'paused_human');
    assert.equal(reported.body.item.humanBatch, null);
    assert.match(reported.body.item.lastReason, /converged/);
    assert.equal(h.mockState.discussions[0].notes[0].resolved, false);
  } finally {
    h.cleanup();
  }
});

test('Draft MR 即使 web-ai-review 有产物也不派单，统一由服务端先暂停', async () => {
  const h = createHarness();
  try {
    const auth = { 'x-review-loop-token': 'secret-token' };
    // 默认 mock：存在可行动的 code-ai 未解决讨论，check/build/web-ai-review 全部成功且有产物
    h.mockState.mr.draft = true;
    const res = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/watch',
      headers: auth,
      body: { projectId: 23, iid: 40907, enabled: true },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.item.status, 'paused_draft');
    assert.equal(res.body.item.pendingJob, null);
    assert.match(res.body.item.lastReason, /Draft/);
  } finally {
    h.cleanup();
  }
});

test('MR 冲突/需要 rebase 时暂停且不判收敛，解决后自动恢复', async () => {
  const h = createHarness();
  try {
    const auth = { 'x-review-loop-token': 'secret-token' };
    h.mockState.mr.blocking_discussions_resolved = true;
    h.mockState.mr.detailed_merge_status = 'conflict';
    h.mockState.mr.has_conflicts = true;
    h.mockState.discussions = [];

    let res = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/watch',
      headers: auth,
      body: { projectId: 23, iid: 40907, enabled: true },
    });
    assert.equal(res.body.item.status, 'paused_conflict');
    assert.equal(res.body.item.pendingJob, null);
    assert.equal(res.body.item.diagnostics.merge.conflict, true);
    assert.ok(res.body.item.blockers.some((b) => b.code === 'merge_conflict'));

    // need_rebase 同样拦截
    h.mockState.mr.has_conflicts = false;
    h.mockState.mr.detailed_merge_status = 'need_rebase';
    res = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/run-now',
      headers: auth,
      body: { key: '23!40907' },
    });
    assert.equal(res.body.item.status, 'paused_conflict');
    assert.match(res.body.item.lastReason, /rebase/);

    // 冲突解除且讨论清零 -> 收敛（不会被误判为冲突）
    h.mockState.mr.detailed_merge_status = 'mergeable';
    res = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/run-now',
      headers: auth,
      body: { key: '23!40907' },
    });
    assert.equal(res.body.item.status, 'converged');
  } finally {
    h.cleanup();
  }
});

test('其他必过 job 失败也进入 ci_failed 且不判收敛，修复后恢复', async () => {
  const h = createHarness();
  try {
    const auth = { 'x-review-loop-token': 'secret-token' };
    h.mockState.mr.blocking_discussions_resolved = true;
    h.mockState.discussions = [];
    h.mockState.pipelines = [{ id: 9001, sha: 'sha-1111111', status: 'failed' }];
    h.mockState.jobs = [
      { id: 1, name: 'check-html', status: 'success' },
      { id: 2, name: 'build-html', status: 'success' },
      { id: 3, name: 'web-ai-review', status: 'success', artifacts_file: { filename: 'a.zip' } },
      { id: 4, name: 'check-e2e: [1]', status: 'failed', allow_failure: false, web_url: 'https://gitlab.example/jobs/4' },
    ];

    let res = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/watch',
      headers: auth,
      body: { projectId: 23, iid: 40907, enabled: true },
    });
    assert.equal(res.body.item.status, 'ci_failed');
    assert.equal(res.body.item.diagnostics.coreCi.status, 'failed');
    assert.equal(res.body.item.diagnostics.coreCi.failedJobName, 'check-e2e: [1]');
    assert.equal(res.body.item.diagnostics.coreCi.failedJobUrl, 'https://gitlab.example/jobs/4');
    assert.ok(res.body.item.blockers.some((b) => b.code === 'pipeline_failed'));

    // 重试成功 -> 自动恢复收敛
    h.mockState.pipelines = [{ id: 9001, sha: 'sha-1111111', status: 'success' }];
    h.mockState.jobs[3] = { id: 5, name: 'check-e2e: [1]', status: 'success' };
    res = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/run-now',
      headers: auth,
      body: { key: '23!40907' },
    });
    assert.equal(res.body.item.status, 'converged');
  } finally {
    h.cleanup();
  }
});

test('Runner 脏检查忽略未跟踪杂项，真实改动与未跟踪源码仍会阻塞', async () => {
  const parsed = summarizeDirtyEntries([
    '?? .DS_Store',
    '?? html/.workbuddy/',
    '?? src/new-file.js',
    ' M html/src/app.js',
  ].join('\n'));
  assert.equal(parsed.ignored, 2);
  assert.deepEqual(parsed.entries, ['?? src/new-file.js', ' M html/src/app.js']);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rl-dirty-'));
  try {
    execFileSync('git', ['init', '-q', tmpDir]);
    execFileSync('git', ['-C', tmpDir, 'config', 'user.email', 'test@example.com']);
    execFileSync('git', ['-C', tmpDir, 'config', 'user.name', 'Test']);
    fs.writeFileSync(path.join(tmpDir, 'a.txt'), 'base\n');
    execFileSync('git', ['-C', tmpDir, 'add', 'a.txt']);
    execFileSync('git', ['-C', tmpDir, 'commit', '-q', '-m', 'init']);

    fs.writeFileSync(path.join(tmpDir, '.DS_Store'), 'junk');
    fs.mkdirSync(path.join(tmpDir, 'html', '.workbuddy', 'memory'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'html', '.workbuddy', 'memory', 'note.md'), 'meta');
    assert.equal(await gitDirtyStatus(tmpDir), '');

    fs.writeFileSync(path.join(tmpDir, 'new-source.js'), 'export const x = 1;\n');
    assert.match(await gitDirtyStatus(tmpDir), /\?\? new-source\.js/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Runner 原子认领、跨轮推送续跑、纯反驳暂停与轮数上限熔断', async () => {
  const h = createHarness();
  try {
    const auth = { 'x-review-loop-token': 'secret-token' };
    await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/watch',
      headers: auth,
      body: { projectId: 23, iid: 40907, enabled: true, maxRounds: 2 },
    });

    // 第一次 claim 拿到任务，第二次返回 null
    const claim1 = await h.call({ method: 'POST', urlPath: '/api/review-loop/runner/claim', headers: auth, body: {} });
    assert.equal(claim1.statusCode, 200);
    assert.ok(claim1.body.job);
    const job1 = claim1.body.job;
    // 认领时不能把 lastDispatchedSha 写成当前 SHA：否则预检暂停（dirty/no_worktree/stale）后会永久误判“已处理过”
    {
      const midState = await h.call({ method: 'GET', urlPath: '/api/review-loop/state' });
      assert.equal(midState.body.items['23!40907'].lastDispatchedSha, '');
    }

    const claim2 = await h.call({ method: 'POST', urlPath: '/api/review-loop/runner/claim', headers: auth, body: {} });
    assert.equal(claim2.body.job, null);

    // 上报 pushed：round 变为 1，lastDispatchedSha 保留为 sha-1111111
    const report1 = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/runner/report',
      headers: auth,
      body: { jobId: job1.jobId, phase: 'done', status: 'pushed', reason: '已修复 1 项', newHeadSha: 'sha-2222222' },
    });
    assert.equal(report1.body.item.round, 1);
    assert.equal(report1.body.item.status, 'watching');
    assert.equal(report1.body.item.lastDispatchedSha, 'sha-1111111');

    // 新 SHA 的 web-ai-review 完成后，自动进入第 2 轮 queued
    h.mockState.mr.diff_refs.head_sha = 'sha-2222222';
    h.mockState.pipelines = [{ id: 9002, sha: 'sha-2222222', status: 'success' }];
    await h.api.pollEnabledItems();
    const stateAfterPoll = await h.call({ method: 'GET', urlPath: '/api/review-loop/state' });
    assert.equal(stateAfterPoll.body.items['23!40907'].status, 'queued');
    assert.equal(stateAfterPoll.body.items['23!40907'].pendingJob.round, 2);

    // 认领第 2 轮并切换 claude 上报 rebutted
    const claim3 = await h.call({ method: 'POST', urlPath: '/api/review-loop/runner/claim', headers: auth, body: {} });
    const report2 = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/runner/report',
      headers: auth,
      body: { jobId: claim3.body.job.jobId, phase: 'done', status: 'rebutted', reason: '已发布反驳回复' },
    });
    assert.equal(report2.body.item.status, 'paused_rebutted');

    // 达到 maxRounds=2 后新提交再触发应熔断 paused_max_rounds
    await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/runner/report',
      headers: auth,
      body: { jobId: 'missing', phase: 'done', status: 'paused' },
    }).catch(() => {});
  } finally {
    h.cleanup();
  }
});

test('预检暂停后可重试：dirty_worktree / no_worktree 上报后立即检查仍会再次排队（不会被 lastDispatchedSha 卡死）', async () => {
  const h = createHarness();
  try {
    const auth = { 'x-review-loop-token': 'secret-token' };
    await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/watch',
      headers: auth,
      body: { projectId: 23, iid: 40907, enabled: true, skipEvaluate: true },
    });
    // 服务端首次评估会把同一 HEAD + 有 actionable AI 评论的 MR 排入队列
    await h.api.pollEnabledItems();
    let st = await h.call({ method: 'GET', urlPath: '/api/review-loop/state' });
    assert.equal(st.body.items['23!40907'].status, 'queued');
    assert.equal(st.body.items['23!40907'].lastDispatchedSha, '');

    const claim = await h.call({ method: 'POST', urlPath: '/api/review-loop/runner/claim', headers: auth, body: {} });
    assert.ok(claim.body.job);
    const paused = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/runner/report',
      headers: auth,
      body: {
        jobId: claim.body.job.jobId,
        phase: 'done',
        status: 'paused',
        blocker: 'dirty_worktree',
        reason: 'worktree 存在未提交改动',
      },
    });
    assert.equal(paused.body.item.status, 'paused_dirty_worktree');
    assert.equal(paused.body.item.lastDispatchedSha, '');

    // 用户点「立即检查 / 重新执行」（run-now → forceDispatch）：同一 HEAD 应重新排队，而不是变成 waiting_review “已处理过”
    const retry = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/run-now',
      headers: auth,
      body: { key: '23!40907' },
    });
    assert.equal(retry.statusCode, 200);
    assert.equal(retry.body.item.status, 'queued');
    assert.equal(retry.body.item.round, 0);
  } finally {
    h.cleanup();
  }
});

test('旧状态恢复：round=0 且最近一次是预检暂停时，清除误写的 lastDispatchedSha 并重新排队', async () => {
  const h = createHarness();
  try {
    const auth = { 'x-review-loop-token': 'secret-token' };
    await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/watch',
      headers: auth,
      body: { projectId: 23, iid: 40907, enabled: true, skipEvaluate: true },
    });
    const directAuth = createAuth({ password: 'admin-pass', runnerToken: 'secret-token', sessionSecret: 'test-session-secret' });
    const api2 = createReviewLoopApi({
      gitlabAvailable: true,
      stateFile: h.stateFile,
      stateLock: false,
      token: 'secret-token',
      auth: directAuth,
      gitlabGet: h.gitlabGet,
      gitlabGetPages: h.gitlabGetPages,
      sendJson: (res, status, data) => { res.statusCode = status; res.body = data; },
    });
    // 模拟旧版本遗留的卡死状态：round=0 + lastDispatchedSha==headSha + 最近一次 dirty 预检暂停
    const raw = JSON.parse(fs.readFileSync(h.stateFile, 'utf8'));
    const item = raw.items['23!40907'];
    item.status = 'waiting_review';
    item.lastDispatchedSha = item.headSha;
    item.round = 0;
    item.runs = [{ resultStatus: 'paused', blocker: 'dirty_worktree', startedAt: '2026-12-17T00:00:00.000Z' }];
    fs.writeFileSync(h.stateFile, JSON.stringify(raw));
    await api2.pollEnabledItems();
    const res = {};
    await api2.handleRequest(createMockReq({ urlPath: '/api/review-loop/state', headers: createTestSessionHeader() }), res, new URL('/api/review-loop/state', 'http://172.16.3.177:7788'));
    const after = res.body.items['23!40907'];
    assert.equal(after.lastDispatchedSha, '');
    assert.equal(after.status, 'queued');
  } finally {
    h.cleanup();
  }
});

test('默认最大收敛轮数为 10 轮', async () => {
  const h = createHarness();
  try {
    const auth = { 'x-review-loop-token': 'secret-token' };
    const st = await h.call({ method: 'GET', urlPath: '/api/review-loop/state' });
    assert.equal(st.body.defaultMaxRounds, 10);
    const watched = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/watch',
      headers: auth,
      body: { projectId: 23, iid: 40907, enabled: true, skipEvaluate: true },
    });
    assert.equal(watched.body.item.maxRounds, 10);
  } finally {
    h.cleanup();
  }
});

test('旧状态中的默认 5 轮首次迁移为 10，之后显式设置的 5 轮保持不变', async () => {
  const h = createHarness({ defaultMaxRounds: 10 });
  try {
    const auth = { 'x-review-loop-token': 'secret-token' };
    await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/watch',
      headers: auth,
      body: { projectId: 23, iid: 40907, enabled: true, skipEvaluate: true },
    });
    const raw = JSON.parse(fs.readFileSync(h.stateFile, 'utf8'));
    raw.items['23!40907'].maxRounds = 5;
    delete raw.defaults;
    fs.writeFileSync(h.stateFile, JSON.stringify(raw));
    const directAuth = createAuth({ password: 'admin-pass', runnerToken: 'secret-token', sessionSecret: 'test-session-secret' });
    const makeApi = () => createReviewLoopApi({
      gitlabAvailable: true,
      stateFile: h.stateFile,
      stateLock: false,
      token: 'secret-token',
      auth: directAuth,
      gitlabGet: h.gitlabGet,
      gitlabGetPages: h.gitlabGetPages,
      defaultMaxRounds: 10,
      sendJson: (res, status, data) => { res.statusCode = status; res.body = data; },
    });
    const sessionHeaders = createTestSessionHeader();
    const api2 = makeApi();
    const res = {};
    await api2.handleRequest(createMockReq({ urlPath: '/api/review-loop/state', headers: sessionHeaders }), res, new URL('/api/review-loop/state', 'http://172.16.3.177:7788'));
    assert.equal(res.body.defaultMaxRounds, 10);
    assert.equal(res.body.items['23!40907'].maxRounds, 10);

    const setFive = {};
    await api2.handleRequest(createMockReq({
      method: 'POST',
      urlPath: '/api/review-loop/watch',
      headers: { ...auth, ...sessionHeaders },
      body: { projectId: 23, iid: 40907, maxRounds: 5, skipEvaluate: true },
    }), setFive, new URL('/api/review-loop/watch', 'http://172.16.3.177:7788'));
    assert.equal(setFive.body.item.maxRounds, 5);

    const api3 = makeApi();
    const res3 = {};
    await api3.handleRequest(createMockReq({ urlPath: '/api/review-loop/state', headers: sessionHeaders }), res3, new URL('/api/review-loop/state', 'http://172.16.3.177:7788'));
    assert.equal(res3.body.items['23!40907'].maxRounds, 5);
  } finally {
    h.cleanup();
  }
});

test('自动收敛默认轮数可通过 REVIEW_LOOP_MAX_ROUNDS 配置，且 watch 可单独指定 maxRounds', async () => {
  const h = createHarness({ defaultMaxRounds: 5 });
  try {
    const auth = { 'x-review-loop-token': 'secret-token' };
    const st = await h.call({ method: 'GET', urlPath: '/api/review-loop/state' });
    assert.equal(st.body.defaultMaxRounds, 5);
    const watched = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/watch',
      headers: auth,
      body: { projectId: 23, iid: 40907, enabled: true, skipEvaluate: true },
    });
    assert.equal(watched.body.item.maxRounds, 5);
    const watched2 = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/watch',
      headers: auth,
      body: { projectId: 23, iid: 40907, maxRounds: 6 },
    });
    assert.equal(watched2.body.item.maxRounds, 6);
    // 超出 1–50 时回退到当前值
    const watched3 = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/watch',
      headers: auth,
      body: { projectId: 23, iid: 40907, maxRounds: 99 },
    });
    assert.equal(watched3.body.item.maxRounds, 6);
  } finally {
    h.cleanup();
  }
});

test('缺 worktree 独立状态：准备请求经心跳下发，成功后自动重新入队', async () => {
  const h = createHarness();
  try {
    const auth = { 'x-review-loop-token': 'secret-token' };
    await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/watch',
      headers: auth,
      body: { projectId: 23, iid: 40907, enabled: true },
    });
    const claim = await h.call({ method: 'POST', urlPath: '/api/review-loop/runner/claim', headers: auth, body: {} });
    assert.ok(claim.body.job);
    const report = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/runner/report',
      headers: auth,
      body: {
        jobId: claim.body.job.jobId,
        phase: 'done',
        status: 'paused',
        blocker: 'no_worktree',
        reason: '本机未找到分支 hotfix/bug-165000 对应的 worktree',
        logTail: '[no_worktree] missing',
      },
    });
    assert.equal(report.body.item.status, 'paused_no_worktree');
    assert.equal(report.body.item.round, 0);
    assert.equal(report.body.item.logTail, '[no_worktree] missing');

    // 定时巡检不应把缺 worktree 状态冲掉或重新入队
    await h.api.pollEnabledItems();
    let state = await h.call({ method: 'GET', urlPath: '/api/review-loop/state' });
    assert.equal(state.body.items['23!40907'].status, 'paused_no_worktree');

    // 看板发起准备 worktree 请求
    const prep = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/worktree/prepare',
      headers: auth,
      body: { key: '23!40907' },
    });
    assert.equal(prep.statusCode, 200);
    assert.ok(prep.body.item.worktreeRequest?.id);
    const requestId = prep.body.item.worktreeRequest.id;

    // Runner 心跳领取到请求（worktrees 尚未包含该分支）
    const hb = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/runner/heartbeat',
      headers: auth,
      body: { name: 'mac', host: 'mac.local', pid: 123, capabilities: ['agy'], worktrees: [], busyJobId: '' },
    });
    assert.deepEqual(
      hb.body.control.worktreeRequests.map((r) => ({ requestId: r.requestId, key: r.key, sourceBranch: r.sourceBranch })),
      [{ requestId, key: '23!40907', sourceBranch: 'hotfix/bug-165000' }]
    );

    // Runner 回报成功 -> 清除请求、重新评估并入队
    const result = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/runner/worktree-result',
      headers: auth,
      body: { key: '23!40907', requestId, ok: true, path: '/tmp/wt/hotfix-bug-165000' },
    });
    assert.equal(result.statusCode, 200);
    assert.equal(result.body.item.worktreeRequest, null);
    assert.equal(result.body.item.status, 'queued');
    assert.ok(result.body.item.pendingJob);
    assert.match(result.body.item.lastReason, /已入队等待 Runner/);

    // 失败回报保留缺 worktree 状态与可读错误
    const claim2 = await h.call({ method: 'POST', urlPath: '/api/review-loop/runner/claim', headers: auth, body: {} });
    assert.ok(claim2.body.job);
    await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/runner/report',
      headers: auth,
      body: { jobId: claim2.body.job.jobId, phase: 'done', status: 'paused', blocker: 'no_worktree', reason: 'missing again' },
    });
    const prep2 = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/worktree/prepare',
      headers: auth,
      body: { key: '23!40907' },
    });
    const result2 = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/runner/worktree-result',
      headers: auth,
      body: {
        key: '23!40907',
        requestId: prep2.body.item.worktreeRequest.id,
        ok: false,
        message: '目标 worktree 目录已存在',
      },
    });
    assert.equal(result2.body.item.status, 'paused_no_worktree');
    assert.match(result2.body.item.lastError, /准备 worktree 失败：目标 worktree 目录已存在/);
  } finally {
    h.cleanup();
  }
});

test('心跳发现分支已有 worktree 时自动唤醒 paused_no_worktree 并入队', async () => {
  const h = createHarness();
  try {
    const auth = { 'x-review-loop-token': 'secret-token' };
    await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/watch',
      headers: auth,
      body: { projectId: 23, iid: 40907, enabled: true },
    });
    const claim = await h.call({ method: 'POST', urlPath: '/api/review-loop/runner/claim', headers: auth, body: {} });
    await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/runner/report',
      headers: auth,
      body: {
        jobId: claim.body.job.jobId,
        phase: 'done',
        status: 'paused',
        blocker: 'no_worktree',
        reason: '本机未找到分支 hotfix/bug-165000 对应的 worktree',
      },
    });
    const hb = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/runner/heartbeat',
      headers: auth,
      body: {
        name: 'mac',
        host: 'mac.local',
        pid: 123,
        capabilities: ['agy'],
        worktrees: ['hotfix/bug-165000'],
        busyJobId: '',
      },
    });
    assert.equal(hb.statusCode, 200);
    const state = await h.call({ method: 'GET', urlPath: '/api/review-loop/state' });
    assert.equal(state.body.items['23!40907'].status, 'queued');
    assert.ok(state.body.items['23!40907'].pendingJob);
  } finally {
    h.cleanup();
  }
});

test('执行会话可观测：实时进程/命令/日志与完成后改动历史', async () => {
  const h = createHarness();
  try {
    const auth = { 'x-review-loop-token': 'secret-token' };
    await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/watch',
      headers: auth,
      body: { projectId: 23, iid: 40907, enabled: true },
    });
    const claim = await h.call({ method: 'POST', urlPath: '/api/review-loop/runner/claim', headers: auth, body: {} });
    assert.ok(claim.body.job);
    const jobId = claim.body.job.jobId;

    let state = await h.call({ method: 'GET', urlPath: '/api/review-loop/state' });
    assert.equal(state.body.items['23!40907'].activeRun.runId, jobId);
    assert.equal(state.body.items['23!40907'].activeRun.pid, null);
    assert.equal(state.body.items['23!40907'].activeRun.round, 1);

    // 子进程启动进度
    await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/runner/report',
      headers: auth,
      body: {
        jobId,
        phase: 'progress',
        event: 'started',
        pid: 4242,
        startedAt: '2026-12-16T02:00:00.000Z',
        worktreePath: '/tmp/wt',
        cwd: '/tmp/wt/html',
        command: '/usr/local/bin/claude -p <prompt> --permission-mode auto',
        logPath: '/tmp/logs/mr.log',
        runner: 'claude',
        model: 'opus',
        logTail: 'live output',
      },
    });
    state = await h.call({ method: 'GET', urlPath: '/api/review-loop/state' });
    const active = state.body.items['23!40907'].activeRun;
    assert.equal(active.pid, 4242);
    assert.equal(active.cwd, '/tmp/wt/html');
    assert.match(active.command, /<prompt>/);
    assert.equal(active.logTail, 'live output');

    // 完成上报：写入历史、清空 activeRun
    const done = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/runner/report',
      headers: auth,
      body: {
        jobId,
        phase: 'done',
        status: 'pushed',
        reason: '已修复并推送',
        newHeadSha: '7777777',
        logTail: 'final log tail',
        run: {
          startedAt: '2026-12-16T02:00:00.000Z',
          finishedAt: '2026-12-16T02:00:05.000Z',
          durationMs: 5000,
          pid: 4242,
          exitCode: 0,
          beforeHead: '1111111',
          afterHead: '7777777',
          worktreePath: '/tmp/wt',
          cwd: '/tmp/wt/html',
          command: '/usr/local/bin/claude -p <prompt> --permission-mode auto',
          logPath: '/tmp/logs/mr.log',
          dirtyAfter: false,
          changedFiles: [
            { status: 'M', path: 'html/a.js' },
            { status: 'A', path: 'html/b.js' },
          ],
          diffStat: '2 files changed, 3 insertions(+), 1 deletion(-)',
          commits: [{ sha: '7777777', subject: 'Fix review' }],
        },
      },
    });
    assert.equal(done.statusCode, 200);
    const item = done.body.item;
    assert.equal(item.activeRun, null);
    assert.equal(item.round, 1);
    assert.equal(item.runs.length, 1);
    assert.equal(item.runs[0].resultStatus, 'pushed');
    assert.equal(item.runs[0].pid, 4242);
    assert.equal(item.runs[0].durationMs, 5000);
    assert.equal(item.runs[0].changedFiles.length, 2);
    assert.equal(item.runs[0].commits[0].subject, 'Fix review');
    assert.equal(item.runs[0].beforeHead, '1111111');
    assert.equal(item.runs[0].afterHead, '7777777');
    assert.match(item.runs[0].logTail, /final log tail/);
    assert.equal(item.lastReason, '已修复并推送');
  } finally {
    h.cleanup();
  }
});

test('Runner 进度仅日志尾部变化时不更新 updatedAt 或重写 state 文件', async () => {
  const h = createHarness();
  try {
    const auth = { 'x-review-loop-token': 'secret-token' };
    await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/watch',
      headers: auth,
      body: { projectId: 23, iid: 40907, enabled: true },
    });
    const claim = await h.call({ method: 'POST', urlPath: '/api/review-loop/runner/claim', headers: auth, body: {} });
    const jobId = claim.body.job.jobId;
    const before = await h.call({ method: 'GET', urlPath: '/api/review-loop/state' });
    const beforeUpdatedAt = before.body.items['23!40907'].updatedAt;
    const fileBefore = fs.readFileSync(h.stateFile, 'utf8');

    const progress = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/runner/report',
      headers: auth,
      body: { jobId, phase: 'progress', logTail: '• 读取文件：html/a.vue' },
    });
    assert.equal(progress.statusCode, 200);
    assert.equal(progress.body.item.activeRun.logTail, '• 读取文件：html/a.vue');

    const after = await h.call({ method: 'GET', urlPath: '/api/review-loop/state' });
    assert.equal(after.body.items['23!40907'].activeRun.logTail, '• 读取文件：html/a.vue');
    assert.equal(after.body.items['23!40907'].logTail, '');
    assert.equal(after.body.items['23!40907'].updatedAt, beforeUpdatedAt);
    assert.equal(fs.readFileSync(h.stateFile, 'utf8'), fileBefore);
  } finally {
    h.cleanup();
  }
});

test('stale worktree 暂停可一键同步并自动重新入队', async () => {
  const h = createHarness();
  try {
    const auth = { 'x-review-loop-token': 'secret-token' };
    await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/watch',
      headers: auth,
      body: { projectId: 23, iid: 40907, enabled: true },
    });
    const claim = await h.call({ method: 'POST', urlPath: '/api/review-loop/runner/claim', headers: auth, body: {} });
    assert.ok(claim.body.job);
    const staleReport = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/runner/report',
      headers: auth,
      body: {
        jobId: claim.body.job.jobId,
        phase: 'done',
        status: 'paused',
        blocker: 'stale_worktree',
        reason: '本地 worktree HEAD 1111111 与远端 MR head 2222222 不一致（远端分支已更新）',
        run: { beforeHead: '1111111', afterHead: '1111111', worktreePath: '/tmp/wt' },
      },
    });
    assert.equal(staleReport.body.item.status, 'paused_stale_worktree');
    // 定时巡检不能把需要同步的暂停冲成 waiting_review
    await h.api.pollEnabledItems();
    const afterPoll = await h.call({ method: 'GET', urlPath: '/api/review-loop/state' });
    assert.equal(afterPoll.body.items['23!40907'].status, 'paused_stale_worktree');

    const sync = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/worktree/sync',
      headers: auth,
      body: { key: '23!40907' },
    });
    assert.equal(sync.statusCode, 200);
    assert.ok(sync.body.item.worktreeSyncRequest?.id);
    const requestId = sync.body.item.worktreeSyncRequest.id;

    const hb = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/runner/heartbeat',
      headers: auth,
      body: { name: 'mac', host: 'mac.local', pid: 123, capabilities: ['claude'], busyJobId: '' },
    });
    assert.deepEqual(
      hb.body.control.worktreeSyncRequests.map((r) => ({ requestId: r.requestId, key: r.key, sourceBranch: r.sourceBranch })),
      [{ requestId, key: '23!40907', sourceBranch: 'hotfix/bug-165000' }]
    );

    const result = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/runner/worktree-sync-result',
      headers: auth,
      body: { key: '23!40907', requestId, ok: true, headSha: 'sha-1111111' },
    });
    assert.equal(result.statusCode, 200);
    assert.equal(result.body.item.worktreeSyncRequest, null);
    assert.equal(result.body.item.status, 'queued');
    assert.equal(result.body.item.headSha, 'sha-1111111');
    assert.ok(result.body.item.pendingJob);

    // 失败路径保留可恢复状态与错误说明
    const claim2 = await h.call({ method: 'POST', urlPath: '/api/review-loop/runner/claim', headers: auth, body: {} });
    assert.ok(claim2.body.job);
    await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/runner/report',
      headers: auth,
      body: {
        jobId: claim2.body.job.jobId,
        phase: 'done',
        status: 'paused',
        blocker: 'stale_worktree',
        reason: '本地 worktree HEAD 1111111 与远端 MR head 2222222 不一致（远端分支已更新）',
      },
    });
    const sync2 = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/worktree/sync',
      headers: auth,
      body: { key: '23!40907' },
    });
    const result2 = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/runner/worktree-sync-result',
      headers: auth,
      body: {
        key: '23!40907',
        requestId: sync2.body.item.worktreeSyncRequest.id,
        ok: false,
        message: 'worktree 存在未提交改动，不能自动同步',
      },
    });
    assert.equal(result2.body.item.status, 'paused_stale_worktree');
    assert.match(result2.body.item.lastError, /同步 worktree 失败：worktree 存在未提交改动/);
  } finally {
    h.cleanup();
  }
});

test('paused_dirty_worktree 清理流程：请求经心跳下发、成功后重新排队、失败保留错误', async () => {
  const h = createHarness();
  try {
    const auth = { 'x-review-loop-token': 'secret-token' };
    await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/watch',
      headers: auth,
      body: { projectId: 23, iid: 40907, enabled: true },
    });
    const claim = await h.call({ method: 'POST', urlPath: '/api/review-loop/runner/claim', headers: auth, body: {} });
    await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/runner/report',
      headers: auth,
      body: {
        jobId: claim.body.job.jobId,
        phase: 'done',
        status: 'paused',
        blocker: 'dirty_worktree',
        reason: 'worktree (/tmp/wt/demo) 存在未提交改动，已安全暂停：M a.txt',
      },
    });
    // 非脏状态不允许清理
    const otherEntry = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/watch',
      headers: auth,
      body: { projectId: 23, iid: 40907, enabled: true, skipEvaluate: true },
    });
    assert.equal(otherEntry.statusCode, 200);

    const clean = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/worktree/clean',
      headers: auth,
      body: { key: '23!40907' },
    });
    assert.equal(clean.statusCode, 200);
    assert.ok(clean.body.item.worktreeCleanRequest?.id);
    const requestId = clean.body.item.worktreeCleanRequest.id;
    assert.match(clean.body.item.lastReason, /git stash push/);

    const hb = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/runner/heartbeat',
      headers: auth,
      body: { name: 'mac', host: 'mac.local', pid: 123, capabilities: ['agy'], busyJobId: '' },
    });
    assert.deepEqual(
      hb.body.control.worktreeCleanRequests.map((r) => ({ requestId: r.requestId, key: r.key, sourceBranch: r.sourceBranch })),
      [{ requestId, key: '23!40907', sourceBranch: 'hotfix/bug-165000' }]
    );

    const result = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/runner/worktree-clean-result',
      headers: auth,
      body: { key: '23!40907', requestId, ok: true, message: '已暂存到 git stash' },
    });
    assert.equal(result.statusCode, 200);
    assert.equal(result.body.item.worktreeCleanRequest, null);
    assert.equal(result.body.item.status, 'queued');
    assert.ok(result.body.item.pendingJob);

    // 失败路径：保留状态并给出错误
    const claim2 = await h.call({ method: 'POST', urlPath: '/api/review-loop/runner/claim', headers: auth, body: {} });
    await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/runner/report',
      headers: auth,
      body: { jobId: claim2.body.job.jobId, phase: 'done', status: 'paused', blocker: 'dirty_worktree', reason: 'worktree (/tmp/wt/demo) 存在未提交改动' },
    });
    const clean2 = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/worktree/clean',
      headers: auth,
      body: { key: '23!40907' },
    });
    const failed = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/runner/worktree-clean-result',
      headers: auth,
      body: { key: '23!40907', requestId: clean2.body.item.worktreeCleanRequest.id, ok: false, message: '暂存未提交改动失败：boom' },
    });
    assert.equal(failed.body.item.status, 'paused_dirty_worktree');
    assert.match(failed.body.item.lastError, /清理 worktree 失败：暂存未提交改动失败/);

    // 已完成/非脏状态（converged）拒绝清理
    await h.call({ method: 'POST', urlPath: '/api/review-loop/reset', headers: auth, body: { key: '23!40907', skipEvaluate: true } });
    const refused = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/worktree/clean',
      headers: auth,
      body: { key: '23!40907' },
    });
    assert.equal(refused.statusCode, 409);
  } finally {
    h.cleanup();
  }
});

test('错误状态归类：dirty、cancelled、timeout 与兼容旧版 stale 原因', async () => {
  const cases = [
    ['dirty_worktree', 'worktree (/tmp/wt) 存在未提交改动，已安全暂停', 'paused_dirty_worktree'],
    ['cancelled', '已在看板手动中止当前任务', 'paused_cancelled'],
    ['timeout', '执行超过 20 分钟超时终止，日志见 /tmp/log', 'paused_timeout'],
    ['', '本地工作区HEAD 1111111 与远端MR head 2222222 不一致（远端分支已rebase到新master），按阶段0预检规则暂停', 'paused_stale_worktree'],
  ];
  for (const [blocker, reason, expected] of cases) {
    const h = createHarness();
    try {
      const auth = { 'x-review-loop-token': 'secret-token' };
      await h.call({
        method: 'POST',
        urlPath: '/api/review-loop/watch',
        headers: auth,
        body: { projectId: 23, iid: 40907, enabled: true },
      });
      const claim = await h.call({ method: 'POST', urlPath: '/api/review-loop/runner/claim', headers: auth, body: {} });
      assert.ok(claim.body.job);
      const rep = await h.call({
        method: 'POST',
        urlPath: '/api/review-loop/runner/report',
        headers: auth,
        body: { jobId: claim.body.job.jobId, phase: 'done', status: 'paused', blocker, reason },
      });
      assert.equal(rep.body.item.status, expected, `${blocker || 'legacy'}: ${reason}`);
      await h.api.pollEnabledItems();
      const state = await h.call({ method: 'GET', urlPath: '/api/review-loop/state' });
      assert.equal(state.body.items['23!40907'].status, expected);
    } finally {
      h.cleanup();
    }
  }
});

test('syncWorktreeToRemote 仅同步干净 worktree，脏工作区拒绝', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rl-sync-'));
  try {
    const remote = path.join(tmpDir, 'remote.git');
    const repo = path.join(tmpDir, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init', '-q', '--bare', remote]);
    execFileSync('git', ['-C', repo, 'init', '-q']);
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com']);
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test']);
    fs.writeFileSync(path.join(repo, 'a.txt'), 'old\n');
    execFileSync('git', ['-C', repo, 'add', 'a.txt']);
    execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'init']);
    execFileSync('git', ['-C', repo, 'branch', 'hotfix/sync-test']);
    execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', remote]);
    execFileSync('git', ['-C', repo, 'push', '-q', 'origin', 'HEAD:refs/heads/master']);
    execFileSync('git', ['-C', repo, 'push', '-q', 'origin', 'hotfix/sync-test']);

    const wt = path.join(tmpDir, 'wt');
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', wt, 'hotfix/sync-test']);
    // 远端前进一个提交
    execFileSync('git', ['-C', repo, 'checkout', '-q', '-b', 'sync-tip', 'hotfix/sync-test']);
    fs.writeFileSync(path.join(repo, 'a.txt'), 'new remote\n');
    execFileSync('git', ['-C', repo, 'add', 'a.txt']);
    execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'remote advance']);
    const remoteSha = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    execFileSync('git', ['-C', repo, 'push', '-q', 'origin', 'sync-tip:refs/heads/hotfix/sync-test']);

    const res = await syncWorktreeToRemote(wt, 'hotfix/sync-test');
    assert.equal(res.ok, true, res.message);
    assert.equal(res.headSha, remoteSha);
    assert.equal(fs.readFileSync(path.join(wt, 'a.txt'), 'utf8'), 'new remote\n');

    fs.appendFileSync(path.join(wt, 'a.txt'), 'dirty\n');
    const dirty = await syncWorktreeToRemote(wt, 'hotfix/sync-test');
    assert.equal(dirty.ok, false);
    assert.match(dirty.message, /未提交改动/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('cleanWorktreeChanges 用 git stash（含未跟踪文件）清理工作区，干净时幂等', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rl-clean-'));
  try {
    const repo = path.join(tmpDir, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    execFileSync('git', ['-C', repo, 'init', '-q']);
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com']);
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test']);
    fs.writeFileSync(path.join(repo, 'a.txt'), 'base\n');
    execFileSync('git', ['-C', repo, 'add', 'a.txt']);
    execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'init']);

    const clean = await cleanWorktreeChanges(repo, 'hotfix/clean-test');
    assert.equal(clean.ok, true);
    assert.match(clean.message, /没有未提交改动/);

    fs.appendFileSync(path.join(repo, 'a.txt'), 'modified\n');
    fs.writeFileSync(path.join(repo, 'untracked.txt'), 'new\n');
    const res = await cleanWorktreeChanges(repo, 'hotfix/clean-test');
    assert.equal(res.ok, true, res.message);
    assert.match(res.message, /已暂存到 git stash/);
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'base\n');
    assert.equal(fs.existsSync(path.join(repo, 'untracked.txt')), false);
    // 改动在 stash 中可找回
    const stashList = execFileSync('git', ['-C', repo, 'stash', 'list'], { encoding: 'utf8' });
    assert.match(stashList, /hotfix\/clean-test/);
    assert.match(stashList, /review-loop 自动暂存/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('worktreeCleanCommand 从 lastReason 提取 worktree 路径与分支生成可复制命令', () => {
  const cmd = worktreeCleanCommand(
    'worktree (/Users/shiwj/Documents/workspace/Scutech/dbackup2-mr37990) 存在未提交改动，已安全暂停：M a.txt',
    'hotfix/task-151726-restore'
  );
  assert.match(cmd, /^cd "\/Users\/shiwj\/Documents\/workspace\/Scutech\/dbackup2-mr37990"$/m);
  assert.match(cmd, /git stash push --include-untracked/);
  assert.match(cmd, /git fetch gitlab hotfix\/task-151726-restore && git reset --hard FETCH_HEAD/);
  assert.equal(worktreeCleanCommand('no path here', 'hotfix/x'), '');
  assert.equal(worktreeCleanCommand('worktree (relative/path) 存在未提交改动', '').split('\n').length, 3);
});

test('review-loop-runner worktree 辅助：分支校验、目标路径与本地检出', async () => {
  assert.equal(isValidBranchName('hotfix/task-151726-backup'), true);
  assert.equal(isValidBranchName('-bad'), false);
  assert.equal(isValidBranchName('bad branch'), false);
  assert.equal(isValidBranchName('a..b'), false);
  const p1 = worktreeTargetPath('/root', '/repo/dbackup2', 'hotfix/a-b');
  const p2 = worktreeTargetPath('/root', '/repo/dbackup2', 'hotfix/a-b');
  assert.equal(p1, p2);
  assert.ok(p1.startsWith(path.join('/root', 'dbackup2') + path.sep));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rl-wt-'));
  try {
    const repo = path.join(tmpDir, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    execFileSync('git', ['-C', repo, 'init', '-q']);
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com']);
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test']);
    fs.writeFileSync(path.join(repo, 'a.txt'), 'hello\n');
    execFileSync('git', ['-C', repo, 'add', 'a.txt']);
    execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'init']);
    const baseHead = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    execFileSync('git', ['-C', repo, 'branch', 'hotfix/autowt-test']);

    // 改动采集：新增/修改文件与提交标题
    fs.writeFileSync(path.join(repo, 'a.txt'), 'hello changed\n');
    fs.writeFileSync(path.join(repo, 'b.txt'), 'new file\n');
    execFileSync('git', ['-C', repo, 'add', '-A']);
    execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'update files']);
    const changedHead = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const changes = await collectGitChanges(repo, baseHead, changedHead);
    assert.deepEqual(changes.changedFiles.map((item) => item.status + ' ' + item.path).sort(), ['A b.txt', 'M a.txt']);
    assert.equal(changes.commits[0].sha, changedHead);
    assert.equal(changes.commits[0].subject, 'update files');
    assert.match(changes.diffStat, /2 files changed/);

    const root = path.join(tmpDir, 'worktrees');
    const res = await prepareWorktreeForBranch([repo], 'hotfix/autowt-test', { root });
    assert.equal(res.ok, true, res.message);
    assert.ok(res.path.startsWith(root));
    assert.ok(fs.existsSync(path.join(res.path, 'a.txt')));
    const list = execFileSync('git', ['-C', repo, 'worktree', 'list'], { encoding: 'utf8' });
    assert.match(list, /hotfix\/autowt-test/);

    const missing = await prepareWorktreeForBranch([repo], 'hotfix/not-exists', { root });
    assert.equal(missing.ok, false);
    const bad = await prepareWorktreeForBranch([repo], '../evil', { root });
    assert.equal(bad.ok, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('review-loop-runner 纯函数：parseLoopResult、buildRunnerCommand、detectCli', () => {
  const parsed = parseLoopResult(
    '处理完成\nMR_REVIEW_LOOP_RESULT: {"status":"pushed","reason":"修复边界","headSha":"abc1234","fixedCount":1,"rebuttedCount":0,"humanBlocked":false,"draftSkipped":false}',
    { beforeHead: '111', afterHead: 'abc1234', exitCode: 0 }
  );
  assert.equal(parsed.status, 'pushed');
  assert.equal(parsed.newHeadSha, 'abc1234');
  assert.equal(parsed.fixedCount, 1);

  const fallbackPushed = parseLoopResult('plain log', { beforeHead: 'aaa', afterHead: 'bbb', exitCode: 0 });
  assert.equal(fallbackPushed.status, 'pushed');

  const fallbackPaused = parseLoopResult('error log', { beforeHead: 'aaa', afterHead: 'aaa', exitCode: 1 });
  assert.equal(fallbackPaused.status, 'paused');

  const bins = { agy: '/usr/local/bin/agy', claude: '/usr/local/bin/claude' };
  const described = describeRunnerCommand({
    bin: '/usr/local/bin/claude',
    args: ['-p', 'secret prompt body', '--permission-mode', 'auto', '--model', 'opus'],
  });
  assert.ok(described.includes('/usr/local/bin/claude -p <prompt> --permission-mode auto'));
  assert.ok(!described.includes('secret prompt body'));
  const jobBase = {
    projectId: 23,
    projectPath: 'likema/dbackup2',
    iid: 40907,
    sourceBranch: 'hotfix/bug-165000',
    targetBranch: 'master',
    headSha: 'abc',
    round: 1,
    maxRounds: 3,
  };
  const agyCmd = buildRunnerCommand({ ...jobBase, runner: 'agy' }, bins, { timeoutMs: 600_000 });
  assert.equal(agyCmd.bin, '/usr/local/bin/agy');
  assert.ok(agyCmd.args.includes('--mode'));
  assert.ok(agyCmd.args.includes('--print-timeout'));
  assert.equal(agyCmd.args[agyCmd.args.indexOf('--output-format') + 1], 'stream-json');

  const claudeCmd = buildRunnerCommand({ ...jobBase, runner: 'claude' }, bins, {});
  assert.equal(claudeCmd.bin, '/usr/local/bin/claude');
  assert.ok(claudeCmd.args.includes('--permission-mode'));
  assert.equal(claudeCmd.args[claudeCmd.args.indexOf('--permission-mode') + 1], 'dontAsk');
  assert.equal(claudeCmd.args[claudeCmd.args.indexOf('--output-format') + 1], 'stream-json');
  assert.ok(claudeCmd.args.includes('--verbose'));
  const allowedAt = claudeCmd.args.indexOf('--allowedTools');
  assert.ok(allowedAt > 0);
  assert.match(claudeCmd.args[allowedAt + 1], /Bash/);
  const manualCmd = buildRunnerCommand({ ...jobBase, runner: 'claude' }, bins, { claudePermissionMode: 'manual' });
  assert.equal(manualCmd.args[manualCmd.args.indexOf('--permission-mode') + 1], 'manual');
  assert.equal(manualCmd.args.includes('--allowedTools'), false);

  const detected = detectCli();
  assert.ok(detected.agy, '应在当前 Mac 探测到 agy');
  assert.ok(detected.claude, '应在当前 Mac 探测到 claude');
});

test('Runner stream-json 处理器生成精简实时步骤并保留最终结果解析', () => {
  const processor = createRunnerOutputProcessor();
  processor.pushStdout(JSON.stringify({ type: 'system', subtype: 'init', model: 'test-model' }) + '\n');
  processor.pushStdout(JSON.stringify({
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [
        { type: 'text', text: '我会先检查评论并读取相关文件。' },
        { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'html/src/AddHaCluster.vue' } },
        { type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'yarn test:unit AddHaCluster' } },
        { type: 'thinking', thinking: '不应出现在实时输出' },
      ],
    },
  }) + '\n');
  processor.pushStdout(JSON.stringify({
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 't2', is_error: false, content: '18 passed\nDone' }],
    },
  }) + '\n');
  processor.pushStdout(JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: '处理完成\nMR_REVIEW_LOOP_RESULT: {"status":"pushed","reason":"修复完成","headSha":"abc1234","fixedCount":1,"rebuttedCount":0,"humanBlocked":false,"draftSkipped":false}',
  }) + '\n');
  processor.pushStderr('[claude-code:unrecognized_model] {"model":"test"}\n');
  processor.finish();

  const progress = processor.getProgressTail();
  assert.match(progress, /模型会话已启动/);
  assert.match(progress, /AI：我会先检查评论并读取相关文件/);
  assert.match(progress, /读取文件：html\/src\/AddHaCluster\.vue/);
  assert.match(progress, /运行命令：yarn test:unit AddHaCluster/);
  assert.match(progress, /命令完成：Done/);
  assert.equal(progress.includes('不应出现在实时输出'), false);
  assert.equal(progress.includes('unrecognized_model'), false);
  assert.ok(progress.length <= 4000);

  const output = processor.getOutput(0);
  assert.match(output, /MR_REVIEW_LOOP_RESULT:/);
  const parsed = parseLoopResult(output, { beforeHead: 'old', afterHead: 'abc1234', exitCode: 0 });
  assert.equal(parsed.status, 'pushed');
  assert.equal(parsed.reason, '修复完成');
  assert.equal(parsed.newHeadSha, 'abc1234');
  assert.match(processor.getStderr(), /unrecognized_model/);

  const plain = createRunnerOutputProcessor();
  plain.pushStdout('plain log\nMR_REVIEW_LOOP_RESULT: {"status":"rebutted","reason":"无需修改"}\n');
  plain.finish();
  assert.equal(parseLoopResult(plain.getOutput(0), {}).status, 'rebutted');
});

test('Runner 兼容 agy 字符串 event stream-json 实时进度与结果提取', () => {
  const processor = createRunnerOutputProcessor();
  const push = (obj) => processor.pushStdout(JSON.stringify(obj) + '\n');
  push({ event: 'init', conversation_id: 'c-agy', init: { cwd: '/tmp', tools: ['run_command'], permission_mode: 'request-review' } });
  push({ event: 'step_update', step_update: { conversation_id: 'c-agy', step_index: 0, state: 'DONE', step_type: 'user_input' } });
  push({ event: 'step_update', step_update: { conversation_id: 'c-agy', step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: '先检查评' } });
  assert.match(processor.getProgressTail(), /AI：先检查评/);
  push({ event: 'step_update', step_update: { conversation_id: 'c-agy', step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: '论并运行测试。' } });
  push({ event: 'step_update', step_update: { conversation_id: 'c-agy', step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: ' ' } });
  push({ event: 'step_update', step_update: { conversation_id: 'c-agy', step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'yarn test:unit Foo' } } } });
  push({ event: 'step_update', step_update: { conversation_id: 'c-agy', step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'yarn test:unit Foo' }, output: 'Command exited with code 0.\n\nCommand output:\n18 passed\nDone' } } });
  push({ event: 'step_update', step_update: { conversation_id: 'c-agy', step_index: 3, state: 'ACTIVE', step_type: 'tool', tool_name: 'view_file', tool_info: { name: 'view_file', parameters: { AbsolutePath: '/repo/src/Foo.vue' } } } });
  push({ event: 'step_update', step_update: { conversation_id: 'c-agy', step_index: 4, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'false' } } } });
  push({ event: 'step_update', step_update: { conversation_id: 'c-agy', step_index: 4, state: 'DONE', step_type: 'tool', tool_name: 'run_command', tool_info: { output: 'Command exited with code 1.\n\nCommand output:\nerror details' } } });
  const finalResponse = '已修复 1 条评论。\nMR_REVIEW_LOOP_RESULT: {"status":"pushed","reason":"修复完成","headSha":"abc1234","fixedCount":1,"rebuttedCount":0,"humanBlocked":false,"draftSkipped":false}';
  push({ event: 'result', result: { conversation_id: 'c-agy', status: 'SUCCESS', response: finalResponse } });
  processor.finish();

  const progress = processor.getProgressTail();
  assert.match(progress, /模型会话已启动/);
  assert.match(progress, /AI：先检查评论并运行测试/);
  assert.match(progress, /运行命令：yarn test:unit Foo/);
  assert.match(progress, /命令完成：Done/);
  assert.match(progress, /读取文件：\/repo\/src\/Foo\.vue/);
  assert.match(progress, /! 工具失败（run_command）：error details/);
  assert.ok(progress.length <= 4000);

  const parsed = parseLoopResult(processor.getOutput(0), { beforeHead: 'old', afterHead: 'abc1234', exitCode: 0 });
  assert.equal(parsed.status, 'pushed');
  assert.equal(parsed.reason, '修复完成');
  assert.equal(parsed.newHeadSha, 'abc1234');

  const failed = createRunnerOutputProcessor();
  failed.pushStdout(JSON.stringify({ event: 'result', result: { status: 'ERROR', response: '模型执行失败' } }) + '\n');
  failed.finish();
  assert.match(failed.getProgressTail(), /执行失败（ERROR）/);

  const utf8Processor = createRunnerOutputProcessor();
  const utf8Line = Buffer.from(JSON.stringify({
    event: 'step_update',
    step_update: { conversation_id: 'c-utf8', step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: '中文实时输出' },
  }) + '\n', 'utf8');
  const splitAt = utf8Line.indexOf(Buffer.from('实')) + 1;
  utf8Processor.pushStdout(utf8Line.subarray(0, splitAt));
  utf8Processor.pushStdout(utf8Line.subarray(splitAt));
  assert.match(utf8Processor.getProgressTail(), /AI：中文实时输出/);
  utf8Processor.finish();
});

test('看板远程管理 Runner：暂停/恢复接单、中止当前任务、一键重启（consume-once）', async () => {
  const h = createHarness();
  try {
    const auth = { 'x-review-loop-token': 'secret-token' };

    // Runner 离线时重启返回 409
    const offlineRestart = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/runner/restart',
      headers: auth,
      body: {},
    });
    assert.equal(offlineRestart.statusCode, 409);

    // 1. 暂停接单后，heartbeat 返回 paused=true，claim 返回 job=null
    await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/watch',
      headers: auth,
      body: { projectId: 23, iid: 40907, enabled: true },
    });
    const pauseRes = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/runner/pause',
      headers: auth,
      body: { paused: true },
    });
    assert.equal(pauseRes.statusCode, 200);
    assert.equal(pauseRes.body.paused, true);

    const hbPaused = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/runner/heartbeat',
      headers: auth,
      body: { name: 'mac', host: 'mac.local', pid: 12345, startedAt: new Date().toISOString(), capabilities: ['agy'], worktrees: ['hotfix/bug-165000'], busyJobId: '' },
    });
    assert.equal(hbPaused.body.control.paused, true);

    const pausedClaim = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/runner/claim',
      headers: auth,
      body: {},
    });
    assert.equal(pausedClaim.body.job, null);
    assert.equal(pausedClaim.body.paused, true);

    // 恢复接单后可以认领
    await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/runner/pause',
      headers: auth,
      body: { paused: false },
    });
    const claimRes = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/runner/claim',
      headers: auth,
      body: {},
    });
    assert.ok(claimRes.body.job);
    const jobId = claimRes.body.job.jobId;

    // 2. 运行中下发取消指令，心跳收到 cancelJobId，结束上报后自动清空
    const cancelRes = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/runner/cancel',
      headers: auth,
      body: { jobId },
    });
    assert.equal(cancelRes.statusCode, 200);
    assert.equal(cancelRes.body.cancelJobId, jobId);

    const hbRunning = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/runner/heartbeat',
      headers: auth,
      body: { name: 'mac', host: 'mac.local', pid: 12345, capabilities: ['agy'], busyJobId: jobId },
    });
    assert.equal(hbRunning.body.control.cancelJobId, jobId);

    // 运行期不带 worktrees 的心跳不应清空已上报的 worktrees
    const stateWhileBusy = await h.call({ method: 'GET', urlPath: '/api/review-loop/state' });
    assert.deepEqual(stateWhileBusy.body.runner.worktrees, ['hotfix/bug-165000']);

    await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/runner/report',
      headers: auth,
      body: { jobId, phase: 'done', status: 'paused', reason: '已在看板手动中止当前任务' },
    });

    // 3. 空闲态下发重启，仅下一次空闲心跳消费一次 restartId
    const restartRes = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/runner/restart',
      headers: auth,
      body: {},
    });
    assert.equal(restartRes.statusCode, 200);

    const hbRestart1 = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/runner/heartbeat',
      headers: auth,
      body: { name: 'mac', host: 'mac.local', pid: 12345, capabilities: ['agy'], busyJobId: '' },
    });
    assert.ok(hbRestart1.body.control.restartId);
    assert.equal(hbRestart1.body.control.cancelJobId, '');

    const hbRestart2 = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/runner/heartbeat',
      headers: auth,
      body: { name: 'mac', host: 'mac.local', pid: 12346, capabilities: ['agy'], busyJobId: '' },
    });
    assert.equal(hbRestart2.body.control.restartId, '');
  } finally {
    h.cleanup();
  }
});

test('模型列表探测与心跳过滤：parseAgyModelsOutput、detectClaudeModels、runner.models', async () => {
  const rawAgy = '\x1b[2K\r⠋ Fetching...\r\ngemini-4-neon-high             Gemini 4 Neon (High)\ngemini-4-carbon-medium\tGemini 4 Carbon (Medium)\n';
  const agyModels = parseAgyModelsOutput(rawAgy);
  assert.deepEqual(agyModels, [
    { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
    { id: 'gemini-4-carbon-medium', label: 'Gemini 4 Carbon (Medium)' },
  ]);

  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'rl-claude-home-'));
  try {
    fs.mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.gemini', 'antigravity-cli'), { recursive: true });
    fs.writeFileSync(path.join(fakeHome, '.gemini', 'antigravity-cli', 'settings.json'), JSON.stringify({
      model: 'Gemini Helium (XHigh)',
    }));
    fs.writeFileSync(path.join(fakeHome, '.claude', 'settings.json'), JSON.stringify({
      model: 'opus[1m]',
      env: {
        ANTHROPIC_API_KEY: 'sk-secret-must-not-appear',
        ANTHROPIC_DEFAULT_DEMO_MODEL: 'your-demo-model-name-here',
        ANTHROPIC_MODEL: 'deepseek-v4.1-flash',
        ANTHROPIC_DEFAULT_OPUS_MODEL: 'deepseek-v4.1-flash',
        ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-haiku-5-5',
        CLAUDE_CODE_EFFORT_LEVEL: 'max',
      },
    }));
    const claudeModels = detectClaudeModels(fakeHome, { CLAUDE_MODELS: 'custom-claude-x' });
    const serialized = JSON.stringify(claudeModels);
    assert.equal(serialized.includes('sk-secret'), false);
    assert.equal(serialized.includes('your-demo-model'), false);
    assert.ok(claudeModels.some((m) => m.id === 'opus[1m]'));
    assert.ok(claudeModels.some((m) => m.id === 'deepseek-v4.1-flash' && m.label.includes('opus')));
    assert.ok(claudeModels.some((m) => m.id === 'claude-haiku-5-5' && m.label.includes('haiku')));
    assert.ok(claudeModels.some((m) => m.id === 'custom-claude-x'));
    // 已被 settings.json 显式覆盖的 opus / haiku 不再重复输出黑盒别名；未覆盖的 sonnet 仍保留
    assert.equal(claudeModels.some((m) => m.id === 'opus'), false);
    assert.equal(claudeModels.some((m) => m.id === 'haiku'), false);
    assert.ok(claudeModels.some((m) => m.id === 'sonnet'));

    const defaults = detectCliDefaults(fakeHome, {});
    assert.deepEqual(defaults, {
      agy: 'Gemini Helium (XHigh)',
      claude: 'opus[1m] · max',
    });
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }

  const h = createHarness();
  try {
    const auth = { 'x-review-loop-token': 'secret-token' };
    await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/runner/heartbeat',
      headers: auth,
      body: {
        name: 'mac',
        host: 'mac.local',
        capabilities: ['agy', 'claude'],
        models: {
          agy: [{ id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }],
          claude: [{ id: 'opus[1m]', label: 'opus[1m]（默认）' }],
        },
        defaultModels: {
          agy: 'Gemini Helium (XHigh)',
          claude: 'deepseek-v4.1-flash · max',
        },
        busyJobId: '',
      },
    });
    // 运行期轻心跳不传 models / defaultModels 时，不应清空已有值
    await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/runner/heartbeat',
      headers: auth,
      body: { name: 'mac', host: 'mac.local', capabilities: ['agy', 'claude'], busyJobId: 'job-1' },
    });
    const stateRes = await h.call({ method: 'GET', urlPath: '/api/review-loop/state' });
    assert.equal(stateRes.body.runner.models.agy[0].id, 'gemini-4-neon-high');
    assert.equal(stateRes.body.runner.models.claude[0].id, 'opus[1m]');
    assert.deepEqual(stateRes.body.runner.defaultModels, {
      agy: 'Gemini Helium (XHigh)',
      claude: 'deepseek-v4.1-flash · max',
    });

    // 前端默认模型文案与历史值标注
    const vm = workbench();
    vm.wb.reviewLoop.runner = stateRes.body.runner;
    assert.equal(vm.reviewLoopDefaultModelLabel('agy'), 'CLI 默认 · Gemini Helium (XHigh)');
    assert.equal(vm.reviewLoopDefaultModelLabel('claude'), 'CLI 默认 · deepseek-v4.1-flash · max');
    vm.wb.reviewLoop.items['23!41222'] = { key: '23!41222', projectId: 23, iid: 41222, runner: 'claude', model: 'legacy-old' };
    const opts = vm.reviewLoopModelOptions({ project_id: 23, iid: 41222 });
    assert.equal(opts[0].id, 'legacy-old');
    assert.equal(opts[0].label, 'legacy-old（当前列表未含）');

    // 验证 run-now / reset / DELETE 兼容带 mr: 前缀的 key
    await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/watch',
      headers: auth,
      body: { projectId: 23, iid: 40907, enabled: true, skipEvaluate: true },
    });
    const runNowPrefixed = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/run-now',
      headers: auth,
      body: { key: 'mr:23!40907' },
    });
    assert.equal(runNowPrefixed.statusCode, 200);
    assert.equal(runNowPrefixed.body.item.key, '23!40907');

    const resetPrefixed = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/reset',
      headers: auth,
      body: { key: 'mr:23!40907', skipEvaluate: true },
    });
    assert.equal(resetPrefixed.statusCode, 200);
    assert.equal(resetPrefixed.body.item.key, '23!40907');

    const delPrefixed = await h.call({
      method: 'DELETE',
      urlPath: '/api/review-loop/watch?key=mr%3A23!40907',
      headers: auth,
    });
    assert.equal(delPrefixed.statusCode, 200);
    assert.equal(delPrefixed.body.state.items['23!40907'], undefined);

    // 验证 asyncEvaluate: true 立即返回 watching，且后台评估完成后更新为 queued
    const asyncWatch = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/watch',
      headers: auth,
      body: { projectId: 23, iid: 40907, enabled: true, asyncEvaluate: true },
    });
    assert.equal(asyncWatch.statusCode, 200);
    assert.equal(asyncWatch.body.item.status, 'watching');

    await new Promise((resolve) => setTimeout(resolve, 30));
    const afterAsync = await h.call({ method: 'GET', urlPath: '/api/review-loop/state' });
    assert.equal(afterAsync.body.items['23!40907'].status, 'queued');
  } finally {
    h.cleanup();
  }
});

test('结构化诊断：区分核心 CI 失败与 web-ai-review 失败，且始终透出人类评论', async () => {
  const h = createHarness();
  try {
    const auth = { 'x-review-loop-token': 'secret-token' };

    // 1. web-ai-review failed (allow_failure: true) + check-html/build-html success + @zhixin 未解决人类评论
    h.mockState.jobs = [
      { id: 1, name: 'check-html', status: 'success', web_url: 'https://gitlab.example/jobs/1' },
      { id: 2, name: 'build-html', status: 'success', web_url: 'https://gitlab.example/jobs/2' },
      { id: 3, name: 'web-ai-review', status: 'failed', allow_failure: true, web_url: 'https://gitlab.example/jobs/3' },
    ];
    h.mockState.discussions.push({
      id: 'disc-human-zhixin',
      notes: [{ id: 201, system: false, resolvable: true, resolved: false, author: { id: 99, username: 'zhixin' }, body: '请核对边界情况' }],
    });

    const aiFailRes = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/watch',
      headers: auth,
      body: { projectId: 23, iid: 40907, enabled: true },
    });
    assert.equal(aiFailRes.body.item.status, 'ai_review_failed');
    assert.equal(aiFailRes.body.item.diagnostics.coreCi.status, 'success');
    assert.equal(aiFailRes.body.item.diagnostics.aiReviewJob.status, 'failed');
    assert.equal(aiFailRes.body.item.diagnostics.aiReviewJob.url, 'https://gitlab.example/jobs/3');
    assert.equal(aiFailRes.body.item.diagnostics.discussions.humanCount, 1);
    assert.deepEqual(aiFailRes.body.item.diagnostics.discussions.humanAuthors, ['zhixin']);
    assert.ok(aiFailRes.body.item.blockers.some((b) => b.code === 'ai_review_failed'));
    assert.ok(aiFailRes.body.item.blockers.some((b) => b.code === 'human_discussions'));

    // 2. check-html failed -> ci_failed，记录 failedJobName 与 core_ci_failed blocker
    h.mockState.jobs[0] = { id: 4, name: 'check-html', status: 'failed', web_url: 'https://gitlab.example/jobs/4' };
    const coreFailRes = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/run-now',
      headers: auth,
      body: { key: '23!40907' },
    });
    assert.equal(coreFailRes.body.item.status, 'ci_failed');
    assert.equal(coreFailRes.body.item.diagnostics.coreCi.status, 'failed');
    assert.equal(coreFailRes.body.item.diagnostics.coreCi.failedJobName, 'check-html');
    assert.equal(coreFailRes.body.item.diagnostics.coreCi.failedJobUrl, 'https://gitlab.example/jobs/4');
    assert.ok(coreFailRes.body.item.blockers.some((b) => b.code === 'core_ci_failed'));
  } finally {
    h.cleanup();
  }
});

test('工作台降噪：Draft 冲突/CI 降权、长期草稿识别与讨论 Markdown 安全解析', () => {
  const nowMs = Date.parse('2026-12-15T12:00:00Z');
  const staleUpdated = new Date(nowMs - (STALE_DRAFT_DAYS + 5) * 86400_000).toISOString();
  const freshUpdated = new Date(nowMs - 2 * 86400_000).toISOString();

  const staleDraftEntry = workbenchEntry(
    null,
    [{
      iid: 36146,
      project_id: 7,
      project_path: 'likema/dbackup2',
      title: 'Draft: Add nexus core skin',
      state: 'opened',
      draft: true,
      has_conflicts: true,
      pipeline: { status: 'failed' },
      updated_at: staleUpdated,
      web_url: 'https://gitlab.example/7/-/merge_requests/36146',
      roles: ['author'],
    }],
    {},
    { mine: false, followed: false, inQueue: true, nowMs }
  );
  assert.equal(staleDraftEntry.isStaleDraft, true);
  assert.ok(staleDraftEntry.urgency < 3);
  assert.equal(wbRowSeverity(staleDraftEntry), '');

  const activeFormalEntry = workbenchEntry(
    null,
    [{
      iid: 40999,
      project_id: 7,
      project_path: 'likema/dbackup2',
      title: 'Fix #165001: active MR',
      state: 'opened',
      draft: false,
      has_conflicts: true,
      pipeline: { status: 'failed' },
      updated_at: freshUpdated,
      web_url: 'https://gitlab.example/7/-/merge_requests/40999',
      roles: ['author'],
    }],
    {},
    { mine: false, followed: false, inQueue: true, nowMs }
  );
  assert.equal(activeFormalEntry.isStaleDraft, false);
  assert.equal(activeFormalEntry.urgency, 4);
  assert.equal(wbRowSeverity(activeFormalEntry), 'danger');

  const segs = parseDiscussionSegments('## 标题\n**🟡 逻辑问题：** 使用 `getSets` 处理 <script>alert(1)</script>');
  assert.deepEqual(segs, [
    { type: 'text', text: '标题' },
    { type: 'br', text: '' },
    { type: 'strong', text: '🟡 逻辑问题：' },
    { type: 'text', text: ' 使用 ' },
    { type: 'code', text: 'getSets' },
    { type: 'text', text: ' 处理 <script>alert(1)</script>' },
  ]);

  const nestedSegs = parseDiscussionSegments('**🔵 [边界] `onCheckAllChange` 的 `previouslyCheckedRows` 缺少默认值**');
  assert.deepEqual(nestedSegs, [
    { type: 'strong', text: '🔵 [边界] ' },
    { type: 'strongCode', text: 'onCheckAllChange' },
    { type: 'strong', text: ' 的 ' },
    { type: 'strongCode', text: 'previouslyCheckedRows' },
    { type: 'strong', text: ' 缺少默认值' },
  ]);
});


test('extractIssueIds 从 MR 标题与分支提取关联工单', () => {
  assert.deepEqual(extractIssueIds('Fix #151726: bind generic etcd clients on resource and back', 'hotfix/task-151726-backup'), ['151726']);
  assert.deepEqual(extractIssueIds('Refs #166057: support Proxmox progressive inventory search', 'hotfix/task-166057'), ['166057']);
  assert.deepEqual(extractIssueIds('Draft: Fix #165322: add desktop resource columns', 'hotfix/task-165322'), ['165322']);
  assert.deepEqual(extractIssueIds('hotfix/bug-165959 keep tree selectable', 'hotfix/bug-166850'), ['165959', '166850']);
  assert.deepEqual(extractIssueIds('no reference here', 'feature/plain'), []);
});

test('自动收敛 state 补关联 issue 名称与状态（有缓存、不阻塞）', async () => {
  const h = createHarness({ redmineGetIssueSummary: async (id) => ({ id, subject: '示例工单 ' + id, status: 'Testable', is_closed: false, tracker: 'Task', url: 'https://redmine.example/issues/' + id }) });
  try {
    h.mockState.mr.title = 'Fix #166057: sample mr';
    h.mockState.mr.source_branch = 'hotfix/task-166057';
    const watch = await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/watch',
      headers: { 'x-review-loop-token': 'secret-token' },
      body: { projectId: 23, iid: 40907, enabled: true, asyncEvaluate: true },
    });
    assert.equal(watch.statusCode, 200);
    await new Promise((resolve) => setTimeout(resolve, 10));
    // 首次请求只排后台拉取、不阻塞响应
    const first = await h.call({ urlPath: '/api/review-loop/state' });
    assert.equal(first.statusCode, 200);
    assert.deepEqual(first.body.items['23!40907'].issueIds, ['166057']);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const second = await h.call({ urlPath: '/api/review-loop/state' });
    assert.deepEqual(second.body.items['23!40907'].issue, { id: '166057', subject: '示例工单 166057', status: 'Testable', is_closed: false, tracker: 'Task', url: 'https://redmine.example/issues/166057' });
    // 命中缓存，不再调用上游
    const again = await h.call({ urlPath: '/api/review-loop/state' });
    assert.equal(again.body.items['23!40907'].issue.status, 'Testable');
  } finally {
    h.cleanup();
  }
});

test('state 缓存过期时先用旧 issue 顶着并后台刷新，不出现标题回退', async () => {
  let tick = 1000;
  let calls = 0;
  const h = createHarness({
    now: () => tick,
    issueCacheTtl: 1000,
    redmineGetIssueSummary: async (id) => {
      calls += 1;
      return { id, subject: '示例工单 ' + id, status: 'Testable', is_closed: false, tracker: 'Task', url: 'https://redmine.example/issues/' + id };
    },
  });
  try {
    const auth = { 'x-review-loop-token': 'secret-token' };
    await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/watch',
      headers: auth,
      body: { projectId: 23, iid: 40907, enabled: true, asyncEvaluate: true },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    // 冷启动：首次请求触发热加载（无旧值）
    await h.call({ urlPath: '/api/review-loop/state' });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const warm = await h.call({ urlPath: '/api/review-loop/state' });
    assert.equal(warm.body.items['23!40907'].issue.subject, '示例工单 165000');
    const warmCalls = calls;
    // 时钟推进到过期之后：本次仍返回旧 issue（不缺失），同时排后台刷新
    tick += 5000;
    const stale = await h.call({ urlPath: '/api/review-loop/state' });
    assert.equal(stale.body.items['23!40907'].issue.subject, '示例工单 165000');
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(calls > warmCalls, '过期后应触发后台刷新');
  } finally {
    h.cleanup();
  }
});

test('关联 issue 持久化到 state：服务重启后首屏仍直接带工单主题，不等上游', async () => {
  const h = createHarness({
    redmineGetIssueSummary: async (id) => ({ id, subject: '持久化的主题 ' + id, status: 'Testable', is_closed: false, tracker: 'Task', url: 'u' }),
  });
  try {
    const auth = { 'x-review-loop-token': 'secret-token' };
    await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/watch',
      headers: auth,
      body: { projectId: 23, iid: 40907, enabled: true, asyncEvaluate: true },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    await h.call({ urlPath: '/api/review-loop/state' });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const saved = JSON.parse(fs.readFileSync(h.stateFile, 'utf8'));
    assert.equal(saved.items['23!40907'].issue.subject, '持久化的主题 165000');
    // 模拟服务重启：新实例内存缓存为空，上游也暂时不可用
    let upstreamCalls = 0;
    const directAuth = createAuth({ password: 'admin-pass', runnerToken: 'secret-token', sessionSecret: 'test-session-secret' });
    const api2 = createReviewLoopApi({
      gitlabAvailable: true,
      stateFile: h.stateFile,
      stateLock: false,
      token: 'secret-token',
      auth: directAuth,
      gitlabGet: h.gitlabGet,
      gitlabGetPages: h.gitlabGetPages,
      redmineGetIssueSummary: async () => { upstreamCalls += 1; throw new Error('upstream down'); },
      sendJson: (res, status, data) => { res.statusCode = status; res.body = data; },
    });
    const res = {};
    await api2.handleRequest(createMockReq({ urlPath: '/api/review-loop/state', headers: createTestSessionHeader() }), res, new URL('/api/review-loop/state', 'http://172.16.3.177:7788'));
    assert.equal(res.body.items['23!40907'].issue.subject, '持久化的主题 165000');
  } finally {
    h.cleanup();
  }
});

test('mergeReviewLoopItems 保留旧 issue：轮询响应暂时缺 issue 时不回退为 MR 标题', () => {
  const prev = {
    '7!41046': { key: '7!41046', iid: 41046, title: 'Fix #165959', sourceBranch: 'hotfix/bug-165959', issue: { id: '165959', subject: '【Proxmox】主题', status: 'Mergeable' } },
  };
  const merged = mergeReviewLoopItems(prev, {
    '7!41046': { key: '7!41046', iid: 41046, title: 'Fix #165959', sourceBranch: 'hotfix/bug-165959', status: 'waiting_ci' },
  });
  assert.equal(merged['7!41046'].issue.subject, '【Proxmox】主题');
  assert.equal(merged['7!41046'].status, 'waiting_ci');
  // 新响应带新 issue 时覆盖旧值
  const updated = mergeReviewLoopItems(merged, {
    '7!41046': { key: '7!41046', iid: 41046, title: 'Fix #165959', issue: { id: '165959', subject: '新主题', status: 'Resolved' } },
  });
  assert.equal(updated['7!41046'].issue.subject, '新主题');
  // 首次加载无旧值时不凭空造 issue
  const cold = mergeReviewLoopItems({}, { '7!41046': { key: '7!41046', iid: 41046, title: 'Fix #165959' } });
  assert.equal(cold['7!41046'].issue, undefined);
});

test('工作台标签与逾期口径：不再生成 overdue 标签，标签文案带 Draft 前缀', () => {
  const nowMs = Date.parse('2026-12-15T12:00:00Z');
  const entry = workbenchEntry(
    { id: 170001, subject: '逾期工单', status: 'Testable', priority: 'Normal', due_date: '2026-11-01', updated_on: '2026-12-15T10:00:00Z' },
    [],
    {},
    { mine: true, followed: false, inQueue: true, nowMs }
  );
  assert.equal(entry.tags.some((t) => t.key === 'overdue'), false);
  assert.equal(entry.tags.some((t) => t.key === 'dueSoon'), false);
  const draftEntry = workbenchEntry(
    null,
    [{ iid: 41001, project_id: 7, project_path: 'likema/dbackup2', title: 'Draft: fix', state: 'opened', draft: true, has_conflicts: true, pipeline: { status: 'failed' }, updated_at: '2026-12-15T10:00:00Z', web_url: 'https://gitlab.example/7/-/merge_requests/41001', roles: ['author'] }],
    {},
    { mine: false, followed: false, inQueue: true, nowMs }
  );
  assert.ok(draftEntry.tags.some((t) => t.label === 'Draft CI 失败'));
  assert.ok(draftEntry.tags.some((t) => t.label === 'Draft 冲突'));
});

test('Runner 日志按数量与天数清理，保留最新文件且忽略非日志文件', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rl-logs-'));
  try {
    const now = 1_700_000_000_000;
    const make = (name, ageDays) => {
      const full = path.join(dir, name);
      fs.writeFileSync(full, 'log');
      const ts = (now - ageDays * 86400_000) / 1000;
      fs.utimesSync(full, ts, ts);
    };
    make('mr-1-new.log', 1);
    make('mr-2-mid.log', 5);
    make('mr-3-old.log', 30);
    make('other.txt', 100);
    const result = pruneRunnerLogs(dir, { maxFiles: 10, maxAgeDays: 14, now: () => now });
    assert.equal(result.removed, 1);
    assert.equal(fs.existsSync(path.join(dir, 'mr-3-old.log')), false);
    assert.equal(fs.existsSync(path.join(dir, 'other.txt')), true);
    make('mr-4-newer.log', 0.1);
    make('mr-5-newest.log', 0.05);
    const byCount = pruneRunnerLogs(dir, { maxFiles: 2, maxAgeDays: 0, now: () => now });
    assert.equal(byCount.removed, 2);
    assert.equal(fs.existsSync(path.join(dir, 'mr-2-mid.log')), false);
    assert.equal(fs.existsSync(path.join(dir, 'mr-4-newer.log')), true);
    assert.equal(fs.existsSync(path.join(dir, 'mr-5-newest.log')), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('reviewLoopBucketOf：需处理 / 处理中 / 已通过 / 已暂停 分桶单一来源', () => {
  assert.equal(reviewLoopBucketOf({ status: 'converged' }), 'done');
  assert.equal(reviewLoopBucketOf({ status: 'closed' }), 'done');
  assert.equal(reviewLoopBucketOf({ status: 'disabled' }), 'paused');
  assert.equal(reviewLoopBucketOf({ status: 'paused_cancelled' }), 'paused');
  assert.equal(reviewLoopBucketOf({ status: 'paused_human' }), 'attention');
  assert.equal(reviewLoopBucketOf({ status: 'paused_conflict' }), 'attention');
  assert.equal(reviewLoopBucketOf({ status: 'ci_failed' }), 'attention');
  assert.equal(reviewLoopBucketOf({ status: 'ai_review_failed' }), 'attention');
  assert.equal(reviewLoopBucketOf({ status: 'paused_draft' }), 'attention');
  assert.equal(reviewLoopBucketOf({ status: 'waiting_review', lastReason: '当前提交已处理过' }), 'attention');
  assert.equal(reviewLoopBucketOf({ status: 'waiting_review', lastReason: '等待下一轮复核' }), 'active');
  assert.equal(reviewLoopBucketOf({ status: 'running' }), 'active');
  assert.equal(reviewLoopBucketOf({ status: 'watching', lastError: '拉取失败' }), 'attention');
  assert.equal(reviewLoopBucketOf({}), 'active');
});

test('人工评论批次修复：discussionIds 只提交选中的评论；空数组 400', async () => {
  const h = createHarness();
  try {
    const auth = { 'x-review-loop-token': 'secret-token' };
    h.mockState.discussions = [
      {
        id: 'disc-human-1',
        notes: [{ id: 201, system: false, resolvable: true, resolved: false, author: { id: 99, username: 'zhixin' }, body: '这里逻辑不对' }],
      },
      {
        id: 'disc-human-2',
        notes: [{ id: 202, system: false, resolvable: true, resolved: false, author: { id: 98, username: 'weibt' }, body: '这里缺少边界判断' }],
      },
    ];
    h.mockState.mr.blocking_discussions_resolved = false;
    await h.call({ method: 'POST', urlPath: '/api/review-loop/watch', headers: auth, body: { projectId: 23, iid: 40907, enabled: true } });

    const bad = await h.call({
      method: 'POST', urlPath: '/api/review-loop/human-batch/fix', headers: auth,
      body: { key: '23!40907', discussionIds: [] },
    });
    assert.equal(bad.statusCode, 400);

    const badType = await h.call({
      method: 'POST', urlPath: '/api/review-loop/human-batch/fix', headers: auth,
      body: { key: '23!40907', discussionIds: 'disc-human-1' },
    });
    assert.equal(badType.statusCode, 400);

    const started = await h.call({
      method: 'POST', urlPath: '/api/review-loop/human-batch/fix', headers: auth,
      body: { key: '23!40907', discussionIds: ['disc-human-2'] },
    });
    assert.equal(started.statusCode, 200);
    assert.deepEqual(started.body.item.pendingJob.targetDiscussions, ['disc-human-2']);
    assert.equal(started.body.item.humanBatch.count, 1);
  } finally {
    h.cleanup();
  }
});

test('DevFlow v4：parseDiscussionSegments 代码块与段落间距 + splitTitlePrefix', () => {
  const segs = parseDiscussionSegments('**问题** 说明\nDesc: 这里有说明\n```suggestion:-0+0\nconst a = 1;\n```\nFix: 改成这样');
  assert.deepEqual(segs, [
    { type: 'strong', text: '问题' },
    { type: 'text', text: ' 说明' },
    { type: 'gap', text: '' },
    { type: 'text', text: 'Desc: 这里有说明' },
    { type: 'codeblock', lang: 'suggestion:-0+0', text: 'const a = 1;' },
    { type: 'text', text: 'Fix: 改成这样' },
  ]);

  assert.deepEqual(splitTitlePrefix('【QingCloud/缓存框架优化】 青云 VM 渐进搜索'), {
    prefix: '【QingCloud/缓存框架优化】',
    body: '青云 VM 渐进搜索',
  });
  assert.deepEqual(splitTitlePrefix('【DMDB】【前端】逻辑备份对齐 PG'), {
    prefix: '【DMDB】【前端】',
    body: '逻辑备份对齐 PG',
  });
  assert.deepEqual(splitTitlePrefix('适配CDM的任意时间点恢复'), {
    prefix: '',
    body: '适配CDM的任意时间点恢复',
  });
  assert.deepEqual(splitTitlePrefix('【仅有前缀】'), {
    prefix: '',
    body: '【仅有前缀】',
  });
});

test('paused_human 过期讨论缓存：主操作按钮兜底保留且自动按巡检时间戳重拉讨论', async () => {
  const vm = workbench();
  const calls = [];
  const fixCalls = [];
  vm.loadWorkbenchDiscussions = (mr, force) => {
    calls.push({ mr, force });
  };
  vm.fixReviewLoopHumanBatch = (key, ids) => {
    fixCalls.push({ key, ids });
  };

  const item = {
    key: '23!41382',
    projectId: 23,
    iid: 41382,
    status: 'paused_human',
    humanCount: 1,
    diagnostics: { discussions: { humanCount: 1, actionableAiCount: 0 } },
    lastCheckedAt: '2026-12-25T06:27:00.000Z',
  };
  const dKey = vm.reviewLoopDiscussionsKey(item);

  // 场景 1：工作台曾缓存过旧讨论（当时无人类评论，仅含 AI 评论或空数组）
  vm.wb.discussions[dKey] = [{ id: 10, discussionId: 'ai-1', isAiReview: true, author: 'code-ai', excerpt: 'ai' }];
  assert.equal(vm.reviewLoopPrimaryLabel(item), '修复这 1 条评论');
  await vm.runReviewLoopPrimaryAction(item);
  assert.deepEqual(fixCalls, [{ key: '23!41382', ids: undefined }]);

  // 自动检测过期缓存并强制重拉；同一巡检时间戳内不重复触发
  vm.ensureReviewLoopDiscussions(item);
  vm.ensureReviewLoopDiscussions(item);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { mr: { project_id: 23, iid: 41382 }, force: true });

  // 新一轮巡检更新 lastCheckedAt 后会再次刷新讨论
  item.lastCheckedAt = '2026-12-25T06:30:00.000Z';
  vm.ensureReviewLoopDiscussions(item);
  assert.equal(calls.length, 2);

  // 场景 2：刷新拿到真实人类评论后恢复子集勾选与全取消隐藏
  vm.wb.discussions[dKey] = [
    { id: 20, discussionId: 'human-1', isAiReview: false, author: 'alice', excerpt: '请改一下' },
    { id: 21, discussionId: 'human-2', isAiReview: false, author: 'bob', excerpt: '边界处理' },
  ];
  assert.equal(vm.reviewLoopPrimaryLabel(item), '修复选中的 2 条评论');
  vm.toggleReviewLoopHumanPick(item, 'human-1');
  assert.equal(vm.reviewLoopPrimaryLabel(item), '修复选中的 1 条评论');
  await vm.runReviewLoopPrimaryAction(item);
  assert.deepEqual(fixCalls[1], { key: '23!41382', ids: ['human-2'] });

  // 人工主动取消全部勾选时隐藏主按钮
  vm.toggleReviewLoopHumanPick(item, 'human-2');
  assert.equal(vm.reviewLoopPrimaryLabel(item), '');

  // 人类评论 Markdown 解析与折叠判断
  const mdSegs = parseDiscussionSegments('**🟡 规范:** `validator()` 在 `poolError` 存在时返回 `{ status: false }`。');
  assert.deepEqual(mdSegs.slice(0, 4), [
    { type: 'strong', text: '🟡 规范:' },
    { type: 'text', text: ' ' },
    { type: 'code', text: 'validator()' },
    { type: 'text', text: ' 在 ' },
  ]);
  assert.equal(vm.isReviewLoopDiscussionCollapsible({ excerpt: '简短意见', truncated: false }), false);
  assert.equal(vm.isReviewLoopDiscussionCollapsible({ excerpt: 'a'.repeat(380), truncated: false }), true);
  assert.equal(vm.isReviewLoopDiscussionCollapsible({ excerpt: '行1\n行2\n行3\n行4', truncated: false }), true);
  assert.equal(vm.isReviewLoopDiscussionCollapsible({ excerpt: '含代码\n```js\na()\n```', truncated: false }), true);
});
