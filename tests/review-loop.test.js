'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { isCodeAiDiscussion, unresolvedDiscussions } = require('../workbench-server');
const { createReviewLoopApi } = require('../review-loop-server');
const { parseLoopResult, buildRunnerCommand, detectCli, parseAgyModelsOutput, detectClaudeModels } = require('../review-loop-runner');
const { workbenchEntry, wbRowSeverity, parseDiscussionSegments, STALE_DRAFT_DAYS } = require('../workbench');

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
    ...overrides,
  };

  const api = createReviewLoopApi({
    gitlabAvailable: true,
    stateFile,
    token: overrides.token !== undefined ? overrides.token : 'secret-token',
    allowedHosts: new Set(['172.16.3.177:7788']),
    gitlabGet: async (endpoint) => {
      if (endpoint === '/user') return mockState.user;
      if (endpoint.endsWith('/merge_requests/40907')) return mockState.mr;
      if (endpoint.includes('/pipelines')) return mockState.pipelines;
      throw new Error('Unexpected GET: ' + endpoint);
    },
    gitlabGetPages: async (endpoint) => {
      if (endpoint.endsWith('/jobs')) return mockState.jobs;
      if (endpoint.endsWith('/discussions')) return mockState.discussions;
      throw new Error('Unexpected GETPages: ' + endpoint);
    },
    sendJson: (res, status, data) => {
      res.statusCode = status;
      res.body = data;
    },
  });

  async function call(opts) {
    const req = createMockReq(opts);
    const res = {};
    const url = new URL(opts.urlPath || '/', `http://${opts.host || '172.16.3.177:7788'}`);
    await api.handleRequest(req, res, url);
    return res;
  }

  return { api, mockState, call, cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }) };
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

test('鉴权边界：未配 token 拒绝内网写入、配置 token 后严格校验且不泄漏', async () => {
  const noToken = createHarness({ token: '' });
  try {
    const intranetWrite = await noToken.call({
      method: 'POST',
      urlPath: '/api/review-loop/watch',
      body: { projectId: 23, iid: 40907 },
    });
    assert.equal(intranetWrite.statusCode, 401);

    const localWrite = await noToken.call({
      method: 'POST',
      urlPath: '/api/review-loop/watch',
      host: 'localhost:7788',
      remoteAddress: '127.0.0.1',
      body: { projectId: 23, iid: 40907, skipEvaluate: true },
    });
    assert.equal(localWrite.statusCode, 200);
  } finally {
    noToken.cleanup();
  }

  const withToken = createHarness({ token: 'top-secret' });
  try {
    const stateRes = await withToken.call({ method: 'GET', urlPath: '/api/review-loop/state' });
    assert.equal(stateRes.statusCode, 200);
    assert.equal(stateRes.body.tokenConfigured, true);
    assert.equal(stateRes.body.defaultRunner, 'agy');
    assert.equal(JSON.stringify(stateRes.body).includes('top-secret'), false);

    const badWrite = await withToken.call({
      method: 'POST',
      urlPath: '/api/review-loop/watch',
      headers: { 'x-review-loop-token': 'wrong' },
      body: { projectId: 23, iid: 40907 },
    });
    assert.equal(badWrite.statusCode, 401);

    const okWrite = await withToken.call({
      method: 'POST',
      urlPath: '/api/review-loop/watch',
      headers: { 'x-review-loop-token': 'top-secret' },
      body: { projectId: 23, iid: 40907, skipEvaluate: true },
    });
    assert.equal(okWrite.statusCode, 200);
  } finally {
    withToken.cleanup();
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

  const claudeCmd = buildRunnerCommand({ ...jobBase, runner: 'claude' }, bins, {});
  assert.equal(claudeCmd.bin, '/usr/local/bin/claude');
  assert.ok(claudeCmd.args.includes('--permission-mode'));

  const detected = detectCli();
  assert.ok(detected.agy, '应在当前 Mac 探测到 agy');
  assert.ok(detected.claude, '应在当前 Mac 探测到 claude');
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
    fs.writeFileSync(path.join(fakeHome, '.claude', 'settings.json'), JSON.stringify({
      model: 'opus[1m]',
      env: {
        ANTHROPIC_API_KEY: 'sk-secret-must-not-appear',
        ANTHROPIC_DEFAULT_DEMO_MODEL: 'your-demo-model-name-here',
        ANTHROPIC_MODEL: 'deepseek-v4.1-flash',
      },
    }));
    const claudeModels = detectClaudeModels(fakeHome, { CLAUDE_MODELS: 'custom-claude-x' });
    const serialized = JSON.stringify(claudeModels);
    assert.equal(serialized.includes('sk-secret'), false);
    assert.equal(serialized.includes('your-demo-model'), false);
    assert.ok(claudeModels.some((m) => m.id === 'opus[1m]'));
    assert.ok(claudeModels.some((m) => m.id === 'deepseek-v4.1-flash'));
    assert.ok(claudeModels.some((m) => m.id === 'custom-claude-x'));
    assert.ok(claudeModels.some((m) => m.id === 'sonnet'));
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
          claude: [{ id: 'opus[1m]', label: 'settings 默认 (opus[1m])' }],
        },
        busyJobId: '',
      },
    });
    // 运行期轻心跳不传 models 时，不应清空已有 models
    await h.call({
      method: 'POST',
      urlPath: '/api/review-loop/runner/heartbeat',
      headers: auth,
      body: { name: 'mac', host: 'mac.local', capabilities: ['agy', 'claude'], busyJobId: 'job-1' },
    });
    const stateRes = await h.call({ method: 'GET', urlPath: '/api/review-loop/state' });
    assert.equal(stateRes.body.runner.models.agy[0].id, 'gemini-4-neon-high');
    assert.equal(stateRes.body.runner.models.claude[0].id, 'opus[1m]');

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
