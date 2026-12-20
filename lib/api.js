'use strict';

const { loadConfig, normalizeHost, apiBase, graphqlUrl, USER_AGENT, DEFAULT_API_VERSION } = require('./config');
const { UserError } = require('./util');
const { encodeApiPath, assertValidHostname, readResponseLimited } = require('./security');
const { proxiedFetch, relayUrl } = require('./proxy');

const REQUEST_TIMEOUT_MS = Number(process.env.GITHUB_REQUEST_TIMEOUT_MS || 30000);

function buildQueryString(query) {
  if (!query) return '';
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === '') continue;
    if (Array.isArray(value)) {
      for (const item of value) qs.append(key, String(item));
    } else if (value instanceof Date) {
      qs.append(key, value.toISOString());
    } else {
      qs.append(key, String(value));
    }
  }
  const s = qs.toString();
  return s ? `?${s}` : '';
}

function buildHeaders({ token, accept, apiVersion, extra, omitAuth }) {
  const headers = {
    'User-Agent': USER_AGENT,
    Accept: accept || 'application/vnd.github+json',
    'X-GitHub-Api-Version': apiVersion || DEFAULT_API_VERSION,
  };
  if (token && !omitAuth) headers.Authorization = `Bearer ${token}`;
  return { ...headers, ...(extra || {}) };
}

async function parseResponseBody(response, binary = false) {
  if (response.status === 204 || response.status === 205) return null;
  if (binary) return readResponseLimited(response);
  const contentType = response.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    const text = (await readResponseLimited(response)).toString('utf8');
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  if (contentType.startsWith('text/') || contentType.includes('xml') || contentType.includes('vnd.github')) {
    return (await readResponseLimited(response)).toString('utf8');
  }
  const buffer = await readResponseLimited(response);
  // 非文本响应（zip/二进制）只返回体积信息
  return {
    _binary: true,
    contentType: contentType || 'application/octet-stream',
    bytes: buffer.length,
    note: '二进制响应未内联返回。如需原始文件，请使用 accept 参数指定 raw，或通过下载地址获取。',
  };
}

function formatHttpError(status, payload, method, url) {
  const parts = [`GitHub API 请求失败：HTTP ${status}`, `${method} ${url}`];
  if (payload && typeof payload === 'object') {
    if (payload.message) parts.push(`message: ${payload.message}`);
    if (payload.documentation_url) parts.push(`documentation_url: ${payload.documentation_url}`);
    if (payload.errors && payload.errors.length) {
      const summary = payload.errors.slice(0, 8).map((e) => {
        if (typeof e === 'string') return e;
        const bits = [];
        if (e.resource) bits.push(e.resource);
        if (e.field) bits.push(e.field);
        if (e.code) bits.push(e.code);
        if (e.message) bits.push(e.message);
        return bits.join(' / ') || JSON.stringify(e);
      });
      parts.push(`errors:\n  - ${summary.join('\n  - ')}`);
    }
  } else if (payload) {
    parts.push(String(payload).slice(0, 1500));
  }
  if (status === 401) parts.push('提示：凭证无效或已过期，请先执行 gh_login。');
  if (status === 403) parts.push('提示：可能触发了速率限制或缺少 scope，可查看响应头 x-ratelimit-remaining / x-ratelimit-reset。');
  return parts.join('\n');
}

function parseNextPage(link) {
  if (!link) return undefined;
  const m = /<([^>]+)>;\s*rel="next"/.exec(link);
  return m ? m[1] : undefined;
}

