#!/usr/bin/env node
'use strict';

/**
 * GitHub MCP 连接器（stdio + Streamable HTTP/SSE）
 *
 * - 设备流或 PAT 登录，令牌 AES-256-GCM 加密保存；设备流 token 自动续期
 * - 覆盖 GitHub REST + GraphQL 全量能力（90+ 语义工具 + 万能透传）
 * - 工具集过滤、只读模式、工具注解、结构化输出、Resources / Prompts、Lockdown
 * - 传输：默认 stdio；设置 GITHUB_MCP_TRANSPORT=http|both 或 GITHUB_MCP_HTTP_PORT 启用 HTTP
 */

const http = require('node:http');
const crypto = require('node:crypto');

// 若设置 GITHUB_RESOLVE，则在任何网络请求前安装 DNS 覆盖（绕过 hosts 劫持 / 本地反代）
require('./lib/resolve').install();

const { loadConfig, normalizeHost } = require('./lib/config');
const { restRequest, graphqlRequest } = require('./lib/api');
const { loadAuth, getValidAuth, refreshAccessToken } = require('./lib/auth');
const { UserError, toText } = require('./lib/util');
const tools = require('./lib/tools');
const lockdown = require('./lib/lockdown');
const prompts = require('./lib/prompts');

const SERVER_NAME = process.env.GITHUB_MCP_SERVER_NAME || 'codearts-github-connector';
const SERVER_TITLE = process.env.GITHUB_MCP_SERVER_TITLE || 'GitHub';
const SERVER_VERSION = '1.10.0';
const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const STRUCTURED_CONTENT = !['0', 'false', 'no', 'off'].includes(
  String(process.env.GITHUB_STRUCTURED_CONTENT === undefined ? '1' : process.env.GITHUB_STRUCTURED_CONTENT).trim().toLowerCase()
);

const toolByName = new Map(tools.map((t) => [t.name, t]));

// stdout 是 stdio JSON-RPC 专用通道，所有日志走 stderr
function log(...args) {
  process.stderr.write(`[github-connector] ${args.join(' ')}\n`);
}

function createContext() {
  const auth = loadAuth();
  const config = loadConfig();
  const ctx = {
    auth,
    token: auth && auth.token,
    config,
    host: normalizeHost(undefined, config),
    requireAuth() {
      if (!auth || !auth.token) {
        throw new UserError('尚未登录 GitHub。请先调用 gh_login（设备流）或 gh_login_pat（PAT）完成授权。');
      }
    },
    async ensureFresh() {
      const fresh = await getValidAuth();
      if (fresh && fresh.token) {
        ctx.auth = fresh;
        ctx.token = fresh.token;
      }
      return ctx.token;
    },
    async api(opts) {
      ctx.requireAuth();
      await ctx.ensureFresh();
      const request = (token) => restRequest({ token, ...opts });
      let res;
      try {
        res = await request(ctx.token);
      } catch (error) {
        if (error && error.status === 401) {
          const refreshed = await refreshAccessToken();
          if (refreshed && refreshed.token) {
            ctx.auth = refreshed;
            ctx.token = refreshed.token;
            res = await request(ctx.token);
          } else {
            throw error;
          }
        } else {
          throw error;
        }
      }
      return ctx.applyLockdown(res, opts);
    },
    async graphql(opts) {
      // M5：Lockdown 下 GraphQL 响应无法按仓库/作者可靠过滤，直接禁用（REST 仍可用）
      if (lockdown.isEnabled()) {
        throw new UserError('Lockdown 模式下 gh_graphql 已禁用（响应无法按作者权限可靠过滤）。请改用 REST 工具，或关闭 GITHUB_LOCKDOWN。');
      }
      ctx.requireAuth();
      await ctx.ensureFresh();
      const request = (token) => graphqlRequest({ token, ...opts });
      try {
        return await request(ctx.token);
      } catch (error) {
        if (error && error.status === 401) {
          const refreshed = await refreshAccessToken();
          if (refreshed && refreshed.token) {
            ctx.auth = refreshed;
            ctx.token = refreshed.token;
            return request(ctx.token);
          }
        }
        throw error;
      }
    },
    async applyLockdown(res, opts) {
      if (!lockdown.isEnabled()) return res;
      const method = String(opts.method || 'GET').toUpperCase();
      if (method !== 'GET') return res;
      if (Buffer.isBuffer(res.data)) return res;
      try {
        res.data = await lockdown.filterRestResponse({ path: opts.path, data: res.data, token: ctx.token, host: opts.host || ctx.host });
      } catch (error) {
        log('lockdown 过滤异常（已跳过）：', (error && error.message) || error);
      }
      return res;
    },
  };
  return ctx;
}

