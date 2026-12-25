'use strict';

const crypto = require('crypto');
const zlib = require('zlib');
const fs = require('fs');
const path = require('path');
const { isCodeAiDiscussion } = require('./workbench-server');
const { createAuth } = require('./auth');
const { createFileStateStore, migrateState, createKeyedMutex } = require('./state-store');

// 仅 Runner 使用的协议接口：只认 REVIEW_LOOP_TOKEN；
// 其余 /api/review-loop/* （含 pause/cancel/restart 等浏览器控制接口）走管理员会话。
const RUNNER_ENDPOINTS = new Set([
  '/api/review-loop/runner/heartbeat',
  '/api/review-loop/runner/claim',
  '/api/review-loop/runner/report',
  '/api/review-loop/runner/worktree-result',
  '/api/review-loop/runner/worktree-sync-result',
  '/api/review-loop/runner/worktree-clean-result',
]);

const ACTIVE_CI = new Set(['created', 'waiting_for_resource', 'preparing', 'pending', 'running', 'scheduled']);
const FAILED_CI = new Set(['failed', 'canceled']);
const DRAFT_RE = /^\s*(draft:|wip:|\[draft\]|\(draft\))/i;
const VALID_RUNNERS = new Set(['agy', 'claude']);
const MAX_BODY_BYTES = 256 * 1024;
const RUNNER_ONLINE_MS = 90_000;
const MAX_STORED_RUNS = 8;
const RUN_LOG_TAIL_LIMIT = 2000;
const ACTIVE_LOG_TAIL_LIMIT = 4000;

function shortText(value, max) {
  return value == null ? '' : String(value).trim().slice(0, max);
}

function sanitizeChangedFiles(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 80).map((item) => ({
    status: shortText(item?.status, 12),
    path: shortText(item?.path, 300),
  })).filter((item) => item.path);
}

function sanitizeRunCommits(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 8).map((item) => ({
    sha: shortText(item?.sha, 40),
    subject: shortText(item?.subject, 200),
  })).filter((item) => item.sha || item.subject);
}

function mrKey(projectId, iid) {
  return String(projectId) + '!' + String(iid);
}

function normalizeMrKey(raw) {
  return String(raw || '').trim().replace(/^mr:/i, '');
}

function normalizeRunner(value, fallback = 'agy') {
  const name = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return VALID_RUNNERS.has(name) ? name : fallback;
}

function sanitizeModelList(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const id = item && typeof item.id === 'string' ? item.id.trim() : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = typeof item.label === 'string' && item.label.trim() ? item.label.trim() : id;
    out.push({ id: id.slice(0, 120), label: label.slice(0, 160) });
    if (out.length >= 50) break;
  }
  return out;
}

function normalizeMaxRounds(value, fallback = 10) {
  const num = Number(value);
  if (!Number.isInteger(num) || num < 1 || num > 50) return fallback;
  return num;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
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
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          const err = new Error('JSON 请求体必须为对象');
          err.statusCode = 400;
          reject(err);
          return;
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

function isDraftMr(mr) {
  return Boolean(mr?.draft || mr?.work_in_progress || DRAFT_RE.test(String(mr?.title || '')));
}

function hasJobArtifacts(job) {
  if (!job) return false;
  if (job.artifacts_file && typeof job.artifacts_file === 'object') return true;
  return Array.isArray(job.artifacts) && job.artifacts.length > 0;
}

function summarizeJobs(jobs) {
  const list = Array.isArray(jobs) ? jobs : [];
  const latestByName = new Map();
  for (const job of list) {
    if (!job?.name) continue;
    const prev = latestByName.get(job.name);
    if (!prev || Number(job.id) > Number(prev.id)) {
      latestByName.set(job.name, job);
    }
  }
  const otherFailedJob = [...latestByName.values()].find((job) =>
    !['check-html', 'build-html', 'web-ai-review'].includes(job.name)
    && FAILED_CI.has(job.status)
    && !job.allow_failure) || null;
  return {
    checkHtml: latestByName.get('check-html') || null,
    buildHtml: latestByName.get('build-html') || null,
    webAiReview: latestByName.get('web-ai-review') || null,
    otherFailedJob,
  };
}

function discussionBodyHash(note) {
  return crypto.createHash('sha256').update(String(note?.body || '')).digest('hex').slice(0, 20);
}

function discussionThreadHash(notes) {
  const parts = (Array.isArray(notes) ? notes : []).map((note) => [
    note?.id || '',
    note?.author?.id || '',
    note?.resolved === true ? '1' : '0',
    discussionBodyHash(note),
  ].join(':'));
  return crypto.createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 20);
}

function analyzeDiscussions(discussions, currentUserId, aiUser) {
  const unresolved = [];
  for (const discussion of Array.isArray(discussions) ? discussions : []) {
    const notes = (discussion.notes || []).filter((note) => !note.system);
    const first = notes.find((note) => note.resolvable && note.resolved === false);
    if (!first) continue;
    const isAi = isCodeAiDiscussion(first, aiUser);
    const last = notes[notes.length - 1];
    const lastIsCurrentUser = Boolean(currentUserId && last && last.id !== first.id && last.author?.id === currentUserId);
    unresolved.push({
      id: first.id,
      discussionId: discussion.id || '',
      author: first.author?.username || '',
      isAiReview: isAi,
      lastReplyIsCurrentUser: lastIsCurrentUser,
      lastNoteId: last?.id || first.id,
      rootBodyHash: discussionBodyHash(first),
      threadHash: discussionThreadHash(notes),
      threadNotes: notes.map((note) => ({
        id: note.id,
        authorId: note.author?.id || 0,
        author: note.author?.username || '',
        hash: discussionBodyHash(note),
      })),
      excerpt: String(first.body || '').trim().slice(0, 200),
    });
  }
  const humanItems = unresolved.filter((item) => !item.isAiReview);
  const aiItems = unresolved.filter((item) => item.isAiReview);
  const actionableAiItems = aiItems.filter((item) => !item.lastReplyIsCurrentUser);
  return {
    totalCount: unresolved.length,
    humanItems,
    aiItems,
    actionableAiItems,
  };
}

const ISSUE_ID_RE = /(?:^|[^a-z0-9])(?:refs?|fix(?:es|ed)?|close[sd]?|resolves?|bug|task|feature)[-_ ]?#?(\d{3,})/gi;

