'use strict';

/**
 * OAuth 代理流程测试：
 * - 连接器默认走代理：auth_url 使用内置 Client ID、redirect_uri 指向 Worker
 * - 本地 POST 回调：state 不匹配拒绝且不保存；匹配则加密保存 token
 * - Worker /callback：mock fetch 验证换 token、表单 POST 交回本机、token 不进 URL
 * - Worker /refresh 与错误页不泄露细节
 * 运行：node test/oauth-proxy.js
 */

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');
const { pathToFileURL } = require('node:url');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-oauth-proxy-test-'));
process.env.CODEARTS_GITHUB_CONNECTOR_DIR = DATA_DIR;
delete process.env.GITHUB_TOKEN;
delete process.env.GH_TOKEN;
delete process.env.GITHUB_PERSONAL_ACCESS_TOKEN;
delete process.env.GITHUB_CLIENT_ID;
delete process.env.GITHUB_CLIENT_SECRET;
delete process.env.GITHUB_OAUTH_PROXY_URL;

// mock GitHub API（/user 校验）
const api = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/user') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ login: 'proxyuser', id: 7, name: 'Proxy User', avatar_url: 'x' }));
    return;
  }
  res.writeHead(404);
  res.end('{}');
});

async function postForm(port, fields) {
  const res = await fetch(`http://127.0.0.1:${port}/callback`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
  });
  return { status: res.status, text: await res.text() };
}

