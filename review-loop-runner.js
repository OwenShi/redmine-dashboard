#!/usr/bin/env node
'use strict';

const { execFile, spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');
const { promisify } = require('util');
const { parseWorktrees } = require('./workbench-server');

const runFile = promisify(execFile);

function parseEnvFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return {};
  const result = {};
  const text = fs.readFileSync(filePath, 'utf8');
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key) result[key] = val;
  }
  return result;
}

function loadDotEnv(filePath = path.join(__dirname, '.runner.env')) {
  const entries = parseEnvFile(filePath);
  for (const [k, v] of Object.entries(entries)) {
    if (process.env[k] === undefined) process.env[k] = v;
  }
}

function isExecutable(filePath) {
  if (!filePath) return false;
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function findInPath(cmd, pathStr = process.env.PATH || '') {
  for (const dir of pathStr.split(path.delimiter).filter(Boolean)) {
    const full = path.join(dir, cmd);
    if (isExecutable(full)) return full;
  }
  return '';
}

function compareSemverDesc(a, b) {
  const pa = a.replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = b.replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i += 1) {
    if ((pb[i] || 0) !== (pa[i] || 0)) return (pb[i] || 0) - (pa[i] || 0);
  }
  return 0;
}

function detectCli(env = process.env, homeDir = os.homedir()) {
  const pathStr = env.PATH || '';

  let agy = (env.AGY_BIN || '').trim();
  if (!isExecutable(agy)) agy = findInPath('agy', pathStr);
  if (!isExecutable(agy)) {
    const fallback = path.join(homeDir, '.local', 'bin', 'agy');
    if (isExecutable(fallback)) agy = fallback;
  }

  let claude = (env.CLAUDE_BIN || '').trim();
  if (!isExecutable(claude)) claude = findInPath('claude', pathStr);
  if (!isExecutable(claude)) {
    const nvmDir = path.join(homeDir, '.nvm', 'versions', 'node');
    try {
      const versions = fs.readdirSync(nvmDir).sort(compareSemverDesc);
      for (const ver of versions) {
        const candidate = path.join(nvmDir, ver, 'bin', 'claude');
        if (isExecutable(candidate)) {
          claude = candidate;
          break;
        }
      }
    } catch {
      // 无 nvm 目录
    }
  }
  if (!isExecutable(claude)) {
    const fallback = path.join(homeDir, '.local', 'bin', 'claude');
    if (isExecutable(fallback)) claude = fallback;
  }

  return {
    agy: isExecutable(agy) ? agy : '',
    claude: isExecutable(claude) ? claude : '',
  };
}

function buildChildEnv(cliBins, baseEnv = process.env, homeDir = os.homedir()) {
  const extraDirs = [
    cliBins.agy ? path.dirname(cliBins.agy) : '',
    cliBins.claude ? path.dirname(cliBins.claude) : '',
    path.dirname(process.execPath),
    path.join(homeDir, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
  ].filter(Boolean);
  const merged = [...new Set([...extraDirs, ...(baseEnv.PATH || '').split(path.delimiter).filter(Boolean)])];
  return { ...baseEnv, PATH: merged.join(path.delimiter) };
}

function parseAgyModelsOutput(rawText) {
  const clean = String(rawText || '')
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/\r/g, '\n');
  const seen = new Set();
  const models = [];
  for (const rawLine of clean.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^([a-z0-9][a-z0-9._:-]+)(?:\t+|\s{2,})(.+)$/i);
    if (!match) continue;
    const id = match[1].trim();
    const label = match[2].trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push({ id, label: label || id });
  }
  return models;
}

function detectClaudeModels(homeDir = os.homedir(), env = process.env) {
  const seen = new Set();
  const models = [];
  const add = (id, label = '') => {
    const cleanId = typeof id === 'string' ? id.trim() : '';
    if (!cleanId || /your-demo-model/i.test(cleanId) || seen.has(cleanId)) return;
    seen.add(cleanId);
    models.push({ id: cleanId, label: label ? `${label} (${cleanId})` : cleanId });
  };

  try {
    const settingsPath = path.join(homeDir, '.claude', 'settings.json');
    if (fs.existsSync(settingsPath)) {
      const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        if (typeof parsed.model === 'string') add(parsed.model, 'settings 默认');
        if (parsed.env && typeof parsed.env === 'object') {
          for (const [key, val] of Object.entries(parsed.env)) {
            if (/_MODEL$/i.test(key) && typeof val === 'string') {
              const shortRole = key.replace(/^ANTHROPIC_(?:DEFAULT_)?/i, '').replace(/_MODEL$/i, '').toLowerCase();
              add(val, shortRole || 'env');
            }
          }
        }
      }
    }
  } catch {
    // settings.json 读取或解析失败时忽略，继续补充标准别名
  }

  if (typeof env.CLAUDE_MODELS === 'string' && env.CLAUDE_MODELS.trim()) {
    for (const item of env.CLAUDE_MODELS.split(',')) add(item);
  }
  for (const alias of ['opus', 'sonnet', 'haiku']) {
    add(alias, `别名 ${alias}`);
  }
  return models;
}

