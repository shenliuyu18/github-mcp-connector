'use strict';

/**
 * 令牌刷新单元测试：直接加载 lib/auth，验证 refresh_token 续期、持久化与 PAT 登录逻辑。
 * 运行：node test/refresh.js
 */

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-refresh-test-'));
delete process.env.GITHUB_TOKEN;
delete process.env.GH_TOKEN;
delete process.env.GITHUB_PERSONAL_ACCESS_TOKEN;

const REFRESHED_TOKEN = 'gho_refreshed_token_abc';
const PAT_TOKEN = 'ghp_pat_token_xyz';

const calls = [];
function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  let raw = '';
  for await (const chunk of req) raw += chunk.toString();
  const body = raw ? JSON.parse(raw) : {};
  calls.push({ path: url.pathname, body, authorization: req.headers.authorization || '' });

  if (url.pathname === '/login/oauth/access_token' && req.method === 'POST') {
    assert.strictEqual(body.grant_type, 'refresh_token', '刷新应使用 refresh_token grant');
    assert.strictEqual(body.refresh_token, 'mock-refresh', '应提交正确的 refresh_token');
    assert.strictEqual(body.client_id, 'mock-client-id', '应提交 client_id');
    assert.strictEqual(body.client_secret, 'mock-secret', '应提交 client_secret');
    return sendJson(res, 200, {
      access_token: REFRESHED_TOKEN,
      token_type: 'bearer',
      scope: 'repo,workflow',
      expires_in: 28800,
      refresh_token: 'mock-refresh-2',
      refresh_token_expires_in: 15897600,
    });
  }

  if (url.pathname === '/user') {
    const authz = req.headers.authorization || '';
    if (authz.includes(PAT_TOKEN)) {
      return sendJson(res, 200, { login: 'patuser', id: 2, name: 'Pat User', avatar_url: 'x', html_url: 'https://github.com/patuser' });
    }
    if (authz.includes(REFRESHED_TOKEN)) {
      return sendJson(res, 200, { login: 'refresheduser', id: 3, name: 'R', avatar_url: 'x', html_url: 'https://github.com/r' });
    }
    return sendJson(res, 401, { message: 'Bad credentials' });
  }

  sendJson(res, 404, { message: `unhandled ${req.method} ${url.pathname}` });
});

const results = [];
function check(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
    console.log(`  ✓ ${name}`);
  } catch (error) {
    results.push({ name, ok: false });
    console.error(`  ✗ ${name}\n    ${error.message}`);
  }
}

async function main() {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  // 必须在 require lib 之前设置环境变量：config.js 在加载时读取数据目录
  process.env.CODEARTS_GITHUB_CONNECTOR_DIR = DATA_DIR;
  process.env.GITHUB_API_BASE = base;
  process.env.GITHUB_OAUTH_BASE = base;
  process.env.GITHUB_GRAPHQL_URL = `${base}/graphql`;
  process.env.GITHUB_CLIENT_ID = 'mock-client-id';
  process.env.GITHUB_CLIENT_SECRET = 'mock-secret';

  const auth = require('../lib/auth');

  const past = new Date(Date.now() - 1000).toISOString();
  const future = new Date(Date.now() + 86400000).toISOString();

  // ---- 1. 过期的设备流 token + refresh_token，应自动续期 ----
  auth.saveAuth({
    token: 'expired-token',
    host: 'github.com',
    authMethod: 'device',
    accessTokenExpiresAt: past,
    refreshToken: 'mock-refresh',
    refreshTokenExpiresAt: future,
  });
  const fresh = await auth.getValidAuth();
  check('getValidAuth 对过期 token 触发 refresh_token 续期', () => {
    assert.strictEqual(fresh.token, REFRESHED_TOKEN);
    assert.strictEqual(fresh.refreshToken, 'mock-refresh-2', '应保存轮换后的 refresh_token');
    assert.ok(fresh.accessTokenExpiresAt, '应记录新的过期时间');
    assert.ok(calls.some((c) => c.path === '/login/oauth/access_token'), '应调用刷新端点');
  });

  const persisted = auth.loadAuth();
  check('续期结果已加密持久化', () => {
    assert.strictEqual(persisted.token, REFRESHED_TOKEN);
  });

  const rawAuth = fs.readFileSync(path.join(DATA_DIR, 'auth.json'), 'utf8');
  check('auth.json 中不含明文 token', () => {
    assert.ok(!rawAuth.includes(REFRESHED_TOKEN));
    assert.ok(rawAuth.includes('aes-256-gcm'));
  });

  // ---- 2. 过期但没有 refresh_token（如 PAT/不可刷新）不应刷新，原样返回 ----
  auth.saveAuth({ token: 'no-refresh-token', host: 'github.com', authMethod: 'device', accessTokenExpiresAt: past });
  const noRefresh = await auth.getValidAuth();
  check('无 refresh_token 时不做刷新，返回原凭证', () => {
    assert.strictEqual(noRefresh.token, 'no-refresh-token');
  });

  // ---- 3. PAT 登录 ----
  const patResult = await auth.savePat({ token: PAT_TOKEN });
  const patStatus = await auth.statusInfo();
  check('savePat 校验并保存 PAT，状态标记为 pat', () => {
    assert.strictEqual(patResult.ok, true);
    assert.strictEqual(patResult.auth_method, 'pat');
    assert.strictEqual(patResult.login, 'patuser');
    assert.strictEqual(patStatus.logged_in, true);
    assert.strictEqual(patStatus.auth_method, 'pat');
    assert.strictEqual(patStatus.token_valid, true);
    assert.strictEqual(patStatus.refreshable, false);
    assert.strictEqual(patStatus.access_token_expires_at, null);
  });

  // ---- 4. 非法 PAT 应报错 ----
  let patError = null;
  try {
    await auth.savePat({ token: 'bad-token' });
  } catch (error) {
    patError = error;
  }
  check('无效 PAT 登录被拒绝', () => {
    assert.ok(patError, '应抛出错误');
    assert.ok(String(patError.message).includes('PAT 校验失败'));
  });

  // ---- 5. 环境变量 Token（无需本地登录文件） ----
  auth.clearAuth();
  process.env.GITHUB_TOKEN = PAT_TOKEN;
  const envRecord = auth.loadAuth();
  const envStatus = await auth.statusInfo();
  check('GITHUB_TOKEN 环境变量可直接登录', () => {
    assert.strictEqual(envRecord.authMethod, 'env');
    assert.strictEqual(envStatus.logged_in, true);
    assert.strictEqual(envStatus.auth_method, 'env');
    assert.strictEqual(envStatus.token_valid, true);
  });
  delete process.env.GITHUB_TOKEN;

  server.close();
  fs.rmSync(DATA_DIR, { recursive: true, force: true });

  const failed = results.filter((r) => !r.ok);
  console.log(`\n结果：${results.length - failed.length}/${results.length} 通过`);
  if (failed.length) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  server.close();
  process.exit(1);
});
