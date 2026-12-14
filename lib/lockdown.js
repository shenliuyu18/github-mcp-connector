'use strict';

/**
 * Lockdown 模式（best-effort 内容信任过滤）。
 *
 * 在公开仓库中，只透出对该仓库有 push 权限用户产出的内容；其余用户的内容
 * （body/title/description 等文本字段）会被替换为占位，降低提示注入风险。
 * 私有仓库不受影响。与官方 GitHub MCP 的 Lockdown 语义一致，属于尽力而为的
 * 内容过滤，而非权限边界。
 *
 * 通过环境变量 GITHUB_LOCKDOWN=1 开启。
 */

const { restRequest } = require('./api');

const PUSH_PERMISSIONS = new Set(['admin', 'maintain', 'push']);
const CACHE_TTL_MS = 5 * 60 * 1000;
const SENSITIVE_FIELDS = ['body', 'title', 'name', 'description', 'summary', 'content', 'text'];

const repoCache = new Map();
const permCache = new Map();

function isEnabled() {
  return ['1', 'true', 'yes', 'on'].includes(String(process.env.GITHUB_LOCKDOWN || '').trim().toLowerCase());
}

function parseRepoFromPath(path) {
  if (!path) return null;
  const m = /^\/?repos\/([^/]+)\/([^/]+)/.exec(path);
  return m ? { owner: m[1], repo: m[2] } : null;
}

async function repoIsPrivate({ token, host, owner, repo }) {
  const key = `${owner}/${repo}`;
  const hit = repoCache.get(key);
  if (hit && hit.expires > Date.now()) return hit.value;
  let value = false;
  try {
    const { data } = await restRequest({ token, host, path: `/repos/${owner}/${repo}` });
    value = Boolean(data && data.private);
  } catch {
    value = false;
  }
  repoCache.set(key, { value, expires: Date.now() + CACHE_TTL_MS });
  return value;
}

async function hasPushAccess({ token, host, owner, repo, login }) {
  const key = `${owner}/${repo}#${login}`;
  const hit = permCache.get(key);
  if (hit && hit.expires > Date.now()) return hit.value;
  let value = false;
  try {
    const { data } = await restRequest({ token, host, path: `/repos/${owner}/${repo}/collaborators/${login}/permission` });
    value = PUSH_PERMISSIONS.has(String(data && data.permission));
  } catch {
    value = false; // 404/403：视为非协作者，保守隐藏
  }
  permCache.set(key, { value, expires: Date.now() + CACHE_TTL_MS });
  return value;
}

async function filterItem(item, loc, auth) {
  if (!item || typeof item !== 'object') return item;
  const login = (item.user && item.user.login) || (item.author && item.author.login);
  if (!login) return item;
  const allowed = await hasPushAccess({ ...auth, owner: loc.owner, repo: loc.repo, login });
  if (allowed) return item;
  const clone = { ...item };
  for (const field of SENSITIVE_FIELDS) {
    if (typeof clone[field] === 'string') clone[field] = '[内容已被 lockdown 过滤：作者无 push 权限]';
  }
  clone.lockdown_filtered = true;
  return clone;
}

/**
 * 对一次 REST 响应应用 lockdown 过滤。仅在开启、且能从路径解析出仓库、且为公开仓库时生效。
 */
async function filterRestResponse({ path, data, token, host }) {
  if (!isEnabled() || !data) return data;
  const loc = parseRepoFromPath(path);
  if (!loc) return data;
  const auth = { token, host };
  if (await repoIsPrivate({ ...auth, ...loc })) return data;
  if (Array.isArray(data)) {
    const out = [];
    for (const item of data) out.push(await filterItem(item, loc, auth));
    return out;
  }
  return filterItem(data, loc, auth);
}

function clearCache() {
  repoCache.clear();
  permCache.clear();
}

module.exports = { isEnabled, filterRestResponse, parseRepoFromPath, clearCache };
