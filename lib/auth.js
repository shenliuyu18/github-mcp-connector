'use strict';

const os = require('node:os');
const fs = require('node:fs');
const crypto = require('node:crypto');
const http = require('node:http');
const { spawn } = require('node:child_process');

const {
  AUTH_FILE,
  SALT_FILE,
  loadConfig,
  saveConfig,
  normalizeHost,
  oauthBase,
  ensureDir,
} = require('./config');
const { UserError } = require('./util');

const DEFAULT_SCOPES = 'repo,workflow,gist,read:org,read:user,notifications,user:email';

// token 剩余有效期低于该阈值时，提前主动刷新，避免请求正好卡在过期瞬间失败
const REFRESH_SKEW_SECONDS = 120;

/** 把 GitHub 返回的 expires_in（秒）转成绝对时间 ISO 字符串；无效值返回 null（视为不过期）。 */
function toExpiresAt(seconds) {
  const n = Number(seconds);
  return Number.isFinite(n) && n > 0 ? new Date(Date.now() + n * 1000).toISOString() : null;
}

/** 判断某个绝对过期时间是否已在 withinSeconds 秒内（null 表示不过期，返回 false）。 */
function isExpiringSoon(expiresAtIso, withinSeconds = REFRESH_SKEW_SECONDS) {
  if (!expiresAtIso) return false;
  const at = Date.parse(expiresAtIso);
  if (!Number.isFinite(at)) return false;
  return at - Date.now() <= withinSeconds * 1000;
}

/** 读取用于刷新令牌的 OAuth App Client ID（设备流 token 刷新必需）。 */
function getClientId() {
  const config = loadConfig();
  return process.env.GITHUB_CLIENT_ID || config.client_id || null;
}

/** 刷新令牌可能要求的 Client Secret（GitHub App / 启用过期策略的 OAuth App）。 */
function getClientSecret() {
  const config = loadConfig();
  return process.env.GITHUB_CLIENT_SECRET || config.client_secret || null;
}

/** 统一构造并规范化一条凭证记录。 */
function buildAuthRecord(input) {
  return {
    token: input.token,
    tokenType: input.tokenType || 'bearer',
    scope: input.scope || '',
    host: input.host,
    login: input.login || null,
    user: input.user || null,
    createdAt: new Date().toISOString(),
    authMethod: input.authMethod || 'device',
    accessTokenExpiresAt: toExpiresAt(input.accessTokenExpiresIn),
    refreshToken: input.refreshToken || null,
    refreshTokenExpiresAt: toExpiresAt(input.refreshTokenExpiresIn),
    refreshedAt: null,
  };
}

// 进行中的设备流状态（进程内）
const pending = {
  status: 'idle', // idle | pending | success | expired | denied | error
  host: null,
  userCode: null,
  verificationUri: null,
  expiresAt: null,
  interval: 5,
  startedAt: null,
  message: null,
  login: null,
  timer: null,
};

function readSalt() {
  ensureDir();
  if (fs.existsSync(SALT_FILE)) {
    return fs.readFileSync(SALT_FILE);
  }
  const salt = crypto.randomBytes(32);
  fs.writeFileSync(SALT_FILE, salt, { mode: 0o600 });
  return salt;
}

function deriveKey() {
  const salt = readSalt();
  const secret = `${os.hostname()}|${os.userInfo().username}|codearts-github-connector-v1`;
  return crypto.scryptSync(secret, salt, 32);
}

function encryptRecord(record) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveKey(), iv);
  const plaintext = Buffer.from(JSON.stringify(record), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return {
    v: 1,
    alg: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: ciphertext.toString('base64'),
  };
}

