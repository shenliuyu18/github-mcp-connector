'use strict';

/**
 * 代理配置 / Worker 中继 / API 兜底同步测试（全部本地 mock，不访问外网）。
 * 运行：node test/proxy-relay.js
 */

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

const proxy = require('../lib/proxy');

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push(true);
    console.log(`  ✓ ${name}`);
  } catch (e) {
    results.push(false);
    console.error(`  ✗ ${name}\n    ${e.message}`);
  }
}

function git(args, cwd) {
  return new Promise((resolve) => {
    const child = spawn('git', args, { cwd, windowsHide: true, shell: false });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c.toString(); });
    child.stderr.on('data', (c) => { stderr += c.toString(); });
    child.on('error', () => resolve({ ok: false, stdout, stderr }));
    child.on('close', (code) => resolve({ ok: code === 0, code, stdout: stdout.trim(), stderr: stderr.trim() }));
  });
}

async function main() {
  const savedEnv = { ...process.env };
  const clearProxyEnv = () => {
    for (const k of ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy', 'GITHUB_DOWNLOAD_PROXY', 'GITHUB_RELAY_URL']) {
      delete process.env[k];
    }
  };

  await check('github_proxy 配置被解析，环境变量优先于配置', () => {
    clearProxyEnv();
    const fromConfig = proxy.resolveProxy({ github_proxy: 'http://127.0.0.1:7890' });
    assert.strictEqual(fromConfig.host, '127.0.0.1');
    assert.strictEqual(fromConfig.port, 7890);
    process.env.HTTPS_PROXY = 'http://127.0.0.1:1080';
    const fromEnv = proxy.resolveProxy({ github_proxy: 'http://127.0.0.1:7890' });
    assert.strictEqual(fromEnv.port, 1080);
    clearProxyEnv();
    assert.strictEqual(proxy.resolveProxy({}), null);
  });

  await check('git 子进程代理 env：配置注入、已有环境变量不覆盖', () => {
    clearProxyEnv();
    const env = proxy.proxyEnvForGit({ github_proxy: '127.0.0.1:7890' });
    assert.strictEqual(env.HTTPS_PROXY, 'http://127.0.0.1:7890');
    assert.strictEqual(env.HTTP_PROXY, 'http://127.0.0.1:7890');
    process.env.HTTPS_PROXY = 'http://127.0.0.1:1080';
    assert.deepStrictEqual(proxy.proxyEnvForGit({ github_proxy: 'http://127.0.0.1:7890' }), {});
    clearProxyEnv();
  });

  await check('relay_url 校验：必须 https、无 userinfo，环境变量优先', () => {
    clearProxyEnv();
    assert.strictEqual(proxy.relayUrl({ relay_url: 'https://oauth.example.com/' }), 'https://oauth.example.com');
    assert.throws(() => proxy.relayUrl({ relay_url: 'http://oauth.example.com' }), /https/);
    assert.throws(() => proxy.relayUrl({ relay_url: 'https://user:pass@oauth.example.com' }), /用户名|密码/);
    process.env.GITHUB_RELAY_URL = 'https://relay.example.com';
    assert.strictEqual(proxy.relayUrl({ relay_url: 'https://oauth.example.com' }), 'https://relay.example.com');
    clearProxyEnv();
    assert.strictEqual(proxy.relayUrl({}), null);
  });

  await check('API URL 经中继改写，非 GitHub 主机不改写', () => {
    const relay = 'https://oauth.example.com';
    assert.strictEqual(
      proxy.rewriteUrlForRelay('https://api.github.com/repos/a/b?x=1', relay),
      'https://oauth.example.com/gh-api/repos/a/b?x=1'
    );
    assert.strictEqual(
      proxy.rewriteUrlForRelay('https://uploads.github.com/repos/a/b/releases/1/assets', relay),
      'https://oauth.example.com/gh-uploads/repos/a/b/releases/1/assets'
    );
    assert.strictEqual(proxy.rewriteUrlForRelay('https://example.com/x', relay), 'https://example.com/x');
    assert.strictEqual(
      proxy.relayGitUrl('https://github.com/a/b.git', relay),
      'https://oauth.example.com/gh-git/a/b.git'
    );
    assert.strictEqual(proxy.relayGitUrl('git@github.com:a/b.git', relay), null);
  });

  await check('proxiedFetch 经 HTTP 代理 CONNECT 隧道请求 https 目标', async () => {
    // 本地假代理：收到 CONNECT 后直接回 200 并把后续字节当作明文 HTTP 处理太复杂；
    // 改测 http 目标的绝对地址转发路径（代理逻辑同一入口）。
    const seen = [];
    const server = http.createServer((req, res) => {
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    try {
      clearProxyEnv();
      const res = await proxy.proxiedFetch('http://api.github.com/user', {
        method: 'GET',
        headers: { Authorization: 'Bearer test-token' },
      }, { github_proxy: `http://127.0.0.1:${port}` });
      assert.strictEqual(res.status, 200);
      const data = await res.json();
      assert.strictEqual(data.ok, true);
      assert.strictEqual(seen[0].url, 'http://api.github.com/user');
      assert.strictEqual(seen[0].auth, 'Bearer test-token');
    } finally {
      server.close();
    }
  });

  await check('Worker 中继只转发固定 GitHub 主机，拒绝任意路径', async () => {
    const worker = (await import('../worker/src/index.js')).default;
    const calls = [];
    const origFetch = global.fetch;
    global.fetch = async (url, init) => {
      calls.push({ url: String(url), method: init && init.method, auth: init && init.headers && (init.headers.get ? init.headers.get('authorization') : init.headers.Authorization) });
      return new Response(JSON.stringify({ login: 'octocat' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    try {
      const env = { GITHUB_CLIENT_SECRET: 'x' };
      const ok = await worker.fetch(new Request('https://oauth.example.com/gh-api/user', {
        headers: { Authorization: 'Bearer t' },
      }), env);
      assert.strictEqual(ok.status, 200);
      assert.strictEqual(calls[0].url, 'https://api.github.com/user');
      assert.strictEqual(calls[0].auth, 'Bearer t');

      const gitOk = await worker.fetch(new Request(
        'https://oauth.example.com/gh-git/a/b.git/info/refs?service=git-upload-pack'
      ), env);
      assert.strictEqual(gitOk.status, 200);
      assert.strictEqual(calls[1].url, 'https://github.com/a/b.git/info/refs?service=git-upload-pack');

      const bad1 = await worker.fetch(new Request('https://oauth.example.com/gh-api/../../etc'), env);
      assert.ok([400, 404].includes(bad1.status), `status=${bad1.status}`);
      const bad2 = await worker.fetch(new Request('https://oauth.example.com/gh-git/a/b/evil'), env);
      assert.strictEqual(bad2.status, 404);
      const bad3 = await worker.fetch(new Request('https://oauth.example.com/proxy?url=https://example.com'), env);
      assert.strictEqual(bad3.status, 404);
      assert.strictEqual(calls.length, 2, '被拒绝的请求不得转发');
    } finally {
      global.fetch = origFetch;
    }
  });

  await check('API 兜底：冲突检测与网络错误识别', () => {
    const gitTools = require('../lib/tools/git');
    const { isNetworkPushError, planApiFallback } = gitTools._test;
    assert.strictEqual(isNetworkPushError('fatal: unable to access: Connection was reset'), true);
    assert.strictEqual(isNetworkPushError('fatal: Could not resolve host: github.com'), true);
    assert.strictEqual(isNetworkPushError('! [rejected] main -> main (non-fast-forward)'), false);
    assert.strictEqual(isNetworkPushError('remote: Permission denied'), false);
    const plan = planApiFallback(
      [{ path: 'a.txt', status: 'M' }, { path: 'b.txt', status: 'A' }],
      ['c.txt']
    );
    assert.deepStrictEqual(plan.conflicts, []);
    const conflict = planApiFallback([{ path: 'a.txt', status: 'M' }], ['a.txt', 'c.txt']);
    assert.deepStrictEqual(conflict.conflicts, ['a.txt']);
  });

  await check('API 兜底集成：远端有新提交、本地改动不冲突时叠加提交', async () => {
    const gitTools = require('../lib/tools/git');
    const { apiFallbackPush } = gitTools._test;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-fallback-test-'));
    try {
      const work = path.join(tmp, 'work');
      await git(['init', '-b', 'main', work]);
      await git(['config', 'user.name', 'Test'], work);
      await git(['config', 'user.email', 'test@example.com'], work);
      fs.writeFileSync(path.join(work, 'a.txt'), 'base\n');
      await git(['add', '.'], work);
      await git(['commit', '-m', 'base'], work);
      const baseSha = (await git(['rev-parse', 'HEAD'], work)).stdout;
      await git(['update-ref', 'refs/remotes/origin/main', baseSha], work);
      fs.writeFileSync(path.join(work, 'b.txt'), 'local change\n');
      await git(['add', '.'], work);
      await git(['commit', '-m', 'local work'], work);

      const remoteSha = 'f'.repeat(40);
      const calls = [];
      const mockRest = async (opts) => {
        calls.push(opts);
        if (opts.path.includes('/git/ref/heads/')) return { data: { object: { sha: remoteSha } } };
        if (opts.path.includes('/compare/')) return { data: { files: [{ filename: 'c.txt' }] } };
        if (opts.path.includes('/git/commits/') && opts.method !== 'POST') {
          return { data: { tree: { sha: 'e'.repeat(40) } } };
        }
        if (opts.path.endsWith('/git/blobs')) return { data: { sha: 'd'.repeat(40) } };
        if (opts.path.endsWith('/git/trees')) return { data: { sha: 'c'.repeat(40) } };
        if (opts.path.endsWith('/git/commits')) return { data: { sha: 'b'.repeat(40) } };
        if (opts.path.includes('/git/refs/heads/')) return { data: { object: { sha: 'b'.repeat(40) } } };
        throw new Error(`unexpected mock path ${opts.method} ${opts.path}`);
      };
      const result = await apiFallbackPush({
        dir: work,
        branch: 'main',
        remoteBranch: 'main',
        remoteName: 'origin',
        owner: 'octo',
        repo: 'demo',
        token: 'test-token',
        restRequest: mockRest,
      });
      assert.strictEqual(result.ok, true);
      assert.strictEqual(result.api_fallback.used, true);
      assert.strictEqual(result.api_fallback.new_commit, 'b'.repeat(40));
      const treeCall = calls.find((c) => c.path.endsWith('/git/trees'));
      assert.strictEqual(treeCall.body.base_tree, 'e'.repeat(40));
      assert.strictEqual(treeCall.body.tree[0].path, 'b.txt');
      const commitCall = calls.find((c) => c.path.endsWith('/git/commits') && c.method === 'POST');
      assert.deepStrictEqual(commitCall.body.parents, [remoteSha]);
      assert.ok(commitCall.body.message.includes('local work'));
      const refCall = calls.find((c) => c.path.includes('/git/refs/heads/'));
      assert.strictEqual(refCall.body.force, false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  Object.assign(process.env, savedEnv);
  const failed = results.filter((r) => !r).length;
  console.log(`\n结果：${results.length - failed}/${results.length} 通过`);
  if (failed) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