// ---------- MCP Resources ----------
const RESOURCE_TEMPLATES = [
  {
    uriTemplate: 'github-file://{owner}/{repo}/{path}',
    name: 'GitHub 仓库文件',
    description: '以纯文本方式读取 GitHub 仓库中的文件内容',
    mimeType: 'text/plain',
  },
];

function parseRepoResourceUri(uri) {
  const m = /^github-file:\/\/([^/]+)\/([^/]+)\/(.+)$/.exec(String(uri || ''));
  return m ? { owner: m[1], repo: m[2], path: m[3] } : null;
}

async function readResource(uri) {
  const loc = parseRepoResourceUri(uri);
  if (!loc) throw new UserError(`不支持的资源 URI：${uri}。可用模板：github-file://{owner}/{repo}/{path}`);
  const ctx = createContext();
  ctx.requireAuth();
  await ctx.ensureFresh();
  const { data } = await ctx.api({
    path: `/repos/${loc.owner}/${loc.repo}/contents/${loc.path}`,
    accept: 'application/vnd.github.raw',
  });
  const text = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
  return { contents: [{ uri, mimeType: 'text/plain', text }] };
}

// ---------- JSON-RPC 分发 ----------
function rpcOk(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function rpcError(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: '2.0', id, error };
}

async function dispatch(msg) {
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;
  try {
    switch (method) {
      case 'initialize': {
        const requested = params && params.protocolVersion;
        const protocolVersion = SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0];
        const modeNotes = [];
        if (tools.config.readOnlyMode) modeNotes.push('只读模式');
        if (lockdown.isEnabled()) modeNotes.push('Lockdown 内容过滤');
        if (tools.config.requestedToolsets.length) modeNotes.push(`工具集=${tools.config.requestedToolsets.join(',')}`);
        return rpcOk(id, {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
            resources: { listChanged: false, subscribe: false },
            prompts: { listChanged: false },
            logging: {},
          },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION, title: SERVER_TITLE },
          instructions:
            `GitHub 已接入（已加载 ${tools.length} 个工具${modeNotes.length ? `；${modeNotes.join('，')}` : ''}）。` +
            '登录：gh_login（设备流，token 过期自动续期）或 gh_login_pat（PAT，长效不过期，推荐）。' +
            '支持工具集过滤（GITHUB_TOOLSETS）、排除工具（GITHUB_EXCLUDE_TOOLS）、只读模式（GITHUB_READ_ONLY）、' +
            'Lockdown 内容过滤（GITHUB_LOCKDOWN）；并提供 Resources（github-file://）与常用 Prompts。' +
            'gh_api / gh_graphql 可调用任意官方接口；gh_git_push 可执行本机 git push（非交互）。',
        });
      }
      case 'notifications/initialized':
      case 'initialized':
        return null;
      case 'ping':
        return rpcOk(id, {});
      case 'tools/list':
        return rpcOk(id, {
          tools: tools.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
            annotations: t.annotations || undefined,
          })),
        });
      case 'tools/call': {
        const name = params && params.name;
        const args = (params && params.arguments) || {};
        const tool = toolByName.get(name);
        if (!tool) {
          const known = tools.getTool(name);
          if (known) return rpcError(id, -32602, `工具 ${name} 已被配置禁用（只读模式或工具集过滤）。可用工具的 toolset 为：${known.toolset}`);
          return rpcError(id, -32602, `未知工具：${name}`);
        }
        const ctx = createContext();
        try {
          const value = await tool.handler(args, ctx);
          const result = { content: [{ type: 'text', text: toText(value) }], isError: false };
          if (STRUCTURED_CONTENT && value && typeof value === 'object') {
            const structured = Array.isArray(value) ? { items: value } : value;
            // L1：structuredContent 与文本通道同等截断，避免双份超大占用
            let serialized = '';
            try { serialized = JSON.stringify(structured); } catch { serialized = ''; }
            result.structuredContent = serialized.length > 60000
              ? { truncated: true, note: `structuredContent 超过 60000 字符已截断（完整 ${serialized.length} 字符），请缩小查询范围。`, preview: serialized.slice(0, 60000) }
              : structured;
          }
          return rpcOk(id, result);
        } catch (error) {
          if (error instanceof UserError) {
            return rpcOk(id, { content: [{ type: 'text', text: `错误：${error.message}` }], isError: true });
          }
          log('tool error:', name, (error && error.stack) || error);
          return rpcOk(id, {
            content: [{ type: 'text', text: `工具执行异常：${(error && error.message) || error}` }],
            isError: true,
          });
        }
      }
      case 'resources/list':
        return rpcOk(id, { resources: [] });
      case 'resources/templates/list':
        return rpcOk(id, { resourceTemplates: RESOURCE_TEMPLATES });
      case 'resources/read': {
        const uri = params && params.uri;
        try {
          return rpcOk(id, await readResource(uri));
        } catch (error) {
          if (error instanceof UserError) return rpcError(id, -32602, error.message);
          log('resources/read error:', (error && error.stack) || error);
          return rpcError(id, -32603, (error && error.message) || '读取资源失败');
        }
      }
      case 'prompts/list':
        return rpcOk(id, { prompts: prompts.list() });
      case 'prompts/get': {
        const name = params && params.name;
        const result = prompts.get(name, (params && params.arguments) || {});
        if (!result) return rpcError(id, -32602, `未知 prompt：${name}`);
        return rpcOk(id, result);
      }
      case 'logging/setLevel':
        return isNotification ? null : rpcOk(id, {});
      default:
        if (isNotification) {
          log('忽略未知通知:', method);
          return null;
        }
        return rpcError(id, -32601, `未实现的方法：${method}`);
    }
  } catch (error) {
    log('request error:', method, (error && error.stack) || error);
    return isNotification ? null : rpcError(id, -32603, (error && error.message) || '内部错误');
  }
}