function rateLimitWaitMs(response) {
  const retryAfter = Number(response.headers.get('retry-after'));
  if (Number.isFinite(retryAfter) && retryAfter > 0) return Math.min(retryAfter * 1000, 5000);
  const remaining = response.headers.get('x-ratelimit-remaining');
  const reset = Number(response.headers.get('x-ratelimit-reset'));
  if (remaining === '0' && Number.isFinite(reset)) {
    const wait = reset * 1000 - Date.now() + 1000;
    return wait > 0 && wait <= 5000 ? wait : 0;
  }
  return 0;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 配置主机（env/config/默认），工具参数 host 不得偏离它（H2）。 */
function configuredHost(config) {
  return normalizeHost(undefined, config);
}

function assertToolHost(host, config) {
  if (host === undefined || host === null || host === '') return configuredHost(config);
  const wanted = assertValidHostname(normalizeHost(host, config), 'host');
  const configured = configuredHost(config).toLowerCase();
  if (wanted !== configured) {
    throw new UserError(
      `工具参数 host=${host} 与配置主机 ${configured} 不一致，已拒绝（防令牌外泄）。` +
        '企业版请通过 GITHUB_HOST 环境变量或 config.json 的 host 配置，而不是工具参数。'
    );
  }
  return configured;
}

/** 完整 URL 白名单：API 基础地址同源、api/uploads.github.com、配置主机（企业版上传）。 */
function assertFullUrlAllowed(url, config) {
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new UserError(`path 不是合法 URL：${url}`);
  }
  if (u.username || u.password) throw new UserError('完整 URL 不得包含用户名/密码。');
  const allowedOrigins = new Set(['https://api.github.com', 'https://uploads.github.com']);
  try {
    allowedOrigins.add(new URL(apiBase(undefined, config)).origin);
  } catch { /* ignore */ }
  const configured = configuredHost(config).toLowerCase();
  allowedOrigins.add(`https://${configured}`);
  // 中继模式：分页 Link 等完整 URL 可能已是中继地址，允许中继源
  try {
    const relay = relayUrl(config);
    if (relay) allowedOrigins.add(new URL(relay).origin);
  } catch { /* relay_url 非法时在请求层报错 */ }
  if (!allowedOrigins.has(u.origin)) {
    throw new UserError(
      `拒绝向非 GitHub 地址发送带令牌的请求：${u.origin}。` +
        '完整 URL 仅允许 api.github.com / uploads.github.com / 配置主机同源地址。'
    );
  }
  return u;
}

function redactUrlForError(url) {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    return String(url).split('?')[0];
  }
}

/**
 * 发起一次 GitHub REST 请求。
 * @param {object} opts
 * @param {string} [opts.token]            访问令牌
 * @param {string} opts.path               以 / 开头的 API 路径，或完整 URL
 * @param {string} [opts.method]           HTTP 方法
 * @param {object} [opts.query]            查询参数
 * @param {object|string} [opts.body]      请求体（对象自动 JSON 序列化）
 * @param {string} [opts.accept]           Accept 头（raw 文件时用 application/vnd.github.raw+json）
 * @param {boolean} [opts.raw]             是否原样返回文本（用于 .diff/.patch/raw）
 * @param {string} [opts.host]
 */
