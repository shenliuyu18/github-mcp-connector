'use strict';

/**
 * 端到端测试：使用本地 mock GitHub，验证 MCP 握手、设备流登录、令牌持久化与工具调用。
 * 运行：node test/e2e.js
 */

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const assert = require('node:assert');

const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-connector-test-'));

let tokenPollCount = 0;
let lastTreeBody = null;
const DEVICE_CODE = 'device-abc-123';
const USER_CODE = 'ABCD-1234';
const ACCESS_TOKEN = 'gho_mocktoken_1234567890';
const PAT_TOKEN = 'ghp_mock_pat_0987654321';

const repo = {
  full_name: 'octocat/Hello-World',
  name: 'Hello-World',
  owner: { login: 'octocat' },
  private: false,
  description: 'mock repo',
  default_branch: 'main',
  stargazers_count: 42,
  forks_count: 7,
  open_issues_count: 3,
  language: 'JavaScript',
  archived: false,
  updated_at: '2026-01-01T00:00:00Z',
  html_url: 'https://github.com/octocat/Hello-World',
};

const issues = [
  {
    number: 1,
    title: 'First issue',
    state: 'open',
    user: { login: 'alice' },
    labels: [{ name: 'bug' }],
    assignees: [{ login: 'bob' }],
    comments: 2,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-02T00:00:00Z',
    html_url: 'https://github.com/octocat/Hello-World/issues/1',
  },
];

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(text);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  let raw = '';
  for await (const chunk of req) raw += chunk.toString();
  let body;
  try {
    body = raw ? JSON.parse(raw) : {};
  } catch {
    body = raw;
  }

  // ---- OAuth device flow ----
  if (url.pathname === '/login/device/code' && req.method === 'POST') {
    assert.strictEqual(body.client_id, 'mock-client-id', '应收到 client_id');
    return sendJson(res, 200, {
      device_code: DEVICE_CODE,
      user_code: USER_CODE,
      verification_uri: 'http://localhost/device',
      expires_in: 900,
      interval: 1,
    });
  }
  if (url.pathname === '/login/oauth/access_token' && req.method === 'POST') {
    assert.strictEqual(body.device_code, DEVICE_CODE);
    tokenPollCount += 1;
    if (tokenPollCount <= 1) return sendJson(res, 200, { error: 'authorization_pending' });
    return sendJson(res, 200, { access_token: ACCESS_TOKEN, token_type: 'bearer', scope: 'repo,workflow' });
  }

  // ---- REST ----
  if (url.pathname === '/user') {
    const authz = req.headers.authorization || '';
    assert.ok(authz.includes(ACCESS_TOKEN) || authz.includes(PAT_TOKEN), '请求应带令牌');
    const login = authz.includes(PAT_TOKEN) ? 'patuser' : 'mockuser';
    return sendJson(res, 200, { login, id: 1001, name: 'Mock User', html_url: `https://github.com/${login}`, avatar_url: 'x' });
  }
  if (url.pathname === '/repos/octocat/Hello-World' && req.method === 'GET') return sendJson(res, 200, repo);
  if (url.pathname === '/repos/octocat/Hello-World/issues' && req.method === 'GET') {
    assert.strictEqual(url.searchParams.get('state'), 'open');
    assert.strictEqual(url.searchParams.get('per_page'), '30');
    return sendJson(res, 200, issues);
  }
  if (url.pathname === '/repos/octocat/Hello-World/issues' && req.method === 'POST') {
    assert.strictEqual(body.title, 'New bug');
    return sendJson(res, 201, { ...issues[0], number: 99, title: body.title, html_url: 'https://github.com/x/issues/99', user: { login: 'mockuser' } });
  }
  if (url.pathname === '/repos/octocat/Hello-World/contents/README.md') {
    const accept = req.headers.accept || '';
    if (accept.includes('raw')) {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('hello world\n');
    }
    return sendJson(res, 200, {
      name: 'README.md',
      path: 'README.md',
      sha: 'abc123',
      size: 12,
      type: 'file',
      encoding: 'base64',
      content: Buffer.from('hello world\n').toString('base64'),
      html_url: 'https://github.com/octocat/Hello-World/blob/main/README.md',
    });
  }
  if (url.pathname === '/search/repositories') {
    assert.strictEqual(url.searchParams.get('q'), 'stars:>100');
    return sendJson(res, 200, { total_count: 1, incomplete_results: false, items: [repo] });
  }
  if (url.pathname === '/repos/octocat/Hello-World/actions/runs') {
    return sendJson(res, 200, {
      total_count: 1,
      workflow_runs: [
        { id: 555, name: 'CI', workflow_id: 1, head_branch: 'main', status: 'completed', conclusion: 'success', event: 'push', run_number: 3, created_at: '2026-01-01T00:00:00Z', html_url: 'https://github.com/x/runs/555' },
      ],
    });
  }
  if (url.pathname === '/graphql' && req.method === 'POST') {
    const q = body.query || '';
    if (q.includes('viewer')) return sendJson(res, 200, { data: { viewer: { login: 'mockuser' } } });
    if (q.includes('reviewThreads')) {
      return sendJson(res, 200, {
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                totalCount: 1,
                nodes: [{ id: 'PRT_1', isResolved: false, isOutdated: false, path: 'src/a.js', line: 1, comments: { nodes: [{ id: 'RC_1', body: 'nit', author: { login: 'bob' }, createdAt: 'x' }] } }],
              },
            },
          },
        },
      });
    }
    if (q.includes('markDiscussionCommentAsAnswer')) return sendJson(res, 200, { data: { markDiscussionCommentAsAnswer: { comment: { id: 'DC_1', isAnswer: true } } } });
    if (q.includes('unmarkDiscussionCommentAsAnswer')) return sendJson(res, 200, { data: { unmarkDiscussionCommentAsAnswer: { comment: { id: 'DC_1', isAnswer: false } } } });
    if (q.includes('convertPullRequestToDraft')) return sendJson(res, 200, { data: { convertPullRequestToDraft: { pullRequest: { id: 'PR_1', isDraft: true } } } });
    if (q.includes('markPullRequestReadyForReview')) return sendJson(res, 200, { data: { markPullRequestReadyForReview: { pullRequest: { id: 'PR_1', isDraft: false } } } });
    if (q.includes('enablePullRequestAutoMerge')) return sendJson(res, 200, { data: { enablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: { enabledAt: 'x', mergeMethod: 'SQUASH' } } } } });
    if (q.includes('disablePullRequestAutoMerge')) return sendJson(res, 200, { data: { disablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: null } } } });
    if (q.includes('resolveReviewThread')) return sendJson(res, 200, { data: { resolveReviewThread: { thread: { id: 'PRT_1', isResolved: true } } } });
    if (q.includes('unresolveReviewThread')) return sendJson(res, 200, { data: { unresolveReviewThread: { thread: { id: 'PRT_1', isResolved: false } } } });
    if (q.includes('pullRequest(number:$number){ id isDraft')) return sendJson(res, 200, { data: { repository: { pullRequest: { id: 'PR_1', isDraft: false } } } });
    return sendJson(res, 200, { data: {} });
  }
  if (url.pathname === '/repos/octocat/Hello-World/git/ref/heads/main' && req.method === 'GET') {
    return sendJson(res, 200, { ref: 'refs/heads/main', object: { sha: 'commit1', type: 'commit' } });
  }
  if (url.pathname === '/repos/octocat/Hello-World/git/commits/commit1' && req.method === 'GET') {
    return sendJson(res, 200, { sha: 'commit1', tree: { sha: 'tree1' } });
  }
  if (url.pathname === '/repos/octocat/Hello-World/git/trees' && req.method === 'POST') {
    assert.strictEqual(body.base_tree, 'tree1');
    lastTreeBody = body;
    return sendJson(res, 201, { sha: 'tree2' });
  }
  if (url.pathname === '/repos/octocat/Hello-World/git/commits' && req.method === 'POST') {
    assert.strictEqual(body.tree, 'tree2');
    assert.strictEqual(body.parents[0], 'commit1');
    return sendJson(res, 201, { sha: 'commit2', html_url: 'https://github.com/x/commit/2' });
  }
  if (url.pathname === '/repos/octocat/Hello-World/git/refs/heads/main' && req.method === 'PATCH') {
    assert.strictEqual(body.sha, 'commit2');
    return sendJson(res, 200, { ref: 'refs/heads/main', object: { sha: 'commit2' } });
  }
  if (url.pathname === '/repos/octocat/Hello-World/pulls/7' && req.method === 'GET') {
    if ((req.headers.accept || '').includes('diff')) {
      res.writeHead(200, { 'Content-Type': 'application/vnd.github.diff' });
      return res.end('diff --git a/src/a.js b/src/a.js\n');
    }
    return sendJson(res, 200, { number: 7, title: 'Feature', state: 'open', head: { ref: 'feature', sha: 'commit2' }, base: { ref: 'main' }, mergeable: true, merged: false });
  }
  if (url.pathname === '/repos/octocat/Hello-World/pulls/7/files') {
    return sendJson(res, 200, [{ filename: 'src/a.js', status: 'added', additions: 1, deletions: 0, changes: 1, patch: '@@ -0,0 +1 @@' }]);
  }
  if (url.pathname === '/repos/octocat/Hello-World/issues/7/comments') {
    return sendJson(res, 200, [{ id: 1, user: { login: 'alice' }, body: 'LGTM', created_at: 'x', html_url: 'u' }]);
  }
  if (url.pathname === '/repos/octocat/Hello-World/pulls/7/comments') {
    return sendJson(res, 200, [{ id: 2, user: { login: 'bob' }, body: 'nit', path: 'src/a.js', line: 3, created_at: 'x', html_url: 'u' }]);
  }
  if (url.pathname === '/repos/octocat/Hello-World/pulls/7/reviews') {
    return sendJson(res, 200, [{ id: 3, user: { login: 'carol' }, state: 'APPROVED', body: 'ok', submitted_at: 'x' }]);
  }
  if (url.pathname === '/repos/octocat/Hello-World/commits/commit2/check-runs') {
    return sendJson(res, 200, { total_count: 1, check_runs: [{ name: 'CI', status: 'completed', conclusion: 'success', html_url: 'u' }] });
  }
  if (url.pathname === '/repos/octocat/Hello-World/commits/commit2/status') {
    return sendJson(res, 200, { state: 'success', statuses: [{ context: 'ci', state: 'success', target_url: 'u' }] });
  }
  if (url.pathname === '/repos/octocat/Hello-World/pulls/7/requested_reviewers' && req.method === 'POST') {
    assert.deepStrictEqual(body.reviewers, ['dave']);
    return sendJson(res, 201, { requested_reviewers: [{ login: 'dave' }] });
  }
  if (url.pathname === '/repos/octocat/Hello-World/pulls/7/update-branch' && req.method === 'PUT') {
    return sendJson(res, 202, { message: 'Updating pull request branch.' });
  }
  if (url.pathname === '/repos/octocat/Hello-World/git/refs/heads/feature' && req.method === 'DELETE') {
    res.writeHead(204);
    return res.end();
  }
  if (url.pathname === '/repos/octocat/Hello-World/labels' && req.method === 'GET') {
    return sendJson(res, 200, [{ name: 'bug', color: 'f00', description: 'x', default: false }]);
  }
  if (url.pathname === '/repos/octocat/Hello-World/labels' && req.method === 'POST') {
    assert.strictEqual(body.name, 'feature');
    return sendJson(res, 201, { name: 'feature', color: '0f0' });
  }
  if (url.pathname === '/repos/octocat/Hello-World/git/tags' && req.method === 'POST') {
    assert.strictEqual(body.tag, 'v1.0.0');
    return sendJson(res, 201, { sha: 'tagobj1', tag: 'v1.0.0' });
  }
  if (url.pathname === '/repos/octocat/Hello-World/git/refs' && req.method === 'POST') {
    return sendJson(res, 201, { ref: body.ref, object: { sha: body.sha }, url: 'u' });
  }
  if (url.pathname === '/repos/octocat/Hello-World/tags') {
    return sendJson(res, 200, [{ name: 'v1.0.0', commit: { sha: 'commit2' }, zipball_url: 'z' }]);
  }
  if (url.pathname === '/repos/octocat/Hello-World/releases/9' && req.method === 'PATCH') {
    return sendJson(res, 200, { id: 9, tag_name: 'v1.0.0', name: 'v1.0', draft: false, prerelease: false, html_url: 'u' });
  }
  if (url.pathname === '/repos/octocat/Hello-World/releases/9' && req.method === 'DELETE') {
    res.writeHead(204);
    return res.end();
  }
  if (url.pathname === '/repos/octocat/Hello-World/actions/runs/555/jobs') {
    return sendJson(res, 200, { total_count: 1, jobs: [{ id: 1, name: 'build', status: 'completed', conclusion: 'success', steps: [{ name: 'test', status: 'completed', conclusion: 'success' }], html_url: 'u' }] });
  }
  if (url.pathname === '/repos/octocat/Hello-World/actions/runs/555/artifacts') {
    return sendJson(res, 200, { total_count: 1, artifacts: [{ id: 2, name: 'dist', size_in_bytes: 1024, expired: false, created_at: 'x', archive_download_url: 'a' }] });
  }
  if (url.pathname === '/repos/octocat/Hello-World/statuses/commit2' && req.method === 'POST') {
    assert.strictEqual(body.state, 'success');
    return sendJson(res, 201, { id: 11, state: 'success', context: 'default', target_url: 'u', created_at: 'x' });
  }
  if (url.pathname === '/repos/octocat/Hello-World/releases/9' && req.method === 'GET') {
    return sendJson(res, 200, { id: 9, upload_url: `http://${req.headers.host}/repos/octocat/Hello-World/releases/9/assets{?name,label}` });
  }
  if (url.pathname === '/repos/octocat/Hello-World/releases/9/assets' && req.method === 'POST') {
    assert.strictEqual(url.searchParams.get('name'), 'pkg.zip');
    assert.ok(Number(req.headers['content-length']) > 0, '应上传二进制内容');
    return sendJson(res, 201, { id: 6, name: 'pkg.zip', size: 3, browser_download_url: 'u' });
  }
  if (url.pathname === '/repos/octocat/Hello-World/releases/assets/5' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    return res.end(Buffer.from([1, 2, 3, 4]));
  }
  if (url.pathname === '/repos/octocat/Hello-World/actions/artifacts/2/zip' && req.method === 'GET') {
    // 模拟真实行为：GitHub 制品端点必须是 JSON Accept（octet-stream 会被 415），返回 302 指向 Azure 直链
    assert.ok(!/octet-stream/.test(req.headers.accept || ''), '制品端点不能使用 octet-stream Accept（GitHub 会 415）');
    res.writeHead(302, { Location: `http://${req.headers.host}/blob/artifact-2?sig=abc` });
    return res.end();
  }
  if (url.pathname === '/blob/artifact-2' && req.method === 'GET') {
    // 模拟 Azure Blob 预签名直链：只靠 URL 上的 SAS，不能再携带 Authorization（带了会 401）
    assert.ok(!req.headers.authorization, '拉取 Azure 直链时不得携带 Authorization');
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    return res.end(Buffer.from([5, 6, 7]));
  }
  if (url.pathname === '/repos/octocat/Hello-World/git/blobs' && req.method === 'POST') {
    assert.strictEqual(body.encoding, 'base64');
    return sendJson(res, 201, { sha: 'blob1' });
  }
  if (url.pathname === '/repos/octocat/Hello-World/topics' && req.method === 'GET') {
    return sendJson(res, 200, { names: ['old'] });
  }
  if (url.pathname === '/repos/octocat/Hello-World/topics' && req.method === 'PUT') {
    assert.deepStrictEqual(body.names, ['beta']);
    return sendJson(res, 200, { names: body.names });
  }
  if (url.pathname === '/repos/octocat/Hello-World/actions/workflows' && req.method === 'GET') {
    return sendJson(res, 200, { total_count: 1, workflows: [{ id: 1, name: 'CI', path: '.github/workflows/ci.yml', state: 'active' }] });
  }
  if (url.pathname === '/repos/octocat/Hello-World/actions/workflows/1/disable' && req.method === 'PUT') {
    res.writeHead(204);
    return res.end();
  }
  if (url.pathname === '/repos/octocat/Hello-World/issues/1/lock' && req.method === 'PUT') {
    res.writeHead(204);
    return res.end();
  }
  if (url.pathname === '/repos/octocat/Hello-World/issues/1/lock' && req.method === 'DELETE') {
    res.writeHead(204);
    return res.end();
  }
  if (url.pathname === '/repos/octocat/Hello-World/issues/1/transfer' && req.method === 'POST') {
    assert.strictEqual(body.new_repo, 'other');
    return sendJson(res, 202, { number: 8, html_url: 'u' });
  }
  if (url.pathname === '/repos/octocat/Hello-World/pulls/7/comments/2/replies' && req.method === 'POST') {
    assert.strictEqual(body.body, 'fixed');
    return sendJson(res, 201, { id: 9, user: { login: 'me' }, body: 'fixed', html_url: 'u' });
  }
  if (url.pathname === '/repos/octocat/Hello-World/issues/404') {
    return sendJson(res, 404, { message: 'Not Found', documentation_url: 'https://docs.github.com' });
  }

  sendJson(res, 404, { message: `unhandled ${req.method} ${url.pathname}` });
});

