'use strict';

const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');

const DATA_DIR = process.env.CODEARTS_GITHUB_CONNECTOR_DIR ||
  path.join(os.homedir(), '.codearts', 'mcp', 'github-connector');

const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const AUTH_FILE = path.join(DATA_DIR, 'auth.json');
const SALT_FILE = path.join(DATA_DIR, 'auth.salt');

const USER_AGENT = 'codearts-github-connector/1.0.0';
const DEFAULT_API_VERSION = '2022-11-28';

// 内置 OAuth App 的 Client ID（公开值，非密钥）。用户未自备 client_id 时
// 默认用它走代理流程登录；用户自备配置（env / config.json / 参数）优先。
const DEFAULT_CLIENT_ID = 'Ov23liI1QOeuszYJWO12';

// OAuth 代理 Worker 的回调地址（见 worker/ 目录）。
// 生产入口为自定义域名（workers.dev 在部分地区 DNS 不可达，且已关闭）。
// 自建 Worker 时用 GITHUB_OAUTH_PROXY_URL / config.oauth_proxy_url 覆盖。
const OAUTH_PROXY_CALLBACK_URL = 'https://oauth.shenliuyu18.ccwu.cc/callback';

/** 代理回调地址：环境变量 / config.json 可覆盖（自建 Worker 或临时验证时用）。 */
function oauthProxyCallbackUrl(config) {
  const raw =
    process.env.GITHUB_OAUTH_PROXY_URL ||
    (config && config.oauth_proxy_url) ||
    OAUTH_PROXY_CALLBACK_URL;
  // A7：代理地址承载 refresh_token，必须 https（localhost 自建调试例外）
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`oauth_proxy_url 不是合法 URL：${raw}`);
  }
  const local = ['localhost', '127.0.0.1', '::1'].includes(u.hostname.toLowerCase());
  if (u.protocol !== 'https:' && !local) {
    throw new Error('oauth_proxy_url 必须使用 https（refresh_token 经此转交），localhost 除外。');
  }
  if (u.username || u.password) throw new Error('oauth_proxy_url 不得包含用户名/密码。');
  return raw;
}

/** 代理续期端点：由回调地址同源派生（/callback → /refresh）。 */
function oauthProxyRefreshUrl(config) {
  return oauthProxyCallbackUrl(config).replace(/\/callback\/?$/, '/refresh');
}

function ensureDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  // 已存在目录 mkdir 不改权限，显式收紧（Windows 上 chmod 基本无效，忽略失败）
  try {
    fs.chmodSync(DATA_DIR, 0o700);
  } catch {
    /* ignore */
  }
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, value, mode = 0o600) {
  ensureDir();
  // M3：O_EXCL + 随机名，避免预置符号链接跟随写入
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const fd = fs.openSync(tmp, 'wx', mode);
  try {
    fs.writeSync(fd, JSON.stringify(value, null, 2));
    fs.closeSync(fd);
  } catch (e) {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
  fs.renameSync(tmp, file);
}

function loadConfig() {
  return readJson(CONFIG_FILE, {});
}

function saveConfig(patch) {
  const next = { ...loadConfig(), ...patch };
  writeJson(CONFIG_FILE, next);
  return next;
}

/**
 * 归一化主机名：支持 "github.com" 或 "https://ghe.example.com/xxx"。
 */
function normalizeHost(host, config) {
  const raw = host || process.env.GITHUB_HOST || (config && config.host) || 'github.com';
  const cleaned = String(raw)
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '')
    .trim();
  return cleaned || 'github.com';
}

/**
 * REST API 基础地址。支持环境变量覆盖（用于 GitHub Enterprise 与本地测试）。
 */
function apiBase(host, config) {
  if (process.env.GITHUB_API_BASE) return process.env.GITHUB_API_BASE.replace(/\/+$/, '');
  const h = normalizeHost(host, config);
  return h.toLowerCase() === 'github.com' ? 'https://api.github.com' : `https://${h}/api/v3`;
}

/**
 * OAuth / 设备流端点基础地址。
 */
function oauthBase(host, config) {
  if (process.env.GITHUB_OAUTH_BASE) return process.env.GITHUB_OAUTH_BASE.replace(/\/+$/, '');
  const h = normalizeHost(host, config);
  return `https://${h}`;
}

/**
 * GraphQL 端点。
 */
function graphqlUrl(host, config) {
  if (process.env.GITHUB_GRAPHQL_URL) return process.env.GITHUB_GRAPHQL_URL;
  const h = normalizeHost(host, config);
  return h.toLowerCase() === 'github.com'
    ? 'https://api.github.com/graphql'
    : `https://${h}/api/graphql`;
}

module.exports = {
  DATA_DIR,
  CONFIG_FILE,
  AUTH_FILE,
  SALT_FILE,
  USER_AGENT,
  DEFAULT_API_VERSION,
  DEFAULT_CLIENT_ID,
  OAUTH_PROXY_CALLBACK_URL,
  oauthProxyCallbackUrl,
  oauthProxyRefreshUrl,
  ensureDir,
  readJson,
  writeJson,
  loadConfig,
  saveConfig,
  normalizeHost,
  apiBase,
  oauthBase,
  graphqlUrl,
};
