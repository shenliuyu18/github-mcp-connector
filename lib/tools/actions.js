'use strict';

const { str, num, bool, obj, UserError } = require('../util');

function runSummary(run) {
  return {
    id: run.id,
    name: run.name,
    workflow_id: run.workflow_id,
    head_branch: run.head_branch,
    head_sha: run.head_sha,
    status: run.status,
    conclusion: run.conclusion,
    event: run.event,
    run_number: run.run_number,
    created_at: run.created_at,
    updated_at: run.updated_at,
    html_url: run.html_url,
  };
}

function repoArgs(args) {
  return {
    owner: str(args, 'owner', { required: true }),
    repo: str(args, 'repo', { required: true }),
  };
}

module.exports = [
  {
    name: 'gh_actions_runs',
    description: '列出仓库的 Actions 工作流运行记录（可按工作流、分支、状态、事件、触发者过滤）。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        workflow_id: { type: 'string', description: '工作流 ID 或文件名（如 ci.yml）。' },
        branch: { type: 'string' },
        status: { type: 'string', description: 'queued/in_progress/completed 及各种 conclusion。' },
        event: { type: 'string', description: 'push/pull_request/workflow_dispatch 等。' },
        actor: { type: 'string' },
        per_page: { type: 'number' },
        page: { type: 'number' },
      },
      required: ['owner', 'repo'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { owner, repo } = repoArgs(args);
      const workflowId = str(args, 'workflow_id');
      const path = workflowId
        ? `/repos/${owner}/${repo}/actions/workflows/${workflowId}/runs`
        : `/repos/${owner}/${repo}/actions/runs`;
      const { data } = await ctx.api({
        path,
        query: {
          branch: str(args, 'branch'),
          status: str(args, 'status'),
          event: str(args, 'event'),
          actor: str(args, 'actor'),
          per_page: num(args, 'per_page', { def: 20, min: 1, max: 100 }),
          page: num(args, 'page', { def: 1, min: 1 }),
        },
      });
      return { total_count: data.total_count, items: (data.workflow_runs || []).map(runSummary), count: (data.workflow_runs || []).length };
    },
  },
  {
    name: 'gh_actions_run',
    description: '获取单次 Actions 运行的详情，可选择附带各作业（job）的执行情况。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        run_id: { type: 'number' },
        include_jobs: { type: 'boolean', description: '是否附带作业列表（含每个 job 的 id，可用于取日志）。' },
      },
      required: ['owner', 'repo', 'run_id'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { owner, repo } = repoArgs(args);
      const runId = num(args, 'run_id', { required: true, min: 1 });
      const { data } = await ctx.api({ path: `/repos/${owner}/${repo}/actions/runs/${runId}` });
      const result = runSummary(data);
      if (bool(args, 'include_jobs', false)) {
        const { data: jobs } = await ctx.api({ path: `/repos/${owner}/${repo}/actions/runs/${runId}/jobs`, query: { per_page: 100 } });
        result.jobs = (jobs.jobs || []).map((j) => ({
          id: j.id,
          name: j.name,
          status: j.status,
          conclusion: j.conclusion,
          started_at: j.started_at,
          completed_at: j.completed_at,
          steps: (j.steps || []).map((s) => ({ name: s.name, status: s.status, conclusion: s.conclusion })),
        }));
      }
      return result;
    },
  },
  {
    name: 'gh_actions_logs',
    description: '获取 Actions 日志。传 job_id 返回该作业日志（默认只返回尾部 200 行，避免大日志撑爆上下文；tail_lines 调整行数，full:true 取全量，grep 只返回匹配行）。只传 run_id 时返回作业列表（失败 job 标 failed:true）供进一步获取。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        run_id: { type: 'number' },
        job_id: { type: 'number', description: '作业 ID，传了就返回该作业日志。' },
        tail_lines: { type: 'number', description: '只返回尾部行数，默认 200；0 表示不截断。' },
        full: { type: 'boolean', description: 'true 返回完整日志（慎用，大日志可达数 MB）。' },
        grep: { type: 'string', description: '只返回包含该关键词的行（大小写不敏感，带行号）。' },
        grep_context: { type: 'number', description: 'grep 命中行上下各带几行上下文，默认 2。' },
      },
      required: ['owner', 'repo'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { owner, repo } = repoArgs(args);
      const jobId = num(args, 'job_id');
      if (jobId) {
        const res = await ctx.api({ path: `/repos/${owner}/${repo}/actions/jobs/${jobId}/logs`, raw: true });
        const text = typeof res.data === 'string' ? res.data : String(res.data ?? '');
        const lines = text.split('\n');
        const meta = { job_id: jobId, total_lines: lines.length, total_bytes: Buffer.byteLength(text) };
        const grep = str(args, 'grep');
        if (grep) {
          const ctxN = Math.max(0, Math.min(20, num(args, 'grep_context', { def: 2 })));
          const needle = grep.toLowerCase();
          const keep = new Set();
          lines.forEach((line, i) => {
            if (line.toLowerCase().includes(needle)) {
              for (let k = Math.max(0, i - ctxN); k <= Math.min(lines.length - 1, i + ctxN); k++) keep.add(k);
            }
          });
          const idx = [...keep].sort((a, b) => a - b);
          const cap = 500;
          return {
            ...meta, grep, matched_lines: idx.length, truncated: idx.length > cap,
            log: idx.slice(0, cap).map((i) => `${i + 1}: ${lines[i]}`).join('\n'),
          };
        }
        const tail = bool(args, 'full', false) ? 0 : num(args, 'tail_lines', { def: 200, min: 0 });
        if (tail > 0 && lines.length > tail) {
          return { ...meta, returned_lines: tail, truncated: true, note: `仅返回尾部 ${tail} 行（共 ${lines.length} 行）；full:true 取全量，grep 过滤关键词。`, log: lines.slice(-tail).join('\n') };
        }
        return { ...meta, returned_lines: lines.length, truncated: false, log: text };
      }
      const runId = num(args, 'run_id', { required: true, min: 1 });
      const { data: jobs } = await ctx.api({ path: `/repos/${owner}/${repo}/actions/runs/${runId}/jobs`, query: { per_page: 100 } });
      const list = (jobs.jobs || []).map((j) => ({
        id: j.id, name: j.name, status: j.status, conclusion: j.conclusion,
        failed: j.conclusion === 'failure',
        failed_steps: (j.steps || []).filter((s) => s.conclusion === 'failure').map((s) => s.name),
      }));
      return {
        note: '选择一个 job_id 再次调用 gh_actions_logs 即可获取其日志（默认尾部 200 行）。',
        failed_jobs: list.filter((j) => j.failed).map((j) => j.id),
        jobs: list,
      };
    },
  },
  {
    name: 'gh_actions_dispatch',
    description: '手动触发 workflow_dispatch 类型的工作流。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        workflow_id: { type: 'string', description: '工作流 ID 或文件名（如 ci.yml）。' },
        ref: { type: 'string', description: '分支或标签名。' },
        inputs: { type: 'object', description: '工作流输入参数对象。' },
      },
      required: ['owner', 'repo', 'workflow_id', 'ref'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { owner, repo } = repoArgs(args);
      const res = await ctx.api({
        method: 'POST',
        path: `/repos/${owner}/${repo}/actions/workflows/${str(args, 'workflow_id', { required: true })}/dispatches`,
        body: { ref: str(args, 'ref', { required: true }), inputs: obj(args, 'inputs') },
      });
      return { ok: res.meta.status === 204, status: res.meta.status };
    },
  },
  {
    name: 'gh_actions_cancel',
    description: '取消一次正在进行的 Actions 运行。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        run_id: { type: 'number' },
      },
      required: ['owner', 'repo', 'run_id'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { owner, repo } = repoArgs(args);
      const res = await ctx.api({
        method: 'POST',
        path: `/repos/${owner}/${repo}/actions/runs/${num(args, 'run_id', { required: true, min: 1 })}/cancel`,
      });
      return { ok: res.meta.status === 202 || res.meta.status === 201 || res.meta.status === 204, status: res.meta.status };
    },
  },
  {
    name: 'gh_actions_rerun',
    description: '重新运行一次 Actions 工作流（可只重跑失败的作业）。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        run_id: { type: 'number' },
        failed_only: { type: 'boolean', description: '是否只重跑失败的作业。' },
      },
      required: ['owner', 'repo', 'run_id'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { owner, repo } = repoArgs(args);
      const runId = num(args, 'run_id', { required: true, min: 1 });
      const failedOnly = bool(args, 'failed_only', false);
      const path = failedOnly
        ? `/repos/${owner}/${repo}/actions/runs/${runId}/rerun-failed-jobs`
        : `/repos/${owner}/${repo}/actions/runs/${runId}/rerun`;
      const res = await ctx.api({ method: 'POST', path });
      return { ok: res.meta.status === 201 || res.meta.status === 204, status: res.meta.status };
    },
  },
  {
    name: 'gh_actions_jobs',
    description: '列出某次 Actions 运行的作业（job）明细，含步骤结果，便于定位失败原因。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        run_id: { type: 'number' },
        per_page: { type: 'number' },
        page: { type: 'number' },
      },
      required: ['owner', 'repo', 'run_id'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { owner, repo } = repoArgs(args);
      const runId = num(args, 'run_id', { required: true, min: 1 });
      const { data } = await ctx.api({
        path: `/repos/${owner}/${repo}/actions/runs/${runId}/jobs`,
        query: { per_page: num(args, 'per_page', { def: 30, min: 1, max: 100 }), page: num(args, 'page', { def: 1, min: 1 }) },
      });
      return {
        count: data.total_count,
        items: (data.jobs || []).map((j) => ({
          id: j.id,
          name: j.name,
          status: j.status,
          conclusion: j.conclusion,
          started_at: j.started_at,
          completed_at: j.completed_at,
          html_url: j.html_url,
          steps: (j.steps || []).map((s) => ({ name: s.name, status: s.status, conclusion: s.conclusion })),
        })),
      };
    },
  },
  {
    name: 'gh_actions_artifacts',
    description: '列出构建产物（artifact）：提供 run_id 时列出该次运行，否则列出仓库全部。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        run_id: { type: 'number', description: '可选：只看该次运行的产物。' },
        per_page: { type: 'number' },
        page: { type: 'number' },
      },
      required: ['owner', 'repo'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { owner, repo } = repoArgs(args);
      const runId = num(args, 'run_id');
      const path = runId
        ? `/repos/${owner}/${repo}/actions/runs/${runId}/artifacts`
        : `/repos/${owner}/${repo}/actions/artifacts`;
      const { data } = await ctx.api({
        path,
        query: { per_page: num(args, 'per_page', { def: 30, min: 1, max: 100 }), page: num(args, 'page', { def: 1, min: 1 }) },
      });
      return {
        count: data.total_count,
        items: (data.artifacts || []).map((a) => ({
          id: a.id,
          name: a.name,
          size_in_bytes: a.size_in_bytes,
          expired: a.expired,
          created_at: a.created_at,
          archive_download_url: a.archive_download_url,
        })),
      };
    },
  },
  {
    name: 'gh_commit_status_create',
    description: '为某个 commit 上报提交状态（外部 CI 常用）。state 为 error/failure/pending/success。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        sha: { type: 'string' },
        state: { type: 'string' },
        context: { type: 'string', description: '状态上下文，默认 default。' },
        description: { type: 'string' },
        target_url: { type: 'string' },
      },
      required: ['owner', 'repo', 'sha', 'state'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { owner, repo } = repoArgs(args);
      const sha = str(args, 'sha', { required: true });
      const state = String(str(args, 'state', { required: true })).toLowerCase();
      if (!['error', 'failure', 'pending', 'success'].includes(state)) {
        throw new UserError('state 必须是 error/failure/pending/success 之一');
      }
      const body = { state, context: str(args, 'context', { def: 'default' }) };
      const description = str(args, 'description');
      const targetUrl = str(args, 'target_url');
      if (description) body.description = description;
      if (targetUrl) body.target_url = targetUrl;
      const { data } = await ctx.api({ method: 'POST', path: `/repos/${owner}/${repo}/statuses/${sha}`, body });
      return { id: data.id, state: data.state, context: data.context, target_url: data.target_url, created_at: data.created_at };
    },
  },
];
