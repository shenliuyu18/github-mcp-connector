// GitHub OAuth 代理 Worker
//
// 作用：持有 OAuth App 的 client_secret，替连接器用户完成授权码换 token，
// 使用户无需自备 client ID / secret，点授权即可登录。
//
// 隐私设计（改动时请勿破坏）：
// - token 只在内存中过一遍：不落盘、不写 KV/DB、不 console.log
// - token 通过自动提交表单 POST 交回用户本机 127.0.0.1，绝不出现在 URL 中
// - 错误页面不回显任何细节（不泄露 code / secret / 上游响应）
// - wrangler.toml 中 observability 与 invocation_logs 均关闭，
//   避免回调 URL（含 code）被 Workers Logs 记录

const DEFAULT_CLIENT_ID = 'Ov23liI1QOeuszYJWO12'; // 公开值，非密钥
const DEFAULT_LOCAL_PORT = 8787;

function htmlEscape(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const SECURITY_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};

function errorPage(status = 400) {
  return new Response(
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>授权失败</title></head>' +
      '<body><h3>授权未完成</h3><p>请回到连接器重新发起登录；若反复失败，可改用自备 Client ID 的方式。</p></body></html>',
    { status, headers: { ...SECURITY_HEADERS, 'Content-Security-Policy': "default-src 'none'" } }
  );
}

/**
 * state 形如 "<随机串>.<本地端口>"，端口段由连接器生成，用于把 token
 * 交回正确的本地端口。无端口段或端口非法时回退到默认 8787。
 */
function localPortFromState(state) {
  const m = /\.(\d{4,5})$/.exec(String(state || ''));
  if (!m) return DEFAULT_LOCAL_PORT;
  const port = Number(m[1]);
  return port >= 1024 && port <= 65535 ? port : DEFAULT_LOCAL_PORT;
}

/** state 必须为连接器生成的格式：32 位十六进制随机串 + "." + 本地端口。 */
function isValidState(state) {
  const m = /^[0-9a-f]{32}\.(\d{4,5})$/.exec(String(state || ''));
  if (!m) return false;
  const port = Number(m[1]);
  return port >= 1024 && port <= 65535;
}

/**
 * A1：per-IP 简单限流（Cache API 计数）。
 * 局限：Workers Cache 按数据中心独立计数、非强一致，攻击者分散到多个
 * 数据中心时实际限额更高；这是零成本的滥用缓解，生产环境建议再在
 * Cloudflare 后台对自定义域名配置 Rate Limiting 规则做硬限制。
 */
async function rateLimited(request, bucket, limit) {
  try {
    if (typeof caches === 'undefined' || !caches.default) return false;
    const ip = request.headers.get('cf-connecting-ip') || 'unknown';
    const windowId = Math.floor(Date.now() / 60000);
    const key = new Request(`https://ratelimit.invalid/${bucket}/${encodeURIComponent(ip)}/${windowId}`);
    const cache = caches.default;
    const hit = await cache.match(key);
    const count = hit ? Number(await hit.text()) || 0 : 0;
    if (count >= limit) return true;
    await cache.put(key, new Response(String(count + 1), {
      headers: { 'Cache-Control': 'max-age=120' },
    }));
    return false;
  } catch {
    return false; // 限流设施异常时不阻断正常登录
  }
}

function tokenUrl(env) {
  return env.GITHUB_TOKEN_URL || 'https://github.com/login/oauth/access_token';
}

async function exchange(env, payload) {
  const res = await fetch(tokenUrl(env), {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': 'github-mcp-connector-oauth-proxy/1.0.0',
    },
    body: JSON.stringify({
      client_id: env.GITHUB_CLIENT_ID || DEFAULT_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      ...payload,
    }),
  });
  const data = await res.json().catch(() => null);
  return data && data.access_token ? data : null;
}

function handoffPage(data, state) {
  const port = localPortFromState(state);
  const fields = {
    access_token: data.access_token,
    token_type: data.token_type || 'bearer',
    scope: data.scope || '',
    expires_in: data.expires_in ?? '',
    refresh_token: data.refresh_token || '',
    refresh_token_expires_in: data.refresh_token_expires_in ?? '',
    state,
  };
  const inputs = Object.entries(fields)
    .map(([name, value]) => `<input type="hidden" name="${name}" value="${htmlEscape(value)}">`)
    .join('');
  const body =
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>授权成功</title></head><body>' +
    '<h3>授权成功，正在返回连接器…</h3>' +
    `<form id="handoff" method="POST" action="http://127.0.0.1:${port}/callback">${inputs}` +
    '<noscript><button type="submit">点击完成登录</button></noscript></form>' +
    '<script>document.getElementById("handoff").submit();</script>' +
    '</body></html>';
  return new Response(body, {
    status: 200,
    headers: {
      ...SECURITY_HEADERS,
      'Content-Security-Policy':
        `default-src 'none'; script-src 'unsafe-inline'; form-action http://127.0.0.1:${port}`,
    },
  });
}

async function handleCallback(request, env) {
  if (await rateLimited(request, 'callback', 20)) return errorPage(429);
  if (!env.GITHUB_CLIENT_SECRET) return errorPage(500);
  const url = new URL(request.url);
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  if (url.searchParams.get('error') || !code || !isValidState(state)) return errorPage(400);
  let data;
  try {
    data = await exchange(env, { code });
  } catch {
    return errorPage(502);
  }
  if (!data) return errorPage(502);
  return handoffPage(data, state);
}

/**
 * 代理模式下本地没有 client_secret，refresh_token 续期也经此端点转交。
 * 请求/响应均为 JSON，token 不落盘、不记录。
 */