// ---------------- MCP 客户端 ----------------
class McpClient {
  constructor(proc) {
    this.proc = proc;
    this.nextId = 1;
    this.buffer = '';
    this.pending = new Map();
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      this.buffer += chunk;
      let idx;
      while ((idx = this.buffer.indexOf('\n')) !== -1) {
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const { resolve } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          resolve(msg);
        }
      }
    });
  }

  request(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`请求超时：${method}`));
      }, 20000);
      this.pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  async callTool(name, args = {}) {
    const msg = await this.request('tools/call', { name, arguments: args });
    if (msg.error) throw new Error(`工具 ${name} 返回 RPC 错误：${msg.error.message}`);
    const result = msg.result;
    const text = result.content && result.content[0] && result.content[0].text;
    let parsed = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      /* 文本原样保留 */
    }
    return { isError: Boolean(result.isError), text, data: parsed, structuredContent: result.structuredContent };
  }
}

const results = [];
function check(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
    console.log(`  ✓ ${name}`);
  } catch (error) {
    results.push({ name, ok: false, error });
    console.error(`  ✗ ${name}\n    ${error.message}`);
  }
}

async function main() {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  const child = spawn(process.execPath, [path.join(ROOT, 'index.js')], {
    env: {
      ...process.env,
      CODEARTS_GITHUB_CONNECTOR_DIR: DATA_DIR,
      GITHUB_API_BASE: base,
      GITHUB_OAUTH_BASE: base,
      GITHUB_GRAPHQL_URL: `${base}/graphql`,
      GITHUB_DOWNLOAD_ALLOW_PRIVATE: '1', // mock 直链在 127.0.0.1，生产默认拦截私网
    },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const client = new McpClient(child);

  const init = await client.request('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'e2e', version: '1.0.0' },
  });
  check('initialize 握手成功', () => {
    assert.strictEqual(init.result.serverInfo.name, 'codearts-github-connector');
    assert.ok(init.result.capabilities.tools);
  });

  const list = await client.request('tools/list', {});
  check('工具列表完整（>=40 个）', () => {
    assert.ok(list.result.tools.length >= 40, `实际 ${list.result.tools.length}`);
    const names = list.result.tools.map((t) => t.name);
    for (const required of ['gh_login', 'gh_login_pat', 'gh_status', 'gh_api', 'gh_graphql', 'gh_repo_get', 'gh_pr_merge', 'gh_actions_dispatch', 'gh_search']) {
      assert.ok(names.includes(required), `缺少 ${required}`);
    }
  });

  const toolDefs = list.result.tools;
  check('工具带有只读/破坏性注解', () => {
    const repoGet = toolDefs.find((t) => t.name === 'gh_repo_get');
    const repoDelete = toolDefs.find((t) => t.name === 'gh_repo_delete');
    assert.strictEqual(repoGet.annotations.readOnlyHint, true);
    assert.strictEqual(repoDelete.annotations.readOnlyHint, false);
    assert.strictEqual(repoDelete.annotations.destructiveHint, true);
    assert.strictEqual(repoDelete.annotations.openWorldHint, true);
    // 四个 hint 必须齐全且为布尔（OpenAI 目录等宿主的要求）
    for (const t of toolDefs) {
      for (const k of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']) {
        assert.strictEqual(typeof t.annotations[k], 'boolean', `${t.name} 缺 ${k}`);
      }
      if (t.annotations.readOnlyHint) assert.strictEqual(t.annotations.idempotentHint, true, `${t.name} 只读应幂等`);
    }
    assert.strictEqual(toolDefs.find((t) => t.name === 'gh_issue_create').annotations.idempotentHint, false);
    assert.strictEqual(toolDefs.find((t) => t.name === 'gh_issue_lock').annotations.idempotentHint, true);
  });

  const tpl = await client.request('resources/templates/list', {});
  const promptList = await client.request('prompts/list', {});
  check('提供 Resources 模板与 Prompts', () => {
    assert.ok(tpl.result.resourceTemplates.some((t) => t.uriTemplate.includes('github-file')));
    const names = promptList.result.prompts.map((p) => p.name);
    for (const n of ['summarize_pr', 'review_pr', 'triage_issue']) assert.ok(names.includes(n));
  });

  const status0 = await client.callTool('gh_status');
  check('未登录时 gh_status 返回 logged_in=false', () => {
    assert.strictEqual(status0.data.logged_in, false);
  });

  const repoBefore = await client.callTool('gh_repo_get', { owner: 'octocat', repo: 'Hello-World' });
  check('未登录调用业务工具返回可读错误', () => {
    assert.strictEqual(repoBefore.isError, true);
    assert.ok(repoBefore.text.includes('gh_login'));
  });

  const login = await client.callTool('gh_login', { client_id: 'mock-client-id', open_browser: false, wait_seconds: 10 });
  check('设备流登录成功并记住账号', () => {
    assert.strictEqual(login.data.status, 'success');
    assert.strictEqual(login.data.login, 'mockuser');
    assert.ok(fs.existsSync(path.join(DATA_DIR, 'auth.json')));
  });

  const authRaw = fs.readFileSync(path.join(DATA_DIR, 'auth.json'), 'utf8');
  check('凭证落盘为密文（不含明文 token）', () => {
    assert.ok(!authRaw.includes(ACCESS_TOKEN));
    assert.ok(authRaw.includes('aes-256-gcm'));
  });

  const status1 = await client.callTool('gh_status');
  check('登录后 gh_status 返回用户与 scope', () => {
    assert.strictEqual(status1.data.logged_in, true);
    assert.strictEqual(status1.data.login, 'mockuser');
    assert.strictEqual(status1.data.token_valid, true);
  });

  const repoGet = await client.callTool('gh_repo_get', { owner: 'octocat', repo: 'Hello-World' });
  check('gh_repo_get 正常返回', () => {
    assert.strictEqual(repoGet.isError, false);
    assert.strictEqual(repoGet.data.full_name, 'octocat/Hello-World');
  });
  check('gh_repo_get 返回 structuredContent', () => {
    assert.ok(repoGet.structuredContent, '应带 structuredContent');
    assert.strictEqual(repoGet.structuredContent.full_name, 'octocat/Hello-World');
  });

  const resRead = await client.request('resources/read', { uri: 'github-file://octocat/Hello-World/README.md' });
  check('resources/read 读取仓库文件为文本', () => {
    assert.strictEqual(resRead.result.contents[0].text, 'hello world\n');
  });

  const promptGet = await client.request('prompts/get', {
    name: 'summarize_pr',
    arguments: { owner: 'octocat', repo: 'Hello-World', number: '1' },
  });
  check('prompts/get 生成提示消息', () => {
    assert.ok(promptGet.result.messages[0].content.text.includes('octocat/Hello-World'));
  });

  const issueList = await client.callTool('gh_issue_list', { owner: 'octocat', repo: 'Hello-World' });
  check('gh_issue_list 精简字段正确', () => {
    assert.strictEqual(issueList.data.count, 1);
    assert.strictEqual(issueList.data.items[0].title, 'First issue');
    assert.deepStrictEqual(issueList.data.items[0].labels, ['bug']);
  });

  const issueCreate = await client.callTool('gh_issue_create', { owner: 'octocat', repo: 'Hello-World', title: 'New bug' });
  check('gh_issue_create 创建成功', () => {
    assert.strictEqual(issueCreate.data.number, 99);
    assert.strictEqual(issueCreate.data.title, 'New bug');
  });

  const pushed = await client.callTool('gh_push_files', {
    owner: 'octocat',
    repo: 'Hello-World',
    branch: 'main',
    message: '批量提交',
    files: [
      { path: 'src/a.js', content: 'console.log(1)' },
      { path: 'old.txt', delete: true },
    ],
  });
  check('gh_push_files 一次性批量提交多文件（等效 git push）', () => {
    assert.strictEqual(pushed.isError, false);
    assert.strictEqual(pushed.data.commit_sha, 'commit2');
    assert.strictEqual(pushed.data.files, 2);
    assert.strictEqual(pushed.data.ref_sha, 'commit2');
    assert.ok(pushed.structuredContent && pushed.structuredContent.commit_sha === 'commit2');
    assert.ok(lastTreeBody.tree.some((e) => e.path === 'src/a.js' && e.content === 'console.log(1)'));
    assert.ok(lastTreeBody.tree.some((e) => e.path === 'old.txt' && e.sha === null));
  });

  const pushDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-push-dir-'));
  fs.mkdirSync(path.join(pushDir, 'sub'), { recursive: true });
  fs.mkdirSync(path.join(pushDir, '.git'), { recursive: true });
  fs.writeFileSync(path.join(pushDir, 'a.txt'), 'hello\n');
  fs.writeFileSync(path.join(pushDir, 'b.js'), 'console.log(2)\n');
  fs.writeFileSync(path.join(pushDir, 'sub', 'c.txt'), 'deep\n');
  fs.writeFileSync(path.join(pushDir, '.git', 'config'), 'x');
  fs.writeFileSync(path.join(pushDir, 'img.bin'), Buffer.from([0, 1, 2, 3]));
  fs.writeFileSync(path.join(pushDir, 'skip.txt'), 'should be excluded\n');

  const dry = await client.callTool('gh_push_dir', { owner: 'octocat', repo: 'Hello-World', dir: pushDir, branch: 'main', message: 'dry', dry_run: true, exclude: 'skip.txt' });
  check('gh_push_dir dry_run 预览文件清单', () => {
    assert.strictEqual(dry.data.dry_run, true);
    assert.strictEqual(dry.data.files, 3);
    assert.ok(dry.data.paths.includes('a.txt'));
    assert.ok(dry.data.paths.includes('sub/c.txt'));
  });

  const dirPush = await client.callTool('gh_push_dir', { owner: 'octocat', repo: 'Hello-World', dir: pushDir, branch: 'main', message: '整库推送', exclude: 'skip.txt' });
  check('gh_push_dir 递归读取并整库推送（跳过 .git 与二进制）', () => {
    assert.strictEqual(dirPush.isError, false);
    assert.strictEqual(dirPush.data.files, 3);
    assert.ok(dirPush.data.skipped.some((s) => s.path.startsWith('.git')));
    assert.ok(dirPush.data.skipped.some((s) => s.path === 'img.bin'));
    assert.ok(dirPush.data.skipped.some((s) => s.path === 'skip.txt'), '排除文件应被跳过');
    const paths = lastTreeBody.tree.map((e) => e.path).sort();
    assert.deepStrictEqual(paths, ['a.txt', 'b.js', 'sub/c.txt']);
  });
  fs.rmSync(pushDir, { recursive: true, force: true });

  const prDiff = await client.callTool('gh_pr_diff', { owner: 'octocat', repo: 'Hello-World', number: 7 });
  const prFullDiff = await client.callTool('gh_pr_diff', { owner: 'octocat', repo: 'Hello-World', number: 7, format: 'diff' });
  const prComments = await client.callTool('gh_pr_comments', { owner: 'octocat', repo: 'Hello-World', number: 7 });
  const prChecks = await client.callTool('gh_pr_checks', { owner: 'octocat', repo: 'Hello-World', number: 7 });
  check('gh_pr_diff 返回文件 patch 与完整 diff', () => {
    assert.strictEqual(prDiff.data.files[0].patch, '@@ -0,0 +1 @@');
    assert.ok(prFullDiff.data.diff.includes('diff --git'));
  });
  check('gh_pr_comments 汇总讨论与审查结论', () => {
    assert.strictEqual(prComments.data.counts.issue_comments, 1);
    assert.strictEqual(prComments.data.review_comments[0].path, 'src/a.js');
    assert.strictEqual(prComments.data.reviews[0].state, 'APPROVED');
  });
  check('gh_pr_checks 返回 check runs 与 commit status', () => {
    assert.strictEqual(prChecks.data.check_runs[0].conclusion, 'success');
    assert.strictEqual(prChecks.data.state, 'success');
  });

  const reviewers = await client.callTool('gh_pr_request_reviewers', { owner: 'octocat', repo: 'Hello-World', number: 7, reviewers: ['dave'] });
  const updatedBranch = await client.callTool('gh_pr_update_branch', { owner: 'octocat', repo: 'Hello-World', number: 7 });
  check('gh_pr_request_reviewers / gh_pr_update_branch', () => {
    assert.strictEqual(reviewers.data.ok, true);
    assert.strictEqual(updatedBranch.data.ok, true);
  });

  const branchDel = await client.callTool('gh_branch_delete', { owner: 'octocat', repo: 'Hello-World', branch: 'feature' });
  check('gh_branch_delete 删除分支', () => {
    assert.strictEqual(branchDel.data.ok, true);
  });

  const labels = await client.callTool('gh_label_list', { owner: 'octocat', repo: 'Hello-World' });
  const labelCreate = await client.callTool('gh_label_write', { owner: 'octocat', repo: 'Hello-World', action: 'create', name: 'feature', color: '0f0' });
  check('gh_label_list / gh_label_write', () => {
    assert.strictEqual(labels.data.items[0].name, 'bug');
    assert.strictEqual(labelCreate.data.ok, true);
  });

  const tagCreate = await client.callTool('gh_tag_create', { owner: 'octocat', repo: 'Hello-World', tag: 'v1.0.0', message: 'release' });
  const tagList = await client.callTool('gh_tag_list', { owner: 'octocat', repo: 'Hello-World' });
  check('gh_tag_create（附注标签）/ gh_tag_list', () => {
    assert.strictEqual(tagCreate.data.annotated, true);
    assert.strictEqual(tagCreate.data.sha, 'tagobj1');
    assert.strictEqual(tagList.data.items[0].name, 'v1.0.0');
  });

  const relUpdate = await client.callTool('gh_release_update', { owner: 'octocat', repo: 'Hello-World', release_id: 9, name: 'v1.0' });
  const relDelete = await client.callTool('gh_release_delete', { owner: 'octocat', repo: 'Hello-World', release_id: 9 });
  check('gh_release_update / gh_release_delete', () => {
    assert.strictEqual(relUpdate.data.name, 'v1.0');
    assert.strictEqual(relDelete.data.ok, true);
  });

  const jobs = await client.callTool('gh_actions_jobs', { owner: 'octocat', repo: 'Hello-World', run_id: 555 });
  const artifacts = await client.callTool('gh_actions_artifacts', { owner: 'octocat', repo: 'Hello-World', run_id: 555 });
  const statusCreate = await client.callTool('gh_commit_status_create', { owner: 'octocat', repo: 'Hello-World', sha: 'commit2', state: 'success' });
  check('Actions 作业/产物与 commit status', () => {
    assert.strictEqual(jobs.data.items[0].steps[0].conclusion, 'success');
    assert.strictEqual(artifacts.data.items[0].name, 'dist');
    assert.strictEqual(statusCreate.data.state, 'success');
  });

  const uploadPath = path.join(os.tmpdir(), `gh-asset-${Date.now()}.zip`);
  fs.writeFileSync(uploadPath, Buffer.from([9, 8, 7]));
  const downloadPath = path.join(os.tmpdir(), `gh-dl-${Date.now()}.zip`);
  const artifactPath = path.join(os.tmpdir(), `gh-art-${Date.now()}.zip`);
  const upload = await client.callTool('gh_release_upload_asset', { owner: 'octocat', repo: 'Hello-World', release_id: 9, file_path: uploadPath, name: 'pkg.zip' });
  const download = await client.callTool('gh_release_download_asset', { owner: 'octocat', repo: 'Hello-World', asset_id: 5, out_path: downloadPath });
  const artifactDl = await client.callTool('gh_actions_artifact_download', { owner: 'octocat', repo: 'Hello-World', artifact_id: 2, out_path: artifactPath });
  check('Release 资产上传/下载与制品下载', () => {
    assert.strictEqual(upload.data.name, 'pkg.zip');
    assert.deepStrictEqual([...fs.readFileSync(downloadPath)], [1, 2, 3, 4]);
    assert.deepStrictEqual([...fs.readFileSync(artifactPath)], [5, 6, 7]);
    assert.ok(download.data.bytes === 4 && artifactDl.data.bytes === 3);
  });
  fs.rmSync(uploadPath, { force: true });
  fs.rmSync(downloadPath, { force: true });
  fs.rmSync(artifactPath, { force: true });

  const draft = await client.callTool('gh_pr_set_draft', { owner: 'octocat', repo: 'Hello-World', number: 7, draft: true });
  const auto = await client.callTool('gh_pr_auto_merge', { owner: 'octocat', repo: 'Hello-World', number: 7, enable: true, merge_method: 'SQUASH' });
  check('PR 草稿切换与自动合并', () => {
    assert.strictEqual(draft.data.is_draft, true);
    assert.strictEqual(auto.data.enabled, true);
  });

  const threads = await client.callTool('gh_pr_review_threads', { owner: 'octocat', repo: 'Hello-World', number: 7 });
  const resolved = await client.callTool('gh_pr_resolve_thread', { thread_id: 'PRT_1' });
  const reply = await client.callTool('gh_pr_review_reply', { owner: 'octocat', repo: 'Hello-World', number: 7, comment_id: 2, body: 'fixed' });
  check('审查线程列表/解决/回复', () => {
    assert.strictEqual(threads.data.threads[0].id, 'PRT_1');
    assert.strictEqual(resolved.data.is_resolved, true);
    assert.strictEqual(reply.data.id, 9);
  });

  const topics = await client.callTool('gh_repo_topics_set', { owner: 'octocat', repo: 'Hello-World', names: ['beta'] });
  const workflows = await client.callTool('gh_actions_workflows', { owner: 'octocat', repo: 'Hello-World' });
  const toggle = await client.callTool('gh_actions_workflow_toggle', { owner: 'octocat', repo: 'Hello-World', workflow_id: 1, enable: false });
  check('topics 设置与 workflow 管理', () => {
    assert.deepStrictEqual(topics.data.names, ['beta']);
    assert.strictEqual(workflows.data.items[0].name, 'CI');
    assert.strictEqual(toggle.data.ok, true);
  });

  const lock = await client.callTool('gh_issue_lock', { owner: 'octocat', repo: 'Hello-World', number: 1, lock_reason: 'resolved' });
  const unlock = await client.callTool('gh_issue_unlock', { owner: 'octocat', repo: 'Hello-World', number: 1 });
  const transfer = await client.callTool('gh_issue_transfer', { owner: 'octocat', repo: 'Hello-World', number: 1, new_owner: 'acme', new_repo: 'other' });
  check('Issue 锁定/解锁/转移', () => {
    assert.strictEqual(lock.data.ok, true);
    assert.strictEqual(unlock.data.ok, true);
    assert.strictEqual(transfer.data.number, 8);
  });

  const answer = await client.callTool('gh_discussion_answer', { comment_id: 'DC_1' });
  check('Discussion 标记答案', () => {
    assert.strictEqual(answer.data.is_answer, true);
  });

  const binPush = await client.callTool('gh_push_files', {
    owner: 'octocat',
    repo: 'Hello-World',
    message: 'binary',
    files: [{ path: 'img.png', content_base64: Buffer.from([0, 1, 2]).toString('base64') }],
  });
  check('gh_push_files 支持 base64 二进制（blob）', () => {
    assert.strictEqual(binPush.data.files, 1);
    assert.ok(lastTreeBody.tree.some((e) => e.path === 'img.png' && e.sha === 'blob1'));
  });

  const content = await client.callTool('gh_repo_contents', { owner: 'octocat', repo: 'Hello-World', path: 'README.md' });
  check('gh_repo_contents 解码文件内容', () => {
    assert.strictEqual(content.data.content, 'hello world\n');
  });

  const search = await client.callTool('gh_search', { q: 'stars:>100', type: 'repositories' });
  check('gh_search 返回精简结果', () => {
    assert.strictEqual(search.data.total_count, 1);
    assert.strictEqual(search.data.items[0].full_name, 'octocat/Hello-World');
  });

  const runs = await client.callTool('gh_actions_runs', { owner: 'octocat', repo: 'Hello-World' });
  check('gh_actions_runs 返回运行记录', () => {
    assert.strictEqual(runs.data.items[0].id, 555);
    assert.strictEqual(runs.data.items[0].conclusion, 'success');
  });

  const gql = await client.callTool('gh_graphql', { query: 'query { viewer { login } }' });
  check('gh_graphql 正常返回', () => {
    assert.strictEqual(gql.data.viewer.login, 'mockuser');
  });

  const api404 = await client.callTool('gh_api', { path: '/repos/octocat/Hello-World/issues/404' });
  check('gh_api 错误透出 HTTP 状态与 message', () => {
    assert.strictEqual(api404.isError, true);
    assert.ok(api404.text.includes('404'));
    assert.ok(api404.text.includes('Not Found'));
  });

  const logout = await client.callTool('gh_logout');
  const status2 = await client.callTool('gh_status');
  check('gh_logout 清除凭证', () => {
    assert.strictEqual(logout.data.ok, true);
    assert.strictEqual(status2.data.logged_in, false);
    assert.ok(!fs.existsSync(path.join(DATA_DIR, 'auth.json')));
  });

  const patLogin = await client.callTool('gh_login_pat', { token: PAT_TOKEN });
  const statusPat = await client.callTool('gh_status');
  const repoWithPat = await client.callTool('gh_repo_get', { owner: 'octocat', repo: 'Hello-World' });
  check('gh_login_pat 使用 PAT 登录并可正常调用', () => {
    assert.strictEqual(patLogin.data.ok, true);
    assert.strictEqual(patLogin.data.auth_method, 'pat');
    assert.strictEqual(patLogin.data.login, 'patuser');
    assert.strictEqual(statusPat.data.logged_in, true);
    assert.strictEqual(statusPat.data.auth_method, 'pat');
    assert.strictEqual(statusPat.data.token_valid, true);
    assert.strictEqual(repoWithPat.isError, false);
  });

  child.stdin.end();
  await new Promise((resolve) => child.on('exit', resolve));
  server.close();

  const failed = results.filter((r) => !r.ok);
  console.log(`\n结果：${results.length - failed.length}/${results.length} 通过`);
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  if (failed.length) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  server.close();
  process.exit(1);
});
