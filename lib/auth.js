'use strict';

const os = require('node:os');
const fs = require('node:fs');
const crypto = require('node:crypto');
const http = require('node:http');
const { spawn } = require('node:child_process');

const {
  AUTH_FILE,
  CONFIG_FILE,
  writeJson,
  SALT_FILE,
  loadConfig,
  saveConfig,
  normalizeHost,
  oauthBase,
  ensureDir,
  DEFAULT_CLIENT_ID,
  oauthProxyCallbackUrl,
  oauthProxyRefreshUrl,
} = require('./config');
const { UserError } = require('./util');
const { proxiedFetch } = require('./proxy');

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

/** 用户自备的 Client ID（参数/env/config），未配置返回 null。 */
function getUserClientId() {
  const config = loadConfig();
  return process.env.GITHUB_CLIENT_ID || config.client_id || null;
}

/** 读取用于刷新令牌的 OAuth App Client ID；未自备时回退内置默认值（代理流程）。 */
function getClientId() {
  return getUserClientId() || DEFAULT_CLIENT_ID;
}

/** 刷新令牌可能要求的 Client Secret（GitHub App / 启用过期策略的 OAuth App）。 */
function getClientSecret() {
  if (process.env.GITHUB_CLIENT_SECRET) return process.env.GITHUB_CLIENT_SECRET;
  const config = loadConfig();
  if (config.client_secret_enc) {
    try {
      const rec = decryptRecord(config.client_secret_enc);
      if (rec && rec.secret) return rec.secret;
    } catch {
      /* 解密失败视为未配置 */
    }
  }
  // 兼容旧版明文存储（下次直连登录成功后会迁移为加密）
  return config.client_secret || null;
}

/** M3：client_secret 与 token 同机制加密存储，不再明文写 config.json。 */
function saveClientSecretEncrypted(secret) {
  const config = loadConfig();
  const next = { ...config, client_secret_enc: encryptRecord({ secret }) };
  delete next.client_secret;
  writeJson(CONFIG_FILE, next);
}

/** 登录工具的 host 参数不得偏离配置主机（H2：防 PAT/secret 被发往任意服务器）。 */
function assertLoginHost(host, config) {
  const configured = normalizeHost(undefined, config).toLowerCase();
  if (!host) return configured;
  const wanted = normalizeHost(host, config).toLowerCase();
  if (wanted !== configured) {
    throw new UserError(
      `host=${host} 与配置主机 ${configured} 不一致，已拒绝（防凭证外泄）。` +
        '企业版请先设置 GITHUB_HOST 环境变量或在 config.json 写 host，再登录。'
    );
  }
  return configured;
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
  const tmp = `${AUTH_FILE}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    fs.writeSync(fd, JSON.stringify(blob));
    fs.closeSync(fd);
  } catch (e) {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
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
    const clientSecret = getClientSecret();
    if (clientSecret) {
      res = await postJson(`${oauthBase(host, config)}/login/oauth/access_token`, {
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: 'refresh_token',
        refresh_token: auth.refreshToken,
      });
    } else if (clientId === DEFAULT_CLIENT_ID) {
      // 代理模式：本地没有 secret，续期经 Worker 转交（token 不落盘，见 worker/）
      res = await postJson(oauthProxyRefreshUrl(config), { refresh_token: auth.refreshToken });
    } else {
      res = await postJson(`${oauthBase(host, config)}/login/oauth/access_token`, {
        client_id: clientId,
        grant_type: 'refresh_token',
        refresh_token: auth.refreshToken,
      });
    }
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
  const h = assertLoginHost(host, config);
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
  const response = await proxiedFetch(url, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': 'codearts-github-connector/1.0.0',
    },
    body: JSON.stringify(body),
    timeoutMs: 30000,
  }, loadConfig());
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
  // M7：严格校验 URL（https，或 http://localhost 调试），拒绝引号/空白/控制字符，
  // Windows 不再经 cmd.exe start 拼接，避免命令注入。
  let u;
  try {
    u = new URL(String(url));
  } catch {
    return false;
  }
  const local = ['localhost', '127.0.0.1', '::1'].includes(u.hostname.toLowerCase());
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) return false;
  if (/[\s"'`<>|]/.test(String(url))) return false;
  try {
    if (process.platform === 'win32') {
      spawn('rundll32', ['url.dll,FileProtocolHandler', u.href], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [u.href], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [u.href], { detached: true, stdio: 'ignore' }).unref();
    }
    return true;
  } catch {
    return false;
  }
}

