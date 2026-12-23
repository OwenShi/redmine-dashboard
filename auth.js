'use strict';

/**
 * 访问鉴权：
 * - 浏览器侧（/api/*）使用管理员口令登录后的 HttpOnly 签名会话 Cookie。
 * - Runner 侧（/api/review-loop/runner/*）仅接受 REVIEW_LOOP_TOKEN，两者互不混用。
 */

const crypto = require('crypto');

const SESSION_COOKIE = 'df_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 10;
const MAX_BODY_BYTES = 16 * 1024;

function timingSafeEqualStr(expected, actual) {
  if (typeof expected !== 'string' || typeof actual !== 'string' || !expected || !actual) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function parseCookies(header) {
  const map = {};
  for (const part of String(header || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (!name) continue;
    try {
      map[name] = decodeURIComponent(value);
    } catch {
      map[name] = value;
    }
  }
  return map;
}

function readJsonBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let done = false;
    const chunks = [];
    const fail = (err) => {
      if (done) return;
      done = true;
      reject(err);
    };
    req.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > limit) {
        const err = new Error('请求体过大');
        err.statusCode = 413;
        fail(err);
        try { req.destroy(); } catch {}
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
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
    req.on('error', fail);
  });
}

function createAuth(deps = {}) {
  const password = String(deps.password || process.env.WEB_PASSWORD || '').trim();
  const runnerToken = String(deps.runnerToken || process.env.REVIEW_LOOP_TOKEN || '').trim();
  const sessionSecret = String(
    deps.sessionSecret || process.env.WEB_SESSION_SECRET || crypto.createHash('sha256').update('df-session:' + password).digest('hex')
  );
  const sessionTtlMs = Number.isFinite(deps.sessionTtlMs) && deps.sessionTtlMs > 0 ? deps.sessionTtlMs : SESSION_TTL_MS;
  const loginWindowMs = Number.isFinite(deps.loginWindowMs) && deps.loginWindowMs > 0 ? deps.loginWindowMs : LOGIN_WINDOW_MS;
  const loginMaxFailures = Number.isFinite(deps.loginMaxFailures) ? deps.loginMaxFailures : LOGIN_MAX_FAILURES;
  const sendJson = deps.sendJson || ((res, statusCode, data) => {
    const body = JSON.stringify(data);
    res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(body);
  });
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const failures = new Map(); // ip -> { count, firstAt, lastAt }

  function authEnabled() {
    return Boolean(password);
  }

  function sign(payload) {
    return crypto.createHmac('sha256', sessionSecret).update(payload).digest('base64url');
  }

  function createSessionToken(issuedAt = now()) {
    const payload = 'v1.' + String(issuedAt);
    return payload + '.' + sign(payload);
  }

  function verifySessionToken(token) {
    if (!token || typeof token !== 'string') return false;
    const parts = token.split('.');
    if (parts.length !== 3 || parts[0] !== 'v1') return false;
    const issuedAt = Number(parts[1]);
    if (!Number.isFinite(issuedAt) || issuedAt <= 0) return false;
    const payload = parts[0] + '.' + parts[1];
    if (!timingSafeEqualStr(sign(payload), parts[2])) return false;
    return now() - issuedAt >= 0 && now() - issuedAt <= sessionTtlMs;
  }

  function sessionCookie(token, maxAgeSeconds) {
    const parts = [
      SESSION_COOKIE + '=' + token,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
      'Max-Age=' + String(maxAgeSeconds),
    ];
    if (deps.secureCookie) parts.push('Secure');
    return parts.join('; ');
  }

  function isAuthenticated(req) {
    if (!authEnabled()) {
      // 未配置 WEB_PASSWORD 时只允许本机访问，避免内网写接口裸奔；配置口令后按会话 Cookie 校验。
      return isLocalRequest(req);
    }
    const cookies = parseCookies(req.headers?.cookie);
    return verifySessionToken(cookies[SESSION_COOKIE]);
  }

  function checkRunnerAuth(req) {
    const provided = String(req.headers?.['x-review-loop-token'] || '').trim();
    if (runnerToken) return timingSafeEqualStr(runnerToken, provided);
    // 未配置 Runner Token 时仅允许本机访问，内网请求必须配置
    return deps.isLocalRequest ? deps.isLocalRequest(req) : false;
  }

  function isLocalRequest(req) {
    if (deps.isLocalRequest) return deps.isLocalRequest(req);
    const host = String(req.headers?.host || '').toLowerCase();
    const ip = String(req.socket?.remoteAddress || '');
    const loopback = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
    return loopback && /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(host);
  }

  function checkOrigin(req) {
    const origin = req.headers?.origin;
    if (!origin) return true;
    const host = String(req.headers?.host || '').toLowerCase();
    return origin === 'http://' + host || origin === 'https://' + host;
  }

  function clientIp(req) {
    return String(req.socket?.remoteAddress || 'unknown');
  }

  function loginStateFor(req) {
    const ip = clientIp(req);
    const entry = failures.get(ip);
    if (!entry) return { locked: false, retryAfterMs: 0 };
    if (now() - entry.firstAt >= loginWindowMs) {
      failures.delete(ip);
      return { locked: false, retryAfterMs: 0 };
    }
    if (entry.count < loginMaxFailures) return { locked: false, retryAfterMs: 0 };
    return { locked: true, retryAfterMs: Math.max(1000, loginWindowMs - (now() - entry.firstAt)) };
  }

  function recordLoginFailure(req) {
    const ip = clientIp(req);
    const entry = failures.get(ip);
    if (!entry || now() - entry.firstAt >= loginWindowMs) {
      failures.set(ip, { count: 1, firstAt: now(), lastAt: now() });
      return;
    }
    entry.count += 1;
    entry.lastAt = now();
  }

  function clearLoginFailures(req) {
    failures.delete(clientIp(req));
  }

  /** 处理 /api/auth/*；返回 true 表示已处理响应 */
  async function handleAuthRoute(req, res, url) {
    const pathname = url.pathname;
    if (req.method === 'GET' && pathname === '/api/auth/status') {
      const authenticated = isAuthenticated(req);
      sendJson(res, 200, {
        authEnabled: authEnabled(),
        authenticated,
        canWrite: authenticated,
        runnerAuthConfigured: Boolean(runnerToken),
      });
      return true;
    }
    if (req.method === 'POST' && pathname === '/api/auth/login') {
      if (!authEnabled()) {
        if (isLocalRequest(req)) {
          sendJson(res, 200, { ok: true, authenticated: true, authEnabled: false });
        } else {
          sendJson(res, 403, { error: '服务端未配置 WEB_PASSWORD，内网访问已被禁用' });
        }
        return true;
      }
      if (!checkOrigin(req)) {
        sendJson(res, 403, { error: '请求来源无效' });
        return true;
      }
      const state = loginStateFor(req);
      if (state.locked) {
        const retrySec = Math.ceil(state.retryAfterMs / 1000);
        res.setHeader('Retry-After', String(retrySec));
        sendJson(res, 429, { error: `尝试次数过多，请 ${retrySec} 秒后再试` });
        return true;
      }
      let body;
      try {
        body = await readJsonBody(req, MAX_BODY_BYTES);
      } catch (err) {
        sendJson(res, err.statusCode || 400, { error: err.message });
        return true;
      }
      const provided = String(body.password || '');
      if (!timingSafeEqualStr(password, provided)) {
        recordLoginFailure(req);
        sendJson(res, 401, { error: '口令错误' });
        return true;
      }
      clearLoginFailures(req);
      const token = createSessionToken();
      res.setHeader('Set-Cookie', sessionCookie(token, Math.floor(sessionTtlMs / 1000)));
      sendJson(res, 200, { ok: true, authenticated: true, authEnabled: true });
      return true;
    }
    if (req.method === 'POST' && pathname === '/api/auth/logout') {
      if (checkOrigin(req)) {
        res.setHeader('Set-Cookie', sessionCookie('', 0));
      }
      sendJson(res, 200, { ok: true });
      return true;
    }
    return false;
  }

  return {
    authEnabled,
    runnerAuthConfigured: () => Boolean(runnerToken),
    isAuthenticated,
    isLocalRequest,
    checkRunnerAuth,
    checkOrigin,
    verifySessionToken,
    createSessionToken,
    handleAuthRoute,
  };
}

module.exports = {
  createAuth,
  parseCookies,
  timingSafeEqualStr,
  SESSION_COOKIE,
};
