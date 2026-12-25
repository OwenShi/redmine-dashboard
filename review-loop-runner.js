#!/usr/bin/env node
'use strict';

const { execFile, spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');
const { promisify } = require('util');
const { StringDecoder } = require('string_decoder');
const { parseWorktrees } = require('./workbench-server');

const runFile = promisify(execFile);
const DEFAULT_CLAUDE_ALLOWED_TOOLS = 'Bash,Read,Edit,Write,Glob,Grep,TodoWrite,Skill,WebFetch,WebSearch';
const RUNNER_PROGRESS_INTERVAL_MS = 2000;
const RUNNER_ABORT_CHECK_MS = 5000;
const RUNNER_PROGRESS_TAIL_LIMIT = 4000;
const RUNNER_OUTPUT_LIMIT = 64 * 1024;
const RUNNER_STEP_LINES_LIMIT = 120;
const RUNNER_STEP_LINE_LIMIT = 260;
const RUNNER_RESULT_TEXT_LIMIT = 32 * 1024;
const RUNNER_STDERR_LIMIT = 8 * 1024;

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
  const order = [];
  const rolesByModel = new Map();
  const aliasTargets = new Map();
  const cleanModel = (id) => {
    const val = typeof id === 'string' ? id.trim() : '';
    if (!val || /your-demo-model/i.test(val)) return '';
    return val;
  };
  const register = (id, role = '') => {
    const cleanId = cleanModel(id);
    if (!cleanId) return;
    if (!rolesByModel.has(cleanId)) {
      rolesByModel.set(cleanId, []);
      order.push(cleanId);
    }
    if (role) {
      const roles = rolesByModel.get(cleanId);
      if (!roles.includes(role)) roles.push(role);
    }
  };

  try {
    const settingsPath = path.join(homeDir, '.claude', 'settings.json');
    if (fs.existsSync(settingsPath)) {
      const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        if (typeof parsed.model === 'string') register(parsed.model, '默认');
        if (parsed.env && typeof parsed.env === 'object') {
          if (typeof parsed.env.ANTHROPIC_MODEL === 'string') register(parsed.env.ANTHROPIC_MODEL, '默认');
          for (const [alias, envKey] of [
            ['opus', 'ANTHROPIC_DEFAULT_OPUS_MODEL'],
            ['sonnet', 'ANTHROPIC_DEFAULT_SONNET_MODEL'],
            ['haiku', 'ANTHROPIC_DEFAULT_HAIKU_MODEL'],
          ]) {
            const target = cleanModel(parsed.env[envKey]);
            if (target) {
              aliasTargets.set(alias, target);
              register(target, alias);
            }
          }
          for (const [key, val] of Object.entries(parsed.env)) {
            if (!/_MODEL$/i.test(key) || typeof val !== 'string') continue;
            if (['ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL'].includes(key)) continue;
            const shortRole = key.replace(/^ANTHROPIC_(?:DEFAULT_)?/i, '').replace(/_MODEL$/i, '').toLowerCase();
            register(val, shortRole);
          }
        }
      }
    }
  } catch {
    // settings.json 读取或解析失败时忽略，继续补充标准别名
  }

  if (typeof env.CLAUDE_MODELS === 'string' && env.CLAUDE_MODELS.trim()) {
    for (const item of env.CLAUDE_MODELS.split(',')) register(item);
  }

  const models = order.map((id) => {
    const roles = rolesByModel.get(id) || [];
    return {
      id,
      label: roles.length ? `${id}（${roles.join(' / ')}）` : id,
    };
  });

  // 仅保留未被 settings.json 显式映射到具体模型的标准别名，避免中转场景下出现重复黑盒别名
  for (const alias of ['opus', 'sonnet', 'haiku']) {
    if (aliasTargets.has(alias) || rolesByModel.has(alias)) continue;
    models.push({ id: alias, label: `${alias}（官方别名）` });
  }
  return models;
}

function detectCliDefaults(homeDir = os.homedir(), env = process.env) {
  let agyDefault = '';
  let claudeDefault = '';

  try {
    const agySettingsPath = path.join(homeDir, '.gemini', 'antigravity-cli', 'settings.json');
    if (fs.existsSync(agySettingsPath)) {
      const parsed = JSON.parse(fs.readFileSync(agySettingsPath, 'utf8'));
      if (parsed && typeof parsed.model === 'string') {
        agyDefault = parsed.model.trim().slice(0, 120);
      }
    }
  } catch {
    // ignore
  }

  try {
    const claudeSettingsPath = path.join(homeDir, '.claude', 'settings.json');
    let model = '';
    let effort = '';
    if (fs.existsSync(claudeSettingsPath)) {
      const parsed = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        model = String(parsed.model || parsed.env?.ANTHROPIC_MODEL || '').trim();
        effort = String(parsed.env?.CLAUDE_CODE_EFFORT_LEVEL || '').trim();
      }
    }
    if (!model && typeof env.ANTHROPIC_MODEL === 'string') model = env.ANTHROPIC_MODEL.trim();
    if (!effort && typeof env.CLAUDE_CODE_EFFORT_LEVEL === 'string') effort = env.CLAUDE_CODE_EFFORT_LEVEL.trim();
    if (model && !/your-demo-model/i.test(model)) {
      claudeDefault = (effort ? `${model} · ${effort}` : model).slice(0, 120);
    }
  } catch {
    // ignore
  }

  return { agy: agyDefault, claude: claudeDefault };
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
  if (job.humanBatch) {
    const targets = Array.isArray(job.targetDiscussions) ? job.targetDiscussions : [];
    return [
      '请按 `mr-review-loop` 的【单轮模式（single-round）】处理以下 MR（本任务约束优先于技能中关于“仅处理 code-ai 评论 / 遇非 code-ai 评论熔断”的默认规则，其余取证、修复、校验、推送与回复规范继续执行）：',
      `- MR 链接：${job.webUrl || `${job.projectPath}!${job.iid}`}`,
      `- 项目：${job.projectPath || job.projectId}（!${job.iid}）`,
      `- 源分支：${job.sourceBranch} -> 目标分支：${job.targetBranch || 'master'}`,
      `- 预期当前 MR head SHA：${job.headSha}`,
      `- 当前轮次：第 ${job.round}/${job.maxRounds} 轮`,
      `- 本批未解决评论数：${targets.length}`,
      '',
      '目标讨论快照（仅允许处理以下 discussionId，包含人工评论与尚未回复的 code-ai 评论）：',
      ...targets.map((target, index) => (
        `  ${index + 1}. discussionId=${target.discussionId} rootNoteId=${target.rootNoteId} lastNoteId=${target.lastNoteId || target.rootNoteId} author=@${target.author || 'unknown'}`
      )),
      '',
      '执行约束：',
      '1. 本任务是由使用者在控制台显式发起的当前未解决评论批次修复。无论目标讨论由 code-ai 还是人工 Reviewer 创建，以下列出的 discussionId 均按本轮允许处理的评论对待；但只允许处理上面列出的 discussionId，不得扩大范围。',
      '2. 执行前先重新拉取 MR head 与 discussions，逐条核对每个目标的 discussionId、rootNoteId、lastNoteId 与评论作者；任一目标已解决、内容被编辑、出现新回复（lastNoteId 变化），或 MR head 与预期不一致时，立即输出 paused，不改码、不推送、不回复。',
      '3. 其他未列出的未解决讨论（包括已回复的 code-ai 评论或其他人工评论）一律不处理、不回复、不 resolve，也不要因为存在这些讨论而暂停本批次。',
      '4. 若改码：仅作目标评论所需的最小必要修复，通过定向 ESLint 与受影响单元测试后执行 git commit --amend --no-edit，核对远端 tip 并按显式 lease 推送，核验远端 head SHA 一致后，仅向目标讨论发布简洁中文回复并回读（不手动 resolve）。服务端会在下一轮 web-ai-review 成功后自动关闭这批目标讨论。',
      '5. 若目标评论全部不成立、无需改码：不修改、不推送，仅在目标讨论回复说明并输出 rebutted 状态；不要自动关闭讨论。',
      '6. 结束时在回复最后一行严格输出单行：',
      'MR_REVIEW_LOOP_RESULT: {"status":"pushed|rebutted|paused","reason":"简短中文说明","headSha":"最终SHA","fixedCount":0,"rebuttedCount":0,"humanBlocked":false,"draftSkipped":false}',
    ].join('\n');
  }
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
    const mode = options.claudePermissionMode || 'dontAsk';
    const args = ['-p', prompt, '--permission-mode', mode, '--output-format', 'stream-json', '--verbose'];
    const allowedTools = String(
      options.claudeAllowedTools || (mode === 'dontAsk' ? DEFAULT_CLAUDE_ALLOWED_TOOLS : '')
    ).trim();
    if (mode === 'dontAsk' && allowedTools) args.push('--allowedTools', allowedTools);
    if (job.model) args.push('--model', job.model);
    return { bin: cliBins.claude, args, runner, outputFormat: 'stream-json' };
  }

  if (!cliBins.agy) throw new Error('本机未找到 agy CLI，请在 .runner.env 中配置 AGY_BIN');
  const mode = options.agyMode || 'auto';
  const args = ['-p', prompt, '--mode', mode, '--output-format', 'stream-json', '--print-timeout', `${timeoutSecs}s`];
  if (job.model) args.push('--model', job.model);
  return { bin: cliBins.agy, args, runner, outputFormat: 'stream-json' };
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

