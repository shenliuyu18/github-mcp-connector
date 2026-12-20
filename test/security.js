'use strict';

/**
 * 安全修复回归测试（审计 H1-H4 / A1-A14 / M1-M9 / L1-L6）。
 * 运行：node test/security.js
 */

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-security-test-'));
process.env.CODEARTS_GITHUB_CONNECTOR_DIR = DATA_DIR;
for (const k of ['GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_PERSONAL_ACCESS_TOKEN', 'GITHUB_CLIENT_ID',
  'GITHUB_CLIENT_SECRET', 'GITHUB_OAUTH_PROXY_URL', 'GITHUB_HOST', 'GITHUB_DOWNLOAD_ALLOW_PRIVATE',
  'GITHUB_LOCKDOWN']) delete process.env[k];

let passed = 0;
function ok(name) {
  passed += 1;
  console.log(`ok - ${name}`);
}

async function main() {
  const security = require('../lib/security');
  const { restRequest, graphqlRequest } = require('../lib/api');
  const config = require('../lib/config');

  // ---- M4 路径编码 ----
  assert.strictEqual(security.encodeApiPath('/repos/a/b/../../user'), '/repos/a/b/%2E%2E/%2E%2E/user');
  assert.strictEqual(security.encodeApiPath('/repos/a/b/contents/dir/file name.md'), '/repos/a/b/contents/dir/file%20name.md');
  assert.strictEqual(security.encodeApiPath('/repos/a/b/labels/bug%20fix'), '/repos/a/b/labels/bug%20fix');
  ok('M4 API 路径逐段编码防穿越');

  // ---- H2 完整 URL / host 出境 ----
  await assert.rejects(
    () => restRequest({ token: 't', path: 'https://attacker.example/collect' }),
    /拒绝向非 GitHub 地址/
  );
  await assert.rejects(
    () => restRequest({ token: 't', path: '/user', host: 'attacker.example' }),
    /与配置主机.*不一致/
  );
  await assert.rejects(
    () => graphqlRequest({ token: 't', query: '{viewer{login}}', host: 'attacker.example' }),
    /与配置主机.*不一致/
  );
  ok('H2 完整 URL 白名单 + 工具 host 不得偏离配置');

  // ---- A7 代理 https 强制 ----
  process.env.GITHUB_OAUTH_PROXY_URL = 'http://proxy.example.dev/callback';
  assert.throws(() => config.oauthProxyCallbackUrl({}), /必须使用 https/);
  process.env.GITHUB_OAUTH_PROXY_URL = 'http://127.0.0.1:8787/callback';
  assert.strictEqual(config.oauthProxyCallbackUrl({}), 'http://127.0.0.1:8787/callback');
  delete process.env.GITHUB_OAUTH_PROXY_URL;
  ok('A7 oauth_proxy_url 强制 https（localhost 例外）');

  // ---- H3/H4 文件安全 ----
  assert.strictEqual(security.isSecretFilename('.env'), true);
  assert.strictEqual(security.isSecretFilename('.env.local'), true);
  assert.strictEqual(security.isSecretFilename('.env.example'), false);
  assert.strictEqual(security.isSecretFilename('cert.pem'), true);
  assert.strictEqual(security.isSecretFilename('id_rsa'), true);
  assert.strictEqual(security.isSecretFilename('id_rsa.pub'), false);
  assert.strictEqual(security.isSecretPath('a/.ssh/config'), true);
  assert.throws(() => security.assertSafeOutPath(path.join(os.homedir(), '.ssh', 'authorized_keys')), /敏感/);
  assert.throws(() => security.assertSafeOutPath(path.join(os.homedir(), '.bashrc')), /敏感/);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-sec-files-'));
  const target = path.join(tmp, 'out.bin');
  security.safeWriteFileSync(target, Buffer.from('one'));
  assert.throws(() => security.safeWriteFileSync(target, Buffer.from('two')), /overwrite/);
  security.safeWriteFileSync(target, Buffer.from('two'), { overwrite: true });
  assert.strictEqual(fs.readFileSync(target, 'utf8'), 'two');
  const link = path.join(tmp, 'link.bin');
  fs.symlinkSync(path.join(tmp, 'victim.bin'), link);
  assert.throws(() => security.safeWriteFileSync(link, Buffer.from('x'), { overwrite: true }), /符号链接/);
  assert.throws(() => security.assertPushDirAllowed(os.homedir()), /home 根/);
  ok('H3/H4 密钥识别、敏感路径、overwrite 与符号链接拦截');

  // ---- M6 下载校验 ----
  const { assertDownloadUrl, readAll } = require('../lib/download');
  await assert.rejects(() => assertDownloadUrl(new URL('http://example.com/a.zip')), /非 https/);
  await assert.rejects(() => assertDownloadUrl(new URL('https://127.0.0.1/a.zip')), /私网/);
  await assert.rejects(() => assertDownloadUrl(new URL('https://192.168.1.1/a.zip')), /私网/);
  await assertDownloadUrl(new URL('https://release-assets.githubusercontent.com/a.zip'), { viaProxy: true });
  const { Readable } = require('node:stream');
  await assert.rejects(() => readAll(Readable.from([Buffer.alloc(10), Buffer.alloc(10)]), 15), /超过上限/);
  ok('M6 下载 https/私网拦截 + 分块限长');

  // ---- H4/L5 工具层 ----
  const repos = require('../lib/tools/repos');
  const pushDirTool = repos.find((t) => t.name === 'gh_push_dir');
  const pushFilesTool = repos.find((t) => t.name === 'gh_push_files');
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-sec-proj-'));
  fs.writeFileSync(path.join(proj, 'a.txt'), 'hello');
  fs.writeFileSync(path.join(proj, '.env'), 'SECRET=1');
  fs.writeFileSync(path.join(proj, '.env.example'), 'SECRET=');
  fs.writeFileSync(path.join(proj, 'key.pem'), 'pem');
  const dry = await pushDirTool.handler(
    { owner: 'o', repo: 'r', dir: proj, message: 'm', dry_run: true },
    { api: async () => { throw new Error('dry_run 不应调用 API'); } }
  );
  assert.ok(dry.paths.includes('a.txt') && dry.paths.includes('.env.example'));
  assert.ok(!dry.paths.includes('.env') && !dry.paths.includes('key.pem'));
  await assert.rejects(
    () => pushFilesTool.handler(
      { owner: 'o', repo: 'r', message: 'm', files: [{ path: 'x', content: 'y', mode: '120000' }] },
      { api: async () => ({}) }
    ),
    /mode 不允许/
  );
  const assets = require('../lib/tools/assets');
  const uploadTool = assets.find((t) => t.name === 'gh_release_upload_asset');
  await assert.rejects(
    () => uploadTool.handler(
      { owner: 'o', repo: 'r', release_id: 1, file_path: path.join(proj, '.env') },
      { api: async () => ({}) }
    ),
    /密钥类文件/
  );
  const tools = require('../lib/tools');
  assert.strictEqual(tools.getMeta('gh_release_download_asset').readOnly, false);
  assert.strictEqual(tools.getMeta('gh_actions_artifact_download').readOnly, false);
  ok('H4 整库推送排除密钥 + L5 mode 白名单 + 下载非只读');

  // ---- M1 git refspec ----
  const gitTools = require('../lib/tools/git');
  const pushTool = gitTools.find((t) => t.name === 'gh_git_push');
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-sec-repo-'));
  const { execFileSync } = require('node:child_process');
  execFileSync('git', ['init', '-q', '-b', 'main', repoDir]);
  execFileSync('git', ['-C', repoDir, 'remote', 'add', 'origin', 'https://github.com/o/r.git']);
  await assert.rejects(
    () => pushTool.handler({ repo_dir: repoDir, branch: '+HEAD', remote_branch: 'main' }),
    /branch 名称非法/
  );
  await assert.rejects(
    () => pushTool.handler({ repo_dir: repoDir, branch: 'main', remote_branch: 'refs/heads/other:evil' }),
    /remote_branch 名称非法/
  );
  await assert.rejects(
    () => pushTool.handler({ repo_dir: repoDir, remote: 'nope', branch: 'main' }),
    /不在 git remote 列表/
  );
  assert.strictEqual(security.redactRemoteUrl('https://user:tok@github.com/o/r.git'), 'https://***@github.com/o/r.git');
  ok('M1 git refspec/remote 校验 + L3 remote_url 脱敏');

  // ---- M5 Lockdown 递归 + 搜索 ----
  process.env.GITHUB_LOCKDOWN = '1';
  const lockdown = require('../lib/lockdown');
  const realFetch = global.fetch;
  // 本节 mock global.fetch；清掉环境代理，避免 proxiedFetch 走真实代理绕过 mock
  const savedProxyEnv = {};
  for (const k of ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy', 'GITHUB_DOWNLOAD_PROXY', 'GITHUB_RELAY_URL']) {
    savedProxyEnv[k] = process.env[k];
    delete process.env[k];
  }
  global.fetch = async (url) => {
    const u = String(url);
    const json = u.includes('/collaborators/')
      ? { permission: u.includes('/alice/') ? 'push' : 'read' }
      : { private: false };
    return new Response(JSON.stringify(json), { headers: { 'Content-Type': 'application/json' } });
  };
  try {
    const filtered = await lockdown.filterRestResponse({
      path: '/repos/acme/public/issues/1',
      token: 't',
      host: 'github.com',
      data: {
        title: 'outer',
        user: { login: 'alice' },
        comments: [{ body: 'nested evil', user: { login: 'mallory' } }],
      },
    });
    assert.strictEqual(filtered.title, 'outer');
    assert.ok(filtered.comments[0].body.includes('lockdown'));
    const search = await lockdown.filterRestResponse({
      path: '/search/issues',
      token: 't',
      host: 'github.com',
      data: { items: [{ title: 'evil', user: { login: 'mallory' }, repository: { full_name: 'acme/public' } }] },
    });
    assert.ok(search.items[0].title.includes('lockdown'));
  } finally {
    global.fetch = realFetch;
    for (const [k, v] of Object.entries(savedProxyEnv)) {
      if (v !== undefined) process.env[k] = v;
    }
    delete process.env.GITHUB_LOCKDOWN;
    lockdown.clearCache();
  }
  ok('M5 Lockdown 递归过滤 + 搜索结果过滤');

  // ---- Worker A1/A5/A12 ----
  const worker = (await import(pathToFileURL(path.join(ROOT, 'worker', 'src', 'index.js')).href)).default;
  const env = { GITHUB_CLIENT_ID: 'cid', GITHUB_CLIENT_SECRET: 'mock-secret' };
  const badState = await worker.fetch(new Request('https://proxy.example.dev/callback?code=x&state=abc.8787'), env);
  assert.strictEqual(badState.status, 400);
  global.fetch = async () => ({ json: async () => ({ access_token: 'tok', token_type: 'bearer', scope: 'repo' }) });
  const store = new Map();
  global.caches = {
    default: {
      match: async (req) => {
        const v = store.get(req.url);
        return v === undefined ? undefined : new Response(v);
      },
      put: async (req, res) => { store.set(req.url, await res.text()); },
    },
  };
  try {
    let last;
    for (let i = 0; i < 11; i += 1) {
      last = await worker.fetch(new Request('https://proxy.example.dev/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '203.0.113.9' },
        body: JSON.stringify({ refresh_token: 'r' }),
      }), env);
    }
    assert.strictEqual(last.status, 429);
    assert.strictEqual(last.headers.get('x-content-type-options'), 'nosniff');
  } finally {
    global.fetch = realFetch;
    delete global.caches;
  }
  ok('A1 Worker 限流 + A5 state 格式 + A12 nosniff');

  // ---- auth 回调 A4/A6/M3/M8（直连流程 + mock GitHub）----
  const mock = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      if (url.pathname === '/login/oauth/access_token') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ access_token: 'direct-token', token_type: 'bearer', scope: 'repo' }));
      } else if (url.pathname === '/user') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ login: 'directuser', id: 1, name: 'D', avatar_url: 'x' }));
      } else {
        res.writeHead(404);
        res.end('{}');
      }
    });
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  const mockBase = `http://127.0.0.1:${mock.address().port}`;
  process.env.GITHUB_API_BASE = mockBase;
  process.env.GITHUB_OAUTH_BASE = mockBase;
  process.env.GITHUB_CLIENT_ID = 'direct-client-id';
  process.env.GITHUB_CLIENT_SECRET = 'direct-secret-value';
  const auth = require('../lib/auth');
  const PORT = 18788;
  const started = await auth.startOAuthFlow({ port: PORT, open: false, proxy: false });
  const state = new URL(started.auth_url).searchParams.get('state');
  // A6 Host 校验
  const badHost = await new Promise((resolve) => {
    const req = http.request(
      { host: '127.0.0.1', port: PORT, path: '/callback?error=x&state=bad', headers: { Host: 'evil.example' } },
      (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); }
    );
    req.end();
  });
  assert.strictEqual(badHost, 400);
  // A4 error + 错误 state 不终止
  const badError = await fetch(`http://127.0.0.1:${PORT}/callback?error=access_denied&state=wrong`);
  assert.strictEqual(badError.status, 400);
  assert.strictEqual(auth.oauthSnapshot().status, 'pending');
  assert.ok(auth.oauthSnapshot().auth_url.includes('state=***'));
  // 正确回调完成登录，secret 加密落盘
  const good = await fetch(`http://127.0.0.1:${PORT}/callback?code=abc&state=${state}`);
  assert.strictEqual(good.status, 200);
  assert.strictEqual(auth.loadAuth().login, 'directuser');
  const configText = fs.readFileSync(path.join(DATA_DIR, 'config.json'), 'utf8');
  assert.ok(!configText.includes('direct-secret-value'), 'config.json 不应含明文 client_secret');
  delete process.env.GITHUB_CLIENT_SECRET;
  assert.strictEqual(auth.getClientSecret(), 'direct-secret-value');
  mock.close();
  ok('A4/A6 回调校验 + M3 secret 加密存储 + M8 state 脱敏');

  // ---- H1 HTTP 强制 token / Origin / Host ----
  const httpData = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-sec-http-'));
  const proc = spawn(process.execPath, [path.join(ROOT, 'index.js')], {
    env: {
      ...process.env,
      CODEARTS_GITHUB_CONNECTOR_DIR: httpData,
      GITHUB_MCP_TRANSPORT: 'http',
      GITHUB_MCP_HTTP_PORT: '0',
      GITHUB_MCP_HTTP_TOKEN: '',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  try {
    const { port, generatedToken } = await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error(`等待 HTTP 启动超时：${buf}`)), 15000);
      proc.stderr.setEncoding('utf8');
      proc.stderr.on('data', (chunk) => {
        buf += chunk;
        const pm = /HTTP 传输已启动：http:\/\/[^:]+:(\d+)\//.exec(buf);
        const tm = /自动生成本次 HTTP 访问令牌：(\S+)/.exec(buf);
        if (pm && tm) {
          clearTimeout(timer);
          resolve({ port: Number(pm[1]), generatedToken: tm[1] });
        }
      });
      proc.on('exit', (code) => { clearTimeout(timer); reject(new Error(`服务退出 ${code}：${buf}`)); });
    });
    const base = `http://127.0.0.1:${port}`;
    assert.strictEqual((await fetch(`${base}/health`)).status, 401);
    assert.strictEqual(
      (await fetch(`${base}/health`, { headers: { Authorization: `Bearer ${generatedToken}`, Origin: 'https://evil.example' } })).status,
      403
    );
    const okRes = await fetch(`${base}/health`, {
      headers: { Authorization: `Bearer ${generatedToken}`, Origin: 'http://localhost:3000' },
    });
    assert.strictEqual(okRes.status, 200);
    assert.strictEqual(okRes.headers.get('access-control-allow-origin'), 'http://localhost:3000');
    const badHostStatus = await new Promise((resolve) => {
      const req = http.request(
        { host: '127.0.0.1', port, path: '/health', headers: { Host: 'evil.example', Authorization: `Bearer ${generatedToken}` } },
        (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); }
      );
      req.end();
    });
    assert.strictEqual(badHostStatus, 403);
  } finally {
    proc.kill();
    fs.rmSync(httpData, { recursive: true, force: true });
  }
  ok('H1 HTTP 自动生成 token + Origin/Host 白名单 + CORS 收紧');

  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.rmSync(proj, { recursive: true, force: true });
  fs.rmSync(repoDir, { recursive: true, force: true });
  console.log(`security: all passed (${passed} groups)`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