async function main() {
  await new Promise((r) => api.listen(0, '127.0.0.1', r));
  process.env.GITHUB_API_BASE = `http://127.0.0.1:${api.address().port}`;

  const auth = require('../lib/auth');
  const { DEFAULT_CLIENT_ID, OAUTH_PROXY_CALLBACK_URL } = require('../lib/config');
  const PORT = 18787;

  // 1) 默认走代理：内置 Client ID + Worker redirect_uri + state 带端口
  const started = await auth.startOAuthFlow({ port: PORT, open: false });
  assert.strictEqual(started.mode, 'proxy', '未自备配置时应走代理模式');
  const authUrl = new URL(started.auth_url);
  assert.strictEqual(authUrl.searchParams.get('client_id'), DEFAULT_CLIENT_ID);
  assert.strictEqual(authUrl.searchParams.get('redirect_uri'), OAUTH_PROXY_CALLBACK_URL);
  const state = authUrl.searchParams.get('state');
  assert.ok(state && state.endsWith(`.${PORT}`), 'state 应随机生成并附带本地端口');
  console.log('ok - 默认代理模式 auth_url');

  // 2) state 不匹配：拒绝且不保存凭证
  const bad = await postForm(PORT, { access_token: 'evil-token', state: 'deadbeef.' + PORT });
  assert.strictEqual(bad.status, 400, 'state 不匹配应返回 400');
  assert.strictEqual(auth.loadAuth(), null, 'state 不匹配时不应保存任何凭证');
  assert.strictEqual(auth.oauthSnapshot().status, 'pending', '拒绝后流程应继续等待正确回调');
  console.log('ok - POST state 不匹配拒绝');

  // 3) state 匹配：保存 token（加密落盘，loadAuth 可读回）
  const good = await postForm(PORT, {
    access_token: 'proxy-access-token',
    token_type: 'bearer',
    scope: 'repo,workflow',
    expires_in: '28800',
    refresh_token: 'proxy-refresh-token',
    refresh_token_expires_in: '15897600',
    state,
  });
  assert.strictEqual(good.status, 200);
  const saved = auth.loadAuth();
  assert.ok(saved, '应已保存凭证');
  assert.strictEqual(saved.token, 'proxy-access-token');
  assert.strictEqual(saved.refreshToken, 'proxy-refresh-token');
  assert.strictEqual(saved.authMethod, 'oauth-proxy');
  assert.strictEqual(saved.login, 'proxyuser');
  const onDisk = fs.readFileSync(path.join(DATA_DIR, 'auth.json'), 'utf8');
  assert.ok(!onDisk.includes('proxy-access-token'), 'auth.json 不应含明文 token');
  assert.strictEqual(auth.oauthSnapshot().status, 'success');
  console.log('ok - POST token 加密保存');

  // 4) Worker /callback：mock 上游 fetch
  const worker = (await import(pathToFileURL(path.join(__dirname, '..', 'worker', 'src', 'index.js')).href)).default;
  const env = { GITHUB_CLIENT_ID: DEFAULT_CLIENT_ID, GITHUB_CLIENT_SECRET: 'mock-secret' };
  const realFetch = global.fetch;
  const upstreamCalls = [];
  global.fetch = async (url, init) => {
    upstreamCalls.push({ url: String(url), body: JSON.parse(init.body) });
    return {
      json: async () => ({
        access_token: 'worker-token',
        token_type: 'bearer',
        scope: 'repo',
        expires_in: 28800,
        refresh_token: 'worker-refresh',
        refresh_token_expires_in: 15897600,
      }),
    };
  };
  try {
    const res = await worker.fetch(
      new Request(`https://proxy.example.dev/callback?code=mock-code&state=${'a'.repeat(32)}.${PORT}`),
      env
    );
    assert.strictEqual(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes(`action="http://127.0.0.1:${PORT}/callback"`), '应表单 POST 交回本机端口');
    assert.ok(html.includes('name="access_token" value="worker-token"'), 'token 应在表单字段中');
    assert.ok(html.includes(`name="state" value="${'a'.repeat(32)}.${PORT}"`), 'state 应原样交回');
    assert.ok(!res.headers.get('location'), '不应重定向（token 不能进 URL）');
    assert.strictEqual(upstreamCalls.length, 1);
    assert.strictEqual(upstreamCalls[0].body.code, 'mock-code');
    assert.strictEqual(upstreamCalls[0].body.client_secret, 'mock-secret', '换 token 应带 secret');
    assert.ok(!html.includes('mock-secret'), '页面不应泄露 secret');
    console.log('ok - Worker /callback 换 token 并表单交回');

    // 5) Worker 错误路径：无 code / 上游失败 → 友好页且不泄露细节
    const noCode = await worker.fetch(new Request('https://proxy.example.dev/callback?state=x'), env);
    assert.strictEqual(noCode.status, 400);
    global.fetch = async () => ({ json: async () => ({ error: 'bad_verification_code', error_description: 'leak-me-not' }) });
    const upstreamFail = await worker.fetch(
      new Request(`https://proxy.example.dev/callback?code=bad&state=${'b'.repeat(32)}.8787`),
      env
    );
    assert.strictEqual(upstreamFail.status, 502);
    const failHtml = await upstreamFail.text();
    assert.ok(!failHtml.includes('leak-me-not') && !failHtml.includes('bad_verification_code'), '错误页不应回显上游细节');
    console.log('ok - Worker 错误页不泄露细节');

    // 6) Worker /refresh
    global.fetch = async (url, init) => {
      const body = JSON.parse(init.body);
      assert.strictEqual(body.grant_type, 'refresh_token');
      assert.strictEqual(body.refresh_token, 'old-refresh');
      assert.strictEqual(body.client_secret, 'mock-secret');
      return { json: async () => ({ access_token: 'new-token', token_type: 'bearer', scope: 'repo', expires_in: 28800 }) };
    };
    const refreshRes = await worker.fetch(
      new Request('https://proxy.example.dev/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refresh_token: 'old-refresh' }),
      }),
      env
    );
    assert.strictEqual(refreshRes.status, 200);
    const refreshData = await refreshRes.json();
    assert.strictEqual(refreshData.access_token, 'new-token');
    console.log('ok - Worker /refresh 续期转交');
  } finally {
    global.fetch = realFetch;
  }

  auth.stopOAuthFlow();
  api.close();
  console.log('oauth-proxy: all passed');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