async function detectAgyModels(cliBins, childEnv) {
  if (!cliBins.agy) return [];
  try {
    const { stdout, stderr } = await runFile(cliBins.agy, ['models'], { env: childEnv, timeout: 45_000, maxBuffer: 512_000 });
    return parseAgyModelsOutput(`${stdout || ''}\n${stderr || ''}`);
  } catch (err) {
    console.warn(`[runner] 获取 agy 模型列表失败: ${err.message}`);
    return [];
  }
}

function buildSingleRoundPrompt(job) {
  return [
    '请加载并严格执行技能 `mr-review-loop` 的【单轮模式（single-round）】处理以下 MR：',
    `- MR 链接：${job.webUrl || `${job.projectPath}!${job.iid}`}`,
    `- 项目：${job.projectPath || job.projectId}（!${job.iid}）`,
    `- 源分支：${job.sourceBranch} -> 目标分支：${job.targetBranch || 'master'}`,
    `- 预期当前 MR head SHA：${job.headSha}`,
    `- 当前轮次：第 ${job.round}/${job.maxRounds} 轮`,
    '',
    '执行约束：',
    '1. 这是非交互单轮任务，直接进入单轮模式（跳过阶段 1 长时间定时等待；禁止调用 schedule 或等待下一轮 CI）。',
    '2. 仅允许处理 code-ai 的未解决审查评论；若存在任何非 code-ai（人类）未解决评论，或 MR 处于 Draft 被跳过，立即暂停。',
    '3. 若改码：仅作最小必要修复，通过定向 ESLint 与受影响单元测试后执行 git commit --amend --no-edit，核对远端 tip 并按显式 lease 推送、核验远端 head SHA 一致后，自动向 code-ai 讨论发布简洁中文回复并回读（不手动 resolve）。',
    '4. 若全为反驳（无代码改动）：核对远端 head 一致后发布反驳回复并回读，然后输出 rebutted 状态。',
    '5. 结束时在回复最后一行严格输出单行：',
    'MR_REVIEW_LOOP_RESULT: {"status":"pushed|converged|rebutted|paused","reason":"简短中文说明","headSha":"最终SHA","fixedCount":0,"rebuttedCount":0,"humanBlocked":false,"draftSkipped":false}',
  ].join('\n');
}

function buildRunnerCommand(job, cliBins, options = {}) {
  const runner = job.runner === 'claude' ? 'claude' : 'agy';
  const prompt = buildSingleRoundPrompt(job);
  const timeoutMs = Number(options.timeoutMs) || 20 * 60_000;
  const timeoutSecs = Math.max(60, Math.ceil(timeoutMs / 1000));

  if (runner === 'claude') {
    if (!cliBins.claude) throw new Error('本机未找到 claude CLI，请在 .runner.env 中配置 CLAUDE_BIN');
    const mode = options.claudePermissionMode || 'auto';
    const args = ['-p', prompt, '--permission-mode', mode, '--output-format', 'text'];
    if (job.model) args.push('--model', job.model);
    return { bin: cliBins.claude, args, runner };
  }

  if (!cliBins.agy) throw new Error('本机未找到 agy CLI，请在 .runner.env 中配置 AGY_BIN');
  const mode = options.agyMode || 'auto';
  const args = ['-p', prompt, '--mode', mode, '--output-format', 'text', '--print-timeout', `${timeoutSecs}s`];
  if (job.model) args.push('--model', job.model);
  return { bin: cliBins.agy, args, runner };
}

