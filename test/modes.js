'use strict';

/**
 * 配置模式测试：验证 GITHUB_READ_ONLY / GITHUB_TOOLSETS / GITHUB_EXCLUDE_TOOLS 对工具集的过滤。
 * 运行：node test/modes.js
 */

const path = require('node:path');
const { spawn } = require('node:child_process');
const assert = require('node:assert');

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
}

async function withServer(env, fn) {
  const fullEnv = { ...process.env, GITHUB_READ_ONLY: '', GITHUB_TOOLSETS: '', GITHUB_EXCLUDE_TOOLS: '', ...env };
  const proc = spawn(process.execPath, [path.join(__dirname, '..', 'index.js')], {
    env: fullEnv,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const client = new Client(proc);
  try {
    await client.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    return await fn(client);
  } finally {
    proc.stdin.end();
  }
}

async function names(env) {
  return withServer(env, async (client) => {
    const res = await client.request('tools/list', {});
    return res.result.tools.map((t) => t.name);
  });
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
  const all = await names({});
  check('默认暴露全部工具（含写工具）', () => {
    assert.ok(all.includes('gh_repo_delete'));
    assert.ok(all.includes('gh_issue_create'));
    assert.ok(all.length >= 50, `实际 ${all.length}`);
  });

  const readOnly = await names({ GITHUB_READ_ONLY: '1' });
  check('只读模式仅暴露只读工具', () => {
    assert.ok(readOnly.includes('gh_repo_get'));
    assert.ok(readOnly.includes('gh_issue_list'));
    assert.ok(!readOnly.includes('gh_repo_delete'));
    assert.ok(!readOnly.includes('gh_issue_create'));
    assert.ok(!readOnly.includes('gh_pr_merge'));
  });

  const readOnlyCall = await withServer({ GITHUB_READ_ONLY: '1' }, async (client) =>
    client.request('tools/call', { name: 'gh_repo_delete', arguments: { owner: 'a', repo: 'b' } })
  );
  check('只读模式下调用写工具被拒绝', () => {
    assert.ok(readOnlyCall.error, '应返回 RPC 错误');
    assert.ok(String(readOnlyCall.error.message).includes('禁用'));
  });

  const toolsets = await names({ GITHUB_TOOLSETS: 'repos,issues' });
  check('GITHUB_TOOLSETS 只保留指定工具集', () => {
    assert.ok(toolsets.includes('gh_repo_get'));
    assert.ok(toolsets.includes('gh_issue_list'));
    assert.ok(!toolsets.includes('gh_search'));
    assert.ok(!toolsets.includes('gh_actions_runs'));
    assert.ok(!toolsets.includes('gh_pr_list'));
  });

  const excluded = await names({ GITHUB_EXCLUDE_TOOLS: 'gh_repo_delete,gh_pr_merge' });
  check('GITHUB_EXCLUDE_TOOLS 排除指定工具', () => {
    assert.ok(!excluded.includes('gh_repo_delete'));
    assert.ok(!excluded.includes('gh_pr_merge'));
    assert.ok(excluded.includes('gh_repo_get'));
    assert.ok(excluded.includes('gh_pr_create'));
  });

  const failed = results.filter((r) => !r.ok);
  console.log(`\n结果：${results.length - failed.length}/${results.length} 通过`);
  if (failed.length) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
