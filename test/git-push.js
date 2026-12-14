'use strict';

/**
 * 本地 git push 工具测试：用临时 bare 仓库作为远端，验证真实 git push 与非交互行为。
 * 运行：node test/git-push.js
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const assert = require('node:assert');

const ROOT = path.resolve(__dirname, '..');

function git(args, cwd) {
  return new Promise((resolve) => {
    const child = spawn('git', args, { cwd, windowsHide: true, shell: false });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => {
      stdout += c.toString();
    });
    child.stderr.on('data', (c) => {
      stderr += c.toString();
    });
    child.on('error', () => resolve({ ok: false, stdout, stderr: 'git 不可用' }));
    child.on('close', (code) => resolve({ ok: code === 0, code, stdout: stdout.trim(), stderr: stderr.trim() }));
  });
}

class Client {
  constructor(proc) {
    this.proc = proc;
    this.nextId = 1;
    this.buf = '';
    this.pending = new Map();
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      this.buf += chunk;
      let idx;
      while ((idx = this.buf.indexOf('\n')) !== -1) {
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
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
    return new Promise((resolve) => {
      this.pending.set(id, { resolve });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  async callTool(name, args = {}) {
    const msg = await this.request('tools/call', { name, arguments: args });
    if (msg.error) throw new Error(msg.error.message);
    const text = msg.result.content && msg.result.content[0] && msg.result.content[0].text;
    let data = text;
    try {
      data = JSON.parse(text);
    } catch {
      /* keep text */
    }
    return { isError: Boolean(msg.result.isError), text, data };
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
  const version = await git(['--version']);
  if (!version.ok) {
    console.log('  跳过：本机未安装 git');
    return;
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-git-test-'));
  const remoteDir = path.join(tmp, 'remote.git');
  const workDir = path.join(tmp, 'work');
  const dataDir = path.join(tmp, 'data');

  assert.ok((await git(['init', '--bare', remoteDir])).ok, 'bare 仓库创建失败');
  assert.ok((await git(['init', '-b', 'main', workDir])).ok, 'work 仓库创建失败');
  await git(['config', 'user.name', 'Test'], workDir);
  await git(['config', 'user.email', 'test@example.com'], workDir);
  fs.writeFileSync(path.join(workDir, 'README.md'), 'hello\n');
  await git(['add', 'README.md'], workDir);
  assert.ok((await git(['commit', '-m', 'init'], workDir)).ok, '初始提交失败');
  await git(['remote', 'add', 'origin', remoteDir], workDir);

  const proc = spawn(process.execPath, [path.join(ROOT, 'index.js')], {
    env: {
      ...process.env,
      CODEARTS_GITHUB_CONNECTOR_DIR: dataDir,
      GITHUB_READ_ONLY: '',
      GITHUB_TOOLSETS: '',
      GITHUB_EXCLUDE_TOOLS: '',
    },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const client = new Client(proc);
  await client.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'git', version: '1' } });

  const before = await client.callTool('gh_git_status', { repo_dir: workDir });
  check('gh_git_status 读取本地仓库状态', () => {
    assert.strictEqual(before.isError, false);
    assert.strictEqual(before.data.branch, 'main');
    assert.strictEqual(before.data.dirty, false);
    assert.strictEqual(before.data.ahead, null);
    assert.ok(before.data.remote_url.includes('remote.git'));
  });

  const push = await client.callTool('gh_git_push', { repo_dir: workDir, remote: 'origin', branch: 'main', set_upstream: true });
  check('gh_git_push 真正执行 git push', () => {
    assert.strictEqual(push.isError, false, push.text);
    assert.strictEqual(push.data.ok, true, push.data.stderr);
    assert.strictEqual(push.data.branch, 'main');
    assert.strictEqual(push.data.auth_mode, 'none');
  });

  const localHead = (await git(['rev-parse', 'HEAD'], workDir)).stdout;
  const remoteHead = (await git(['--git-dir', remoteDir, 'rev-parse', 'refs/heads/main'])).stdout;
  check('远端分支已更新且与本地 HEAD 一致', () => {
    assert.ok(localHead);
    assert.strictEqual(remoteHead, localHead);
  });

  const after = await client.callTool('gh_git_status', { repo_dir: workDir });
  check('push 后状态为已同步', () => {
    assert.strictEqual(after.data.ahead, 0);
    assert.strictEqual(after.data.behind, 0);
  });

  // 非交互保证：不可达的 HTTPS 远端应快速失败，而不是等待输入
  const badDir = path.join(tmp, 'bad');
  await git(['init', '-b', 'main', badDir]);
  await git(['config', 'user.name', 'Test'], badDir);
  await git(['config', 'user.email', 'test@example.com'], badDir);
  fs.writeFileSync(path.join(badDir, 'a.txt'), 'x\n');
  await git(['add', 'a.txt'], badDir);
  await git(['commit', '-m', 'init'], badDir);
  await git(['remote', 'add', 'origin', 'https://127.0.0.1:1/repo.git'], badDir);

  const started = Date.now();
  const badPush = await client.callTool('gh_git_push', { repo_dir: badDir, timeout_seconds: 15 });
  const elapsed = Date.now() - started;
  check('凭据缺失时非交互失败（不弹框、不等待）', () => {
    assert.strictEqual(badPush.isError, false);
    assert.strictEqual(badPush.data.ok, false);
    assert.ok(elapsed < 15000, `耗时 ${elapsed}ms`);
    assert.ok(badPush.data.credential_source === null);
  });

  proc.stdin.end();
  await new Promise((resolve) => proc.on('exit', resolve));
  fs.rmSync(tmp, { recursive: true, force: true });

  const failed = results.filter((r) => !r.ok);
  console.log(`\n结果：${results.length - failed.length}/${results.length} 通过`);
  if (failed.length) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});