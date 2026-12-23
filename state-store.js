'use strict';

/**
 * Review Loop 状态存储：
 * - schemaVersion 迁移
 * - 单实例文件锁（防止两个服务进程同时写同一个 state 文件）
 * - 按 entry key 的异步互斥锁（防止 HTTP / 巡检 / Runner 上报并发交错修改同一项）
 * - 原子写入与失败上报
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const STATE_SCHEMA_VERSION = 2;
const LOCK_STALE_MS = 30_000;

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function pidFromLock(lockFile) {
  try {
    const raw = fs.readFileSync(lockFile, 'utf8');
    const data = JSON.parse(raw);
    return {
      pid: Number(data.pid) || 0,
      host: String(data.host || ''),
      at: Number(data.at) || 0,
    };
  } catch {
    return { pid: 0, host: '', at: 0 };
  }
}

function acquireStateLock(stateFile, { now = () => Date.now(), lockStaleMs = LOCK_STALE_MS } = {}) {
  const lockFile = stateFile + '.lock';
  const payload = JSON.stringify({ pid: process.pid, host: os.hostname(), at: now() });
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lockFile, 'wx');
      try { fs.writeSync(fd, payload); } finally { fs.closeSync(fd); }
      return {
        file: lockFile,
        release() {
          try {
            const current = pidFromLock(lockFile);
            if (current.pid === process.pid) fs.unlinkSync(lockFile);
          } catch {}
        },
      };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      const holder = pidFromLock(lockFile);
      const staleByTime = !holder.at || now() - holder.at > lockStaleMs;
      const sameHost = !holder.host || holder.host === os.hostname();
      const holderDead = holder.pid && sameHost && !processAlive(holder.pid);
      if (staleByTime || holderDead) {
        try { fs.unlinkSync(lockFile); } catch {}
        continue;
      }
      const error = new Error(`另一个服务进程（PID ${holder.pid || '未知'}）正在使用状态文件 ${path.basename(stateFile)}；请先停止该进程，或为不同实例设置不同的 REVIEW_LOOP_STATE_FILE`);
      error.code = 'STATE_LOCKED';
      throw error;
    }
  }
  const error = new Error(`无法获取状态文件锁：${lockFile}`);
  error.code = 'STATE_LOCKED';
  throw error;
}

function migrateState(parsed, defaults = {}) {
  const defaultMaxRounds = Number(defaults.defaultMaxRounds) || 10;
  const raw = parsed && typeof parsed === 'object' ? parsed : {};
  const rawControl = raw.runnerControl && typeof raw.runnerControl === 'object' ? raw.runnerControl : {};
  const storedDefaults = raw.defaults && typeof raw.defaults === 'object' ? raw.defaults : {};
  const hasStoredDefault = Number(storedDefaults.maxRounds) > 0;
  const items = raw.items && typeof raw.items === 'object' ? raw.items : {};
  let changed = !raw.schemaVersion || Number(raw.schemaVersion) < STATE_SCHEMA_VERSION;
  for (const item of Object.values(items)) {
    if (!item || typeof item !== 'object') continue;
    if (!(Number(item.maxRounds) > 0)) {
      item.maxRounds = defaultMaxRounds;
      changed = true;
    } else if (!hasStoredDefault && defaultMaxRounds !== 5 && Number(item.maxRounds) === 5) {
      // 旧版状态没有 defaults 字段，maxRounds=5 表示沿用旧默认值；只在升级首次载入时迁移到新默认值，
      // 之后用户主动选择的 5 轮会因 defaults.maxRounds 已持久化而保持不被覆盖。
      item.maxRounds = defaultMaxRounds;
      changed = true;
    }
  }
  const state = {
    schemaVersion: STATE_SCHEMA_VERSION,
    items,
    runner: raw.runner && typeof raw.runner === 'object' ? raw.runner : null,
    runnerControl: {
      paused: Boolean(rawControl.paused),
      restartRequestedAt: typeof rawControl.restartRequestedAt === 'string' ? rawControl.restartRequestedAt : '',
      cancelJobId: typeof rawControl.cancelJobId === 'string' ? rawControl.cancelJobId : '',
    },
    defaults: { maxRounds: hasStoredDefault ? Number(storedDefaults.maxRounds) : defaultMaxRounds },
  };
  return { state, changed };
}

function createFileStateStore({ stateFile, defaultMaxRounds = 10, now = () => Date.now(), logger = console }) {
  const lock = acquireStateLock(stateFile, { now });
  let saveError = '';

  function init() {
    try {
      const text = fs.readFileSync(stateFile, 'utf8');
      const parsed = JSON.parse(text);
      const { state, changed } = migrateState(parsed, { defaultMaxRounds });
      if (changed) {
        try { save(state); } catch (err) {
          logger.error('[review-loop] 迁移状态写入失败: ' + err.message);
        }
      }
      return state;
    } catch (err) {
      if (err.code !== 'ENOENT') {
        const backup = stateFile + '.corrupt-' + Date.now();
        try { fs.copyFileSync(stateFile, backup); } catch {}
        logger.error(`[review-loop] 状态文件无法解析，已备份到 ${backup}: ${err.message}`);
      }
      return {
        schemaVersion: STATE_SCHEMA_VERSION,
        items: {},
        runner: null,
        runnerControl: { paused: false, restartRequestedAt: '', cancelJobId: '' },
        defaults: { maxRounds: defaultMaxRounds },
      };
    }
  }

  function save(state) {
    const dir = path.dirname(stateFile);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = stateFile + '.' + process.pid + '.' + Date.now() + '.tmp';
    try {
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
      fs.renameSync(tmp, stateFile);
      saveError = '';
    } catch (err) {
      saveError = err.message;
      try { fs.unlinkSync(tmp); } catch {}
      logger.error('[review-loop] 状态保存失败: ' + err.message);
      throw err;
    }
  }

  function release() {
    lock.release();
  }

  return { init, save, release, getSaveError: () => saveError, schemaVersion: STATE_SCHEMA_VERSION };
}

function createKeyedMutex() {
  const tails = new Map();
  return function withKeyLock(key, fn) {
    const k = String(key || '');
    const prev = tails.get(k) || Promise.resolve();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const next = prev.then(() => gate);
    tails.set(k, next);
    return prev.then(() => Promise.resolve().then(fn)).finally(() => {
      release();
      if (tails.get(k) === next) tails.delete(k);
    });
  };
}

module.exports = {
  STATE_SCHEMA_VERSION,
  acquireStateLock,
  migrateState,
  createFileStateStore,
  createKeyedMutex,
};