function extractIssueIds(text, branch) {
  const ids = [];
  const push = (value) => {
    const id = String(value || '').replace(/^#/, '');
    if (/^[1-9]\d{2,14}$/.test(id) && !ids.includes(id)) ids.push(id);
  };
  ISSUE_ID_RE.lastIndex = 0;
  let m;
  const source = String(text || '');
  while ((m = ISSUE_ID_RE.exec(source))) push(m[1]);
  for (const tok of String(branch || '').split(/[^0-9]+/)) {
    if (tok.length >= 3 && tok.length <= 15) push(tok);
  }
  return ids.slice(0, 2);
}

function createReviewLoopApi(deps = {}) {
  const {
    gitlabAvailable = false,
    gitlabGet,
    gitlabGetPages,
    gitlabPut,
    gitlabGetText,
    sendJson,
    redmineGetIssueSummary,
    auth: injectedAuth,
    stateLock = true,
    stateFile = process.env.REVIEW_LOOP_STATE_FILE || path.join(__dirname, '.review-loop-state.json'),
    token = (process.env.REVIEW_LOOP_TOKEN || '').trim(),
    defaultRunner: configuredDefaultRunner = process.env.REVIEW_LOOP_DEFAULT_RUNNER || 'agy',
    defaultMaxRounds: configuredDefaultMaxRounds = process.env.REVIEW_LOOP_MAX_ROUNDS || 10,
    aiUser = (process.env.REVIEW_LOOP_AI_USER || 'code-ai').trim() || 'code-ai',
    pollMs = Math.max(15_000, parseInt(process.env.REVIEW_LOOP_POLL_MS || '120000', 10) || 120_000),
    jobTimeoutMs = Math.max(60_000, parseInt(process.env.REVIEW_LOOP_JOB_TIMEOUT_MS || String(35 * 60_000), 10) || 35 * 60_000),
    issueCacheTtl = Number(process.env.REVIEW_LOOP_ISSUE_TTL_MS) || 60_000,
    now = () => Date.now(),
  } = deps;

  const auth = injectedAuth || createAuth({ runnerToken: token, password: '' });
  const withKeyLock = createKeyedMutex();
  const defaultRunner = normalizeRunner(configuredDefaultRunner, 'agy');
  const defaultMaxRounds = normalizeMaxRounds(configuredDefaultMaxRounds, 10);
  const issueCache = new Map();
  const issueInFlight = new Map();
  const jobTailCache = new Map();
  const ISSUE_CACHE_TTL = Math.max(20, Number(issueCacheTtl) || 60_000);

  function rememberIssueOnItems(id, summary) {
    if (!summary) return;
    let changed = false;
    for (const item of Object.values(state.items)) {
      if (!item || !issueIdsFromEntry(item).includes(id)) continue;
      const prev = item.issue;
      if (prev && prev.id === summary.id && prev.subject === summary.subject
        && prev.status === summary.status && prev.is_closed === summary.is_closed) continue;
      item.issue = summary;
      changed = true;
    }
    if (changed) {
      // 持久化失败（磁盘只读/空间等）不影响本轮响应，下次拉取再存
      try {
        saveState();
      } catch (err) {
        console.error('[review-loop] 保存工单摘要失败: ' + err.message);
      }
    }
  }

  function fetchIssueSummary(id) {
    if (typeof redmineGetIssueSummary !== 'function') return;
    const hit = issueCache.get(id);
    if (hit && now() - hit.at < ISSUE_CACHE_TTL) return;
    if (issueInFlight.has(id)) return;
    const request = Promise.resolve()
      .then(() => redmineGetIssueSummary(id))
      .then((summary) => {
        const prev = issueCache.get(id);
        if (summary) {
          issueCache.set(id, { at: now(), value: summary });
          // 存一份到 state：服务重启后即使缓存已清空，首屏也能直接带上工单主题，不会先闪英文 MR 标题
          rememberIssueOnItems(id, summary);
          return summary;
        }
        // 上游返回空：保留旧值并 15s 后重试；没有旧值则记空并尽快重试，避免反复打满上游
        issueCache.set(id, {
          at: now() - ISSUE_CACHE_TTL + 15_000,
          value: prev && prev.value ? prev.value : null,
        });
        return prev && prev.value ? prev.value : null;
      })
      .catch(() => {
        const prev = issueCache.get(id);
        issueCache.set(id, {
          at: now() - ISSUE_CACHE_TTL + 15_000,
          value: prev && prev.value ? prev.value : null,
        });
        return prev && prev.value ? prev.value : null;
      })
      .finally(() => issueInFlight.delete(id));
    issueInFlight.set(id, request);
    if (issueCache.size > 500) issueCache.delete(issueCache.keys().next().value);
  }

  function issueCleanupForEntry(item) {
    const ids = issueIdsFromEntry(item);
    if (!ids.length) return null;
    let stale = null;
    for (const id of ids) {
      const hit = issueCache.get(id);
      if (hit && now() - hit.at < ISSUE_CACHE_TTL) {
        if (hit.value) return { ...hit.value };
        continue;
      }
      // 缓存过期：先用旧值顶着（避免 state 里 issue 短暂缺失，前端标题回退成 MR 标题闪一下），同时后台刷新
      if (hit && hit.value && !stale) stale = hit.value;
      fetchIssueSummary(id);
    }
    return stale ? { ...stale } : null;
  }

  function warmIssueCache() {
    for (const item of Object.values(state.items)) {
      for (const id of issueIdsFromEntry(item)) fetchIssueSummary(id);
    }
  }

  async function warmIssueCacheAndWait(waitMs = 1500) {
    // 只对“从未取到过”的工单等结果（如服务刚重启）；已有旧值（哪怕过期）直接返回，后台刷新即可
    const missing = [];
    const seen = new Set();
    for (const item of Object.values(state.items)) {
      for (const id of issueIdsFromEntry(item)) {
        if (seen.has(id)) continue;
        seen.add(id);
        const hit = issueCache.get(id);
        if (hit) continue;
        missing.push(id);
      }
    }
    for (const id of seen) fetchIssueSummary(id);
    const pending = missing.map((id) => issueInFlight.get(id)).filter(Boolean);
    if (!pending.length) return;
    let timer;
    try {
      await Promise.race([
        Promise.allSettled(pending),
        new Promise((resolve) => {
          timer = setTimeout(resolve, waitMs);
          if (typeof timer.unref === 'function') timer.unref();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  let state = null;
  let stateStore = null;
  let pollTimer = null;
  let polling = false;

  function defaultRunnerControl() {
    return {
      paused: false,
      restartRequestedAt: '',
      cancelJobId: '',
    };
  }

  function initializeState() {
    if (stateLock) {
      stateStore = createFileStateStore({ stateFile, defaultMaxRounds, now, logger: console });
      state = stateStore.init();
      return state;
    }
    try {
      const text = fs.readFileSync(stateFile, 'utf8');
      const parsed = JSON.parse(text);
      state = migrateState(parsed, { defaultMaxRounds }).state;
    } catch {
      // 首次运行、文件不存在，或调用方显式关闭了文件锁（如只读/测试 harness）
      state = {
        schemaVersion: 2,
        items: {},
        runner: null,
        runnerControl: defaultRunnerControl(),
        defaults: { maxRounds: defaultMaxRounds },
      };
    }
    return state;
  }

  function saveState() {
    if (stateStore) {
      stateStore.save(state);
      return;
    }
    const dir = path.dirname(stateFile);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = stateFile + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, stateFile);
  }

  state = initializeState();

  function publicRunnerState() {
    const control = state.runnerControl || defaultRunnerControl();
    if (!state.runner) {
      return {
        online: false,
        name: '',
        host: '',
        pid: null,
        startedAt: null,
        capabilities: [],
        worktrees: [],
        models: { agy: [], claude: [] },
        defaultModels: { agy: '', claude: '' },
        busyJobId: '',
        lastSeenAt: null,
        paused: Boolean(control.paused),
        restartPending: Boolean(control.restartRequestedAt),
        cancelJobId: control.cancelJobId || '',
      };
    }
    const lastSeenMs = Date.parse(state.runner.lastSeenAt || '') || 0;
    return {
      models: { agy: [], claude: [] },
      defaultModels: { agy: '', claude: '' },
      ...state.runner,
      online: Boolean(lastSeenMs && now() - lastSeenMs <= RUNNER_ONLINE_MS),
      paused: Boolean(control.paused),
      restartPending: Boolean(control.restartRequestedAt),
      cancelJobId: control.cancelJobId || '',
    };
  }

  function buildRunRecord(entry, body, stamp) {
    const active = entry.activeRun && typeof entry.activeRun === 'object' ? entry.activeRun : {};
    const extra = body.run && typeof body.run === 'object' ? body.run : {};
    const startedAt = shortText(extra.startedAt, 40) || shortText(active.startedAt, 40) || stamp;
    const finishedAt = shortText(extra.finishedAt, 40) || stamp;
    const startMs = Date.parse(startedAt) || 0;
    const endMs = Date.parse(finishedAt) || 0;
    let durationMs = Number(extra.durationMs);
    if (!Number.isFinite(durationMs) || durationMs < 0) {
      durationMs = startMs && endMs ? Math.max(0, endMs - startMs) : 0;
    }
    const pidRaw = Number(extra.pid != null ? extra.pid : active.pid);
    const exitRaw = extra.exitCode == null ? NaN : Number(extra.exitCode);
    return {
      runId: shortText(active.runId || extra.runId || body.jobId, 80),
      jobId: shortText(active.jobId || body.jobId, 80),
      round: Number(active.round) || 0,
      runner: normalizeRunner(extra.runner || active.runner || entry.runner, defaultRunner),
      model: shortText(extra.model || active.model || entry.model, 120),
      resultStatus: shortText(body.status, 24) || 'paused',
      blocker: shortText(body.blocker, 40),
      reason: shortText(entry.lastReason, 300),
      startedAt,
      finishedAt,
      durationMs: Math.min(Math.round(durationMs), 86_400_000),
      pid: Number.isInteger(pidRaw) && pidRaw > 0 ? pidRaw : null,
      exitCode: Number.isInteger(exitRaw) ? exitRaw : null,
      beforeHead: shortText(extra.beforeHead, 64),
      afterHead: shortText(extra.afterHead, 64),
      worktreePath: shortText(extra.worktreePath || active.worktreePath, 300),
      cwd: shortText(extra.cwd || active.cwd, 300),
      command: shortText(extra.command || active.command, 500),
      logPath: shortText(extra.logPath || active.logPath, 300),
      dirtyAfter: Boolean(extra.dirtyAfter),
      dirtyFiles: Array.isArray(extra.dirtyFiles) ? extra.dirtyFiles.slice(0, 20).map((line) => shortText(line, 200)).filter(Boolean) : [],
      changedFiles: sanitizeChangedFiles(extra.changedFiles),
      diffStat: shortText(extra.diffStat, 200),
      commits: sanitizeRunCommits(extra.commits),
      logTail: typeof body.logTail === 'string' ? body.logTail.slice(-RUN_LOG_TAIL_LIMIT) : '',
    };
  }

  function publicHumanBatch(batch) {
    if (!batch || typeof batch !== 'object') return null;
    const items = Array.isArray(batch.items) ? batch.items : [];
    return {
      stage: shortText(batch.stage, 30) || 'queued',
      count: items.length,
      authors: [...new Set(items.map((item) => shortText(item.author, 80)).filter(Boolean))],
      createdAt: shortText(batch.createdAt, 40),
      pushedAt: shortText(batch.pushedAt, 40),
      afterHeadSha: shortText(batch.afterHeadSha, 64),
    };
  }

  function sanitizeItem(item) {
    if (!item) return null;
    const copy = { ...item };
    if (copy.humanBatch) copy.humanBatch = publicHumanBatch(copy.humanBatch);
    if (copy.pendingJob && typeof copy.pendingJob === 'object') {
      const pending = { ...copy.pendingJob };
      if (Array.isArray(pending.targetDiscussions)) {
        pending.targetDiscussions = pending.targetDiscussions
          .map((target) => shortText(target?.discussionId, 120))
          .filter(Boolean);
      }
      copy.pendingJob = pending;
    }
    if (copy.activeRun && typeof copy.activeRun === 'object') {
      const active = { ...copy.activeRun };
      delete active.targetDiscussions;
      copy.activeRun = active;
    }
    return copy;
  }

  function sanitizeHumanBatch(batch) {
    if (!batch || typeof batch !== 'object') return null;
    const items = (Array.isArray(batch.items) ? batch.items : []).map((item) => ({
      discussionId: shortText(item.discussionId, 120),
      rootNoteId: item.rootNoteId || 0,
      lastNoteId: item.lastNoteId || 0,
      author: shortText(item.author, 80),
      rootBodyHash: shortText(item.rootBodyHash, 40),
      threadHash: shortText(item.threadHash, 40),
      threadNotes: (Array.isArray(item.threadNotes) ? item.threadNotes : []).slice(0, 80).map((note) => ({
        id: note.id || 0,
        authorId: note.authorId || 0,
        author: shortText(note.author, 80),
        hash: shortText(note.hash, 40),
      })).filter((note) => note.id && note.hash),
      excerpt: shortText(item.excerpt, 240),
    })).filter((item) => item.discussionId && item.threadHash);
    if (!items.length) return null;
    return {
      jobId: shortText(batch.jobId, 80),
      stage: shortText(batch.stage, 30) || 'queued',
      headSha: shortText(batch.headSha, 64),
      afterHeadSha: shortText(batch.afterHeadSha, 64),
      createdAt: shortText(batch.createdAt, 40),
      pushedAt: shortText(batch.pushedAt, 40),
      reviewPipelineId: batch.reviewPipelineId || null,
      reviewJobId: batch.reviewJobId || null,
      items,
    };
  }

  function humanBatchFromJob(job, stage = 'queued') {
    if (!job || !Array.isArray(job.targetDiscussions) || !job.targetDiscussions.length) return null;
    return sanitizeHumanBatch({
      jobId: job.jobId,
      stage,
      headSha: job.headSha,
      createdAt: job.createdAt,
      items: job.targetDiscussions,
    });
  }

  function buildPendingJob(entry, { jobId, headSha, stamp, runner, round, maxRounds, aiCount = 0, humanBatch = false, targetDiscussions = [] }) {
    return {
      jobId,
      mrKey: entry.key,
      projectId: entry.projectId,
      projectPath: entry.projectPath,
      iid: entry.iid,
      title: entry.title,
      webUrl: entry.webUrl,
      sourceBranch: entry.sourceBranch,
      targetBranch: entry.targetBranch,
      headSha,
      runner,
      model: entry.model || '',
      round,
      maxRounds,
      aiCount: Number(aiCount) || 0,
      humanBatch: Boolean(humanBatch),
      targetDiscussions: Array.isArray(targetDiscussions) ? targetDiscussions : [],
      createdAt: stamp,
    };
  }

  function batchTargetsFromStats(stats) {
    const seen = new Set();
    return [...(stats.humanItems || []), ...(stats.actionableAiItems || [])]
      .filter((item) => {
        if (!item?.discussionId || !item.threadHash || seen.has(item.discussionId)) return false;
        seen.add(item.discussionId);
        return true;
      })
      .map((item) => ({
        discussionId: item.discussionId,
        rootNoteId: item.id,
        lastNoteId: item.lastNoteId,
        author: item.author,
        rootBodyHash: item.rootBodyHash,
        threadHash: item.threadHash,
        threadNotes: item.threadNotes,
        excerpt: item.excerpt,
      }));
  }

  function validateHumanBatchThreads(batch, discussionsRaw, currentUserId, { allowNewReplies = false } = {}) {
    const items = Array.isArray(batch?.items) ? batch.items : [];
    if (!items.length) return { ok: false, reason: '未解决评论批次为空' };
    const currentStats = analyzeDiscussions(Array.isArray(discussionsRaw) ? discussionsRaw : [], currentUserId, aiUser);
    const unresolvedByDiscussion = new Map(
      [...currentStats.humanItems, ...currentStats.aiItems].map((item) => [item.discussionId, item])
    );
    const unresolvedTargets = [];
    for (const target of items) {
      const current = unresolvedByDiscussion.get(target.discussionId);
      if (!current) {
        if (!allowNewReplies) return { ok: false, reason: `讨论 ${target.discussionId} 已解决或不存在` };
        continue;
      }
      const expectedNotes = Array.isArray(target.threadNotes) ? target.threadNotes : [];
      const currentNotes = Array.isArray(current.threadNotes) ? current.threadNotes : [];
      if (expectedNotes.length > currentNotes.length) {
        return { ok: false, reason: `讨论 ${target.discussionId} 的历史回复已变化` };
      }
      for (let i = 0; i < expectedNotes.length; i += 1) {
        const expected = expectedNotes[i];
        const actual = currentNotes[i];
        if (!actual || String(actual.id) !== String(expected.id)
          || Number(actual.authorId) !== Number(expected.authorId)
          || actual.hash !== expected.hash) {
          return { ok: false, reason: `讨论 ${target.discussionId} 的评论内容已变化` };
        }
      }
      const added = currentNotes.slice(expectedNotes.length);
      if (!allowNewReplies && added.length) {
        return { ok: false, reason: `讨论 ${target.discussionId} 出现新回复` };
      }
      if (allowNewReplies) {
        const runnerReplied = added.some((note) => currentUserId && Number(note.authorId) === Number(currentUserId));
        if (!runnerReplied) return { ok: false, reason: `讨论 ${target.discussionId} 缺少本轮 Runner 回复` };
        // 复审就绪后，目标线程内人工 Reviewer 的确认/追加回复不应阻止自动关闭；
        // 批次外新增的普通讨论不会进入这里，仍由人工处理，不会被误关闭。
      }
      unresolvedTargets.push(current);
    }
    return { ok: true, unresolvedTargets };
  }


  function issueIdsFromEntry(item) {
    if (!item) return [];
    if (Array.isArray(item.issueIds) && item.issueIds.length) return item.issueIds;
    return extractIssueIds(item.title, item.sourceBranch);
  }

  function buildPublicState() {
    const items = {};
    for (const [key, item] of Object.entries(state.items)) {
      const cleanup = issueCleanupForEntry(item);
      const copy = sanitizeItem(item);
      if (cleanup) copy.issue = cleanup;
      items[key] = copy;
    }
    return {
      authEnabled: auth.authEnabled(),
      runnerAuthConfigured: auth.runnerAuthConfigured(),
      defaultRunner,
      defaultMaxRounds,
      aiUser,
      runner: publicRunnerState(),
      items,
    };
  }

  async function currentGitLabUserId() {
    try {
      const user = await gitlabGet('/user');
      return user?.id || null;
    } catch {
      return null;
    }
  }

  function applyTimedOutRunningJob(entry) {
    if (entry.status !== 'running' || !entry.startedAt) return false;
    const startedMs = Date.parse(entry.startedAt) || 0;
    if (!startedMs || now() - startedMs <= jobTimeoutMs) return false;
    if (entry.humanBatch && entry.humanBatch.jobId === entry.activeJobId) entry.humanBatch = null;
    entry.status = 'paused_timeout';
    entry.lastReason = 'Mac Runner 执行超时未回报，已自动暂停';
    entry.activeJobId = '';
    entry.activeRun = null;
    entry.pendingJob = null;
    entry.updatedAt = new Date(now()).toISOString();
    return true;
  }

  async function fetchFailedJobTail(projectId, jobId) {
    if (!gitlabAvailable || typeof gitlabGetText !== 'function' || !jobId) return '';
    const cacheKey = String(projectId) + ':' + String(jobId);
    const cached = jobTailCache.get(cacheKey);
    if (cached && cached.expiresAt > now()) return cached.text;
    try {
      const trace = await gitlabGetText(`/projects/${encodeURIComponent(projectId)}/jobs/${encodeURIComponent(jobId)}/trace`);
      const lines = String(trace || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      const tail = lines.slice(-3).join('\n').slice(0, 300);
      jobTailCache.set(cacheKey, { text: tail, expiresAt: now() + 60_000 });
      return tail;
    } catch {
      jobTailCache.set(cacheKey, { text: '', expiresAt: now() + 60_000 });
      return '';
    }
  }

  async function evaluateManagedMr(entry, { forceDispatch = false, fixHumanComments = false, humanDiscussionIds = null } = {}) {
    if (!entry) return null;
    if (applyTimedOutRunningJob(entry)) {
      saveState();
      return entry;
    }
    if (entry.status === 'running' && !forceDispatch) {
      return entry;
    }
    if (entry.status === 'queued' && entry.pendingJob?.humanBatch) {
      return entry;
    }
    if (['paused_no_worktree', 'paused_stale_worktree', 'paused_dirty_worktree'].includes(entry.status) && !forceDispatch) {
      return entry;
    }
    if (!entry.enabled && !forceDispatch) {
      return entry;
    }
    if (!gitlabAvailable || typeof gitlabGet !== 'function') {
      entry.lastError = 'GitLab 未配置';
      entry.updatedAt = new Date(now()).toISOString();
      saveState();
      return entry;
    }

    const stamp = new Date(now()).toISOString();
    entry.lastCheckedAt = stamp;
    entry.lastError = '';

    const projectEnc = encodeURIComponent(entry.projectId);
    let mr;
    try {
      mr = await gitlabGet(`/projects/${projectEnc}/merge_requests/${entry.iid}`);
    } catch (err) {
      throw err;
    }
    entry.title = mr.title || entry.title;
    entry.webUrl = mr.web_url || entry.webUrl;
    entry.sourceBranch = mr.source_branch || entry.sourceBranch;
    entry.targetBranch = mr.target_branch || entry.targetBranch;
    entry.issueIds = extractIssueIds(mr.title || entry.title, mr.source_branch || entry.sourceBranch);
    const headSha = mr.diff_refs?.head_sha || mr.sha || '';
    entry.headSha = headSha;
    entry.draft = isDraftMr(mr);

    if (mr.state !== 'opened') {
      entry.status = 'closed';
      entry.enabled = false;
      entry.pendingJob = null;
      entry.diagnostics = null;
      entry.blockers = [];
      entry.lastReason = `MR 已处于 ${mr.state} 状态，已停止跟进`;
      entry.updatedAt = stamp;
      saveState();
      return entry;
    }

    const pipelinesPromise = gitlabGet(`/projects/${projectEnc}/merge_requests/${entry.iid}/pipelines`, {
      per_page: 10,
      sort: 'desc',
    });
    const discussionsPromise = gitlabGetPages(`/projects/${projectEnc}/merge_requests/${entry.iid}/discussions`).catch(() => null);
    const userIdPromise = currentGitLabUserId();

    const [pipelines, discussionsRaw, userId] = await Promise.all([
      pipelinesPromise,
      discussionsPromise,
      userIdPromise,
    ]);

    const matchedPipeline = (Array.isArray(pipelines) ? pipelines : []).find((p) => !headSha || p.sha === headSha) || null;
    entry.pipelineId = matchedPipeline?.id || null;
    entry.pipelineStatus = matchedPipeline?.status || '';

    const jobs = matchedPipeline
      ? await gitlabGetPages(`/projects/${projectEnc}/pipelines/${matchedPipeline.id}/jobs`)
      : [];
    const { checkHtml, buildHtml, webAiReview, otherFailedJob } = summarizeJobs(jobs);
    const coreJobs = [checkHtml, buildHtml].filter(Boolean);
    const coreFailedJob = coreJobs.find((j) => FAILED_CI.has(j.status)) || null;
    const coreActive = coreJobs.some((j) => ACTIVE_CI.has(j.status));
    const coreStatus = coreFailedJob
      ? 'failed'
      : coreActive
        ? 'running'
        : coreJobs.length > 0 && coreJobs.every((j) => j.status === 'success')
          ? 'success'
          : (coreJobs.length ? coreJobs[0].status : 'none');

    const aiReviewSkipped = Boolean(entry.draft && webAiReview?.status === 'success' && !hasJobArtifacts(webAiReview));
    const aiReviewFailed = Boolean(webAiReview && FAILED_CI.has(webAiReview.status));
    const aiReviewActive = Boolean(webAiReview && ACTIVE_CI.has(webAiReview.status));
    const pipelineFailedOther = !coreFailedJob && !otherFailedJob && !aiReviewFailed
      && matchedPipeline?.status === 'failed';
    const pipelineFailedJob = coreFailedJob
      || otherFailedJob
      || (pipelineFailedOther ? { name: 'pipeline', web_url: matchedPipeline?.web_url || '' } : null);

    const mergeStatus = String(mr.detailed_merge_status || mr.merge_status || '').toLowerCase();
    const mergeConflict = Boolean(mr.has_conflicts)
      || ['conflict', 'need_rebase', 'cannot_be_merged'].includes(mergeStatus);
    const conflictTitle = mergeStatus === 'need_rebase' ? 'MR 需要 rebase（无法快进合并）' : 'MR 存在合并冲突';
    entry.mergeStatus = mergeStatus;

    let stats = analyzeDiscussions(Array.isArray(discussionsRaw) ? discussionsRaw : [], userId, aiUser);
    let discussions = Array.isArray(discussionsRaw) ? discussionsRaw : [];
    const discussionsAvailable = Array.isArray(discussionsRaw);
    const coreAllSuccess = coreJobs.length > 0 && coreJobs.every((j) => j.status === 'success');
    const aiReviewSuccess = Boolean(webAiReview && webAiReview.status === 'success' && !aiReviewSkipped);
    let batchAutoCloseNote = '';
    if (entry.humanBatch && entry.humanBatch.stage === 'waiting_review') {
      const batch = sanitizeHumanBatch(entry.humanBatch);
      if (!batch) {
        entry.humanBatch = null;
      } else if (!batch.afterHeadSha || headSha !== batch.afterHeadSha) {
        entry.humanBatch = null;
        entry.lastError = `评论批次推送后的提交已变化（当前 ${headSha.slice(0, 7)}），自动关闭已取消，请重新确认`;
      } else if (!discussionsAvailable || !userId) {
        // 讨论列表或当前账号信息暂时读取失败时保留 waiting_review，交给下次巡检重试，避免误清批次。
      } else {
        const reviewReady = !entry.draft && !mergeConflict && Boolean(matchedPipeline)
          && !coreFailedJob && !otherFailedJob && !pipelineFailedOther && !aiReviewFailed && !aiReviewSkipped
          && !coreActive && !aiReviewActive && aiReviewSuccess && hasJobArtifacts(webAiReview);
        if (reviewReady) {
          const check = validateHumanBatchThreads(batch, discussions, userId, { allowNewReplies: true });
          if (!check.ok) {
            entry.humanBatch = null;
            entry.lastError = `本轮未解决评论批次未能自动关闭：${check.reason}`;
          } else if (typeof gitlabPut !== 'function') {
            entry.humanBatch = null;
            entry.lastError = '当前服务未配置 GitLab 写权限，无法自动关闭评论批次';
          } else {
            try {
              const resolvedIds = [];
              for (const item of check.unresolvedTargets) {
                await gitlabPut(`/projects/${projectEnc}/merge_requests/${entry.iid}/discussions/${encodeURIComponent(item.discussionId)}?resolved=true`, { resolved: true });
                resolvedIds.push(item.discussionId);
              }
              entry.humanBatch = null;
              let refreshed = null;
              try {
                refreshed = await gitlabGetPages(`/projects/${projectEnc}/merge_requests/${entry.iid}/discussions`);
              } catch {
                refreshed = null;
              }
              if (Array.isArray(refreshed)) {
                discussions = refreshed;
              } else {
                const resolvedSet = new Set(resolvedIds);
                discussions = discussions.map((discussion) => {
                  if (!resolvedSet.has(discussion.id)) return discussion;
                  return {
                    ...discussion,
                    notes: (discussion.notes || []).map((note) => (note.resolvable ? { ...note, resolved: true } : note)),
                  };
                });
              }
              stats = analyzeDiscussions(discussions, userId, aiUser);
              if (stats.totalCount === 0) mr.blocking_discussions_resolved = true;
              batchAutoCloseNote = resolvedIds.length ? `复审通过，已自动关闭本批 ${resolvedIds.length} 条评论` : '';
            } catch (err) {
              entry.humanBatch = null;
              entry.lastError = `自动关闭评论批次失败：${err.message}`;
            }
          }
        }
      }
    }
    if (discussionsAvailable) {
      entry.aiCount = stats.aiItems.length;
      entry.humanCount = stats.humanItems.length;
      entry.actionableAiCount = stats.actionableAiItems.length;
    }
    const humanAuthors = [...new Set(stats.humanItems.map((item) => item.author).filter(Boolean))];

    const failedJobId = pipelineFailedJob?.id || null;
    const failedJobTail = failedJobId ? await fetchFailedJobTail(entry.projectId, failedJobId) : '';
    entry.diagnostics = {
      coreCi: {
        status: pipelineFailedJob ? 'failed' : coreStatus,
        failedJobName: pipelineFailedJob?.name || '',
        failedJobUrl: pipelineFailedJob?.web_url || '',
        failedJobId,
        failedJobTail,
      },
      aiReviewJob: {
        status: aiReviewSkipped ? 'skipped_draft' : (webAiReview?.status || 'none'),
        name: webAiReview?.name || 'web-ai-review',
        url: webAiReview?.web_url || '',
        allowFailure: Boolean(webAiReview?.allow_failure),
        hasArtifacts: hasJobArtifacts(webAiReview),
      },
      discussions: {
        available: discussionsAvailable,
        total: stats.totalCount,
        aiCount: stats.aiItems.length,
        actionableAiCount: stats.actionableAiItems.length,
        humanCount: stats.humanItems.length,
        humanAuthors,
      },
      merge: {
        status: mergeStatus,
        conflict: mergeConflict,
      },
    };

    const blockers = [];
    if (coreFailedJob) {
      blockers.push({
        code: 'core_ci_failed',
        severity: 'danger',
        title: `代码 CI 失败（${coreFailedJob.name}）`,
        url: coreFailedJob.web_url || matchedPipeline?.web_url || '',
        hint: '先修复代码检查或构建失败并重新推送',
      });
    }
    if (otherFailedJob) {
      blockers.push({
        code: 'pipeline_failed',
        severity: 'danger',
        title: `流水线失败（${otherFailedJob.name}）`,
        url: otherFailedJob.web_url || matchedPipeline?.web_url || '',
        hint: '查看失败 job，修复并重新推送后继续',
      });
    }
    if (pipelineFailedOther) {
      blockers.push({
        code: 'pipeline_failed',
        severity: 'danger',
        title: '流水线失败',
        url: matchedPipeline?.web_url || '',
        hint: '查看流水线日志，修复后继续',
      });
    }
    if (mergeConflict) {
      blockers.push({
        code: 'merge_conflict',
        severity: 'danger',
        title: conflictTitle,
        url: entry.webUrl || mr.web_url || '',
        hint: '在 MR 中解决冲突或 rebase 后会自动继续',
      });
    }
    if (aiReviewFailed) {
      blockers.push({
        code: 'ai_review_failed',
        severity: 'attention',
        title: `AI 审查任务异常（${webAiReview.name} ${webAiReview.status}）`,
        url: webAiReview.web_url || matchedPipeline?.web_url || '',
        hint: '点击查看 web-ai-review 日志，必要时在 GitLab 手动重试该 job',
      });
    }
    if (aiReviewSkipped) {
      blockers.push({
        code: 'draft_skipped',
        severity: 'attention',
        title: 'Draft MR 已被 draft-gate 跳过 AI 审查',
        url: entry.webUrl || '',
        hint: '去掉 Draft 标记并触发新流水线后继续跟进',
      });
    }
    if (discussionsAvailable && stats.humanItems.length > 0) {
      const humanBatch = entry.humanBatch ? sanitizeHumanBatch(entry.humanBatch) : null;
      blockers.push({
        code: 'human_discussions',
        severity: 'danger',
        title: `存在 ${stats.humanItems.length} 条人类 Reviewer 未解决评论${humanAuthors.length ? `（${humanAuthors.map((a) => '@' + a).join('、')}）` : ''}`,
        url: entry.webUrl || '',
        hint: humanBatch ? '已请求 AI 修复当前未解决评论批次；执行后仍需等待复审闭环' : '需人工回复或解决人类评论后，AI 才会继续自动处理',
      });
    }
    entry.blockers = blockers;

    // Draft 属于硬拦截：不管 web-ai-review 是否被 draft-gate 跳过、是否已有产物，
    // 都必须在服务端先停下，不能派给 Runner 后在脏 worktree 检查等环节才暴露。
    if (entry.draft) {
      entry.status = 'paused_draft';
      entry.pendingJob = null;
      entry.lastReason = 'MR 仍为 Draft，已暂停跟进；移除 Draft 标记后会自动继续';
      entry.updatedAt = stamp;
      saveState();
      return entry;
    }

    // MR 与目标分支冲突 / 需要 rebase 时同样硬拦截：不派单、不判收敛。
    if (mergeConflict) {
      entry.status = 'paused_conflict';
      entry.pendingJob = null;
      entry.lastReason = `${conflictTitle}，已暂停跟进；解决后自动继续`;
      entry.updatedAt = stamp;
      saveState();
      return entry;
    }

    if (!matchedPipeline) {
      entry.status = 'waiting_pipeline';
      entry.pendingJob = null;
      entry.lastReason = blockers.length
        ? `等待当前 HEAD 创建流水线；${blockers.map((b) => b.title).join('；')}`
        : '等待当前 HEAD 创建流水线';
      entry.updatedAt = stamp;
      saveState();
      return entry;
    }

    if (coreFailedJob || otherFailedJob || pipelineFailedOther) {
      entry.status = 'ci_failed';
      entry.pendingJob = null;
      entry.lastReason = blockers.map((b) => b.title).join('；');
      entry.updatedAt = stamp;
      saveState();
      return entry;
    }

    // web-ai-review 已成功且未解决讨论已清零时直接判定收敛，
    // 不因 check-e2e 等与评审无关的流水线 job 仍在运行而滞留在 waiting_ci；
    // 但任一必过 job 失败都必须先停在 ci_failed，不能判收敛。
    const earlyConverged = coreAllSuccess && aiReviewSuccess && !otherFailedJob && !pipelineFailedOther
      && discussionsAvailable && stats.totalCount === 0 && mr.blocking_discussions_resolved !== false;

    if ((ACTIVE_CI.has(matchedPipeline.status) && !earlyConverged) || coreActive || aiReviewActive) {
      entry.status = 'waiting_ci';
      entry.pendingJob = null;
      entry.lastReason = aiReviewActive
        ? 'web-ai-review 审查中'
        : '前置 CI（check-html / build-html）运行中';
      entry.updatedAt = stamp;
      saveState();
      return entry;
    }

    if (aiReviewFailed) {
      entry.status = 'ai_review_failed';
      entry.pendingJob = null;
      entry.lastReason = blockers.map((b) => b.title).join('；');
      entry.updatedAt = stamp;
      saveState();
      return entry;
    }

    if (aiReviewSkipped) {
      entry.status = 'paused_draft';
      entry.pendingJob = null;
      entry.lastReason = blockers.map((b) => b.title).join('；');
      entry.updatedAt = stamp;
      saveState();
      return entry;
    }

    if (!discussionsAvailable) {
      throw new Error('无法拉取 MR 讨论列表');
    }

    if (entry.humanBatch && entry.humanBatch.stage === 'waiting_review') {
      if (!entry.humanBatch.afterHeadSha || headSha === entry.humanBatch.afterHeadSha) {
        entry.status = 'waiting_review';
        entry.pendingJob = null;
        entry.lastReason = batchAutoCloseNote || '评论批次已推送，等待 web-ai-review 复审后自动关闭';
        entry.updatedAt = stamp;
        saveState();
        return entry;
      }
    }

    if (fixHumanComments) {
      const snapshot = analyzeDiscussions(discussions, userId, aiUser);
      const picked = Array.isArray(humanDiscussionIds) && humanDiscussionIds.length
        ? new Set(humanDiscussionIds.map((v) => String(v || '').trim()).filter(Boolean))
        : null;
      const humanItems = picked ? snapshot.humanItems.filter((item) => picked.has(item.discussionId)) : snapshot.humanItems;
      const targets = batchTargetsFromStats({ ...snapshot, humanItems });
      if (targets.length) {
        const jobId = 'job-' + crypto.randomUUID().slice(0, 12);
        const runner = normalizeRunner(entry.runner, defaultRunner);
        const job = buildPendingJob(entry, {
          jobId,
          headSha,
          stamp,
          runner,
          round: entry.round + 1,
          maxRounds: entry.maxRounds,
          aiCount: snapshot.actionableAiItems.length,
          humanBatch: true,
          targetDiscussions: targets,
        });
        const batch = humanBatchFromJob(job, 'queued');
        entry.status = 'queued';
        entry.pendingJob = job;
        entry.humanBatch = batch;
        entry.lastReason = `已提交未解决评论批次（${targets.length} 条），等待 Runner 修复并复审后自动关闭`;
        entry.updatedAt = stamp;
        saveState();
        return entry;
      }
    }

    if (stats.totalCount === 0 && mr.blocking_discussions_resolved !== false) {
      entry.status = 'converged';
      entry.pendingJob = null;
      entry.blockers = [];
      entry.lastReason = `${batchAutoCloseNote ? batchAutoCloseNote + '；' : ''}未解决讨论已清零，AI Review 已收敛`;
      entry.updatedAt = stamp;
      saveState();
      return entry;
    }

    if (stats.humanItems.length > 0) {
      entry.status = 'paused_human';
      entry.pendingJob = null;
      entry.lastReason = entry.lastError || blockers.map((b) => b.title).join('；');
      entry.updatedAt = stamp;
      saveState();
      return entry;
    }

    if (stats.actionableAiItems.length === 0) {
      entry.pendingJob = null;
      const keepsRebuttal = entry.status === 'paused_rebutted'
        && entry.lastDispatchedSha && entry.lastDispatchedSha === headSha;
      const reviewFinishedWithoutClosing = Boolean(webAiReview && webAiReview.status === 'success' && !aiReviewSkipped)
        && stats.aiItems.length > 0;
      if (keepsRebuttal) {
        // 纯反驳已回复并回读，保持等待人工确认，不被巡检覆盖
      } else if (reviewFinishedWithoutClosing) {
        entry.status = 'paused_confirm_resolve';
        entry.lastReason = `web-ai-review 已结束，仍有 ${stats.aiItems.length} 条 ${aiUser} 讨论已回复但未关闭，请确认后关闭讨论`;
      } else {
        entry.status = 'waiting_review';
        entry.lastReason = stats.aiItems.length > 0
          ? `剩余 ${stats.aiItems.length} 条 ${aiUser} 讨论已回复，等待下轮复核或人工确认`
          : 'MR 存在未解决阻塞状态，等待 GitLab 同步';
      }
      entry.updatedAt = stamp;
      saveState();
      return entry;
    }

    if (!forceDispatch && entry.round >= entry.maxRounds) {
      entry.status = 'paused_max_rounds';
      entry.pendingJob = null;
      entry.lastReason = `已达到最大自动轮数上限（${entry.round}/${entry.maxRounds}），暂停交由人工确认`;
      entry.updatedAt = stamp;
      saveState();
      return entry;
    }

    const latestRun = Array.isArray(entry.runs) ? entry.runs[0] : null;
    const latestWasPreflight = latestRun && latestRun.resultStatus === 'paused'
      && ['dirty_worktree', 'no_worktree', 'stale_worktree', 'runner_error'].includes(latestRun.blocker);
    if (!forceDispatch && entry.round === 0 && latestWasPreflight && entry.lastDispatchedSha && entry.lastDispatchedSha === headSha) {
      // 旧版本在认领时误写 lastDispatchedSha，预检暂停后被当成“已处理过”永久卡住；这里自动恢复为可重试
      entry.lastDispatchedSha = '';
    }
    if (!forceDispatch && entry.lastDispatchedSha && entry.lastDispatchedSha === headSha) {
      if (!['paused_rebutted', 'paused_agent', 'paused_timeout', 'paused_cancelled', 'paused_no_worktree', 'paused_stale_worktree', 'paused_dirty_worktree'].includes(entry.status)) {
        entry.status = 'waiting_review';
        entry.lastReason = `当前提交 ${headSha.slice(0, 7)} 已处理过，等待新提交或手动触发`;
      }
      entry.updatedAt = stamp;
      saveState();
      return entry;
    }

    const jobId = 'job-' + crypto.randomUUID().slice(0, 12);
    const runner = normalizeRunner(entry.runner, defaultRunner);
    const job = buildPendingJob(entry, {
      jobId,
      headSha,
      stamp,
      runner,
      round: entry.round + 1,
      maxRounds: entry.maxRounds,
      aiCount: stats.actionableAiItems.length,
      humanBatch: false,
    });
    entry.status = 'queued';
    entry.pendingJob = job;
    entry.humanBatch = null;
    entry.lastReason = `发现 ${stats.actionableAiItems.length} 条 ${aiUser} 评论，已入队等待 Runner（${entry.pendingJob.runner}）`;
    entry.updatedAt = stamp;
    saveState();
    return entry;
  }

  async function pollEnabledItems() {
    if (polling || !gitlabAvailable) return;
    warmIssueCache();
    const candidates = Object.values(state.items).filter((item) => item.enabled || item.status === 'running');
    if (!candidates.length) return;
    polling = true;
    try {
      for (const entry of candidates) {
        await withKeyLock(entry.key, async () => {
          if (!state.items[entry.key]) return;
          try {
            await evaluateManagedMr(state.items[entry.key]);
          } catch (err) {
            const current = state.items[entry.key];
            if (!current) return;
            current.lastError = err.message;
            current.updatedAt = new Date(now()).toISOString();
            saveState();
          }
        });
      }
    } finally {
      polling = false;
    }
  }

  function startPolling() {
    if (pollTimer) return;
    pollTimer = setInterval(() => {
      pollEnabledItems().catch(() => {});
    }, pollMs);
    if (typeof pollTimer.unref === 'function') pollTimer.unref();
  }

  function stopPolling() {
    if (!pollTimer) return;
    clearInterval(pollTimer);
    pollTimer = null;
  }

  async function handleRequest(req, res, url) {
    const pathname = url.pathname;
    const isRunnerEndpoint = RUNNER_ENDPOINTS.has(pathname);
    if (isRunnerEndpoint) {
      if (!auth.checkRunnerAuth(req)) {
        return sendJson(res, 401, { error: 'Runner Token 无效或缺失' });
      }
    } else if (!auth.isAuthenticated(req)) {
      return sendJson(res, 401, { error: '未登录或会话已过期', authRequired: true });
    } else if (req.method !== 'GET' && !auth.checkOrigin(req)) {
      return sendJson(res, 403, { error: '请求来源无效' });
    }

    if (req.method === 'GET' && pathname === '/api/review-loop/state') {
      // 冷启动时短等工单摘要（上限 1.5s）：让首屏直接返回中文工单主题，不先显示 MR 英文标题再切换
      await warmIssueCacheAndWait(1500);
      const stateData = buildPublicState();
      if (typeof res.writeHead === 'function') {
        const payload = JSON.stringify(stateData);
        const etag = '"' + crypto.createHash('sha1').update(payload).digest('hex').slice(0, 20) + '"';
        const headers = { ETag: etag, 'Cache-Control': 'no-cache' };
        if (String(req.headers['if-none-match'] || '') === etag) {
          res.writeHead(304, headers);
          res.end();
          return;
        }
        headers['Content-Type'] = 'application/json; charset=utf-8';
        if (/\bgzip\b/.test(String(req.headers['accept-encoding'] || '')) && payload.length > 1024) {
          headers['Content-Encoding'] = 'gzip';
          res.writeHead(200, headers);
          res.end(zlib.gzipSync(Buffer.from(payload)));
          return;
        }
        res.writeHead(200, headers);
        res.end(payload);
        return;
      }
      return sendJson(res, 200, stateData);
    }

    let body = {};
    if (req.method === 'POST') {
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, err.statusCode || 400, { error: err.message });
      }
    }

    const lockKey = resolveLockKey(req.method, pathname, body, url);
    return withKeyLock(lockKey, () => dispatchRoute(req, res, url, pathname, body));
  }

  function resolveLockKey(method, pathname, body, url) {
    if (pathname === '/api/review-loop/runner/claim') {
      const candidate = Object.values(state.items)
        .filter((item) => item.enabled && item.status === 'queued' && item.pendingJob)
        .sort((a, b) => Date.parse(a.pendingJob.createdAt || 0) - Date.parse(b.pendingJob.createdAt || 0))[0];
      return candidate ? candidate.key : '__runner__';
    }
    if (pathname === '/api/review-loop/runner/heartbeat'
      || pathname === '/api/review-loop/runner/pause'
      || pathname === '/api/review-loop/runner/cancel'
      || pathname === '/api/review-loop/runner/restart') {
      return '__runner__';
    }
    if (pathname === '/api/review-loop/watch' && method === 'POST') {
      const projectId = Number(body.projectId);
      const iid = Number(body.iid);
      if (Number.isInteger(projectId) && projectId > 0 && Number.isInteger(iid) && iid > 0) return mrKey(projectId, iid);
    }
    const key = normalizeMrKey(body.key || (url && url.searchParams.get('key')) || '');
    if (key) return key;
    if (pathname === '/api/review-loop/runner/report') {
      const jobId = String(body.jobId || '').trim();
      const entry = Object.values(state.items).find((item) => item.activeJobId === jobId);
      return entry ? entry.key : '__runner__';
    }
    return '__global__';
  }

  async function dispatchRoute(req, res, url, pathname, body) {
    if (req.method === 'POST' && pathname === '/api/review-loop/watch') {
      const projectId = Number(body.projectId);
      const iid = Number(body.iid);
      if (!Number.isInteger(projectId) || projectId <= 0 || !Number.isInteger(iid) || iid <= 0) {
        return sendJson(res, 400, { error: '需要有效的 projectId 和 iid' });
      }
      const key = mrKey(projectId, iid);
      const prev = state.items[key];
      const stamp = new Date(now()).toISOString();
      const entry = prev || {
        key,
        projectId,
        projectPath: '',
        iid,
        title: '',
        webUrl: '',
        sourceBranch: '',
        targetBranch: '',
        headSha: '',
        draft: false,
        enabled: true,
        runner: defaultRunner,
        model: '',
        round: 0,
        maxRounds: defaultMaxRounds,
        status: 'watching',
        lastDispatchedSha: '',
        activeJobId: '',
        activeRun: null,
        runs: [],
        pendingJob: null,
        startedAt: null,
        lastCheckedAt: null,
        lastReason: '',
        lastError: '',
        worktreeRequest: null,
        worktreeSyncRequest: null,
        worktreeCleanRequest: null,
        logTail: '',
        aiCount: 0,
        humanCount: 0,
        actionableAiCount: 0,
        diagnostics: null,
        blockers: [],
        createdAt: stamp,
        updatedAt: stamp,
      };
      if (typeof body.projectPath === 'string' && body.projectPath.trim()) entry.projectPath = body.projectPath.trim();
      if (typeof body.title === 'string' && body.title.trim()) entry.title = body.title.trim();
      if (typeof body.webUrl === 'string' && body.webUrl.trim()) entry.webUrl = body.webUrl.trim();
      if (typeof body.sourceBranch === 'string' && body.sourceBranch.trim()) entry.sourceBranch = body.sourceBranch.trim();
      if (typeof body.targetBranch === 'string' && body.targetBranch.trim()) entry.targetBranch = body.targetBranch.trim();
      entry.issueIds = extractIssueIds(entry.title, entry.sourceBranch);
      if (body.runner !== undefined) entry.runner = normalizeRunner(body.runner, entry.runner || defaultRunner);
      if (typeof body.model === 'string') entry.model = body.model.trim();
      if (body.maxRounds !== undefined) entry.maxRounds = normalizeMaxRounds(body.maxRounds, entry.maxRounds);
      if (typeof body.enabled === 'boolean') {
        entry.enabled = body.enabled;
        if (!entry.enabled) {
          entry.pendingJob = null;
          entry.humanBatch = null;
          entry.worktreeRequest = null;
          entry.worktreeSyncRequest = null;
          entry.worktreeCleanRequest = null;
          if (entry.status !== 'running') {
            entry.status = 'disabled';
            entry.lastReason = '已手动暂停跟进';
          }
        } else if (entry.status === 'disabled') {
          entry.status = 'watching';
          entry.lastReason = '已开启跟进，正在检查状态';
        }
      }
      entry.updatedAt = stamp;
      state.items[key] = entry;
      saveState();

      if (entry.enabled && entry.status !== 'running' && body.skipEvaluate !== true) {
        if (body.asyncEvaluate === true) {
          entry.status = 'watching';
          entry.lastError = '';
          entry.lastReason = '已开启跟进，正在检查 CI 与讨论状态…';
          saveState();
          Promise.resolve().then(() => withKeyLock(entry.key, async () => {
            if (!state.items[entry.key]) return;
            try {
              await evaluateManagedMr(state.items[entry.key]);
            } catch (err) {
              const current = state.items[entry.key];
              if (!current) return;
              current.lastError = err.message;
              current.updatedAt = new Date(now()).toISOString();
              saveState();
            }
          })).catch(() => {});
        } else {
          try {
            await evaluateManagedMr(entry);
          } catch (err) {
            entry.lastError = err.message;
            saveState();
          }
        }
      }
      return sendJson(res, 200, { item: sanitizeItem(entry), state: buildPublicState() });
    }

    if (req.method === 'POST' && pathname === '/api/review-loop/run-now') {
      const key = normalizeMrKey(body.key);
      const entry = state.items[key];
      if (!entry) return sendJson(res, 404, { error: '未找到该跟进 MR' });
      if (entry.status === 'running') {
        return sendJson(res, 409, { error: '该 MR 正在由 Runner 执行中' });
      }
      entry.enabled = true;
      try {
        await evaluateManagedMr(entry, { forceDispatch: true });
      } catch (err) {
        entry.lastError = err.message;
        saveState();
        return sendJson(res, 502, { error: err.message, item: sanitizeItem(entry) });
      }
      return sendJson(res, 200, { item: sanitizeItem(entry), state: buildPublicState() });
    }

    if (req.method === 'POST' && pathname === '/api/review-loop/human-batch/fix') {
      const key = normalizeMrKey(body.key);
      const entry = state.items[key];
      if (!entry) return sendJson(res, 404, { error: '未找到该跟进 MR' });
      if (!entry.enabled) return sendJson(res, 400, { error: '跟进已暂停，请先恢复跟进' });
      if (['running', 'queued'].includes(entry.status)) {
        return sendJson(res, 409, { error: '该 MR 正在执行任务，请稍后再试' });
      }
      if (entry.status !== 'paused_human') {
        return sendJson(res, 409, { error: '当前没有可修复的未解决评论批次' });
      }
      let humanDiscussionIds = null;
      if (body.discussionIds !== undefined) {
        if (!Array.isArray(body.discussionIds) || !body.discussionIds.length
          || body.discussionIds.some((v) => typeof v !== 'string' || !v.trim())) {
          return sendJson(res, 400, { error: 'discussionIds 需要是非空的评论 ID 数组' });
        }
        humanDiscussionIds = body.discussionIds;
      }
      try {
        await evaluateManagedMr(entry, { fixHumanComments: true, humanDiscussionIds });
      } catch (err) {
        entry.lastError = err.message;
        entry.updatedAt = new Date(now()).toISOString();
        saveState();
        return sendJson(res, 502, { error: err.message, item: sanitizeItem(entry) });
      }
      if (!entry.pendingJob?.humanBatch || entry.status !== 'queued') {
        return sendJson(res, 409, {
          error: entry.lastReason || '当前没有可提交的评论批次',
          item: sanitizeItem(entry),
          state: buildPublicState(),
        });
      }
      return sendJson(res, 200, { ok: true, item: sanitizeItem(entry), state: buildPublicState() });
    }

    if (req.method === 'POST' && pathname === '/api/review-loop/reset') {
      const key = normalizeMrKey(body.key);
      const entry = state.items[key];
      if (!entry) return sendJson(res, 404, { error: '未找到该跟进 MR' });
      if (entry.status === 'running') {
        return sendJson(res, 409, { error: '该 MR 正在运行中，请等待当前轮结束' });
      }
      entry.enabled = true;
      entry.round = 0;
      entry.lastDispatchedSha = '';
      entry.activeJobId = '';
      entry.activeRun = null;
      entry.pendingJob = null;
      entry.humanBatch = null;
      entry.worktreeRequest = null;
      entry.worktreeSyncRequest = null;
      entry.worktreeCleanRequest = null;
      entry.lastError = '';
      entry.status = 'watching';
      entry.lastReason = '已重置轮次并恢复跟进';
      entry.updatedAt = new Date(now()).toISOString();
      saveState();
      if (body.skipEvaluate !== true) {
        try {
          await evaluateManagedMr(entry);
        } catch (err) {
          entry.lastError = err.message;
          saveState();
        }
      }
      return sendJson(res, 200, { item: sanitizeItem(entry), state: buildPublicState() });
    }

    if (req.method === 'POST' && pathname === '/api/review-loop/worktree/prepare') {
      const key = normalizeMrKey(body.key);
      const entry = state.items[key];
      if (!entry) return sendJson(res, 404, { error: '未找到该跟进 MR' });
      if (entry.status === 'running') {
        return sendJson(res, 409, { error: '该 MR 正在运行中，暂不需要准备 worktree' });
      }
      const branch = String(entry.sourceBranch || '').trim();
      if (!branch) {
        return sendJson(res, 400, { error: '该跟进项缺少源分支信息，请先点击「立即检查」刷新后重试' });
      }
      const stamp = new Date(now()).toISOString();
      const requestedAt = Date.parse(entry.worktreeRequest?.requestedAt || '') || 0;
      if (!entry.worktreeRequest || !requestedAt || now() - requestedAt >= 120_000) {
        entry.worktreeRequest = {
          id: 'wt-' + crypto.randomBytes(6).toString('hex'),
          requestedAt: stamp,
        };
        if (entry.status === 'paused_agent' && /worktree/i.test(String(entry.lastReason || ''))) {
          entry.status = 'paused_no_worktree';
        }
        entry.lastReason = `已请求 Runner 准备分支 ${branch} 的 worktree，等待下次心跳处理…`;
        entry.lastError = '';
        entry.updatedAt = stamp;
        saveState();
      }
      return sendJson(res, 200, { ok: true, item: sanitizeItem(entry), state: buildPublicState() });
    }

    if (req.method === 'POST' && pathname === '/api/review-loop/worktree/sync') {
      const key = normalizeMrKey(body.key);
      const entry = state.items[key];
      if (!entry) return sendJson(res, 404, { error: '未找到该跟进 MR' });
      if (entry.status === 'running') {
        return sendJson(res, 409, { error: '该 MR 正在运行中，暂不需要同步 worktree' });
      }
      const branch = String(entry.sourceBranch || '').trim();
      if (!branch) {
        return sendJson(res, 400, { error: '该跟进项缺少源分支信息，请先点击「立即检查」刷新后重试' });
      }
      const stamp = new Date(now()).toISOString();
      const requestedAt = Date.parse(entry.worktreeSyncRequest?.requestedAt || '') || 0;
      if (!entry.worktreeSyncRequest || !requestedAt || now() - requestedAt >= 120_000) {
        if (entry.status === 'paused_agent' && /本地工作(?:区|树)HEAD\s+[0-9a-f]+\s*与远端MR head\s+[0-9a-f]+\s*不一致/i.test(String(entry.lastReason || ''))) {
          entry.status = 'paused_stale_worktree';
        }
        entry.worktreeSyncRequest = {
          id: 'ws-' + crypto.randomBytes(6).toString('hex'),
          requestedAt: stamp,
        };
        entry.lastReason = `已请求 Runner 将分支 ${branch} 的 worktree 同步到远端最新提交，完成后会自动重新入队…`;
        entry.lastError = '';
        entry.updatedAt = stamp;
        saveState();
      }
      return sendJson(res, 200, { ok: true, item: sanitizeItem(entry), state: buildPublicState() });
    }

    if (req.method === 'POST' && pathname === '/api/review-loop/worktree/clean') {
      const key = normalizeMrKey(body.key);
      const entry = state.items[key];
      if (!entry) return sendJson(res, 404, { error: '未找到该跟进 MR' });
      if (entry.status === 'running') {
        return sendJson(res, 409, { error: '该 MR 正在运行中，暂不需要清理 worktree' });
      }
      const branch = String(entry.sourceBranch || '').trim();
      if (!branch) {
        return sendJson(res, 400, { error: '该跟进项缺少源分支信息，请先点击「立即检查」刷新后重试' });
      }
      if (entry.status !== 'paused_dirty_worktree' && !/存在未提交改动/.test(String(entry.lastReason || ''))) {
        return sendJson(res, 409, { error: '当前不需要清理 worktree（仅 worktree 有未提交改动时可清理）' });
      }
      const stamp = new Date(now()).toISOString();
      const requestedAt = Date.parse(entry.worktreeCleanRequest?.requestedAt || '') || 0;
      if (!entry.worktreeCleanRequest || !requestedAt || now() - requestedAt >= 120_000) {
        entry.worktreeCleanRequest = {
          id: 'wc-' + crypto.randomBytes(6).toString('hex'),
          requestedAt: stamp,
        };
        entry.lastReason = `已请求 Runner 暂存分支 ${branch} 的 worktree 未提交改动（git stash push --include-untracked），完成后自动重试…`;
        entry.lastError = '';
        entry.updatedAt = stamp;
        saveState();
      }
      return sendJson(res, 200, { ok: true, item: sanitizeItem(entry), state: buildPublicState() });
    }

    if (req.method === 'POST' && pathname === '/api/review-loop/discussions/resolve') {
      const key = normalizeMrKey(body.key);
      const entry = state.items[key];
      if (!entry) return sendJson(res, 404, { error: '未找到该跟进 MR' });
      if (!entry.enabled) return sendJson(res, 400, { error: '跟进已暂停，请先恢复跟进' });
      if (['running', 'queued'].includes(entry.status)) {
        return sendJson(res, 409, { error: '该 MR 正在执行任务，请稍后再试' });
      }
      if (!['paused_confirm_resolve', 'waiting_review'].includes(entry.status)) {
        return sendJson(res, 400, { error: '当前状态不需要确认关闭讨论' });
      }
      if (typeof gitlabPut !== 'function') {
        return sendJson(res, 503, { error: '当前服务未配置 GitLab 写权限' });
      }
      const projectEnc = encodeURIComponent(entry.projectId);
      const mr = await gitlabGet(`/projects/${projectEnc}/merge_requests/${entry.iid}`);
      if (mr.state !== 'opened') return sendJson(res, 409, { error: `MR 已处于 ${mr.state} 状态` });
      const headSha = mr.diff_refs?.head_sha || mr.sha || '';
      const pipelines = await gitlabGet(`/projects/${projectEnc}/merge_requests/${entry.iid}/pipelines`, {
        per_page: 10,
        sort: 'desc',
      });
      const matchedPipeline = (Array.isArray(pipelines) ? pipelines : []).find((p) => !headSha || p.sha === headSha) || null;
      if (!matchedPipeline) return sendJson(res, 400, { error: '当前提交还没有匹配的流水线，无法确认复审结果' });
      const jobs = await gitlabGetPages(`/projects/${projectEnc}/pipelines/${matchedPipeline.id}/jobs`);
      const { webAiReview } = summarizeJobs(jobs);
      const aiReviewOk = Boolean(webAiReview && webAiReview.status === 'success' && hasJobArtifacts(webAiReview));
      if (!aiReviewOk) {
        return sendJson(res, 400, { error: '当前提交的 web-ai-review 尚未成功完成（或被跳过），暂不能关闭讨论' });
      }
      const discussionsRaw = await gitlabGetPages(`/projects/${projectEnc}/merge_requests/${entry.iid}/discussions`);
      if (!Array.isArray(discussionsRaw)) return sendJson(res, 502, { error: '无法拉取 MR 讨论列表' });
      const userId = await currentGitLabUserId();
      const stats = analyzeDiscussions(discussionsRaw, userId, aiUser);
      if (stats.humanItems.length > 0) {
        return sendJson(res, 409, { error: '仍存在人类 Reviewer 未解决评论，请先在 MR 中处理' });
      }
      const eligible = stats.aiItems.filter((item) => item.lastReplyIsCurrentUser);
      if (!eligible.length) {
        return sendJson(res, 400, { error: `没有已回复待关闭的 ${aiUser} 讨论` });
      }
      const resolvedIds = [];
      for (const item of eligible) {
        if (!item.discussionId) continue;
        await gitlabPut(`/projects/${projectEnc}/merge_requests/${entry.iid}/discussions/${encodeURIComponent(item.discussionId)}?resolved=true`, { resolved: true });
        resolvedIds.push(item.discussionId);
      }
      const stamp = new Date(now()).toISOString();
      entry.lastReason = `已关闭 ${resolvedIds.length} 条 ${aiUser} 讨论`;
      entry.lastError = '';
      entry.updatedAt = stamp;
      saveState();
      await evaluateManagedMr(entry, { forceDispatch: false });
      return sendJson(res, 200, { ok: true, resolved: resolvedIds, item: sanitizeItem(entry), state: buildPublicState() });
    }

    if (req.method === 'DELETE' && pathname === '/api/review-loop/watch') {
      const key = normalizeMrKey(url.searchParams.get('key'));
      if (!key || !state.items[key]) return sendJson(res, 404, { error: '未找到该跟进 MR' });
      delete state.items[key];
      saveState();
      return sendJson(res, 200, { ok: true, state: buildPublicState() });
    }

    if (req.method === 'POST' && pathname === '/api/review-loop/runner/pause') {
      state.runnerControl.paused = Boolean(body.paused);
      saveState();
      return sendJson(res, 200, { ok: true, paused: state.runnerControl.paused, state: buildPublicState() });
    }

    if (req.method === 'POST' && pathname === '/api/review-loop/runner/cancel') {
      const targetJobId = String(body.jobId || state.runner?.busyJobId || '').trim();
      if (!targetJobId) {
        return sendJson(res, 409, { error: '当前没有正在执行的 Runner 任务' });
      }
      const runningEntry = Object.values(state.items).find((item) => item.activeJobId === targetJobId);
      if (!runningEntry) {
        return sendJson(res, 409, { error: '未找到对应的运行中任务' });
      }
      state.runnerControl.cancelJobId = targetJobId;
      runningEntry.lastReason = '已下发中止指令，等待 Runner 停止当前任务…';
      runningEntry.updatedAt = new Date(now()).toISOString();
      saveState();
      return sendJson(res, 200, { ok: true, cancelJobId: targetJobId, state: buildPublicState() });
    }

    if (req.method === 'POST' && pathname === '/api/review-loop/runner/restart') {
      if (!publicRunnerState().online) {
        return sendJson(res, 409, { error: 'Runner 当前离线，请在 Mac 本机通过 bash runner-service.sh start 启动' });
      }
      state.runnerControl.restartRequestedAt = new Date(now()).toISOString();
      saveState();
      return sendJson(res, 200, { ok: true, state: buildPublicState() });
    }

    if (req.method === 'POST' && pathname === '/api/review-loop/runner/heartbeat') {
      const stamp = new Date(now()).toISOString();
      const pidNum = Number(body.pid);
      const busyJobId = typeof body.busyJobId === 'string' ? body.busyJobId : '';
      const nextModels = body.models && typeof body.models === 'object'
        ? {
            agy: sanitizeModelList(body.models.agy),
            claude: sanitizeModelList(body.models.claude),
          }
        : (state.runner?.models || { agy: [], claude: [] });
      const nextDefaultModels = body.defaultModels && typeof body.defaultModels === 'object'
        ? {
            agy: shortText(body.defaultModels.agy, 120),
            claude: shortText(body.defaultModels.claude, 120),
          }
        : (state.runner?.defaultModels || { agy: '', claude: '' });
      const reportedWorktrees = Array.isArray(body.worktrees) ? body.worktrees.slice(0, 100) : null;
      state.runner = {
        name: String(body.name || 'mac-runner').slice(0, 80),
        host: String(body.host || '').slice(0, 120),
        pid: Number.isInteger(pidNum) && pidNum > 0 ? pidNum : null,
        startedAt: typeof body.startedAt === 'string' ? body.startedAt : (state.runner?.startedAt || null),
        capabilities: Array.isArray(body.capabilities) ? body.capabilities.filter((c) => VALID_RUNNERS.has(c)) : [],
        worktrees: reportedWorktrees || (state.runner?.worktrees || []),
        models: nextModels,
        defaultModels: nextDefaultModels,
        busyJobId,
        lastSeenAt: stamp,
      };
      let restartId = '';
      if (state.runnerControl.restartRequestedAt && !busyJobId) {
        restartId = state.runnerControl.restartRequestedAt;
        state.runnerControl.restartRequestedAt = '';
      }
      const awakened = [];
      if (reportedWorktrees && !busyJobId) {
        for (const item of Object.values(state.items)) {
          if (!item.enabled || item.status !== 'paused_no_worktree' || item.worktreeRequest) continue;
          if (!item.sourceBranch || !reportedWorktrees.includes(item.sourceBranch)) continue;
          item.status = 'watching';
          item.lastError = '';
          item.lastReason = `检测到分支 ${item.sourceBranch} 已有 worktree，正在重新检查并排队…`;
          item.updatedAt = stamp;
          awakened.push(item);
        }
      }
      const worktreeRequests = Object.values(state.items)
        .filter((item) => item.enabled && item.status === 'paused_no_worktree' && item.worktreeRequest && item.sourceBranch)
        .map((item) => ({
          requestId: item.worktreeRequest.id,
          key: item.key,
          sourceBranch: item.sourceBranch,
          projectId: item.projectId,
          iid: item.iid,
        }))
        .slice(0, 10);
      const worktreeSyncRequests = Object.values(state.items)
        .filter((item) => item.enabled && item.worktreeSyncRequest && item.sourceBranch)
        .map((item) => ({
          requestId: item.worktreeSyncRequest.id,
          key: item.key,
          sourceBranch: item.sourceBranch,
          projectId: item.projectId,
          iid: item.iid,
        }))
        .slice(0, 10);
      const worktreeCleanRequests = Object.values(state.items)
        .filter((item) => item.enabled && item.worktreeCleanRequest && item.sourceBranch)
        .map((item) => ({
          requestId: item.worktreeCleanRequest.id,
          key: item.key,
          sourceBranch: item.sourceBranch,
          projectId: item.projectId,
          iid: item.iid,
        }))
        .slice(0, 10);
      saveState();
      for (const item of awakened) {
        await withKeyLock(item.key, async () => {
          const current = state.items[item.key];
          if (!current) return;
          try {
            await evaluateManagedMr(current, { forceDispatch: true });
          } catch (err) {
            current.lastError = err.message;
            current.updatedAt = new Date(now()).toISOString();
            saveState();
          }
        });
      }
      return sendJson(res, 200, {
        ok: true,
        serverTime: stamp,
        control: {
          paused: Boolean(state.runnerControl.paused),
          cancelJobId: state.runnerControl.cancelJobId || '',
          restartId,
          worktreeRequests,
          worktreeSyncRequests,
          worktreeCleanRequests,
        },
      });
    }

    if (req.method === 'POST' && pathname === '/api/review-loop/runner/claim') {
      if (state.runnerControl.paused || state.runnerControl.restartRequestedAt) {
        return sendJson(res, 200, { job: null, paused: Boolean(state.runnerControl.paused) });
      }
      const candidates = Object.values(state.items)
        .filter((item) => item.enabled && item.status === 'queued' && item.pendingJob)
        .sort((a, b) => Date.parse(a.pendingJob.createdAt || 0) - Date.parse(b.pendingJob.createdAt || 0));
      const target = candidates[0] || null;
      if (!target) return sendJson(res, 200, { job: null });

      const job = target.pendingJob;
      const stamp = new Date(now()).toISOString();
      if (job.humanBatch) {
        const projectEnc = encodeURIComponent(target.projectId);
        let currentMr;
        let currentDiscussions;
        let currentUserId;
        try {
          [currentMr, currentDiscussions, currentUserId] = await Promise.all([
            gitlabGet(`/projects/${projectEnc}/merge_requests/${target.iid}`),
            gitlabGetPages(`/projects/${projectEnc}/merge_requests/${target.iid}/discussions`),
            currentGitLabUserId(),
          ]);
        } catch (err) {
          return sendJson(res, 502, { error: `校验评论批次失败：${err.message}` });
        }
        const currentHead = currentMr?.diff_refs?.head_sha || currentMr?.sha || '';
        const batch = sanitizeHumanBatch(target.humanBatch);
        let reason = '';
        let nextStatus = 'paused_human';
        if (!batch || batch.jobId !== job.jobId) reason = '评论批次记录已失效';
        else if (!currentMr || currentMr.state !== 'opened') {
          reason = 'MR 已关闭';
          nextStatus = 'closed';
        } else if (isDraftMr(currentMr)) {
          reason = 'MR 已变为 Draft';
          nextStatus = 'paused_draft';
        } else if (Boolean(currentMr.has_conflicts)
          || ['conflict', 'need_rebase', 'cannot_be_merged'].includes(
            String(currentMr.detailed_merge_status || currentMr.merge_status || '').toLowerCase())) {
          reason = 'MR 出现合并冲突或需要 rebase';
          nextStatus = 'paused_conflict';
        } else if (!currentHead || currentHead !== job.headSha) reason = 'MR 提交已更新';
        else if (!Array.isArray(currentDiscussions)) reason = '无法读取当前 MR 讨论';
        else {
          const check = validateHumanBatchThreads(batch, Array.isArray(currentDiscussions) ? currentDiscussions : [], currentUserId, { allowNewReplies: false });
          if (!check.ok) reason = check.reason;
        }
        if (reason) {
          target.pendingJob = null;
          target.humanBatch = null;
          target.status = nextStatus;
          if (nextStatus === 'closed') target.enabled = false;
          target.lastReason = nextStatus === 'closed'
            ? 'MR 已关闭，已取消评论批次并停止跟进'
            : `当前评论批次已取消（${reason}），请重新确认后点击修复`;
          target.updatedAt = stamp;
          saveState();
          return sendJson(res, 200, { job: null });
        }
        target.humanBatch = sanitizeHumanBatch({ ...batch, stage: 'running' });
      }
      target.status = 'running';
      target.activeJobId = job.jobId;
      target.pendingJob = null;
      target.startedAt = stamp;
      target.logTail = '';
      target.lastError = '';
      target.lastReason = `Runner（${job.runner}）正在执行第 ${job.round}/${target.maxRounds} 轮`;
      target.activeRun = {
        runId: job.jobId,
        jobId: job.jobId,
        round: job.round,
        runner: job.runner,
        model: job.model || '',
        startedAt: stamp,
        pid: null,
        worktreePath: '',
        cwd: '',
        command: '',
        logPath: '',
        logTail: '',
        humanBatch: Boolean(job.humanBatch),
      };
      target.updatedAt = stamp;
      saveState();
      return sendJson(res, 200, { job });
    }

    if (req.method === 'POST' && pathname === '/api/review-loop/runner/report') {
      const jobId = String(body.jobId || '').trim();
      if (!jobId) return sendJson(res, 400, { error: '缺少 jobId' });
      const entry = Object.values(state.items).find((item) => item.activeJobId === jobId);
      if (!entry) return sendJson(res, 404, { error: '未找到对应的运行任务' });

      const stamp = new Date(now()).toISOString();
      const isProgress = body.phase === 'progress';
      if (!isProgress && typeof body.logTail === 'string') {
        entry.logTail = body.logTail.slice(-8000);
      }
      if (isProgress) {
        const active = entry.activeRun && typeof entry.activeRun === 'object' ? entry.activeRun : null;
        if (active) {
          const beforeMeta = JSON.stringify({
            pid: active.pid, startedAt: active.startedAt, worktreePath: active.worktreePath,
            cwd: active.cwd, command: active.command, logPath: active.logPath,
            runner: active.runner, model: active.model,
          });
          const pidNum = Number(body.pid);
          if (Number.isInteger(pidNum) && pidNum > 0) active.pid = pidNum;
          if (body.event === 'started') {
            if (typeof body.startedAt === 'string' && body.startedAt.trim()) active.startedAt = shortText(body.startedAt, 40);
            if (typeof body.worktreePath === 'string') active.worktreePath = shortText(body.worktreePath, 300);
            if (typeof body.cwd === 'string') active.cwd = shortText(body.cwd, 300);
            if (typeof body.command === 'string') active.command = shortText(body.command, 500);
            if (typeof body.logPath === 'string') active.logPath = shortText(body.logPath, 300);
            if (typeof body.runner === 'string') active.runner = normalizeRunner(body.runner, entry.runner || defaultRunner);
            if (typeof body.model === 'string') active.model = shortText(body.model, 120);
          }
          if (typeof body.logTail === 'string') active.logTail = body.logTail.slice(-ACTIVE_LOG_TAIL_LIMIT);
          const afterMeta = JSON.stringify({
            pid: active.pid, startedAt: active.startedAt, worktreePath: active.worktreePath,
            cwd: active.cwd, command: active.command, logPath: active.logPath,
            runner: active.runner, model: active.model,
          });
          if (afterMeta !== beforeMeta) {
            entry.updatedAt = stamp;
            saveState();
          }
        }
        return sendJson(res, 200, { ok: true, item: sanitizeItem(entry) });
      }

      const resultStatus = String(body.status || 'paused');
      const reason = String(body.reason || '').trim();
      const blocker = String(body.blocker || '').trim();
      const processedSha = entry.headSha || '';
      const finishedActive = entry.activeRun && typeof entry.activeRun === 'object' ? { ...entry.activeRun } : {};
      const humanBatchJob = Boolean(finishedActive.humanBatch);
      const preflightBlocked = ['dirty_worktree', 'no_worktree', 'stale_worktree', 'runner_error'].includes(blocker);
      if (state.runnerControl.cancelJobId === jobId) {
        state.runnerControl.cancelJobId = '';
      }
      if (state.runner && state.runner.busyJobId === jobId) {
        state.runner.busyJobId = '';
      }
      entry.activeJobId = '';
      entry.startedAt = null;
      entry.updatedAt = stamp;

      if (resultStatus === 'pushed') {
        entry.round += 1;
        entry.status = 'watching';
        const pushedHead = typeof body.newHeadSha === 'string' && body.newHeadSha.trim() ? body.newHeadSha.trim() : '';
        if (typeof body.newHeadSha === 'string' && body.newHeadSha.trim()) {
          entry.headSha = pushedHead;
        }
        // 去重标记只记录“AI 实际处理过的旧 headSha”，新提交的 web-ai-review 通过后自动进入下一轮。
        entry.lastDispatchedSha = processedSha;
        if (humanBatchJob) {
          const batch = sanitizeHumanBatch(entry.humanBatch);
          if (batch && batch.jobId === jobId && pushedHead && pushedHead !== processedSha) {
            entry.humanBatch = sanitizeHumanBatch({
              ...batch,
              stage: 'waiting_review',
              afterHeadSha: pushedHead,
              pushedAt: stamp,
            });
            entry.lastReason = reason || `评论批次已推送（${pushedHead.slice(0, 7)}），等待 web-ai-review 复审后自动关闭`;
          } else {
            entry.humanBatch = null;
            entry.lastReason = reason || '评论批次已推送，但未取得有效的新提交 SHA，请人工确认讨论状态';
          }
        } else {
          entry.lastReason = reason || `第 ${entry.round}/${entry.maxRounds} 轮已推送并回复，等待下轮 CI 复核`;
        }
      } else if (resultStatus === 'converged') {
        if (humanBatchJob) {
          entry.status = 'paused_human';
          entry.lastReason = 'Runner 返回了 converged，但评论批次需经修复推送与新提交 web-ai-review 复审后由服务端关闭讨论，请确认当前状态后重试';
        } else {
          entry.status = 'converged';
          entry.lastReason = reason || '未解决讨论已清零，AI Review 已收敛';
        }
      } else if (resultStatus === 'rebutted') {
        entry.status = 'paused_rebutted';
        entry.lastReason = reason || '本轮纯反驳已回复并回读，已暂停等待人工处理';
      } else if (body.draftSkipped) {
        entry.status = 'paused_draft';
        entry.lastReason = reason || 'MR 为 Draft 且已被 draft-gate 跳过，请去掉 Draft 后继续';
      } else if (body.humanBlocked) {
        entry.status = 'paused_human';
        entry.lastReason = reason || '存在人类评论，已暂停等待人工处理';
      } else if (blocker === 'timeout' || (resultStatus === 'paused' && /超时终止|超时未回报/.test(reason))) {
        entry.status = 'paused_timeout';
        entry.lastReason = reason || 'Runner 执行超时，已暂停';
      } else if (blocker === 'cancelled' || (resultStatus === 'paused' && /手动中止当前任务/.test(reason))) {
        entry.status = 'paused_cancelled';
        entry.lastReason = reason || '已在看板手动中止当前任务';
      } else if (blocker === 'dirty_worktree' || (resultStatus === 'paused' && /worktree \(.*\) 存在未提交改动|worktree.*未提交改动/.test(reason))) {
        entry.status = 'paused_dirty_worktree';
        entry.lastReason = reason || 'worktree 存在未提交改动，已安全暂停';
      } else if (blocker === 'stale_worktree' || (resultStatus === 'paused' && /本地工作(?:区|树)HEAD\s+[0-9a-f]+\s*与远端MR head\s+[0-9a-f]+\s*不一致/i.test(reason))) {
        entry.status = 'paused_stale_worktree';
        entry.lastReason = reason || `本地 worktree 与远端 MR head 不一致，请点击「同步 worktree 并继续」`;
      } else if (blocker === 'no_worktree' || (resultStatus === 'paused' && /worktree/i.test(reason) && /(未找到|缺少)/.test(reason))) {
        entry.status = 'paused_no_worktree';
        entry.lastReason = reason || `本机未找到分支 ${entry.sourceBranch} 对应的 worktree，请在控制台点击「准备 worktree」`;
      } else {
        entry.status = 'paused_agent';
        entry.lastReason = reason || 'Runner 执行暂停，请查看日志确认';
      }
      if (humanBatchJob && resultStatus !== 'pushed') entry.humanBatch = null;

      // 预检类暂停不算“已处理过”：不写 lastDispatchedSha，用户修正后可立即重试同一提交；
      // 其余结果（pushed/converged/rebutted/paused_*）说明 AI 已介入过该提交，记录去重标记防止巡检反复派单。
      if (!preflightBlocked) entry.lastDispatchedSha = processedSha;
      const runRecord = buildRunRecord(entry, body, stamp);
      const runHistory = Array.isArray(entry.runs) ? entry.runs : [];
      runHistory.unshift(runRecord);
      entry.runs = runHistory.slice(0, MAX_STORED_RUNS);
      entry.activeRun = null;

      saveState();
      return sendJson(res, 200, { ok: true, item: sanitizeItem(entry) });
    }

    if (req.method === 'POST' && pathname === '/api/review-loop/runner/worktree-result') {
      const key = normalizeMrKey(body.key);
      const entry = state.items[key];
      if (!entry) return sendJson(res, 404, { error: '未找到该跟进 MR' });
      const requestId = String(body.requestId || '');
      if (!entry.worktreeRequest || entry.worktreeRequest.id !== requestId) {
        return sendJson(res, 200, { ok: true, ignored: true });
      }
      const stamp = new Date(now()).toISOString();
      entry.worktreeRequest = null;
      entry.updatedAt = stamp;
      if (body.ok) {
        const worktreePath = String(body.path || '').trim();
        entry.lastError = '';
        entry.status = 'watching';
        entry.lastReason = `已准备分支 ${entry.sourceBranch} 的 worktree${worktreePath ? `（${worktreePath}）` : ''}，正在重新检查并排队…`;
        saveState();
        try {
          await evaluateManagedMr(state.items[entry.key] || entry, { forceDispatch: true });
        } catch (err) {
          const current = state.items[entry.key] || entry;
          current.lastError = err.message;
          current.updatedAt = new Date(now()).toISOString();
          saveState();
        }
        return sendJson(res, 200, { ok: true, item: sanitizeItem(state.items[entry.key] || entry) });
      }
      const message = String(body.message || '准备 worktree 失败').trim().slice(0, 400);
      entry.lastError = `准备 worktree 失败：${message}`;
      entry.lastReason = `准备 worktree 失败：${message}`;
      saveState();
      return sendJson(res, 200, { ok: true, item: sanitizeItem(entry) });
    }

    if (req.method === 'POST' && pathname === '/api/review-loop/runner/worktree-sync-result') {
      const key = normalizeMrKey(body.key);
      const entry = state.items[key];
      if (!entry) return sendJson(res, 404, { error: '未找到该跟进 MR' });
      const requestId = String(body.requestId || '');
      if (!entry.worktreeSyncRequest || entry.worktreeSyncRequest.id !== requestId) {
        return sendJson(res, 200, { ok: true, ignored: true });
      }
      const stamp = new Date(now()).toISOString();
      entry.worktreeSyncRequest = null;
      entry.updatedAt = stamp;
      if (body.ok) {
        const head = shortText(body.headSha, 64);
        if (/^[0-9a-f]{7,64}$/i.test(head)) entry.headSha = head;
        entry.lastError = '';
        entry.status = 'watching';
        entry.lastReason = `已同步 worktree ${entry.sourceBranch} 到 ${head ? head.slice(0, 7) : '远端最新提交'}，正在重新检查并排队…`;
        saveState();
        try {
          await evaluateManagedMr(state.items[entry.key] || entry, { forceDispatch: true });
        } catch (err) {
          const current = state.items[entry.key] || entry;
          current.lastError = err.message;
          current.updatedAt = new Date(now()).toISOString();
          saveState();
        }
        return sendJson(res, 200, { ok: true, item: sanitizeItem(state.items[entry.key] || entry) });
      }
      const message = String(body.message || '同步 worktree 失败').trim().slice(0, 400);
      entry.lastError = `同步 worktree 失败：${message}`;
      entry.lastReason = `同步 worktree 失败：${message}`;
      saveState();
      return sendJson(res, 200, { ok: true, item: sanitizeItem(entry) });
    }

    if (req.method === 'POST' && pathname === '/api/review-loop/runner/worktree-clean-result') {
      const key = normalizeMrKey(body.key);
      const entry = state.items[key];
      if (!entry) return sendJson(res, 404, { error: '未找到该跟进 MR' });
      const requestId = String(body.requestId || '');
      if (!entry.worktreeCleanRequest || entry.worktreeCleanRequest.id !== requestId) {
        return sendJson(res, 200, { ok: true, ignored: true });
      }
      const stamp = new Date(now()).toISOString();
      entry.worktreeCleanRequest = null;
      entry.updatedAt = stamp;
      if (body.ok) {
        const detail = String(body.message || '未提交改动已暂存').trim().slice(0, 200);
        entry.lastError = '';
        entry.status = 'watching';
        entry.lastReason = `已清理 worktree（${detail}），正在重新检查并排队…`;
        saveState();
        try {
          await evaluateManagedMr(state.items[entry.key] || entry, { forceDispatch: true });
        } catch (err) {
          const current = state.items[entry.key] || entry;
          current.lastError = err.message;
          current.updatedAt = new Date(now()).toISOString();
          saveState();
        }
        return sendJson(res, 200, { ok: true, item: sanitizeItem(state.items[entry.key] || entry) });
      }
      const message = String(body.message || '清理 worktree 失败').trim().slice(0, 400);
      entry.lastError = `清理 worktree 失败：${message}`;
      entry.lastReason = `清理 worktree 失败：${message}`;
      saveState();
      return sendJson(res, 200, { ok: true, item: sanitizeItem(entry) });
    }

      return sendJson(res, 404, { error: 'Review Loop 接口不存在' });
  }

  return {
    handleRequest,
    evaluateManagedMr,
    pollEnabledItems,
    startPolling,
    stopPolling,
    releaseStateLock: () => { if (stateStore) stateStore.release(); },
    getStateSnapshot: () => JSON.parse(JSON.stringify(state)),
  };
}

module.exports = {
  createReviewLoopApi,
  extractIssueIds,
  analyzeDiscussions,
  summarizeJobs,
  isDraftMr,
  hasJobArtifacts,
  normalizeRunner,
};
