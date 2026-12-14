'use strict';

/**
 * Lockdown 内容过滤单元测试：用本地 mock GitHub 验证公开仓库内容按作者 push 权限过滤。
 * 运行：node test/lockdown.js
 */

const http = require('node:http');
const assert = require('node:assert');

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/repos/acme/public-repo') return sendJson(res, 200, { full_name: 'acme/public-repo', private: false });
  if (url.pathname === '/repos/acme/private-repo') return sendJson(res, 200, { full_name: 'acme/private-repo', private: true });
  if (url.pathname === '/repos/acme/public-repo/collaborators/alice/permission') return sendJson(res, 200, { permission: 'push' });
  if (url.pathname === '/repos/acme/public-repo/collaborators/bob/permission') return sendJson(res, 404, { message: 'Not Found' });
  if (url.pathname === '/repos/acme/private-repo/collaborators/alice/permission') return sendJson(res, 200, { permission: 'push' });
  if (url.pathname === '/repos/acme/private-repo/collaborators/bob/permission') return sendJson(res, 404, { message: 'Not Found' });
  sendJson(res, 404, { message: `unhandled ${url.pathname}` });
});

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
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  process.env.GITHUB_API_BASE = base;
  process.env.GITHUB_LOCKDOWN = '1';

  const lockdown = require('../lib/lockdown');

  check('parseRepoFromPath 解析仓库', () => {
    assert.deepStrictEqual(lockdown.parseRepoFromPath('/repos/acme/public-repo/issues'), { owner: 'acme', repo: 'public-repo' });
  });

  const data = [
    { number: 1, title: 'Alice 的标题', body: 'Alice 的内容', user: { login: 'alice' } },
    { number: 2, title: 'Bob 的标题', body: 'Bob 的内容', user: { login: 'bob' } },
  ];
  const filtered = await lockdown.filterRestResponse({ path: '/repos/acme/public-repo/issues', data, token: 't', host: 'github.com' });
  check('公开仓库：无 push 权限作者内容被过滤，有权限作者保留', () => {
    assert.strictEqual(filtered[0].body, 'Alice 的内容');
    assert.strictEqual(filtered[0].lockdown_filtered, undefined);
    assert.strictEqual(filtered[1].body, '[内容已被 lockdown 过滤：作者无 push 权限]');
    assert.strictEqual(filtered[1].title, '[内容已被 lockdown 过滤：作者无 push 权限]');
    assert.strictEqual(filtered[1].lockdown_filtered, true);
  });

  const privData = [{ number: 1, title: 'Bob 的标题', body: 'Bob 的内容', user: { login: 'bob' } }];
  const privFiltered = await lockdown.filterRestResponse({ path: '/repos/acme/private-repo/issues', data: privData, token: 't', host: 'github.com' });
  check('私有仓库不受 lockdown 影响', () => {
    assert.strictEqual(privFiltered[0].body, 'Bob 的内容');
    assert.strictEqual(privFiltered[0].lockdown_filtered, undefined);
  });

  process.env.GITHUB_LOCKDOWN = '0';
  lockdown.clearCache();
  const offData = [{ number: 1, title: 'Bob 的标题', body: 'Bob 的内容', user: { login: 'bob' } }];
  const offFiltered = await lockdown.filterRestResponse({ path: '/repos/acme/public-repo/issues', data: offData, token: 't', host: 'github.com' });
  check('关闭 lockdown 时不过滤', () => {
    assert.strictEqual(offFiltered[0].body, 'Bob 的内容');
  });

  server.close();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n结果：${results.length - failed.length}/${results.length} 通过`);
  if (failed.length) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  server.close();
  process.exit(1);
});