async function handleRefresh(request, env) {
  const json = (status, obj) =>
    new Response(JSON.stringify(obj), {
      status,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      },
    });
  if (await rateLimited(request, 'refresh', 10)) return json(429, { error: 'rate_limited' });
  if (!env.GITHUB_CLIENT_SECRET) return json(500, { error: 'proxy_not_configured' });
  let body;
  try {
    body = await request.json();
  } catch {
    return json(400, { error: 'bad_request' });
  }
  const refreshToken = body && typeof body.refresh_token === 'string' ? body.refresh_token : '';
  if (!refreshToken || refreshToken.length > 512) return json(400, { error: 'bad_request' });
  let data;
  try {
    data = await exchange(env, { grant_type: 'refresh_token', refresh_token: refreshToken });
  } catch {
    return json(502, { error: 'upstream_error' });
  }
  if (!data) return json(502, { error: 'upstream_error' });
  return json(200, {
    access_token: data.access_token,
    token_type: data.token_type || 'bearer',
    scope: data.scope || '',
    expires_in: data.expires_in ?? null,
    refresh_token: data.refresh_token || null,
    refresh_token_expires_in: data.refresh_token_expires_in ?? null,
  });
}


/**
 * GitHub 中继（可选模式，连接器配置 relay_url 后启用）：
 * 国内直连 GitHub 不稳定时，API 与 git 流量经此 Worker 转发。
 *
 * 安全边界（防开放代理）：
 * - 只转发到固定主机 api.github.com / uploads.github.com / github.com，
 *   路径由本 Worker 拼接，请求方无法指定任意目标 URL；
 * - /gh-git/* 只允许 git smart HTTP 的三个端点形态；
 * - Authorization 头原样转发给 GitHub，不记录、不落盘（observability 已关闭）；
 * - per-IP 限流。
 */
const RELAY_TARGETS = {
  '/gh-api/': 'https://api.github.com/',
  '/gh-uploads/': 'https://uploads.github.com/',
};
const GIT_RELAY_RE = /^\/gh-git\/[^/]+\/[^/]+(?:\.git)?\/(info\/refs|git-upload-pack|git-receive-pack)$/;
// /gh-blob/<host>/<path>：转发 Actions artifact / Release 资产的预签名直链
// （Azure Blob SAS、githubusercontent），直连慢时经 Cloudflare 边缘拉取。
// 安全边界：主机白名单（与连接器 lib/download.js 一致）、仅 GET/HEAD、
// 不转发 Authorization/Cookie（SAS 已在 URL 上）、per-IP 限流。
const BLOB_HOST_RE = /(^|\.)blob\.core\.windows\.net$|(^|\.)githubusercontent\.com$/i;

async function handleBlobRelay(request, url) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return errorPage(405);
  const rest = url.pathname.slice('/gh-blob/'.length);
  const slash = rest.indexOf('/');
  if (slash <= 0) return errorPage(400);
  const host = rest.slice(0, slash).toLowerCase();
  const path = rest.slice(slash);
  if (!BLOB_HOST_RE.test(host) || path.split('/').includes('..')) return errorPage(400);
  if (await rateLimited(request, 'relay', 600)) return errorPage(429);
  const headers = new Headers();
  const range = request.headers.get('range');
  if (range) headers.set('Range', range);
  let upstream;
  try {
    upstream = await fetch(`https://${host}${path}${url.search}`, {
      method: request.method,
      headers,
      redirect: 'manual',
    });
  } catch {
    return errorPage(502);
  }
  const responseHeaders = new Headers(upstream.headers);
  responseHeaders.set('Cache-Control', 'no-store');
  return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
}

async function handleRelay(request, url) {
  let target = null;
  for (const [prefix, base] of Object.entries(RELAY_TARGETS)) {
    if (url.pathname.startsWith(prefix)) {
      const rest = url.pathname.slice(prefix.length);
      // 拒绝路径穿越与空路径
      if (!rest || rest.split('/').includes('..')) return errorPage(400);
      target = base + rest + url.search;
      break;
    }
  }
  if (!target && GIT_RELAY_RE.test(url.pathname)) {
    target = 'https://github.com' + url.pathname.slice('/gh-git'.length) + url.search;
  }
  if (!target) return errorPage(404);
  if (await rateLimited(request, 'relay', 600)) return errorPage(429);

  const headers = new Headers();
  for (const [name, value] of request.headers) {
    const lower = name.toLowerCase();
    if (['host', 'cf-connecting-ip', 'cf-ray', 'cf-visitor', 'x-forwarded-for', 'x-forwarded-proto', 'connection', 'content-length'].includes(lower)) {
      continue;
    }
    headers.set(name, value);
  }
  const init = { method: request.method, headers, redirect: 'manual' };
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    init.body = request.body;
    init.duplex = 'half';
  }
  let upstream;
  try {
    upstream = await fetch(target, init);
  } catch {
    return errorPage(502);
  }
  const responseHeaders = new Headers(upstream.headers);
  responseHeaders.set('Cache-Control', 'no-store');
  return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/callback' && request.method === 'GET') {
      return handleCallback(request, env);
    }
    if (url.pathname === '/refresh' && request.method === 'POST') {
      return handleRefresh(request, env);
    }
    if (url.pathname.startsWith('/gh-blob/')) {
      return handleBlobRelay(request, url);
    }
    if (
      url.pathname.startsWith('/gh-api/') ||
      url.pathname.startsWith('/gh-uploads/') ||
      url.pathname.startsWith('/gh-git/')
    ) {
      return handleRelay(request, url);
    }
    if (url.pathname === '/' && request.method === 'GET') {
      return new Response('GitHub OAuth proxy for github-mcp-connector. See worker/README.md in the repository.', {
        status: 200,
        headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    }
    return errorPage(404);
  },
};