async function restRequest(opts) {
  const {
    token,
    path,
    method = 'GET',
    query,
    body,
    accept,
    raw = false,
    binary = false,
    host,
    redirect = 'follow',
    omitAuth = false,
    timeoutMs = REQUEST_TIMEOUT_MS,
    headers: extraHeaders,
  } = opts;

  const config = loadConfig();
  const h = assertToolHost(host, config);
  let url;
  if (/^https?:\/\//i.test(path)) {
    assertFullUrlAllowed(path, config);
    url = path;
    const qs = buildQueryString(query);
    if (qs) url += (url.includes('?') ? '&' : '') + qs.slice(1);
  } else {
    const cleanPath = path.startsWith('/') ? path : `/${path}`;
    // M4：逐段编码，防 owner/repo/path 中的 ../ 与特殊字符穿越端点
    url = `${apiBase(h, config)}${encodeApiPath(cleanPath)}${buildQueryString(query)}`;
  }

  const headers = buildHeaders({
    token,
    accept: raw ? 'application/vnd.github.raw' : accept,
    omitAuth,
    extra: extraHeaders,
  });

  let payload = body;
  if (Buffer.isBuffer(body) || body instanceof Uint8Array) {
    // 二进制原样发送（如 Release 资产上传）
    if (!headers['Content-Type']) headers['Content-Type'] = 'application/octet-stream';
  } else if (body !== undefined && body !== null && typeof body !== 'string') {
    payload = JSON.stringify(body);
    if (!headers['Content-Type']) headers['Content-Type'] = 'application/json';
  }

  let response;
  const maxAttempts = 3;
  for (let attempt = 1; ; attempt += 1) {
    try {
      response = await proxiedFetch(url, {
        method,
        headers,
        body: payload,
        redirect,
        timeoutMs,
      }, config);
    } catch (error) {
      const reason = error && error.name === 'TimeoutError'
        ? `请求超时（${timeoutMs}ms）`
        : (error && error.message) || String(error);
      throw new UserError(`无法连接 GitHub：${reason}\n目标：${method} ${redactUrlForError(url)}\n请检查网络、代理或 host 配置。`);
    }
    // 403/429 且为限流时，短暂退避后重试（最多 3 次）
    if ((response.status === 403 || response.status === 429) && attempt < maxAttempts) {
      const waitMs = rateLimitWaitMs(response);
      if (waitMs > 0) {
        await sleep(waitMs);
        continue;
      }
    }
    break;
  }

  const responseHeaders = {
    status: response.status,
    requestId: response.headers.get('x-github-request-id') || undefined,
    rateLimitRemaining: response.headers.get('x-ratelimit-remaining') || undefined,
    rateLimitReset: response.headers.get('x-ratelimit-reset') || undefined,
    link: response.headers.get('link') || undefined,
    nextPage: parseNextPage(response.headers.get('link')),
    location: response.headers.get('location') || undefined,
  };

  // 手动重定向模式：3xx 视为有效结果，返回 location 供调用方决定如何安全地跟随
  // （例如 GitHub Actions 制品会 302 到 Azure Blob 的预签名直链，此时不能再带 Authorization）
  const isManualRedirect = redirect === 'manual' && response.status >= 300 && response.status < 400;
  if (isManualRedirect) {
    return { data: null, meta: responseHeaders };
  }

  if (!response.ok) {
    const errorPayload = await parseResponseBody(response);
    const error = new UserError(formatHttpError(response.status, errorPayload, method, redactUrlForError(url)));
    error.status = response.status;
    throw error;
  }

  if (raw) {
    const text = (await readResponseLimited(response)).toString('utf8');
    return { data: text, meta: responseHeaders };
  }

  const data = await parseResponseBody(response, binary);
  return { data, meta: responseHeaders };
}

/**
 * 执行 GraphQL 查询。
 */
async function graphqlRequest(opts) {
  const { token, query, variables, host } = opts;
  if (!query) throw new UserError('缺少 GraphQL 查询语句 query');
  const config = loadConfig();
  const h = assertToolHost(host, config);
  const url = graphqlUrl(h, config);

  let response;
  try {
    response = await proxiedFetch(url, {
      method: 'POST',
      headers: buildHeaders({ token, accept: 'application/json', extra: { 'Content-Type': 'application/json' } }),
      body: JSON.stringify({ query, variables: variables || {} }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    const reason = error && error.name === 'TimeoutError'
      ? `请求超时（${REQUEST_TIMEOUT_MS}ms）`
      : (error && error.message) || String(error);
    throw new UserError(`GraphQL 请求失败：${reason}\n目标：${redactUrlForError(url)}`);
  }

  const payload = await readResponseLimited(response)
    .then((b) => JSON.parse(b.toString('utf8')))
    .catch(() => null);
  if (!response.ok) {
    const error = new UserError(formatHttpError(response.status, payload, 'POST', redactUrlForError(url)));
    error.status = response.status;
    throw error;
  }
  if (payload && payload.errors && payload.errors.length) {
    const lines = payload.errors.map((e) => e.message || JSON.stringify(e)).join('\n  - ');
    return {
      data: payload.data,
      errors: payload.errors.map((e) => e.message || e),
      text: `GraphQL 返回错误：\n  - ${lines}`,
    };
  }
  return { data: payload ? payload.data : null };
}

module.exports = { restRequest, graphqlRequest, buildQueryString };