function parseLoopResult(output, context = {}) {
  const text = String(output || '');
  const { beforeHead = '', afterHead = '', exitCode = 0 } = context;
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const match = lines[i].match(/MR_REVIEW_LOOP_RESULT:\s*(\{.*\})\s*$/);
    if (!match) continue;
    try {
      const parsed = JSON.parse(match[1]);
      if (parsed && typeof parsed === 'object') {
        const status = ['pushed', 'converged', 'rebutted', 'paused'].includes(parsed.status)
          ? parsed.status
          : 'paused';
        return {
          status,
          reason: String(parsed.reason || '').trim() || `Agent 返回状态 ${status}`,
          headSha: String(parsed.headSha || afterHead || beforeHead || ''),
          newHeadSha: status === 'pushed' ? String(afterHead || parsed.headSha || '') : '',
          fixedCount: Number(parsed.fixedCount) || 0,
          rebuttedCount: Number(parsed.rebuttedCount) || 0,
          humanBlocked: Boolean(parsed.humanBlocked),
          draftSkipped: Boolean(parsed.draftSkipped),
        };
      }
    } catch {
      // 继续尝试兜底判断
    }
  }

  if (exitCode === 0 && afterHead && beforeHead && afterHead !== beforeHead) {
    return {
      status: 'pushed',
      reason: 'Agent 已更新本地提交并完成本轮处理',
      headSha: afterHead,
      newHeadSha: afterHead,
      fixedCount: 0,
      rebuttedCount: 0,
      humanBlocked: false,
      draftSkipped: false,
    };
  }

  return {
    status: 'paused',
    reason: exitCode === 0
      ? '未解析到 MR_REVIEW_LOOP_RESULT 结构化结果，已暂停以便人工核查日志'
      : `Agent 进程异常退出（code=${exitCode}），请查看日志`,
    headSha: afterHead || beforeHead || '',
    newHeadSha: '',
    fixedCount: 0,
    rebuttedCount: 0,
    humanBlocked: false,
    draftSkipped: false,
  };
}

function requestJson(baseUrl, apiPath, { method = 'GET', token = '', body } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(apiPath, baseUrl);
    const transport = target.protocol === 'https:' ? https : http;
    const payload = body !== undefined ? JSON.stringify(body) : '';
    const headers = { Accept: 'application/json' };
    if (token) headers['X-Review-Loop-Token'] = token;
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }

    const req = transport.request(
      {
        hostname: target.hostname,
        port: target.port || (target.protocol === 'https:' ? 443 : 80),
        method,
        path: target.pathname + target.search,
        headers,
        timeout: 15_000,
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { raw += chunk; });
        res.on('end', () => {
          let json = {};
          try {
            json = raw ? JSON.parse(raw) : {};
          } catch {
            json = { error: raw.slice(0, 200) };
          }
          if (res.statusCode >= 400) {
            const err = new Error(json.error || `HTTP ${res.statusCode}`);
            err.statusCode = res.statusCode;
            reject(err);
            return;
          }
          resolve(json);
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('请求看板超时')));
    if (payload) req.write(payload);
    req.end();
  });
}

async function scanWorktrees(repos) {
  const map = new Map();
  for (const repo of repos) {
    try {
      const { stdout } = await runFile('git', ['-C', repo, 'worktree', 'list', '--porcelain', '-z'], {
        timeout: 5000,
        maxBuffer: 512_000,
      });
      for (const row of parseWorktrees(stdout)) {
        if (row.branch && !map.has(row.branch)) {
          map.set(row.branch, row.path);
        }
      }
    } catch (err) {
      console.warn(`[runner] 扫描仓库 worktree 失败 (${repo}): ${err.message}`);
    }
  }
  return map;
}

async function gitHeadSha(dir) {
  const { stdout } = await runFile('git', ['-C', dir, 'rev-parse', 'HEAD'], { timeout: 5000 });
  return stdout.trim();
}

async function gitDirtyStatus(dir) {
  const { stdout } = await runFile('git', ['-C', dir, 'status', '--porcelain'], { timeout: 5000 });
  return stdout.trim();
}

function executeCommand(bin, args, { cwd, env, timeoutMs, onProgress, shouldAbort }) {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let combined = '';
    let timedOut = false;
    let cancelled = false;
    let finished = false;
    let abortStarted = false;

    const append = (chunk) => {
      combined += chunk.toString('utf8');
      if (combined.length > 64 * 1024) {
        combined = combined.slice(-64 * 1024);
      }
    };
    child.stdout.on('data', append);
    child.stderr.on('data', append);

    let killTimer = null;
    const abortChild = (markTimedOut) => {
      if (finished || abortStarted) return;
      abortStarted = true;
      if (markTimedOut) timedOut = true;
      else cancelled = true;
      try { child.kill('SIGTERM'); } catch {}
      killTimer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
      }, markTimedOut ? 10_000 : 5_000);
    };

    const progressTimer = setInterval(async () => {
      if (finished) return;
      if (typeof onProgress === 'function') {
        Promise.resolve(onProgress(combined.slice(-8000))).catch(() => {});
      }
      if (typeof shouldAbort === 'function') {
        try {
          if (await shouldAbort()) abortChild(false);
        } catch {}
      }
    }, 5_000);

    const timeoutTimer = setTimeout(() => {
      abortChild(true);
    }, timeoutMs);

    const finish = (code) => {
      if (finished) return;
      finished = true;
      clearInterval(progressTimer);
      clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      resolve({ exitCode: code == null ? 1 : code, output: combined, timedOut, cancelled });
    };

    child.on('close', finish);
    child.on('error', (err) => {
      combined += '\n' + err.message;
      finish(1);
    });
  });
}

