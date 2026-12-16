'use strict';

const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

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
// TODO(部署后填写): 把占位符换成 wrangler deploy 输出的真实地址，
// 形如 https://github-mcp-connector-oauth.<账号>.workers.dev/callback
const OAUTH_PROXY_CALLBACK_URL = 'https://github-mcp-connector-oauth.shenliuyu18.workers.dev/callback';

/** 代理回调地址：环境变量 / config.json 可覆盖（自建 Worker 或临时验证时用）。 */
function oauthProxyCallbackUrl(config) {
  return (
    process.env.GITHUB_OAUTH_PROXY_URL ||
    (config && config.oauth_proxy_url) ||
    OAUTH_PROXY_CALLBACK_URL
  );
}

/** 代理续期端点：由回调地址同源派生（/callback → /refresh）。 */
function oauthProxyRefreshUrl(config) {
  return oauthProxyCallbackUrl(config).replace(/\/callback\/?$/, '/refresh');
}

function ensureDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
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
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode });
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