async function fetchUser(token, host) {
  const config = loadConfig();
  const { apiBase } = require('./config');
  const response = await proxiedFetch(`${apiBase(host, config)}/user`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'codearts-github-connector/1.0.0',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    timeoutMs: 30000,
  }, config);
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

  const h = assertLoginHost(host, config);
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

/**
 * 授权码登录。两种模式：
 * - 代理模式（默认）：用户未自备 client_id/secret 时，用内置 Client ID，
 *   redirect_uri 指向 OAuth 代理 Worker（worker/），Worker 用 secret 换 token 后
 *   以表单 POST 交回本机 /callback。用户点授权即可，无需任何配置。
 * - 直连模式：用户自备 client_id + client_secret（参数/env/config），
 *   redirect_uri 直接指向本机，本地用 secret 换 token（原有流程）。
 * proxy 参数可强制：true 强制代理，false 强制直连。
 */
async function startOAuthFlow({ clientId, scopes, host, port, open, proxy } = {}) {
  const config = loadConfig();
  const userClientId = clientId || getUserClientId();
  const secret = getClientSecret();
  const useProxy =
    proxy === true ||
    (proxy !== false && !secret && (!userClientId || userClientId === DEFAULT_CLIENT_ID));
  const cid = useProxy ? DEFAULT_CLIENT_ID : userClientId;
  if (!cid) throw new UserError('缺少 client_id：请设置 GITHUB_CLIENT_ID 或写入 config.json');
  if (!useProxy && !secret) {
    throw new UserError(
      '自备 client_id 的直连流程需要 OAuth App 的 Client Secret（设置 GITHUB_CLIENT_SECRET 或写入 config.json 的 client_secret）；' +
        '不想配置的话，去掉自备 client_id 即可走免配置代理登录。'
    );
  }
  const h = assertLoginHost(host, config);
  const scopeString = scopes || config.scopes || DEFAULT_SCOPES;
  const listenPort = port === undefined || port === null ? 8787 : Number(port);
  if (!Number.isInteger(listenPort) || listenPort < 1024 || listenPort > 65535) {
    throw new UserError(`本地回调端口非法：${port}（须为 1024-65535 的整数）`);
  }
  // state 随机生成防串话；代理模式下尾部附带本地端口，供 Worker 把 token 交回正确端口
  const state = crypto.randomBytes(16).toString('hex') + (useProxy ? `.${listenPort}` : '');
  stopOAuthFlow();

  const stateMatches = (st) => {
    if (!st || st.length !== state.length) return false;
    return crypto.timingSafeEqual(Buffer.from(st), Buffer.from(state));
  };

  // 拿到 token 后的统一收尾：查用户信息、加密保存、回成功页
  const finishWithToken = async (res, data) => {
    // M8：保存前强制校验 token 有效（/user 成功）才落盘，防伪造 token 注入登录态
    const user = await fetchUser(data.access_token, h);
    const login = user.login;
    saveAuth(
      buildAuthRecord({
        token: data.access_token,
        tokenType: data.token_type || 'bearer',
        scope: data.scope || scopeString,
        host: h,
        login: login || null,
        user: { login: user.login, id: user.id, name: user.name, avatar_url: user.avatar_url },
        authMethod: useProxy ? 'oauth-proxy' : 'oauth',
        accessTokenExpiresIn: data.expires_in,
        refreshToken: data.refresh_token,
        refreshTokenExpiresIn: data.refresh_token_expires_in,
      })
    );
    if (useProxy) {
      // 代理模式不保存任何 secret；记住 scopes/host 即可
      saveConfig({ scopes: scopeString, host: h });
    } else {
      // 保存 client_secret 以便后续自动刷新（加密存储，见 saveClientSecretEncrypted）
      saveConfig({ client_id: cid, scopes: scopeString, host: h });
      saveClientSecretEncrypted(secret);
    }
    oauthFlow.status = 'success';
    oauthFlow.login = login || null;
    oauthFlow.message = `授权成功${login ? `：${login}` : ''}`;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end('<h3>授权成功，请返回应用。</h3>');
    stopOAuthFlow();
  };

  const failFlow = (res, status, message, pageText) => {
    oauthFlow.status = status;
    oauthFlow.message = message;
    res.writeHead(status === 'denied' ? 400 : 500, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(pageText);
    stopOAuthFlow();
  };

  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      // A6：Host 头必须为本机回调地址，防 DNS rebinding
      if (req.headers.host !== `127.0.0.1:${listenPort}`) {
        res.writeHead(400, { 'Cache-Control': 'no-store' });
        res.end('Bad Host');
        return;
      }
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

      // 代理模式：Worker 以表单 POST 交回 token+state（token 不出现在 URL 中）
      if (req.method === 'POST') {
        // A10：按字节计数，超限立即断开
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 16384) {
            res.writeHead(413, { 'Cache-Control': 'no-store' });
            res.end('Payload Too Large');
            req.destroy();
            return;
          }
          chunks.push(chunk);
        }
        const raw = Buffer.concat(chunks).toString('utf8');
        const form = new URLSearchParams(raw);
        if (!stateMatches(form.get('state'))) {
          // state 不匹配一律拒绝，且不结束流程（可能是串话/伪造请求）
          process.stderr.write('[github-connector] OAuth POST state mismatch，已拒绝\n');
          res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end('state mismatch');
          return;
        }
        const accessToken = form.get('access_token');
        if (!accessToken) {
          failFlow(res, 'error', '代理未返回 access_token', '授权失败');
          return;
        }
        const numOrNull = (v) => (v && Number.isFinite(Number(v)) ? Number(v) : null);
        try {
          await finishWithToken(res, {
            access_token: accessToken,
            token_type: form.get('token_type') || 'bearer',
            scope: form.get('scope') || '',
            expires_in: numOrNull(form.get('expires_in')),
            refresh_token: form.get('refresh_token') || null,
            refresh_token_expires_in: numOrNull(form.get('refresh_token_expires_in')),
          });
        } catch (e) {
          failFlow(res, 'error', (e && e.message) || String(e), '授权失败');
        }
        return;
      }

      // 直连模式：GitHub 直接回调本机 GET /callback?code=...&state=...
      const err = u.searchParams.get('error');
      const code = u.searchParams.get('code');
      const st = u.searchParams.get('state');
      if (err) {
        // A4：error 分支先验 state，不匹配只回 400 不终止流程（防任意网页杀登录）
        if (!stateMatches(st)) {
          res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end('state mismatch');
          return;
        }
        failFlow(res, 'denied', u.searchParams.get('error_description') || err, '授权被拒绝');
        return;
      }
      if (!stateMatches(st)) {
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
        await finishWithToken(res, data);
      } catch (e) {
        failFlow(res, 'error', (e && e.message) || String(e), '授权失败');
      }
    });
    server.requestTimeout = 30000;
    server.headersTimeout = 10000;
    server.timeout = 30000;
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
      const localCallback = `http://127.0.0.1:${listenPort}/callback`;
      const redirect = useProxy ? oauthProxyCallbackUrl(config) : localCallback;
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
      resolve({
        status: 'pending',
        auth_url: authUrl,
        callback_url: localCallback,
        mode: useProxy ? 'proxy' : 'direct',
        hint: (useProxy
          ? '免配置登录：在浏览器完成 GitHub 授权即可，无需自备 client ID/secret。完成后调用 gh_status 查看结果。'
          : '自备 client_id/secret 直连登录：在浏览器完成授权后调用 gh_status 查看结果。') +
          ' auth_url 含一次性 state，请勿外泄到不可信渠道。',
      });
    });
  });
}

function oauthSnapshot() {
  if (oauthFlow.status === 'idle') return { status: 'idle' };
  // M8：快照中的 auth_url 脱敏 state，避免经 gh_status 反复扩散
  let redactedUrl = oauthFlow.authUrl;
  if (redactedUrl) {
    try {
      const u = new URL(redactedUrl);
      if (u.searchParams.has('state')) u.searchParams.set('state', '***');
      redactedUrl = u.toString();
    } catch { /* ignore */ }
  }
  return {
    status: oauthFlow.status,
    auth_url: redactedUrl,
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
  getUserClientId,
  getClientSecret,
  stopOAuthFlow,
};