async function startRunner() {
  loadDotEnv();
  const dashboardUrl = (process.env.DASHBOARD_URL || 'http://127.0.0.1:7788').replace(/\/+$/, '');
  const token = (process.env.REVIEW_LOOP_TOKEN || '').trim();
  const repos = [...new Set(
    (process.env.RUNNER_REPOS || process.env.WORKBENCH_REPOS || '')
      .split(path.delimiter)
      .map((item) => item.trim())
      .filter(Boolean)
      .map((item) => path.resolve(item))
  )];
  const pollMs = Math.max(5000, parseInt(process.env.RUNNER_POLL_MS || '30000', 10) || 30_000);
  const timeoutMs = Math.max(60_000, parseInt(process.env.RUNNER_TIMEOUT_MS || String(20 * 60_000), 10) || 20 * 60_000);
  const runnerName = (process.env.RUNNER_NAME || os.hostname() || 'mac-runner').trim();
  const agyMode = (process.env.AGY_MODE || 'auto').trim();
  const claudePermissionMode = (process.env.CLAUDE_PERMISSION_MODE || 'auto').trim();

  if (!repos.length) {
    console.error('[runner] 未配置 RUNNER_REPOS（或 WORKBENCH_REPOS），无法定位本机 worktree。');
    process.exit(1);
  }

  const cliBins = detectCli();
  const capabilities = Object.entries(cliBins).filter(([, p]) => Boolean(p)).map(([name]) => name);
  const childEnv = buildChildEnv(cliBins);
  const availableModels = {
    agy: [],
    claude: cliBins.claude ? detectClaudeModels() : [],
  };
  const logDir = path.join(os.homedir(), '.local', 'state', 'mr-review-loop', 'logs');
  fs.mkdirSync(logDir, { recursive: true });

  console.log(`[runner] 已启动 ${runnerName} -> ${dashboardUrl}`);
  console.log(`[runner] 监控仓库: ${repos.join(', ')}`);
  console.log(`[runner] 可用执行器: ${capabilities.join(', ') || '无'} (agy=${cliBins.agy || '未找到'}, claude=${cliBins.claude || '未找到'})`);
  console.log(`[runner] 初始模型: claude=${availableModels.claude.length} 个（agy 模型列表正在后台探测）`);

  const WORKTREE_CACHE_TTL = 60_000;
  const processStartedAt = new Date().toISOString();
  let stopping = false;
  let busyJobId = '';
  let cachedTrees = null;
  let cachedTreesAt = 0;

  const getWorktrees = async ({ force = false } = {}) => {
    if (!force && cachedTrees && Date.now() - cachedTreesAt < WORKTREE_CACHE_TTL) {
      return cachedTrees;
    }
    cachedTrees = await scanWorktrees(repos);
    cachedTreesAt = Date.now();
    return cachedTrees;
  };

  const report = (payload) => requestJson(dashboardUrl, '/api/review-loop/runner/report', {
    method: 'POST',
    token,
    body: payload,
  }).catch((err) => {
    console.error(`[runner] 上报结果失败: ${err.message}`);
  });

  const sendHeartbeat = async ({ includeWorktrees = true, forceWorktrees = false } = {}) => {
    const trees = includeWorktrees ? await getWorktrees({ force: forceWorktrees }) : null;
    const payload = {
      name: runnerName,
      host: os.hostname(),
      pid: process.pid,
      startedAt: processStartedAt,
      capabilities,
      busyJobId,
    };
    if (trees) {
      payload.worktrees = [...trees.keys()];
      payload.models = availableModels;
    }
    const res = await requestJson(dashboardUrl, '/api/review-loop/runner/heartbeat', {
      method: 'POST',
      token,
      body: payload,
    });
    return { trees, control: res.control || {} };
  };

  async function runJob(job, trees) {
    busyJobId = job.jobId;
    const worktreePath = trees.get(job.sourceBranch);
    if (!worktreePath) {
      await report({
        jobId: job.jobId,
        phase: 'done',
        status: 'paused',
        reason: `本机未找到分支 ${job.sourceBranch} 对应的 worktree，请先检出该分支`,
      });
      return;
    }

    const dirty = await gitDirtyStatus(worktreePath);
    if (dirty) {
      await report({
        jobId: job.jobId,
        phase: 'done',
        status: 'paused',
        reason: `worktree (${worktreePath}) 存在未提交改动，已安全暂停`,
      });
      return;
    }

    const beforeHead = await gitHeadSha(worktreePath);
    const htmlDir = path.join(worktreePath, 'html');
    const cwd = fs.existsSync(htmlDir) ? htmlDir : worktreePath;

    let cmd;
    try {
      cmd = buildRunnerCommand(job, cliBins, { timeoutMs, agyMode, claudePermissionMode });
    } catch (err) {
      await report({
        jobId: job.jobId,
        phase: 'done',
        status: 'paused',
        reason: err.message,
      });
      return;
    }

    console.log(`[runner] 开始执行 !${job.iid} (round ${job.round}/${job.maxRounds}, runner=${cmd.runner}, cwd=${cwd})`);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const logPath = path.join(logDir, `mr-${job.iid}-${stamp}.log`);

    const execRes = await executeCommand(cmd.bin, cmd.args, {
      cwd,
      env: childEnv,
      timeoutMs,
      onProgress: (logTail) => {
        report({ jobId: job.jobId, phase: 'progress', logTail });
      },
      shouldAbort: async () => {
        const hb = await sendHeartbeat({ includeWorktrees: false });
        return hb.control?.cancelJobId === job.jobId;
      },
    });

    try {
      fs.writeFileSync(logPath, execRes.output);
    } catch {}

    const afterHead = await gitHeadSha(worktreePath).catch(() => beforeHead);
    if (execRes.cancelled) {
      await report({
        jobId: job.jobId,
        phase: 'done',
        status: 'paused',
        reason: '已在看板手动中止当前任务',
        headSha: afterHead,
        exitCode: execRes.exitCode,
        logTail: execRes.output.slice(-8000),
      });
      return;
    }
    if (execRes.timedOut) {
      await report({
        jobId: job.jobId,
        phase: 'done',
        status: 'paused',
        reason: `执行超过 ${Math.round(timeoutMs / 60_000)} 分钟超时终止，日志见 ${logPath}`,
        headSha: afterHead,
        exitCode: execRes.exitCode,
        logTail: execRes.output.slice(-8000),
      });
      return;
    }

    const parsed = parseLoopResult(execRes.output, {
      beforeHead,
      afterHead,
      exitCode: execRes.exitCode,
    });
    console.log(`[runner] 完成 !${job.iid} -> ${parsed.status}: ${parsed.reason}`);
    await report({
      jobId: job.jobId,
      phase: 'done',
      ...parsed,
      exitCode: execRes.exitCode,
      logTail: execRes.output.slice(-8000),
    });
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  process.on('SIGINT', () => { stopping = true; });
  process.on('SIGTERM', () => { stopping = true; });

  let restartExit = false;
  if (cliBins.agy) {
    detectAgyModels(cliBins, childEnv).then((models) => {
      if (!models.length || stopping) return;
      availableModels.agy = models;
      console.log(`[runner] 已探测到 agy 模型: ${models.length} 个`);
      sendHeartbeat({ includeWorktrees: true }).catch(() => {});
    });
  }
  while (!stopping) {
    try {
      const { trees, control } = await sendHeartbeat();
      if (control.restartId) {
        console.log('[runner] 收到看板重启指令，准备退出（由 launchd 自动拉起）');
        restartExit = true;
        break;
      }
      if (!control.paused) {
        const { job } = await requestJson(dashboardUrl, '/api/review-loop/runner/claim', {
          method: 'POST',
          token,
        });
        if (job) {
          try {
            const freshTrees = await getWorktrees({ force: true });
            await runJob(job, freshTrees);
          } finally {
            busyJobId = '';
          }
          continue;
        }
      }
    } catch (err) {
      console.error(`[runner] 轮询异常: ${err.message}`);
    }
    await sleep(pollMs);
  }
  console.log('[runner] 已停止');
  if (restartExit) process.exit(0);
}

if (require.main === module) {
  startRunner().catch((err) => {
    console.error('[runner] 致命错误:', err);
    process.exit(1);
  });
}

module.exports = {
  parseEnvFile,
  detectCli,
  buildChildEnv,
  parseAgyModelsOutput,
  detectClaudeModels,
  buildSingleRoundPrompt,
  buildRunnerCommand,
  parseLoopResult,
};