async function dispatchMessage(msg) {
  if (Array.isArray(msg)) {
    // L2：批量上限 + 并发上限，防资源耗尽
    if (msg.length > 50) return [rpcError(null, -32600, '批量请求超过上限 50')];
    const responses = [];
    let index = 0;
    const workers = Array.from({ length: Math.min(8, msg.length) }, async () => {
      while (index < msg.length) {
        const current = index;
        index += 1;
        responses[current] = await dispatch(msg[current]);
      }
    });
    await Promise.all(workers);
    return responses.filter(Boolean);
  }
  const response = await dispatch(msg);
  return response ? [response] : [];
}

// ---------- stdio 传输 ----------
function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

async function handleStdioLine(line) {
  const text = line.trim();
  if (!text) return;
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    log('无法解析的消息:', text.slice(0, 200));
    send(rpcError(null, -32700, 'Parse error'));
    return;
  }
  const responses = await dispatchMessage(msg);
  for (const response of responses) send(response);
}

let buffer = Buffer.alloc(0);
const MAX_STDIO_BUFFER = 16 * 1024 * 1024;
function processBuffer() {
  if (buffer.length > MAX_STDIO_BUFFER) {
    log('stdio 缓冲超过上限，清空并报错');
    buffer = Buffer.alloc(0);
    send(rpcError(null, -32700, '消息过大'));
    return;
  }
  for (;;) {
    if (buffer.length === 0) return;
    const asText = buffer.slice(0, Math.min(buffer.length, 20)).toString('ascii');
    if (asText.startsWith('Content-Length')) {
      const headerEnd = buffer.indexOf('\r\n\r\n');
      if (headerEnd === -1) return;
      const header = buffer.slice(0, headerEnd).toString('ascii');
      const match = /Content-Length:\s*(\d+)/i.exec(header);
      if (!match) {
        buffer = buffer.slice(headerEnd + 4);
        continue;
      }
      const length = Number(match[1]);
      if (!Number.isFinite(length) || length > MAX_STDIO_BUFFER) {
        buffer = Buffer.alloc(0);
        send(rpcError(null, -32700, '消息过大'));
        return;
      }
      const bodyStart = headerEnd + 4;
      if (buffer.length < bodyStart + length) return;
      const body = buffer.slice(bodyStart, bodyStart + length).toString('utf8');
      buffer = buffer.slice(bodyStart + length);
      handleStdioLine(body);
      continue;
    }
    const newline = buffer.indexOf('\n');
    if (newline === -1) return;
    const line = buffer.slice(0, newline).toString('utf8');
    buffer = buffer.slice(newline + 1);
    handleStdioLine(line);
  }
}