function decryptRecord(blob) {
  if (!blob || blob.v !== 1) throw new Error('未知的凭证格式');
  const iv = Buffer.from(blob.iv, 'base64');
  const tag = Buffer.from(blob.tag, 'base64');
  const data = Buffer.from(blob.data, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', deriveKey(), iv);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  return JSON.parse(plaintext);
}

function saveAuth(record) {
  ensureDir();
  const blob = encryptRecord(record);
  const tmp = `${AUTH_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(blob), { mode: 0o600 });
  fs.renameSync(tmp, AUTH_FILE);
}

function envAuth() {
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || process.env.GITHUB_PERSONAL_ACCESS_TOKEN;
  if (!token || !String(token).trim()) return null;
  const config = loadConfig();
  return {
    token: String(token).trim(),
    tokenType: 'bearer',
    scope: 'env',
    host: normalizeHost(undefined, config),
    login: null,
    user: null,
    createdAt: new Date().toISOString(),
    authMethod: 'env',
    accessTokenExpiresAt: null,
    refreshToken: null,
    refreshTokenExpiresAt: null,
    refreshedAt: null,
  };
}

function loadAuth() {
  // 环境变量显式提供的 Token 优先（CI / 多 harness 更稳定，不需要本地登录文件）
  const fromEnv = envAuth();
  if (fromEnv) return fromEnv;
  try {
    if (!fs.existsSync(AUTH_FILE)) return null;
    const blob = JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8'));
    return decryptRecord(blob);
  } catch {
    return null;
  }
}

function clearAuth() {
  try {
    if (fs.existsSync(AUTH_FILE)) fs.unlinkSync(AUTH_FILE);
  } catch {
    /* ignore */
  }
}

function getToken() {
  const auth = loadAuth();
  return auth && auth.token ? auth : null;
}

/**
 * 用 refresh_token 换取新的 access_token（GitHub App / 启用令牌过期的 OAuth App）。
 * 成功后写入本机并返回新的凭证记录；无 refresh_token、缺少 client_id 或刷新失败时返回 null。
 */
async function refreshAccessToken(existing) {
  const auth = existing || loadAuth();
  if (!auth || !auth.token || !auth.refreshToken) return null;
  if (auth.refreshTokenExpiresAt && Date.parse(auth.refreshTokenExpiresAt) <= Date.now()) return null;
  const clientId = getClientId();
  if (!clientId) return null;
  const config = loadConfig();
  const host = auth.host || normalizeHost(undefined, config);
  let res;
  try {
    const body = {
      client_id: clientId,
      grant_type: 'refresh_token',
      refresh_token: auth.refreshToken,
    };
    const clientSecret = getClientSecret();
    if (clientSecret) body.client_secret = clientSecret;
    res = await postJson(`${oauthBase(host, config)}/login/oauth/access_token`, body);
  } catch {
    return null;
  }
  const data = res.data || {};
  if (!data.access_token) return null;
  const next = {
    ...auth,
    token: data.access_token,
    tokenType: data.token_type || auth.tokenType || 'bearer',
    scope: data.scope || auth.scope || '',
    accessTokenExpiresAt: toExpiresAt(data.expires_in),
    // GitHub 可能轮换 refresh_token；有则用新的，否则沿用旧的
    refreshToken: data.refresh_token || auth.refreshToken,
    refreshTokenExpiresAt: data.refresh_token_expires_in
      ? toExpiresAt(data.refresh_token_expires_in)
      : auth.refreshTokenExpiresAt,
    refreshedAt: new Date().toISOString(),
  };
  saveAuth(next);
  return next;
}

/**
 * 返回一条可用的凭证：若 access_token 即将过期且存在 refresh_token，会先自动刷新。
 * 无凭证返回 null。
 */
async function getValidAuth() {
  const auth = loadAuth();
  if (!auth || !auth.token) return null;
  if (auth.refreshToken && isExpiringSoon(auth.accessTokenExpiresAt)) {
    const refreshed = await refreshAccessToken(auth);
    if (refreshed) return refreshed;
  }
  return auth;
}

/**
 * 使用 Personal Access Token 直接登录（长期有效，避免设备流 token 频繁过期）。
 * 会先调用 /user 校验令牌，成功后加密保存。
 */
async function savePat({ token, host } = {}) {
  const t = String(token || '').trim();
  if (!t) throw new UserError('PAT 不能为空，请传入 GitHub Personal Access Token。');
  const config = loadConfig();
  const h = normalizeHost(host, config);
  let user;
  try {
    user = await fetchUser(t, h);
  } catch (error) {
    throw new UserError(`PAT 校验失败：${(error && error.message) || error}`);
  }
  saveConfig({ host: h });
  saveAuth({
    token: t,
    tokenType: 'bearer',
    scope: 'pat',
    host: h,
    login: user.login,
    user: { login: user.login, id: user.id, name: user.name, avatar_url: user.avatar_url },
    createdAt: new Date().toISOString(),
    authMethod: 'pat',
    accessTokenExpiresAt: null,
    refreshToken: null,
    refreshTokenExpiresAt: null,
    refreshedAt: null,
  });
  return {
    ok: true,
    auth_method: 'pat',
    login: user.login,
    host: h,
    message: `已使用 PAT 登录：${user.login}。PAT 不随 8 小时过期，长期有效。`,
  };
}

async function postJson(url, body) {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': 'codearts-github-connector/1.0.0',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  return { status: response.status, data };
}

function openBrowser(url) {
  try {
    if (process.platform === 'win32') {
      spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
    return true;
  } catch {
    return false;
  }
}

async function fetchUser(token, host) {
  const config = loadConfig();
  const { apiBase } = require('./config');
  const response = await fetch(`${apiBase(host, config)}/user`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'codearts-github-connector/1.0.0',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new UserError(`令牌校验失败（HTTP ${response.status}）：${body.slice(0, 300)}`);
  }
  return response.json();
}

function stopPolling() {
  if (pending.timer) {
    clearTimeout(pending.timer);
    pending.timer = null;
  }
}

/**
 * 启动设备流登录。立即返回 user_code / verification_uri，后台自动轮询完成授权。
 */
async function startDeviceFlow({ clientId, scopes, host, open }) {
  const config = loadConfig();
  const cid = clientId || process.env.GITHUB_CLIENT_ID || config.client_id;
  if (!cid) {
    throw new UserError(
      '尚未配置 GitHub OAuth App 的 Client ID。请先完成一次性准备：\n' +
      '1. 打开 https://github.com/settings/developers → "New OAuth App"\n' +
      '2. Application name 随意填（如 CodeArts GitHub Connector）\n' +
      '3. Homepage URL 填 http://localhost\n' +
      '4. Authorization callback URL 填 http://127.0.0.1:8787/callback\n' +
      '5. 在应用详情页勾选 "Enable Device Flow"\n' +
      '6. 复制 "Client ID"，在对话里告诉我，或再次调用 gh_login 时传入 client_id 参数。'
    );
  }

  const h = normalizeHost(host, config);
  const scopeString = scopes || config.scopes || DEFAULT_SCOPES;

  let res;
  try {
    res = await postJson(`${oauthBase(h, config)}/login/device/code`, {
      client_id: cid,
      scope: scopeString,
    });
  } catch (error) {
    throw new UserError(`无法连接 GitHub 授权服务：${(error && error.message) || error}`);
  }

  const data = res.data || {};
  if (!data.device_code) {
    const hint = data.error === 'device_flow_disabled'
      ? '该 OAuth App 未启用设备流，请到 OAuth App 设置页勾选 "Enable Device Flow" 后重试。'
      : (data.error_description || data.error || `HTTP ${res.status}`);
    throw new UserError(`启动设备流失败：${hint}`);
  }

  // 持久化 client_id / scope / host，后续无需重复填写
  saveConfig({ client_id: cid, scopes: scopeString, host: h });

  stopPolling();
  pending.status = 'pending';
  pending.host = h;
  pending.userCode = data.user_code;
  pending.verificationUri = data.verification_uri;
  pending.expiresAt = Date.now() + (data.expires_in || 900) * 1000;
  pending.interval = data.interval || 5;
  pending.startedAt = Date.now();
  pending.message = null;
  pending.login = null;

  const shouldOpen = open !== false;
  const opened = shouldOpen ? openBrowser(data.verification_uri) : false;

  pollLoop(data.device_code, cid, h);

  return {
    status: 'pending',
    user_code: data.user_code,
    verification_uri: data.verification_uri,
    verification_uri_complete: data.verification_uri_complete || null,
    expires_in: data.expires_in || 900,
    interval: data.interval || 5,
    scope: scopeString,
    browser_opened: opened,
    hint: `已发起登录。请在浏览器打开 ${data.verification_uri} 并输入代码 ${data.user_code} 完成授权；完成后调用 gh_status 查看结果。`,
  };
}

async function pollLoop(deviceCode, clientId, host) {
  const config = loadConfig();
  const tick = async () => {
    if (pending.status !== 'pending') return;
    if (Date.now() > pending.expiresAt) {
      pending.status = 'expired';
      pending.message = '设备代码已过期，请重新执行 gh_login。';
      stopPolling();
      return;
    }
    let res;
    try {
      res = await postJson(`${oauthBase(host, config)}/login/oauth/access_token`, {
        client_id: clientId,
        device_code: deviceCode,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      });
    } catch (error) {
      pending.message = `轮询失败，稍后重试：${(error && error.message) || error}`;
      pending.timer = setTimeout(tick, pending.interval * 1000);
      return;
    }

    const data = res.data || {};
    if (data.access_token) {
      try {
        let login = data.login;
        let user = null;
        try {
          user = await fetchUser(data.access_token, host);
          login = user.login;
        } catch {
          /* 用户信息获取失败不影响保存 token */
        }
        saveAuth(buildAuthRecord({
          token: data.access_token,
          tokenType: data.token_type || 'bearer',
          scope: data.scope || '',
          host,
          login: login || null,
          user: user ? { login: user.login, id: user.id, name: user.name, avatar_url: user.avatar_url } : null,
          authMethod: 'device',
          accessTokenExpiresIn: data.expires_in,
          refreshToken: data.refresh_token,
          refreshTokenExpiresIn: data.refresh_token_expires_in,
        }));
        pending.status = 'success';
        pending.login = login || null;
        pending.message = `登录成功${login ? `：${login}` : ''}`;
        stopPolling();
      } catch (error) {
        pending.status = 'error';
        pending.message = `保存凭证失败：${(error && error.message) || error}`;
        stopPolling();
      }
      return;
    }

    switch (data.error) {
      case 'authorization_pending':
        break;
      case 'slow_down':
        pending.interval += 5;
        break;
      case 'expired_token':
        pending.status = 'expired';
        pending.message = '设备代码已过期，请重新执行 gh_login。';
        stopPolling();
        return;
      case 'access_denied':
        pending.status = 'denied';
        pending.message = '用户取消了授权。';
        stopPolling();
        return;
      case 'incorrect_client_credentials':
      case 'device_flow_disabled':
        pending.status = 'error';
        pending.message = data.error === 'device_flow_disabled'
          ? 'OAuth App 未启用 Device Flow，请在 GitHub 应用设置中开启。'
          : 'Client ID 无效，请检查后重试。';
        stopPolling();
        return;
      default:
        pending.status = 'error';
        pending.message = data.error_description || data.error || '未知错误';
        stopPolling();
        return;
    }
    pending.timer = setTimeout(tick, pending.interval * 1000);
  };

  pending.timer = setTimeout(tick, pending.interval * 1000);
}

// 授权码 + 本地回调（Qoder 式浏览器授权）
const oauthFlow = { status: 'idle', server: null, authUrl: null, startedAt: null, message: null, login: null, timer: null };

function stopOAuthFlow() {
  if (oauthFlow.timer) {
    clearTimeout(oauthFlow.timer);
    oauthFlow.timer = null;
  }
  if (oauthFlow.server) {
    try {
      oauthFlow.server.close();
    } catch {
      /* ignore */
    }
    oauthFlow.server = null;
  }
}

async function startOAuthFlow({ clientId, scopes, host, port, open } = {}) {
  const config = loadConfig();
  const cid = clientId || getClientId();
  const secret = getClientSecret();
  if (!cid) throw new UserError('缺少 client_id：请设置 GITHUB_CLIENT_ID 或写入 config.json');
  if (!secret) {
    throw new UserError('缺少 client_secret：授权码流程需要 OAuth App 的 Client Secret（设置 GITHUB_CLIENT_SECRET 或写入 config.json 的 client_secret）');
  }
  const h = normalizeHost(host, config);
  const scopeString = scopes || config.scopes || DEFAULT_SCOPES;
  const state = crypto.randomBytes(16).toString('hex');
  const listenPort = Number(port) || 8787;
  stopOAuthFlow();

  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      let u;
      try {
        u = new URL(req.url, 'http://127.0.0.1');
      } catch {
        res.writeHead(400);
        res.end('Bad Request');
        return;
      }
      if (u.pathname !== '/callback') {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      const err = u.searchParams.get('error');
      const code = u.searchParams.get('code');
      const st = u.searchParams.get('state');
      if (err) {
        oauthFlow.status = 'denied';
        oauthFlow.message = u.searchParams.get('error_description') || err;
        res.writeHead(400);
        res.end('授权被拒绝');
        stopOAuthFlow();
        return;
      }
      if (st !== state) {
        process.stderr.write('[github-connector] OAuth state mismatch，自动跳转到最新授权页\n');
        if (oauthFlow.authUrl) {
          res.writeHead(302, { Location: oauthFlow.authUrl });
          res.end();
          return;
        }
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('state mismatch');
        return;
      }
      try {
        const { data } = await postJson(`${oauthBase(h, config)}/login/oauth/access_token`, {
          client_id: cid,
          client_secret: secret,
          code,
        });
        if (!data.access_token) throw new Error(data.error_description || data.error || '未返回 access_token');
        let login = null;
        let user = null;
        try {
          user = await fetchUser(data.access_token, h);
          login = user.login;
        } catch {
          /* ignore */
        }
        saveAuth(
          buildAuthRecord({
            token: data.access_token,
            tokenType: data.token_type || 'bearer',
            scope: data.scope || scopeString,
            host: h,
            login: login || null,
            user: user ? { login: user.login, id: user.id, name: user.name, avatar_url: user.avatar_url } : null,
            authMethod: 'oauth',
            accessTokenExpiresIn: data.expires_in,
            refreshToken: data.refresh_token,
            refreshTokenExpiresIn: data.refresh_token_expires_in,
          })
        );
        // 保存 client_secret 以便后续自动刷新（本机文件，权限 0600）
        saveConfig({ client_id: cid, client_secret: secret, scopes: scopeString, host: h });
        oauthFlow.status = 'success';
        oauthFlow.login = login || null;
        oauthFlow.message = `授权成功${login ? `：${login}` : ''}`;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<h3>授权成功，请返回应用。</h3>');
        stopOAuthFlow();
      } catch (e) {
        oauthFlow.status = 'error';
        oauthFlow.message = (e && e.message) || String(e);
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('授权失败');
        stopOAuthFlow();
      }
    });
    server.on('error', (e) => {
      oauthFlow.status = 'error';
      oauthFlow.message = (e && e.message) || String(e);
      stopOAuthFlow();
      reject(new UserError(`本地回调端口不可用（${listenPort}）：${(e && e.message) || e}`));
    });
    server.listen(listenPort, '127.0.0.1', () => {
      oauthFlow.server = server;
      oauthFlow.status = 'pending';
      oauthFlow.startedAt = Date.now();
      oauthFlow.message = null;
      oauthFlow.login = null;
      const redirect = `http://127.0.0.1:${listenPort}/callback`;
      const qs = new URLSearchParams({ client_id: cid, redirect_uri: redirect, scope: scopeString, state });
      const authUrl = `${oauthBase(h, config)}/login/oauth/authorize?${qs.toString()}`;
      oauthFlow.authUrl = authUrl;
      if (open !== false) openBrowser(authUrl);
      oauthFlow.timer = setTimeout(() => {
        if (oauthFlow.status === 'pending') {
          oauthFlow.status = 'expired';
          oauthFlow.message = '授权超时，请重试';
        }
        stopOAuthFlow();
      }, 10 * 60 * 1000);
      resolve({ status: 'pending', auth_url: authUrl, callback_url: redirect });
    });
  });
}

