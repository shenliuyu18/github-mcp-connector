'use strict';

/**
 * 统一的代理 / 中继逻辑（国内直连 GitHub 不稳定时的三条通路）：
 *
 * 1) 本地代理：config.json 的 github_proxy（如 FlClash 的 http://127.0.0.1:7890），
 *    环境变量 HTTPS_PROXY / HTTP_PROXY 优先于配置。API 请求、下载、git 子进程共用。
 * 2) Worker 中继：config.json 的 relay_url（如 https://oauth.example.com），
 *    API 改道 {relay}/gh-api/*、上传改道 {relay}/gh-uploads/*、git 改道 {relay}/gh-git/*，
 *    由自建 Cloudflare Worker 转发到固定 GitHub 主机（见 worker/）。
 * 3) 都不设时直连，行为与旧版一致。
 *
 * 零第三方依赖：带代理的请求用 node:http/https + CONNECT 隧道手写实现
 * （与 download.js 原有实现同一思路），不引入 undici ProxyAgent。
 * token 只出现在请求头里随请求发送，不落盘、不进日志。
 */

const http = require('node:http');
const https = require('node:https');
const tls = require('node:tls');

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '0.0.0.0']);

/** 解析代理地址字符串 → { host, port, auth, url }；非法返回 null。 */
function parseProxyUrl(raw) {
  if (!raw) return null;
  try {
    const u = new URL(String(raw).includes('://') ? String(raw) : `http://${raw}`);
    if (!u.hostname) return null;
    const auth = u.username
      ? 'Basic ' + Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password || '')}`).toString('base64')
      : null;
    return {
      host: u.hostname,
      port: Number(u.port) || (u.protocol === 'https:' ? 443 : 80),
      auth,
      url: u.href.replace(/\/+$/, ''),
    };
  } catch {
    return null;
  }
}

/**
 * 解析当前生效的代理。优先级：
 * GITHUB_DOWNLOAD_PROXY（下载专用，兼容旧行为）> HTTPS_PROXY/HTTP_PROXY（含大小写）
 * > config.github_proxy。
 */
function resolveProxy(config) {
  const raw =
    process.env.GITHUB_DOWNLOAD_PROXY ||
    process.env.HTTPS_PROXY || process.env.https_proxy ||
    process.env.HTTP_PROXY || process.env.http_proxy ||
    (config && config.github_proxy) ||
    null;
  return parseProxyUrl(raw);
}

/**
 * git 子进程代理 env：环境变量已设时不覆盖（childEnv 白名单会透传），
 * 仅配置了 github_proxy 时注入 HTTPS_PROXY/HTTP_PROXY。
 */
function proxyEnvForGit(config) {
  const envSet =
    process.env.HTTPS_PROXY || process.env.https_proxy ||
    process.env.HTTP_PROXY || process.env.http_proxy;
  if (envSet) return {};
  const proxy = parseProxyUrl(config && config.github_proxy);
  if (!proxy) return {};
  return { HTTPS_PROXY: proxy.url, HTTP_PROXY: proxy.url };
}

/**
 * Worker 中继地址：环境变量 GITHUB_RELAY_URL 优先于 config.relay_url。
 * token 会经中继转交，必须 https（localhost 自建调试例外），且不得带 userinfo。
 */
function relayUrl(config) {
  const raw = process.env.GITHUB_RELAY_URL || (config && config.relay_url) || null;
  if (!raw) return null;
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`relay_url 不是合法 URL：${raw}`);
  }
  const local = LOCAL_HOSTS.has(u.hostname.toLowerCase());
  if (u.protocol !== 'https:' && !local) {
    throw new Error('relay_url 必须使用 https（token 经中继转交），localhost 除外。');
  }
  if (u.username || u.password) throw new Error('relay_url 不得包含用户名/密码。');
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
}

/** 把 api.github.com / uploads.github.com 的 URL 改写到中继；其他主机原样返回。 */
function rewriteUrlForRelay(url, relay) {
  if (!relay) return url;
  let u;
  try {
    u = new URL(url);
  } catch {
    return url;
  }
  const host = u.hostname.toLowerCase();
  if (host === 'api.github.com') return `${relay}/gh-api${u.pathname}${u.search}`;
  if (host === 'uploads.github.com') return `${relay}/gh-uploads${u.pathname}${u.search}`;
  return url;
}

/** 把 https://github.com/owner/repo(.git) 改写为中继 git 地址；非该形态返回 null。 */
function relayGitUrl(remoteUrl, relay) {
  if (!relay) return null;
  let u;
  try {
    u = new URL(String(remoteUrl || ''));
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== 'github.com') return null;
  const m = /^\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(u.pathname);
  if (!m) return null;
  return `${relay}/gh-git/${m[1]}/${m[2]}.git`;
}

function proxyAuthHeader(proxy) {
  return proxy && proxy.auth ? { 'Proxy-Authorization': proxy.auth } : {};
}

/** 单次请求（不跟随重定向）：无代理直连；有代理时 http 走绝对地址转发、https 走 CONNECT。 */
function rawRequest(u, { method, headers, body, timeoutMs }, proxy) {
  return new Promise((resolve, reject) => {
    const useProxy = proxy && !LOCAL_HOSTS.has(u.hostname.toLowerCase());
    const finish = (req) => {
      if (timeoutMs > 0) {
        req.setTimeout(timeoutMs, () => {
          const err = new Error(`请求超时（${timeoutMs}ms）`);
          err.name = 'TimeoutError';
          req.destroy(err);
        });
      }
      req.on('error', reject);
      if (body !== undefined && body !== null) req.write(body);
      req.end();
    };

    if (!useProxy) {
      const mod = u.protocol === 'http:' ? http : https;
      finish(mod.request(u, { method, headers }, resolve));
      return;
    }

    if (u.protocol === 'http:') {
      finish(http.request({
        host: proxy.host,
        port: proxy.port,
        method,
        path: u.href,
        headers: { Host: u.host, ...headers, ...proxyAuthHeader(proxy) },
      }, resolve));
      return;
    }

    const target = `${u.hostname}:${u.port || 443}`;
    const creq = http.request({
      host: proxy.host,
      port: proxy.port,
      method: 'CONNECT',
      path: target,
      headers: { Host: target, ...proxyAuthHeader(proxy) },
    });
    if (timeoutMs > 0) {
      creq.setTimeout(timeoutMs, () => {
        const err = new Error(`代理 CONNECT 超时（${timeoutMs}ms）`);
        err.name = 'TimeoutError';
        creq.destroy(err);
      });
    }
    creq.on('connect', (cres, socket) => {
      if ((cres.statusCode || 0) !== 200) {
        socket.destroy();
        reject(new Error(`代理 CONNECT 失败：HTTP ${cres.statusCode}`));
        return;
      }
      const req = https.request({
        host: u.hostname,
        port: Number(u.port) || 443,
        path: `${u.pathname}${u.search || ''}`,
        method,
        headers,
        agent: false,
        createConnection: () => tls.connect({ socket, servername: u.hostname }),
      }, resolve);
      finish(req);
    });
    creq.on('error', reject);
    creq.end();
  });
}

function readBody(res, maxBytes = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let len = 0;
    res.on('data', (c) => {
      len += c.length;
      if (len > maxBytes) {
        res.destroy();
        reject(new Error(`响应体超过上限 ${maxBytes} 字节，已中断`));
        return;
      }
      chunks.push(c);
    });
    res.on('end', () => resolve(Buffer.concat(chunks, len)));
    res.on('error', reject);
  });
}

/**
 * fetch 的零依赖替代：支持代理与中继改写，返回全局 Response 对象，
 * 与 api.js / auth.js 现有用法（status/ok/headers.get/text/json/arrayBuffer）兼容。
 * 无代理且无中继时直接委派全局 fetch，行为不变。
 */
function noProxyMatch(hostname) {
  const raw = process.env.NO_PROXY || process.env.no_proxy || '';
  const host = String(hostname || '').toLowerCase();
  return raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean).some((entry) => {
    const e = entry.replace(/^\./, '');
    return host === e || host.endsWith(`.${e}`);
  });
}

async function proxiedFetch(url, opts = {}, config) {
  const relay = relayUrl(config);
  let proxy = resolveProxy(config);
  try {
    if (proxy && noProxyMatch(new URL(String(url)).hostname)) proxy = null;
  } catch { /* ignore */ }
  const finalUrl = rewriteUrlForRelay(String(url), relay);
  if (!proxy && finalUrl === String(url)) {
    const { timeoutMs: directTimeout, ...fetchOpts } = opts;
    if (!fetchOpts.signal && directTimeout > 0) {
      fetchOpts.signal = AbortSignal.timeout(directTimeout);
    }
    return fetch(url, fetchOpts);
  }

  const timeoutMs = opts.signal ? 0 : (opts.timeoutMs || 30000);
  let method = (opts.method || 'GET').toUpperCase();
  let headers = { ...(opts.headers || {}) };
  let body = opts.body;
  if (body !== undefined && body !== null && !Buffer.isBuffer(body) && !(body instanceof Uint8Array)) {
    body = Buffer.from(String(body));
  }
  if (body && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) {
    headers['Content-Length'] = String(body.length);
  }
  const redirectMode = opts.redirect || 'follow';
  let current = finalUrl;

  for (let hop = 0; ; hop += 1) {
    const u = new URL(current);
    const res = await rawRequest(u, { method, headers, body, timeoutMs }, proxy);
    const status = res.statusCode || 0;
    const location = res.headers.location;
    if (redirectMode === 'follow' && status >= 300 && status < 400 && location && hop < 10) {
      res.resume();
      const next = new URL(location, current);
      // 跨域重定向剥掉 Authorization（与 fetch 行为一致，防令牌外泄）
      if (next.origin !== u.origin) {
        headers = Object.fromEntries(
          Object.entries(headers).filter(([k]) => k.toLowerCase() !== 'authorization')
        );
      }
      if (status === 303 || ((status === 301 || status === 302) && method === 'POST')) {
        method = 'GET';
        body = undefined;
        headers = Object.fromEntries(
          Object.entries(headers).filter(([k]) => !['content-length', 'content-type'].includes(k.toLowerCase()))
        );
      }
      current = rewriteUrlForRelay(next.toString(), relay);
      continue;
    }
    const buf = await readBody(res);
    const responseHeaders = {};
    for (const [k, v] of Object.entries(res.headers)) {
      if (v !== undefined) responseHeaders[k] = Array.isArray(v) ? v.join(', ') : String(v);
    }
    // 204/205/304 不允许带 body
    const nullBody = [204, 205, 304].includes(status);
    return new Response(nullBody ? null : buf, { status, headers: responseHeaders });
  }
}

module.exports = {
  parseProxyUrl,
  resolveProxy,
  proxyEnvForGit,
  relayUrl,
  rewriteUrlForRelay,
  relayGitUrl,
  proxiedFetch,
};