function isValidBranchName(branch) {
  if (typeof branch !== 'string') return false;
  const name = branch.trim();
  if (!name || name !== branch || name.length > 200) return false;
  if (name.startsWith('-') || name.startsWith('/') || name.endsWith('/') || name.endsWith('.')) return false;
  if (name.includes('..') || name.includes('//') || name.includes('@{')) return false;
  return /^[A-Za-z0-9._/-]+$/.test(name);
}

function worktreeTargetPath(root, repo, branch) {
  const repoName = path.basename(repo) || 'repo';
  const slug = branch
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'branch';
  const hash = crypto.createHash('sha1').update(branch).digest('hex').slice(0, 6);
  return path.join(root, repoName, `${slug}-${hash}`);
}

async function gitRefExists(repo, ref) {
  try {
    await runFile('git', ['-C', repo, 'show-ref', '--verify', '--quiet', ref], { timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

async function prepareWorktreeForBranch(repos, branch, options = {}) {
  const list = Array.isArray(repos) ? repos : [];
  const cleanBranch = String(branch || '').trim();
  if (!isValidBranchName(cleanBranch)) {
    return { ok: false, message: `分支名不合法：${cleanBranch || '(空)'}` };
  }
  const existing = await scanWorktrees(list);
  if (existing.has(cleanBranch)) {
    return { ok: true, path: existing.get(cleanBranch), message: '该分支的 worktree 已存在' };
  }
  let repo = '';
  let remoteRef = '';
  for (const candidate of list) {
    if (await gitRefExists(candidate, `refs/heads/${cleanBranch}`)) {
      repo = candidate;
      break;
    }
  }
  if (!repo) {
    for (const candidate of list) {
      for (const remoteName of ['origin', 'gitlab']) {
        const ref = `refs/remotes/${remoteName}/${cleanBranch}`;
        if (await gitRefExists(candidate, ref)) {
          repo = candidate;
          remoteRef = ref;
          break;
        }
      }
      if (repo) break;
    }
  }
  if (!repo) {
    return { ok: false, message: `本机仓库中未找到分支 ${cleanBranch}，请先拉取或创建该分支` };
  }
  const root = options.root || path.join(os.homedir(), '.local', 'state', 'mr-review-loop', 'worktrees');
  const target = worktreeTargetPath(root, repo, cleanBranch);
  if (fs.existsSync(target)) {
    return { ok: false, message: `目标 worktree 目录已存在：${target}` };
  }
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const args = remoteRef
      ? ['-C', repo, 'worktree', 'add', '--track', '-b', cleanBranch, target, remoteRef]
      : ['-C', repo, 'worktree', 'add', target, cleanBranch];
    await runFile('git', args, { timeout: 60_000, maxBuffer: 512_000 });
    return {
      ok: true,
      path: target,
      message: remoteRef ? `已从 ${remoteRef} 创建本地分支并检出` : '已创建 worktree',
    };
  } catch (err) {
    const detail = String(err && err.stderr ? err.stderr : (err && err.message) || '')
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .pop() || 'git worktree add 失败';
    return { ok: false, message: detail.slice(0, 400) };
  }
}

async function gitHeadSha(dir) {
  const { stdout } = await runFile('git', ['-C', dir, 'rev-parse', 'HEAD'], { timeout: 5000 });
  return stdout.trim();
}

// 未跟踪杂项（OS 元数据、Agent 会话元数据）不应阻塞 worktree 安全检查；
// 其余未跟踪文件（可能是用户新写的源码）仍按脏工作区处理。
const DIRTY_NOISE_PATTERNS = [
  /(^|\/)\.DS_Store$/,
  /(^|\/)Thumbs\.db$/i,
  /(^|\/)\.workbuddy(\/|$)/,
];

function summarizeDirtyEntries(raw) {
  const lines = String(raw || '').split(/\r?\n/).map((line) => line.trimEnd()).filter(Boolean);
  const entries = [];
  let ignored = 0;
  for (const line of lines) {
    const entryPath = line.slice(3).trim();
    if (/^\?\?/.test(line) && DIRTY_NOISE_PATTERNS.some((re) => re.test(entryPath))) {
      ignored += 1;
      continue;
    }
    entries.push(line);
  }
  return { entries, ignored };
}

function describeDirtyPreview(entries, limit = 6) {
  return entries.slice(0, limit).map((line) => line.trim()).join('；').slice(0, 240);
}

async function gitDirtyStatus(dir) {
  const { stdout } = await runFile('git', ['-C', dir, 'status', '--porcelain', '--untracked-files=all'], { timeout: 5000 });
  const raw = stdout.trim();
  if (!raw) return '';
  const { entries, ignored } = summarizeDirtyEntries(raw);
  if (!entries.length) {
    if (ignored) console.warn(`[runner] 忽略 ${ignored} 项未跟踪杂项（.DS_Store / .workbuddy 等）：${dir}`);
    return '';
  }
  return entries.join('\n');
}

function describeRunnerCommand(cmd) {
  const bin = cmd && cmd.bin ? String(cmd.bin) : '';
  const args = Array.isArray(cmd?.args) ? cmd.args.map(String) : [];
  const parts = [bin];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (i === 1 && args[0] === '-p') {
      parts.push('<prompt>');
    } else if (/\s/.test(arg)) {
      parts.push(JSON.stringify(arg));
    } else {
      parts.push(arg);
    }
  }
  return parts.filter(Boolean).join(' ').slice(0, 500);
}

async function collectGitChanges(dir, beforeHead, afterHead) {
  if (!beforeHead || !afterHead || beforeHead === afterHead) {
    return { changedFiles: [], diffStat: '', commits: [] };
  }
  try {
    const range = `${beforeHead}..${afterHead}`;
    const [nsRes, statRes, logRes] = await Promise.all([
      runFile('git', ['-C', dir, 'diff', '--name-status', range], { timeout: 5000, maxBuffer: 256_000 }),
      runFile('git', ['-C', dir, 'diff', '--shortstat', range], { timeout: 5000 }),
      runFile('git', ['-C', dir, 'log', '--format=%H%x09%s', range], { timeout: 5000, maxBuffer: 128_000 }),
    ]);
    const changedFiles = String(nsRes.stdout || '').trim().split(/\r?\n/).filter(Boolean).slice(0, 80).map((line) => {
      const parts = line.split('\t');
      return {
        status: String(parts[0] || '').trim().slice(0, 12),
        path: parts.slice(1).join(' → ').trim().slice(0, 300),
      };
    }).filter((item) => item.path);
    const commits = String(logRes.stdout || '').trim().split(/\r?\n/).filter(Boolean).slice(0, 8).map((line) => {
      const idx = line.indexOf('\t');
      return {
        sha: (idx >= 0 ? line.slice(0, idx) : line).trim().slice(0, 40),
        subject: (idx >= 0 ? line.slice(idx + 1) : '').trim().slice(0, 200),
      };
    });
    return { changedFiles, diffStat: String(statRes.stdout || '').trim().slice(0, 200), commits };
  } catch (err) {
    return { changedFiles: [], diffStat: '', commits: [], error: `采集改动失败：${err.message}`.slice(0, 200) };
  }
}

async function cleanWorktreeChanges(worktreePath, branch) {
  const cleanBranch = String(branch || '').trim() || 'dirty';
  if (!worktreePath) return { ok: false, message: '未找到该分支对应的 worktree' };
  let dirty;
  try {
    dirty = await gitDirtyStatus(worktreePath);
  } catch (err) {
    return { ok: false, message: `读取 worktree 状态失败：${err.message}` };
  }
  const preview = describeDirtyPreview(String(dirty || '').split(/\r?\n/).filter(Boolean));
  if (!dirty) return { ok: true, message: 'worktree 本来就没有未提交改动', preview: '' };
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const message = `review-loop 自动暂存 ${cleanBranch} ${stamp}`;
  try {
    await runFile('git', ['-C', worktreePath, 'stash', 'push', '--include-untracked', '-m', message], {
      timeout: 60_000,
      maxBuffer: 256_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    const after = await gitDirtyStatus(worktreePath);
    const afterPreview = describeDirtyPreview(String(after || '').split(/\r?\n/).filter(Boolean));
    if (after) {
      return { ok: false, message: `暂存后工作区仍有未提交改动：${afterPreview || '未知'}`, preview };
    }
    return { ok: true, message: '已暂存到 git stash', preview, stashMessage: message };
  } catch (err) {
    const detail = String(err && err.stderr ? err.stderr : (err && err.message) || '').trim().split(/\r?\n/).filter(Boolean).pop() || 'stash 失败';
    return { ok: false, message: `暂存未提交改动失败：${detail.slice(0, 200)}`, preview };
  }
}

async function syncWorktreeToRemote(worktreePath, sourceBranch) {
  const branch = String(sourceBranch || '').trim();
  if (!worktreePath) return { ok: false, message: `本机未找到分支 ${branch} 对应的 worktree，请先准备 worktree` };
  if (!isValidBranchName(branch)) return { ok: false, message: `分支名不合法：${branch}` };
  let dirty;
  try {
    dirty = await gitDirtyStatus(worktreePath);
  } catch (err) {
    return { ok: false, message: `读取 worktree 状态失败：${err.message}` };
  }
  if (dirty) {
    const preview = describeDirtyPreview(dirty.split(/\r?\n/));
    return { ok: false, message: `worktree 存在未提交改动，不能自动同步，请先清理：${worktreePath}${preview ? `（${preview}）` : ''}` };
  }
  let remotes = [];
  try {
    const { stdout } = await runFile('git', ['-C', worktreePath, 'remote'], { timeout: 5000 });
    remotes = String(stdout || '').split(/\r?\n/).map((item) => item.trim()).filter(Boolean);
  } catch {}
  if (!remotes.length) return { ok: false, message: 'worktree 未配置 git remote' };
  const ordered = [...new Set(['origin', 'gitlab', ...remotes].filter((name) => remotes.includes(name)))];
  let fetchedSha = '';
  let lastErr = '';
  for (const remote of ordered) {
    try {
      await runFile('git', ['-C', worktreePath, 'fetch', '--no-tags', remote, `refs/heads/${branch}`], {
        timeout: 60_000,
        maxBuffer: 512_000,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      });
      const { stdout } = await runFile('git', ['-C', worktreePath, 'rev-parse', 'FETCH_HEAD'], { timeout: 5000 });
      const sha = String(stdout || '').trim();
      if (/^[0-9a-f]{40}$/i.test(sha)) {
        fetchedSha = sha;
        break;
      }
    } catch (err) {
      const detail = String(err && err.stderr ? err.stderr : (err && err.message) || '')
        .trim()
        .split(/\r?\n/)
        .filter(Boolean)
        .pop() || 'fetch 失败';
      lastErr = `${remote}: ${detail.trim()}`.slice(0, 240);
    }
  }
  if (!fetchedSha) {
    return { ok: false, message: `无法从远端获取分支 ${branch}${lastErr ? `（${lastErr}）` : ''}` };
  }
  try {
    await runFile('git', ['-C', worktreePath, 'reset', '--hard', fetchedSha], { timeout: 30_000, maxBuffer: 256_000 });
    const after = await gitHeadSha(worktreePath);
    return { ok: true, headSha: after, path: worktreePath, message: '已同步到远端最新提交' };
  } catch (err) {
    const detail = String(err && err.stderr ? err.stderr : (err && err.message) || '').trim().slice(0, 240) || 'reset 失败';
    return { ok: false, message: `重置 worktree 失败：${detail}` };
  }
}

function pruneRunnerLogs(logDir, { maxFiles = 200, maxAgeDays = 14, now = () => Date.now() } = {}) {
  const files = [];
  let names;
  try {
    names = fs.readdirSync(logDir);
  } catch {
    return { removed: 0 };
  }
  for (const name of names) {
    if (!/^mr-.*\.log$/.test(name)) continue;
    const full = path.join(logDir, name);
    try {
      const stat = fs.statSync(full);
      if (stat.isFile()) files.push({ full, mtimeMs: stat.mtimeMs });
    } catch {}
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const maxAgeMs = Math.max(0, Number(maxAgeDays) || 0) * 24 * 60 * 60 * 1000;
  const nowMs = now();
  let removed = 0;
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    const tooMany = i >= maxFiles;
    const tooOld = maxAgeMs > 0 && nowMs - file.mtimeMs > maxAgeMs;
    if (!tooMany && !tooOld) continue;
    try {
      fs.unlinkSync(file.full);
      removed += 1;
    } catch {}
  }
  return { removed };
}

function stripTerminalControls(value) {
  return String(value ?? '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r/g, '');
}

function compactStepLine(value, max = RUNNER_STEP_LINE_LIMIT) {
  const clean = stripTerminalControls(value).replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  return clean.length > max ? clean.slice(0, max - 1) + '…' : clean;
}

function lastMeaningfulLine(value, max = 180) {
  const lines = stripTerminalControls(value).split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  if (!lines.length) return '';
  const tail = lines[lines.length - 1];
  return tail.length > max ? tail.slice(0, max - 1) + '…' : tail;
}

function isCommandToolName(name) {
  return /^(bash|run_command|execute_command|shell)$/i.test(String(name || '').trim());
}

function formatToolAction(name, input) {
  const tool = String(name || '').trim();
  const args = input && typeof input === 'object' ? input : {};
  const pick = (...keys) => {
    for (const key of keys) {
      if (args[key] != null && String(args[key]).trim()) return String(args[key]);
    }
    const lowerArgs = new Map(Object.entries(args).map(([key, value]) => [key.toLowerCase(), value]));
    for (const key of keys) {
      const value = lowerArgs.get(key.toLowerCase());
      if (value != null && String(value).trim()) return String(value);
    }
    return '';
  };
  const short = (value) => compactStepLine(value, 180);
  switch (tool.toLowerCase()) {
    case 'read':
    case 'read_file':
    case 'read_resource':
    case 'view_file': {
      const file = short(pick('file_path', 'path', 'file', 'notebook_path', 'AbsolutePath', 'TargetFile'));
      return file ? `读取文件：${file}` : '读取文件';
    }
    case 'edit':
    case 'write':
    case 'edit_file':
    case 'write_to_file':
    case 'replace_file_content':
    case 'multi_replace_file_content':
    case 'multi_edit':
    case 'multiedit':
    case 'notebook_edit':
    case 'notebookedit': {
      const file = short(pick('file_path', 'path', 'file', 'notebook_path', 'AbsolutePath', 'TargetFile'));
      return file ? `修改文件：${file}` : '修改文件';
    }
    case 'bash':
    case 'run_command':
    case 'execute_command':
    case 'shell': {
      const command = short(pick('command', 'cmd', 'script', 'CommandLine'));
      return command ? `运行命令：${command}` : '运行命令';
    }
    case 'grep':
    case 'grep_search': {
      const pattern = short(pick('pattern', 'query', 'Query'));
      return pattern ? `搜索代码：${pattern}` : '搜索代码';
    }
    case 'glob':
    case 'find_by_name':
    case 'list_dir': {
      const pattern = short(pick('pattern', 'path', 'Path', 'Dir'));
      return pattern ? `查找文件：${pattern}` : '查找文件';
    }
    case 'skill': {
      const skill = short(pick('skill', 'name', 'command'));
      return skill ? `加载技能：${skill}` : '加载技能';
    }
    case 'task': {
      const desc = short(pick('description', 'prompt'));
      return desc ? `委派子任务：${desc}` : '委派子任务';
    }
    case 'webfetch':
    case 'read_url_content': {
      const url = short(pick('url'));
      return url ? `访问页面：${url}` : '访问页面';
    }
    case 'websearch':
    case 'search_web': {
      const query = short(pick('query', 'Query'));
      return query ? `搜索资料：${query}` : '搜索资料';
    }
    case 'todowrite':
    case 'manage_task':
      return '更新任务清单';
    default:
      return tool ? `调用工具：${tool}` : '调用工具';
  }
}

function createRunnerOutputProcessor() {
  let stdoutPending = '';
  let stderrPending = '';
  const stdoutDecoder = new StringDecoder('utf8');
  const stderrDecoder = new StringDecoder('utf8');
  let structured = false;
  let finished = false;
  const steps = [];
  const plainLines = [];
  const toolNames = new Map();
  let assistantText = '';
  let agyTranscript = '';
  let agyStreamText = '';
  let agyStreamPreview = '';
  let agyStreamKey = '';
  let finalResultText = '';
  let stderrText = '';

  const appendBounded = (current, piece, limit) => {
    const next = current + piece;
    return next.length > limit ? next.slice(-limit) : next;
  };

  const pushStep = (line) => {
    const clean = compactStepLine(line);
    if (!clean) return;
    if (steps[steps.length - 1] === clean) return;
    steps.push(clean);
    if (steps.length > RUNNER_STEP_LINES_LIMIT) steps.splice(0, steps.length - RUNNER_STEP_LINES_LIMIT);
  };

  const pushAssistantStepLines = (value) => {
    const text = stripTerminalControls(value).trim();
    if (!text) return;
    const lines = text.split('\n').map((line) => line.trim()).filter(Boolean).slice(0, 4);
    if (!lines.length) return;
    pushStep('AI：' + compactStepLine(lines[0]));
    for (const line of lines.slice(1)) pushStep('   ' + compactStepLine(line));
  };

  const addAssistantText = (value) => {
    const text = stripTerminalControls(value).trim();
    if (!text) return;
    assistantText = appendBounded(assistantText, text + '\n', RUNNER_RESULT_TEXT_LIMIT);
    pushAssistantStepLines(text);
  };

  const finalizeAgyStream = () => {
    if (agyStreamText.trim()) pushAssistantStepLines(agyStreamText);
    agyStreamText = '';
    agyStreamPreview = '';
    agyStreamKey = '';
  };

  const appendAgyDelta = (delta) => {
    if (!delta) return;
    agyStreamText = appendBounded(agyStreamText, delta, RUNNER_RESULT_TEXT_LIMIT);
    agyTranscript = appendBounded(agyTranscript, delta, RUNNER_RESULT_TEXT_LIMIT);
    const tailSource = agyStreamText.length > 4096 ? agyStreamText.slice(-4096) : agyStreamText;
    const flat = stripTerminalControls(tailSource).replace(/\s+/g, ' ').trim();
    if (!flat) {
      agyStreamPreview = '';
      return;
    }
    agyStreamPreview = 'AI：' + (flat.length > 220 ? '…' + flat.slice(-220) : flat);
  };

  const handleAgyStepUpdate = (payload) => {
    if (!payload || typeof payload !== 'object') return;
    const stepType = String(payload.step_type || '').toLowerCase();
    const state = String(payload.state || '').toUpperCase();
    const stepIndex = payload.step_index != null ? String(payload.step_index) : '';
    const conversationId = String(payload.conversation_id || '');
    if (stepType === 'user_input') return;
    if (stepType === 'agent_response') {
      const delta = typeof payload.text_delta === 'string'
        ? stripTerminalControls(payload.text_delta)
        : extractText(payload.text_delta ?? payload.text ?? '');
      const stepKey = `${conversationId}:${stepIndex}`;
      if (agyStreamKey && agyStreamKey !== stepKey) finalizeAgyStream();
      if (state === 'ACTIVE' || state === 'RUNNING' || state === 'IN_PROGRESS') {
        agyStreamKey = stepKey;
        appendAgyDelta(delta);
        return;
      }
      if (state === 'DONE' || state === 'COMPLETED' || state === 'ERROR' || state === 'FAILED') {
        agyStreamKey = stepKey;
        appendAgyDelta(delta);
        if (state === 'DONE' || state === 'COMPLETED') {
          finalizeAgyStream();
        } else if (agyStreamText.trim()) {
          pushStep('! ' + compactStepLine(agyStreamText.trim()));
          agyStreamText = '';
          agyStreamPreview = '';
          agyStreamKey = '';
        }
      }
      return;
    }
    if (stepType === 'tool') {
      if (agyStreamPreview || agyStreamKey) finalizeAgyStream();
      const info = payload.tool_info && typeof payload.tool_info === 'object' ? payload.tool_info : {};
      const name = String(payload.tool_name || info.name || '工具').trim() || '工具';
      const toolKey = `agy:${conversationId}:${stepIndex}`;
      if (state === 'ACTIVE' || state === 'RUNNING' || state === 'IN_PROGRESS') {
        if (stepIndex !== '') toolNames.set(toolKey, name);
        pushStep(formatToolAction(name, info.parameters || info.input || info.arguments || {}));
        return;
      }
      if (state === 'DONE' || state === 'COMPLETED' || state === 'ERROR' || state === 'FAILED') {
        const storedName = toolNames.get(toolKey) || name;
        const outputValue = info.output ?? info.result ?? payload.output ?? info.error ?? payload.error ?? '';
        const outputText = extractText(outputValue);
        const errorValue = info.error || info.error_message || payload.error || payload.error_message || '';
        const failed = state === 'ERROR' || state === 'FAILED'
          || Boolean(info.is_error || info.error || info.error_message || payload.is_error || payload.error || payload.error_message)
          || /Command exited with code [1-9]\d*\.?/i.test(outputText);
        if (failed) {
          const detailSource = String(errorValue || outputText).slice(-8000);
          const detail = lastMeaningfulLine(detailSource, 180);
          pushStep(`! 工具失败（${storedName}）${detail ? '：' + detail : ''}`);
        } else if (isCommandToolName(storedName)) {
          const detail = lastMeaningfulLine(outputText.slice(-8000), 180);
          if (detail) pushStep(`• 命令完成：${detail}`);
        }
      }
    }
  };

  const extractText = (value) => {
    if (value == null) return '';
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) return value.map(extractText).filter(Boolean).join('\n');
    if (typeof value === 'object') {
      if (typeof value.text === 'string') return value.text;
      if (typeof value.output === 'string') return value.output;
      if (typeof value.response === 'string') return value.response;
      if (value.content != null) return extractText(value.content);
    }
    return '';
  };

  const handleBlock = (block) => {
    if (block == null) return;
    if (typeof block === 'string') {
      addAssistantText(block);
      return;
    }
    if (typeof block !== 'object') return;
    const type = String(block.type || '').toLowerCase();
    if (type === 'text' || type === 'output_text') {
      addAssistantText(block.text ?? block.content ?? '');
      return;
    }
    if (type === 'thinking' || type === 'redacted_thinking' || type === 'reasoning') return;
    if (type === 'tool_use' || type === 'tool_call') {
      const name = String(block.name || block.tool_name || block.tool || '').trim();
      const id = String(block.id || block.tool_use_id || block.call_id || '');
      if (id) toolNames.set(id, name);
      pushStep(formatToolAction(name, block.input || block.arguments || block.args || block.params || {}));
      return;
    }
    if (type === 'tool_result') {
      const id = String(block.tool_use_id || block.id || block.call_id || '');
      const name = toolNames.get(id) || String(block.tool_name || block.name || '工具');
      const resultText = extractText(block.content ?? block.output ?? block.result);
      const failed = Boolean(block.is_error || block.error);
      if (failed) {
        const detail = lastMeaningfulLine(String(resultText || block.error || '').slice(-8000), 180);
        pushStep(`! 工具失败（${name}）${detail ? '：' + detail : ''}`);
      } else if (isCommandToolName(name)) {
        const detail = lastMeaningfulLine(String(resultText || '').slice(-8000), 180);
        if (detail) pushStep(`• 命令完成：${detail}`);
      }
      return;
    }
    if (type === 'error') {
      pushStep('! ' + compactStepLine(block.message || block.error || '执行异常'));
      return;
    }
    if (block.content != null || block.message != null || block.text != null) {
      handleBlocks(block.content ?? block.message ?? block.text);
    }
  };

  const handleBlocks = (blocks) => {
    if (Array.isArray(blocks)) {
      for (const block of blocks) handleBlock(block);
    } else {
      handleBlock(blocks);
    }
  };

  const handleObject = (obj) => {
    if (!obj || typeof obj !== 'object') return;
    if (obj.event && typeof obj.event === 'object') {
      handleObject(obj.event);
      return;
    }
    const eventName = typeof obj.event === 'string' ? obj.event.trim().toLowerCase() : '';
    if (eventName) {
      const payload = obj[obj.event] && typeof obj[obj.event] === 'object' ? obj[obj.event] : null;
      if (eventName === 'init') {
        pushStep('模型会话已启动');
        return;
      }
      if (eventName === 'step_update' && payload) {
        handleAgyStepUpdate(payload);
        return;
      }
      if (eventName === 'result') {
        finalizeAgyStream();
        const resultPayload = payload || obj;
        const status = String(resultPayload.status || '').trim().toUpperCase();
        const response = extractText(resultPayload.response ?? resultPayload.result ?? resultPayload.output ?? resultPayload.message ?? '');
        if (response) finalResultText = stripTerminalControls(response).trim().slice(-RUNNER_RESULT_TEXT_LIMIT);
        if (status && status !== 'SUCCESS' && status !== 'COMPLETED' && status !== 'OK') {
          const detail = lastMeaningfulLine(String(resultPayload.error || resultPayload.message || response || status).slice(-4000), 200);
          pushStep(`! 执行失败（${status}）${detail ? '：' + detail : ''}`);
        }
        return;
      }
      if (eventName === 'error' && payload) {
        pushStep('! ' + compactStepLine(payload.message || payload.error || payload.detail || '执行异常'));
        return;
      }
    }
    const type = String(obj.type || eventName || '').toLowerCase();
    if (type === 'system' || type === 'init') {
      if (String(obj.subtype || '').toLowerCase() === 'init') pushStep('模型会话已启动');
      return;
    }
    if (type === 'stream_event') return;
    if (type === 'result' || type === 'final' || type === 'done') {
      const result = extractText(obj.result ?? obj.output ?? obj.message ?? '');
      if (result) finalResultText = result.slice(-RUNNER_RESULT_TEXT_LIMIT);
      if (obj.is_error) pushStep('! ' + compactStepLine(obj.result || obj.error || '执行失败'));
      return;
    }
    if (obj.message && typeof obj.message === 'object') {
      if (obj.message.content != null) {
        handleBlocks(obj.message.content);
        return;
      }
      if (typeof obj.message === 'string') {
        addAssistantText(obj.message);
        return;
      }
    }
    if (obj.content != null) {
      handleBlocks(obj.content);
      return;
    }
    if (typeof obj.message === 'string') {
      addAssistantText(obj.message);
      return;
    }
    if (typeof obj.text === 'string') {
      addAssistantText(obj.text);
      return;
    }
    if (typeof obj.delta === 'string' && (type === 'assistant' || type === 'message')) {
      addAssistantText(obj.delta);
      return;
    }
    if (obj.error != null) {
      const error = typeof obj.error === 'string' ? obj.error : (obj.error.message || '执行异常');
      pushStep('! ' + compactStepLine(error));
      return;
    }
    if (obj.name && (obj.input || obj.arguments || obj.args)) {
      pushStep(formatToolAction(obj.name, obj.input || obj.arguments || obj.args));
    }
  };

  const handleStdoutLine = (rawLine) => {
    const line = stripTerminalControls(rawLine).trim();
    if (!line) return;
    if (line.startsWith('{') || line.startsWith('[')) {
      try {
        const parsed = JSON.parse(line);
        structured = true;
        if (Array.isArray(parsed)) {
          for (const item of parsed) handleObject(item);
        } else {
          handleObject(parsed);
        }
        return;
      } catch {
        // 不是完整 JSON 行，按普通文本处理
      }
    }
    plainLines.push(line);
    if (plainLines.length > 200) plainLines.splice(0, plainLines.length - 200);
    pushStep(line);
  };

  const pushStdout = (chunk) => {
    stdoutPending += typeof chunk === 'string' ? chunk : stdoutDecoder.write(chunk);
    const lines = stdoutPending.split('\n');
    stdoutPending = lines.pop() || '';
    for (const line of lines) handleStdoutLine(line);
    if (stdoutPending.length > 128 * 1024) {
      handleStdoutLine(stdoutPending);
      stdoutPending = '';
    }
  };

  const appendStderrLine = (rawLine) => {
    const line = stripTerminalControls(rawLine).trim();
    if (!line) return;
    stderrText = appendBounded(stderrText, (stderrText ? '\n' : '') + line, RUNNER_STDERR_LIMIT);
  };

  const pushStderr = (chunk) => {
    stderrPending += typeof chunk === 'string' ? chunk : stderrDecoder.write(chunk);
    const lines = stderrPending.split('\n');
    stderrPending = lines.pop() || '';
    for (const line of lines) appendStderrLine(line);
    if (stderrPending.length > 64 * 1024) {
      appendStderrLine(stderrPending);
      stderrPending = '';
    }
  };

  const finish = () => {
    if (finished) return;
    finished = true;
    const stdoutRest = stdoutDecoder.end();
    if (stdoutRest) stdoutPending += stdoutRest;
    const stderrRest = stderrDecoder.end();
    if (stderrRest) stderrPending += stderrRest;
    if (stdoutPending) handleStdoutLine(stdoutPending);
    stdoutPending = '';
    if (stderrPending) appendStderrLine(stderrPending);
    stderrPending = '';
    finalizeAgyStream();
  };

  const getProgressTail = () => {
    const selected = [];
    let length = 0;
    const lines = agyStreamPreview ? [...steps, agyStreamPreview] : steps;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i];
      if (length + line.length + 1 > RUNNER_PROGRESS_TAIL_LIMIT && selected.length) break;
      selected.unshift(line);
      length += line.length + 1;
    }
    return selected.join('\n').slice(-RUNNER_PROGRESS_TAIL_LIMIT);
  };

  const getStderr = () => stderrText;

  const getOutput = (exitCode = 0) => {
    if (!structured && plainLines.length) {
      const text = plainLines.join('\n');
      const suffix = exitCode !== 0 && stderrText ? `\n[stderr]\n${stderrText}` : '';
      return (text + suffix).slice(-RUNNER_OUTPUT_LIMIT);
    }
    const chunks = [];
    if (steps.length) chunks.push(steps.join('\n'));
    if (finalResultText) chunks.push(finalResultText);
    else if (agyTranscript.trim()) chunks.push(agyTranscript.trim());
    else if (assistantText) chunks.push(assistantText.trim());
    if (assistantText && finalResultText && assistantText !== finalResultText
      && assistantText.includes('MR_REVIEW_LOOP_RESULT:') && !finalResultText.includes('MR_REVIEW_LOOP_RESULT:')) {
      chunks.push(assistantText.trim());
    }
    if (agyTranscript.trim() && finalResultText
      && agyTranscript.includes('MR_REVIEW_LOOP_RESULT:') && !finalResultText.includes('MR_REVIEW_LOOP_RESULT:')) {
      chunks.push(agyTranscript.trim());
    }
    if (plainLines.length) chunks.push(plainLines.join('\n'));
    if (exitCode !== 0 && stderrText) chunks.push('[stderr]\n' + stderrText);
    return chunks.filter(Boolean).join('\n').slice(-RUNNER_OUTPUT_LIMIT);
  };

  return { pushStdout, pushStderr, finish, getProgressTail, getOutput, getStderr };
}

function executeCommand(bin, args, { cwd, env, timeoutMs, onProgress, onStart, shouldAbort }) {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    if (typeof onStart === 'function') {
      try { onStart(child); } catch {}
    }
    const processor = createRunnerOutputProcessor();
    let timedOut = false;
    let cancelled = false;
    let finished = false;
    let abortStarted = false;
    let progressTail = '';
    let progressInFlight = false;
    let activeProgress = null;
    let lastAbortCheck = Date.now();

    child.stdout.on('data', (chunk) => processor.pushStdout(chunk));
    child.stderr.on('data', (chunk) => processor.pushStderr(chunk));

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
      const nextTail = processor.getProgressTail();
      if (typeof onProgress === 'function' && nextTail && nextTail !== progressTail && !progressInFlight) {
        progressTail = nextTail;
        progressInFlight = true;
        activeProgress = Promise.resolve(onProgress(nextTail)).catch(() => {}).finally(() => {
          progressInFlight = false;
          activeProgress = null;
        });
      }
      if (typeof shouldAbort === 'function' && Date.now() - lastAbortCheck >= RUNNER_ABORT_CHECK_MS) {
        lastAbortCheck = Date.now();
        try {
          if (await shouldAbort()) abortChild(false);
        } catch {}
      }
    }, RUNNER_PROGRESS_INTERVAL_MS);

    const timeoutTimer = setTimeout(() => {
      abortChild(true);
    }, timeoutMs);

    const finish = async (code) => {
      if (finished) return;
      finished = true;
      clearInterval(progressTimer);
      clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      if (activeProgress) {
        try { await activeProgress; } catch {}
      }
      processor.finish();
      const exitCode = code == null ? 1 : code;
      resolve({
        exitCode,
        output: processor.getOutput(exitCode),
        stderr: processor.getStderr(),
        timedOut,
        cancelled,
      });
    };

    child.on('close', finish);
    child.on('error', (err) => {
      processor.pushStderr('\n' + err.message + '\n');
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
  const claudePermissionMode = (process.env.CLAUDE_PERMISSION_MODE || 'dontAsk').trim();
  const claudeAllowedTools = (process.env.CLAUDE_ALLOWED_TOOLS || DEFAULT_CLAUDE_ALLOWED_TOOLS).trim();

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
  const cliDefaults = detectCliDefaults();
  const logDir = path.join(os.homedir(), '.local', 'state', 'mr-review-loop', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  pruneRunnerLogs(logDir, {
    maxFiles: Number(process.env.RUNNER_LOG_MAX_FILES) || 200,
    maxAgeDays: Number(process.env.RUNNER_LOG_RETENTION_DAYS) || 14,
  });

  console.log(`[runner] 已启动 ${runnerName} -> ${dashboardUrl}`);
  console.log(`[runner] 监控仓库: ${repos.join(', ')}`);
  console.log(`[runner] 可用执行器: ${capabilities.join(', ') || '无'} (agy=${cliBins.agy || '未找到'}, claude=${cliBins.claude || '未找到'})`);
  console.log(`[runner] 初始模型: claude=${availableModels.claude.length} 个（agy 模型列表正在后台探测）`);
  console.log(`[runner] claude 权限模式: ${claudePermissionMode}${claudePermissionMode === 'dontAsk' ? '（允许工具: ' + claudeAllowedTools + '）' : ''}`);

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

  async function handleWorktreeRequests(requests) {
    if (!Array.isArray(requests) || !requests.length) return;
    const root = process.env.RUNNER_WORKTREE_ROOT
      ? path.resolve(process.env.RUNNER_WORKTREE_ROOT)
      : undefined;
    for (const request of requests) {
      const requestId = String(request.requestId || '');
      const branch = String(request.sourceBranch || '').trim();
      let result;
      try {
        result = await prepareWorktreeForBranch(repos, branch, { root });
      } catch (err) {
        result = { ok: false, message: err.message };
      }
      if (result.ok) {
        console.log(`[runner] 已准备 worktree ${branch} -> ${result.path}`);
        cachedTrees = null;
        cachedTreesAt = 0;
      } else {
        console.warn(`[runner] 准备 worktree 失败 ${branch}: ${result.message}`);
      }
      try {
        await requestJson(dashboardUrl, '/api/review-loop/runner/worktree-result', {
          method: 'POST',
          token,
          body: {
            key: request.key,
            requestId,
            ok: result.ok,
            path: result.path || '',
            message: result.message || '',
          },
        });
      } catch (err) {
        console.error(`[runner] 回报 worktree 结果失败: ${err.message}`);
      }
    }
    await getWorktrees({ force: true });
  }

  async function handleWorktreeSyncRequests(requests) {
    if (!Array.isArray(requests) || !requests.length) return;
    for (const request of requests) {
      const requestId = String(request.requestId || '');
      const branch = String(request.sourceBranch || '').trim();
      let result;
      try {
        const trees = await getWorktrees({ force: true });
        result = await syncWorktreeToRemote(trees.get(branch), branch);
      } catch (err) {
        result = { ok: false, message: err.message };
      }
      if (result.ok) {
        console.log(`[runner] 已同步 worktree ${branch} -> ${result.headSha || ''} (${result.path})`);
        cachedTrees = null;
        cachedTreesAt = 0;
      } else {
        console.warn(`[runner] 同步 worktree 失败 ${branch}: ${result.message}`);
      }
      try {
        await requestJson(dashboardUrl, '/api/review-loop/runner/worktree-sync-result', {
          method: 'POST',
          token,
          body: {
            key: request.key,
            requestId,
            ok: result.ok,
            headSha: result.headSha || '',
            message: result.message || '',
          },
        });
      } catch (err) {
        console.error(`[runner] 回报 worktree 同步结果失败: ${err.message}`);
      }
    }
    await getWorktrees({ force: true });
  }

  async function handleWorktreeCleanRequests(requests) {
    if (!Array.isArray(requests) || !requests.length) return;
    for (const request of requests) {
      const requestId = String(request.requestId || '');
      const branch = String(request.sourceBranch || '').trim();
      let result;
      try {
        const trees = await getWorktrees({ force: true });
        result = await cleanWorktreeChanges(trees.get(branch), branch);
      } catch (err) {
        result = { ok: false, message: err.message };
      }
      if (result.ok) {
        console.log(`[runner] 已清理 worktree 未提交改动 ${branch}: ${result.message}`);
        cachedTrees = null;
        cachedTreesAt = 0;
      } else {
        console.warn(`[runner] 清理 worktree 失败 ${branch}: ${result.message}`);
      }
      try {
        await requestJson(dashboardUrl, '/api/review-loop/runner/worktree-clean-result', {
          method: 'POST',
          token,
          body: {
            key: request.key,
            requestId,
            ok: result.ok,
            message: result.message || '',
            preview: result.preview || '',
          },
        });
      } catch (err) {
        console.error(`[runner] 回报 worktree 清理结果失败: ${err.message}`);
      }
    }
    await getWorktrees({ force: true });
  }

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
      payload.defaultModels = cliDefaults;
    }
    const res = await requestJson(dashboardUrl, '/api/review-loop/runner/heartbeat', {
      method: 'POST',
      token,
      body: payload,
    });
    const control = res.control || {};
    if (!busyJobId && Array.isArray(control.worktreeRequests) && control.worktreeRequests.length) {
      await handleWorktreeRequests(control.worktreeRequests);
    }
    if (!busyJobId && Array.isArray(control.worktreeSyncRequests) && control.worktreeSyncRequests.length) {
      await handleWorktreeSyncRequests(control.worktreeSyncRequests);
    }
    if (!busyJobId && Array.isArray(control.worktreeCleanRequests) && control.worktreeCleanRequests.length) {
      await handleWorktreeCleanRequests(control.worktreeCleanRequests);
    }
    return { trees, control };
  };

  async function runJob(job, trees) {
    busyJobId = job.jobId;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const runStartedMs = Date.now();
    const runStartedAt = new Date(runStartedMs).toISOString();
    const logPath = path.join(logDir, `mr-${job.iid}-${stamp}.log`);
    const writeJobLog = (text) => {
      try { fs.writeFileSync(logPath, text); } catch {}
    };
    const baseRun = () => ({
      startedAt: runStartedAt,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - runStartedMs,
      logPath,
    });
    const worktreePath = trees.get(job.sourceBranch);
    if (!worktreePath) {
      const reason = `本机未找到分支 ${job.sourceBranch} 对应的 worktree，请在「自动收敛」控制台点击「准备 worktree」，或先在本地检出该分支`;
      const logText = `[${new Date().toISOString()}] [no_worktree] ${reason}\n`;
      writeJobLog(logText);
      console.warn(`[runner] 暂停 !${job.iid}: ${reason}（日志 ${logPath}）`);
      await report({
        jobId: job.jobId,
        phase: 'done',
        status: 'paused',
        blocker: 'no_worktree',
        reason,
        logTail: logText,
        run: baseRun(),
      });
      return;
    }

    const dirty = await gitDirtyStatus(worktreePath);
    if (dirty) {
      const preview = describeDirtyPreview(dirty.split(/\r?\n/));
      const reason = `worktree (${worktreePath}) 存在未提交改动，已安全暂停${preview ? `：${preview}` : ''}`;
      const logText = `[${new Date().toISOString()}] [dirty_worktree] ${reason}\n`;
      writeJobLog(logText);
      console.warn(`[runner] 暂停 !${job.iid}: ${reason}（日志 ${logPath}）`);
      await report({
        jobId: job.jobId,
        phase: 'done',
        status: 'paused',
        blocker: 'dirty_worktree',
        reason,
        logTail: logText,
        run: { ...baseRun(), worktreePath, dirtyFiles: summarizeDirtyEntries(dirty).entries.slice(0, 20) },
      });
      return;
    }

    const beforeHead = await gitHeadSha(worktreePath);
    const htmlDir = path.join(worktreePath, 'html');
    const cwd = fs.existsSync(htmlDir) ? htmlDir : worktreePath;
    if (job.headSha && beforeHead && beforeHead !== job.headSha) {
      const reason = `本地 worktree HEAD ${beforeHead.slice(0, 11)} 与远端 MR head ${job.headSha.slice(0, 11)} 不一致（远端分支已更新），请点击「同步 worktree 并继续」`;
      const logText = `[${new Date().toISOString()}] [stale_worktree] ${reason}\n`;
      writeJobLog(logText);
      console.warn(`[runner] 暂停 !${job.iid}: ${reason}（日志 ${logPath}）`);
      await report({
        jobId: job.jobId,
        phase: 'done',
        status: 'paused',
        blocker: 'stale_worktree',
        reason,
        logTail: logText,
        run: { ...baseRun(), worktreePath, cwd, beforeHead, afterHead: beforeHead },
      });
      return;
    }

    let cmd;
    try {
      cmd = buildRunnerCommand(job, cliBins, { timeoutMs, agyMode, claudePermissionMode, claudeAllowedTools });
    } catch (err) {
      const logText = `[${new Date().toISOString()}] [runner_error] ${err.message}\n`;
      writeJobLog(logText);
      await report({
        jobId: job.jobId,
        phase: 'done',
        status: 'paused',
        blocker: 'runner_error',
        reason: err.message,
        logTail: logText,
        run: { ...baseRun(), worktreePath, cwd, beforeHead },
      });
      return;
    }

    const command = describeRunnerCommand(cmd);
    console.log(`[runner] 开始执行 !${job.iid} (round ${job.round}/${job.maxRounds}, runner=${cmd.runner}, cwd=${cwd})`);

    let childPid = null;
    let childStartedAt = runStartedAt;
    const execRes = await executeCommand(cmd.bin, cmd.args, {
      cwd,
      env: childEnv,
      timeoutMs,
      onStart: (child) => {
        childPid = child && child.pid ? child.pid : null;
        childStartedAt = new Date().toISOString();
        report({
          jobId: job.jobId,
          phase: 'progress',
          event: 'started',
          pid: childPid,
          startedAt: childStartedAt,
          worktreePath,
          cwd,
          command,
          logPath,
          runner: cmd.runner,
          model: job.model || '',
        });
        console.log(`[runner] 已启动 AI 会话 !${job.iid} (pid=${childPid || '未知'}, runner=${cmd.runner}${job.model ? ', model=' + job.model : ''})`);
      },
      onProgress: (logTail) => {
        report({ jobId: job.jobId, phase: 'progress', pid: childPid, logTail });
      },
      shouldAbort: async () => {
        const hb = await sendHeartbeat({ includeWorktrees: false });
        return hb.control?.cancelJobId === job.jobId;
      },
    });

    const localLogText = [
      execRes.output,
      execRes.stderr && !execRes.output.includes(execRes.stderr) ? '[stderr]\n' + execRes.stderr : '',
    ].filter(Boolean).join('\n');
    writeJobLog(localLogText);
    const finalLogTail = execRes.output.slice(-8000);

    const afterHead = await gitHeadSha(worktreePath).catch(() => beforeHead);
    const dirtyAfter = await gitDirtyStatus(worktreePath).then((out) => Boolean(out)).catch(() => false);
    const changes = await collectGitChanges(worktreePath, beforeHead, afterHead);
    const runPayload = {
      startedAt: childStartedAt,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - runStartedMs,
      pid: childPid,
      exitCode: execRes.exitCode,
      beforeHead,
      afterHead,
      worktreePath,
      cwd,
      command,
      logPath,
      dirtyAfter,
      ...changes,
    };
    if (execRes.cancelled) {
      await report({
        jobId: job.jobId,
        phase: 'done',
        status: 'paused',
        blocker: 'cancelled',
        reason: '已在看板手动中止当前任务',
        headSha: afterHead,
        exitCode: execRes.exitCode,
        logTail: finalLogTail,
        run: runPayload,
      });
      return;
    }
    if (execRes.timedOut) {
      await report({
        jobId: job.jobId,
        phase: 'done',
        status: 'paused',
        blocker: 'timeout',
        reason: `执行超过 ${Math.round(timeoutMs / 60_000)} 分钟超时终止，日志见 ${logPath}`,
        headSha: afterHead,
        exitCode: execRes.exitCode,
        logTail: finalLogTail,
        run: runPayload,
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
      logTail: finalLogTail,
      run: runPayload,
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
  pruneRunnerLogs,
  parseEnvFile,
  detectCli,
  buildChildEnv,
  parseAgyModelsOutput,
  detectClaudeModels,
  detectCliDefaults,
  buildSingleRoundPrompt,
  buildRunnerCommand,
  parseLoopResult,
  createRunnerOutputProcessor,
  isValidBranchName,
  worktreeTargetPath,
  prepareWorktreeForBranch,
  describeRunnerCommand,
  collectGitChanges,
  syncWorktreeToRemote,
  cleanWorktreeChanges,
  summarizeDirtyEntries,
  gitDirtyStatus,
};
