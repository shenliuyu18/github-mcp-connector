'use strict';

/**
 * 真实开发闭环模拟：把典型研发流程的每一步映射到 MCP 工具，检查是否具备。
 * 运行：node test/scenario-dev.js
 */

const path = require('node:path');
const { spawn } = require('node:child_process');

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

// 真实开发闭环：步骤 → 所需工具（任一存在即算通过）
const STEPS = [
  { phase: '准备', step: '读取仓库信息', tools: ['gh_repo_get'] },
  { phase: '开发', step: '创建特性分支', tools: ['gh_branch_create'] },
  { phase: '开发', step: '批量写入/提交代码', tools: ['gh_push_files'] },
  { phase: '开发', step: '从本地目录整库推送', tools: ['gh_push_dir'] },
  { phase: '开发', step: '本地 git push', tools: ['gh_git_push'] },
  { phase: '提交', step: '创建 Pull Request', tools: ['gh_pr_create'] },
  { phase: '提交', step: '查看 PR 详情与可合并状态', tools: ['gh_pr_get'] },
  { phase: '审查', step: '查看 PR 变更 diff/patch', tools: ['gh_pr_diff'] },
  { phase: '审查', step: '读取 PR 讨论与审查意见', tools: ['gh_pr_comments'] },
  { phase: '审查', step: '查看 PR 的 CI 检查状态', tools: ['gh_pr_checks'] },
  { phase: '审查', step: '请求/移除审查人', tools: ['gh_pr_request_reviewers'] },
  { phase: '审查', step: '提交审查结论', tools: ['gh_pr_review'] },
  { phase: '审查', step: '转草稿/标记可审查', tools: ['gh_pr_set_draft'] },
  { phase: '审查', step: '审查线程列表/解决/回复', tools: ['gh_pr_review_threads', 'gh_pr_resolve_thread', 'gh_pr_review_reply'] },
  { phase: '合并', step: '开启自动合并', tools: ['gh_pr_auto_merge'] },
  { phase: '合并', step: '更新分支（落后时）', tools: ['gh_pr_update_branch'] },
  { phase: '合并', step: '合并 PR', tools: ['gh_pr_merge'] },
  { phase: '清理', step: '删除已合并分支', tools: ['gh_branch_delete'] },
  { phase: '协作', step: '查看标签列表', tools: ['gh_label_list'] },
  { phase: '协作', step: '创建/更新/删除标签', tools: ['gh_label_write'] },
  { phase: '发布', step: '创建 Tag', tools: ['gh_tag_create'] },
  { phase: '发布', step: '列出 Tag', tools: ['gh_tag_list'] },
  { phase: '发布', step: '创建 Release', tools: ['gh_release_create'] },
  { phase: '发布', step: '修改/删除 Release', tools: ['gh_release_update', 'gh_release_delete'] },
  { phase: '发布', step: '上传 Release 资产', tools: ['gh_release_upload_asset'] },
  { phase: '发布', step: '下载 Release 资产', tools: ['gh_release_download_asset'] },
  { phase: '协作', step: '设置仓库 topics', tools: ['gh_repo_topics_set'] },
  { phase: '协作', step: '管理协作者', tools: ['gh_repo_collaborators'] },
  { phase: '协作', step: '查询分支保护', tools: ['gh_branch_protection'] },
  { phase: '协作', step: '锁定/转移 Issue', tools: ['gh_issue_lock', 'gh_issue_transfer'] },
  { phase: '协作', step: 'Discussion 标记答案', tools: ['gh_discussion_answer'] },
  { phase: 'CI', step: '查看运行中的作业明细', tools: ['gh_actions_jobs'] },
  { phase: 'CI', step: '查看/下载构建产物', tools: ['gh_actions_artifacts'] },
  { phase: 'CI', step: '下载制品到本地', tools: ['gh_actions_artifact_download'] },
  { phase: 'CI', step: '管理 Actions workflow', tools: ['gh_actions_workflows', 'gh_actions_workflow_toggle'] },
  { phase: 'CI', step: '上报外部 CI 提交状态', tools: ['gh_commit_status_create'] },
  { phase: '协作', step: '关闭/更新 Issue', tools: ['gh_issue_update'] },
  { phase: '发现', step: '全局搜索代码/Issue', tools: ['gh_search'] },
];

async function main() {
  const proc = spawn(process.execPath, [path.join(__dirname, '..', 'index.js')], {
    env: { ...process.env, GITHUB_READ_ONLY: '', GITHUB_TOOLSETS: '', GITHUB_EXCLUDE_TOOLS: '' },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const client = new Client(proc);
  await client.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'scenario', version: '1' } });
  const res = await client.request('tools/list', {});
  proc.stdin.end();
  const tools = new Set(res.result.tools.map((t) => t.name));

  let missing = 0;
  console.log('阶段      步骤                              结果');
  console.log('------------------------------------------------------------');
  for (const item of STEPS) {
    const ok = item.tools.some((t) => tools.has(t));
    if (!ok) missing += 1;
    const label = ok ? `OK (${item.tools.find((t) => tools.has(t))})` : `缺失 → ${item.tools.join(' / ')}`;
    console.log(`${item.phase.padEnd(8)}${item.step.padEnd(34)}${label}`);
  }
  console.log('------------------------------------------------------------');
  console.log(`共 ${STEPS.length} 步，缺失 ${missing} 步，工具总数 ${tools.size}`);
  if (missing) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});