function oauthSnapshot() {
  if (oauthFlow.status === 'idle') return { status: 'idle' };
  return {
    status: oauthFlow.status,
    auth_url: oauthFlow.authUrl,
    login: oauthFlow.login,
    message: oauthFlow.message,
    started_at: oauthFlow.startedAt ? new Date(oauthFlow.startedAt).toISOString() : null,
  };
}

function pendingSnapshot() {  if (pending.status === 'idle') return { status: 'idle' };
  return {
    status: pending.status,
    user_code: pending.userCode,
    verification_uri: pending.verificationUri,
    expires_at: pending.expiresAt ? new Date(pending.expiresAt).toISOString() : null,
    seconds_left: pending.expiresAt ? Math.max(0, Math.round((pending.expiresAt - Date.now()) / 1000)) : null,
    login: pending.login,
    message: pending.message,
  };
}

async function statusInfo() {
  let auth = loadAuth();
  // 设备流 token 即将过期时，展示状态前先尝试静默续期
  if (auth && auth.refreshToken && isExpiringSoon(auth.accessTokenExpiresAt)) {
    const refreshed = await refreshAccessToken(auth);
    if (refreshed) auth = refreshed;
  }
  const info = {
    logged_in: Boolean(auth && auth.token),
    auth_method: auth && auth.authMethod ? auth.authMethod : null,
    login: auth && auth.login ? auth.login : null,
    scope: auth && auth.scope ? auth.scope : null,
    host: auth && auth.host ? auth.host : null,
    since: auth && auth.createdAt ? auth.createdAt : null,
    access_token_expires_at: auth && auth.accessTokenExpiresAt ? auth.accessTokenExpiresAt : null,
    refreshable: Boolean(auth && auth.refreshToken),
    refresh_token_expires_at: auth && auth.refreshTokenExpiresAt ? auth.refreshTokenExpiresAt : null,
    refreshed_at: auth && auth.refreshedAt ? auth.refreshedAt : null,
    pending_login: pendingSnapshot(),
    pending_oauth: oauthSnapshot(),
  };
  if (auth && auth.token) {
    try {
      const user = await fetchUser(auth.token, auth.host);
      info.login = user.login;
      info.user = { id: user.id, name: user.name, avatar_url: user.avatar_url, html_url: user.html_url };
      info.token_valid = true;
    } catch (error) {
      info.token_valid = false;
      info.error = (error && error.message) || String(error);
    }
  }
  return info;
}

module.exports = {
  DEFAULT_SCOPES,
  startDeviceFlow,
  startOAuthFlow,
  oauthSnapshot,
  getToken,
  getValidAuth,
  refreshAccessToken,
  savePat,
  loadAuth,
  saveAuth,
  clearAuth,
  statusInfo,
  pendingSnapshot,
  openBrowser,
  isExpiringSoon,
  getClientId,
  getClientSecret,
};