function startStdio() {
  process.stdin.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    processBuffer();
  });
  process.stdin.on('end', () => {
    log('stdin 关闭，退出。');
    process.exit(0);
  });
  log(`${SERVER_NAME} v${SERVER_VERSION} 已启动（stdio），工具数：${tools.length}${tools.config.readOnlyMode ? '（只读模式）' : ''}${lockdown.isEnabled() ? '（Lockdown）' : ''}`);
}

// ---------- HTTP 传输 ----------
function jsonResponse(res, status, body, extraHeaders = {}) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    ...extraHeaders,
  });
  res.end(text);
}

function readBody(req, limit = 16 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let raw = '';
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      raw += chunk.toString();
    });
    req.on('end', () => resolve(raw));
    req.on('error', reject);
  });
}

function parseJson(raw) {
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false };
  }
}

function isLoopbackName(name) {
  const h = String(name || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1';
}

function startHttp() {
  const host = process.env.GITHUB_MCP_HTTP_HOST || '127.0.0.1';
  const rawPort = process.env.GITHUB_MCP_HTTP_PORT;
  const port = rawPort !== undefined && rawPort !== '' ? Number(rawPort) : 8788;
  // H1：HTTP 模式强制 token——未配置时自动生成随机 token 并打印到 stderr，
  // 避免任意网站驱动本地连接器。生产部署请显式设置 GITHUB_MCP_HTTP_TOKEN。
  let token = process.env.GITHUB_MCP_HTTP_TOKEN || '';
  if (!token) {
    token = crypto.randomBytes(24).toString('base64url');
    log(`未设置 GITHUB_MCP_HTTP_TOKEN，已自动生成本次 HTTP 访问令牌：${token}`);
    log('客户端请求需带 Authorization: Bearer <上述令牌>；固定令牌请设置环境变量 GITHUB_MCP_HTTP_TOKEN。');
  }
  const sessions = new Map();
  const SESSION_TTL_MS = 30 * 60 * 1000;
  const purgeSessions = () => {
    const now = Date.now();
    for (const [id, session] of sessions) {
      if (session.created && now - session.created > SESSION_TTL_MS) sessions.delete(id);
    }
    while (sessions.size > 100) sessions.delete(sessions.keys().next().value);
  };
  const bindLoopback = isLoopbackName(host) || host === '::1';

  const server = http.createServer(async (req, res) => {
    // H1：Host/Origin 白名单（回环绑定时防 DNS rebinding 与跨站驱动）+ CORS 仅回环来源
    const hostHeader = String(req.headers.host || '');
    const hostName = hostHeader.replace(/:\d+$/, '');
    const origin = req.headers.origin;
    let originOk = true;
    let originHost = null;
    if (origin) {
      try {
        originHost = new URL(origin).hostname;
        originOk = isLoopbackName(originHost);
      } catch {
        originOk = false;
      }
    }
    if (bindLoopback && !isLoopbackName(hostName)) {
      res.writeHead(403);
      res.end('Forbidden Host');
      return;
    }
    if (origin && !originOk) {
      res.writeHead(403);
      res.end('Forbidden Origin');
      return;
    }
    if (origin && originOk) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Mcp-Session-Id, Accept, Last-Event-ID');
      res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    {
      const authz = Buffer.from(String(req.headers.authorization || ''));
      const expected = Buffer.from(`Bearer ${token}`);
      const ok = authz.length === expected.length && crypto.timingSafeEqual(authz, expected);
      if (!ok) {
        res.writeHead(401, { 'WWW-Authenticate': 'Bearer' });
        res.end('Unauthorized');
        return;
      }
    }

    let url;
    try {
      url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    } catch {
      res.writeHead(400);
      res.end('Bad Request');
      return;
    }

    if (url.pathname === '/health') {
      jsonResponse(res, 200, { ok: true, name: SERVER_NAME, version: SERVER_VERSION, tools: tools.length });
      return;
    }

    // Legacy HTTP+SSE：GET /sse 建流，POST /messages?sessionId= 发送
    if (url.pathname === '/sse' && req.method === 'GET') {
      const sessionId = crypto.randomUUID();
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      res.write(`event: endpoint\ndata: /messages?sessionId=${sessionId}\n\n`);
      const timer = setInterval(() => {
        try {
          res.write(': ping\n\n');
        } catch {
          /* ignore */
        }
      }, 25000);
      purgeSessions();
      sessions.set(sessionId, { res, timer, created: Date.now() });
      req.on('close', () => {
        clearInterval(timer);
        sessions.delete(sessionId);
      });
      return;
    }

    if (url.pathname === '/messages' && req.method === 'POST') {
      const sessionId = url.searchParams.get('sessionId');
      const session = sessions.get(sessionId);
      if (!session || !session.res) {
        res.writeHead(404);
        res.end('Unknown session');
        return;
      }
      try {
        const raw = await readBody(req);
        const parsed = parseJson(raw);
        if (!parsed.ok) {
          jsonResponse(res, 400, rpcError(null, -32700, 'Parse error'));
          return;
        }
        const responses = await dispatchMessage(parsed.value);
        for (const response of responses) {
          session.res.write(`event: message\ndata: ${JSON.stringify(response)}\n\n`);
        }
        res.writeHead(202);
        res.end('Accepted');
      } catch (error) {
        jsonResponse(res, 400, rpcError(null, -32603, (error && error.message) || 'Bad Request'));
      }
      return;
    }

    // Streamable HTTP：POST /mcp
    if (url.pathname === '/mcp') {
      if (req.method === 'DELETE') {
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { Allow: 'POST, DELETE' });
        res.end('Method Not Allowed');
        return;
      }
      try {
        const raw = await readBody(req);
        const parsed = parseJson(raw);
        if (!parsed.ok) {
          jsonResponse(res, 400, rpcError(null, -32700, 'Parse error'));
          return;
        }
        const isInitialize = parsed.value && parsed.value.method === 'initialize';
        const sessionId = req.headers['mcp-session-id'] || (isInitialize ? crypto.randomUUID() : null);
        const headers = sessionId ? { 'Mcp-Session-Id': sessionId } : {};
        if (sessionId && isInitialize) { purgeSessions(); sessions.set(sessionId, { created: Date.now() }); }

        const responses = await dispatchMessage(parsed.value);
        if (!responses.length) {
          res.writeHead(202, headers);
          res.end();
          return;
        }
        const payload = Array.isArray(parsed.value) ? responses : responses[0];
        const accept = req.headers.accept || '';
        if (accept.includes('text/event-stream')) {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache, no-transform',
            ...headers,
          });
          res.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
          res.end();
          return;
        }
        jsonResponse(res, 200, payload, headers);
      } catch (error) {
        jsonResponse(res, 400, rpcError(null, -32603, (error && error.message) || 'Bad Request'));
      }
      return;
    }

    res.writeHead(404);
    res.end('Not Found');
  });

  server.on('error', (error) => {
    log('HTTP server error:', (error && error.stack) || error);
    process.exit(1);
  });

  server.listen(port, host, () => {
    const actual = server.address();
    log(`HTTP 传输已启动：http://${host}:${actual.port}/mcp（健康检查 /health，Legacy SSE /sse）`);
  });
  return server;
}

// ---------- 启动 ----------
const TRANSPORT = String(process.env.GITHUB_MCP_TRANSPORT || '').toLowerCase();
const HTTP_ENABLED = TRANSPORT === 'http' || TRANSPORT === 'both' || Boolean(process.env.GITHUB_MCP_HTTP_PORT);
const STDIO_ENABLED = TRANSPORT !== 'http';

if (HTTP_ENABLED) startHttp();
if (STDIO_ENABLED) startStdio();

process.on('uncaughtException', (error) => {
  log('uncaughtException:', (error && error.stack) || error);
});
process.on('unhandledRejection', (error) => {
  log('unhandledRejection:', (error && error.stack) || error);
});