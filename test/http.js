'use strict';

/**
 * HTTP/SSE 传输测试：Streamable HTTP、Legacy SSE、品牌参数化、结构化输出开关、可选 Bearer 鉴权。
 * 运行：node test/http.js
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const assert = require('node:assert');

const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-http-test-'));
const TOKEN = 'test-token';

function waitForPort(proc) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error('等待 HTTP 端口超时')), 15000);
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk) => {
      buf += chunk;
      const m = /HTTP 传输已启动：http:\/\/[^:]+:(\d+)\//.exec(buf);
      if (m) {
        clearTimeout(timer);
        resolve(Number(m[1]));
      }
    });
    proc.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`服务退出，code=${code}\n${buf}`));
    });
  });
}

async function rpc(base, body, { sessionId, token = TOKEN, accept = 'application/json' } = {}) {
  const headers = { 'Content-Type': 'application/json', Accept: accept };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;
  const res = await fetch(`${base}/mcp`, { method: 'POST', headers, body: JSON.stringify(body) });
  const text = await res.text();
  let json = text;
  try {
    json = JSON.parse(text);
  } catch {
    /* keep */
  }
  return { status: res.status, headers: res.headers, json };
}

async function readSseEvent(reader) {
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return { buf };
    buf += decoder.decode(value, { stream: true });
    if (buf.includes('\n\n')) return { buf, event: buf.split('\n\n')[0] };
  }
}

const results = [];
function check(name, fn) {
  try {
    fn();
    results.push({ ok: true });
    console.log(`  ✓ ${name}`);
  } catch (error) {
    results.push({ ok: false });
    console.error(`  ✗ ${name}\n    ${error.message}`);
  }
}

async function main() {
  const proc = spawn(process.execPath, [path.join(ROOT, 'index.js')], {
    env: {
      ...process.env,
      CODEARTS_GITHUB_CONNECTOR_DIR: DATA_DIR,
      GITHUB_MCP_TRANSPORT: 'http',
      GITHUB_MCP_HTTP_PORT: '0',
      GITHUB_MCP_HTTP_TOKEN: TOKEN,
      GITHUB_MCP_SERVER_NAME: 'universal-github',
      GITHUB_MCP_SERVER_TITLE: 'Universal GitHub',
      GITHUB_STRUCTURED_CONTENT: '0',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let base;
  try {
    const port = await waitForPort(proc);
    base = `http://127.0.0.1:${port}`;

    const unauthorized = await fetch(`${base}/health`);
    check('可选 Bearer 鉴权生效（无 token 返回 401）', () => {
      assert.strictEqual(unauthorized.status, 401);
    });

    const health = await fetch(`${base}/health`, { headers: { Authorization: `Bearer ${TOKEN}` } }).then((r) => r.json());
    check('/health 与品牌参数化', () => {
      assert.strictEqual(health.ok, true);
      assert.strictEqual(health.name, 'universal-github');
      assert.ok(health.tools >= 90);
    });

    const init = await rpc(base, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
    const sessionId = init.headers.get('mcp-session-id');
    check('Streamable HTTP initialize 返回 session 与自定义 serverInfo', () => {
      assert.ok(sessionId, '应返回 Mcp-Session-Id');
      assert.strictEqual(init.json.result.serverInfo.name, 'universal-github');
      assert.strictEqual(init.json.result.serverInfo.title, 'Universal GitHub');
    });

    const list = await rpc(base, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, { sessionId });
    check('HTTP tools/list 可用', () => {
      assert.ok(list.json.result.tools.length >= 90);
    });

    const call = await rpc(base, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'gh_status', arguments: {} } }, { sessionId });
    check('GITHUB_STRUCTURED_CONTENT=0 时不返回 structuredContent', () => {
      assert.strictEqual(call.json.result.isError, false);
      assert.strictEqual(call.json.result.structuredContent, undefined);
    });

    const notify = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    check('通知返回 202 且无响应体', () => {
      assert.strictEqual(notify.status, 202);
    });

    // Legacy SSE
    const sseRes = await fetch(`${base}/sse`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    const reader = sseRes.body.getReader();
    const endpointEvent = await readSseEvent(reader);
    const endpointData = /data:\s*(\/messages\?sessionId=[^\n]+)/.exec(endpointEvent.buf);
    check('Legacy SSE 返回 endpoint 事件', () => {
      assert.ok(endpointData, endpointEvent.buf);
    });
    const endpoint = endpointData[1];
    const post = await fetch(`${base}${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list', params: {} }),
    });
    const messageEvent = await readSseEvent(reader);
    check('Legacy SSE 通过 /messages 回传响应', () => {
      assert.strictEqual(post.status, 202);
      const data = /data:\s*(\{.*\})/.exec(messageEvent.buf);
      assert.ok(data, messageEvent.buf);
      assert.ok(JSON.parse(data[1]).result.tools.length >= 90);
    });
    reader.cancel().catch(() => {});

    const del = await fetch(`${base}/mcp`, { method: 'DELETE', headers: { Authorization: `Bearer ${TOKEN}` } });
    check('DELETE /mcp 返回 204', () => {
      assert.strictEqual(del.status, 204);
    });
  } finally {
    proc.kill();
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n结果：${results.length - failed.length}/${results.length} 通过`);
  if (failed.length) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});