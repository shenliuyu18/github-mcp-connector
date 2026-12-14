'use strict';

const { str, num, arr, obj, pick, UserError } = require('../util');

function issueSummary(issue) {
  return {
    number: issue.number,
    title: issue.title,
    state: issue.state,
    state_reason: issue.state_reason,
    author: issue.user && issue.user.login,
    labels: (issue.labels || []).map((l) => (typeof l === 'string' ? l : l.name)),
    assignees: (issue.assignees || []).map((a) => a.login),
    comments: issue.comments,
    is_pull_request: Boolean(issue.pull_request),
    created_at: issue.created_at,
    updated_at: issue.updated_at,
    html_url: issue.html_url,
  };
}

function issueRef(args) {
  return {
    owner: str(args, 'owner', { required: true }),
    repo: str(args, 'repo', { required: true }),
    number: num(args, 'number', { required: true, min: 1 }),
  };
}

module.exports = [
  {
    name: 'gh_issue_list',
    description: '列出仓库 Issue（可过滤状态、标签、负责人、创建者、里程碑等）。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        state: { type: 'string', description: 'open/closed/all。' },
        labels: { type: 'array', items: { type: 'string' }, description: '标签名列表（同时满足）。' },
        assignee: { type: 'string', description: '负责人登录名，或 * 表示有负责人，none 表示无。' },
        creator: { type: 'string' },
        milestone: { type: 'string', description: '里程碑编号或 * / none。' },
        since: { type: 'string', description: 'ISO8601 时间，只返回该时间之后更新的。' },
        sort: { type: 'string', description: 'created/updated/comments。' },
        direction: { type: 'string', description: 'asc/desc。' },
        per_page: { type: 'number' },
        page: { type: 'number' },
      },
      required: ['owner', 'repo'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { data } = await ctx.api({
        path: `/repos/${str(args, 'owner', { required: true })}/${str(args, 'repo', { required: true })}/issues`,
        query: {
          state: str(args, 'state', { def: 'open' }),
          labels: arr(args, 'labels') && arr(args, 'labels').join(','),
          assignee: str(args, 'assignee'),
          creator: str(args, 'creator'),
          milestone: str(args, 'milestone'),
          since: str(args, 'since'),
          sort: str(args, 'sort'),
          direction: str(args, 'direction'),
          per_page: num(args, 'per_page', { def: 30, min: 1, max: 100 }),
          page: num(args, 'page', { def: 1, min: 1 }),
        },
      });
      return { items: data.map(issueSummary), count: data.length };
    },
  },
  {
    name: 'gh_issue_get',
    description: '获取单个 Issue 详情。',
    inputSchema: {
      type: 'object',
      properties: { owner: { type: 'string' }, repo: { type: 'string' }, number: { type: 'number' } },
      required: ['owner', 'repo', 'number'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { owner, repo, number } = issueRef(args);
      const { data } = await ctx.api({ path: `/repos/${owner}/${repo}/issues/${number}` });
      return data;
    },
  },
  {
    name: 'gh_issue_create',
    description: '创建 Issue。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        title: { type: 'string' },
        body: { type: 'string', description: 'Markdown 正文。' },
        labels: { type: 'array', items: { type: 'string' } },
        assignees: { type: 'array', items: { type: 'string' } },
        milestone: { type: 'number' },
      },
      required: ['owner', 'repo', 'title'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const body = {
        title: str(args, 'title', { required: true }),
        body: str(args, 'body'),
        labels: arr(args, 'labels'),
        assignees: arr(args, 'assignees'),
        milestone: num(args, 'milestone'),
      };
      const { data } = await ctx.api({
        method: 'POST',
        path: `/repos/${str(args, 'owner', { required: true })}/${str(args, 'repo', { required: true })}/issues`,
        body,
      });
      return issueSummary(data);
    },
  },
  {
    name: 'gh_issue_update',
    description: '更新 Issue（标题、正文、状态、标签、负责人、里程碑等）。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        number: { type: 'number' },
        title: { type: 'string' },
        body: { type: 'string' },
        state: { type: 'string', description: 'open/closed。' },
        state_reason: { type: 'string', description: 'completed/not_planned/reopened。' },
        labels: { type: 'array', items: { type: 'string' } },
        assignees: { type: 'array', items: { type: 'string' } },
        milestone: { type: 'number' },
      },
      required: ['owner', 'repo', 'number'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { owner, repo, number } = issueRef(args);
      const body = {};
      for (const key of ['title', 'body', 'state', 'state_reason']) {
        if (args[key] !== undefined) body[key] = args[key];
      }
      if (args.labels !== undefined) body.labels = arr(args, 'labels');
      if (args.assignees !== undefined) body.assignees = arr(args, 'assignees');
      if (args.milestone !== undefined) body.milestone = num(args, 'milestone');
      if (Object.keys(body).length === 0) throw new UserError('至少提供一个要修改的字段');
      const { data } = await ctx.api({ method: 'PATCH', path: `/repos/${owner}/${repo}/issues/${number}`, body });
      return issueSummary(data);
    },
  },
  {
    name: 'gh_issue_comment',
    description: '给 Issue 或 PR 添加评论（GitHub 上 PR 的普通评论也走此接口）。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        number: { type: 'number' },
        body: { type: 'string' },
      },
      required: ['owner', 'repo', 'number', 'body'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { owner, repo, number } = issueRef(args);
      const { data } = await ctx.api({
        method: 'POST',
        path: `/repos/${owner}/${repo}/issues/${number}/comments`,
        body: { body: str(args, 'body', { required: true }) },
      });
      return { id: data.id, html_url: data.html_url, created_at: data.created_at, author: data.user && data.user.login };
    },
  },
  {
    name: 'gh_issue_lock',
    description: '锁定 Issue 的讨论（可指定原因）。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        number: { type: 'number' },
        lock_reason: { type: 'string', description: 'off-topic/too heated/resolved/spam，可选。' },
      },
      required: ['owner', 'repo', 'number'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { owner, repo, number } = issueRef(args);
      const body = {};
      const reason = str(args, 'lock_reason');
      if (reason) body.lock_reason = reason;
      const res = await ctx.api({ method: 'PUT', path: `/repos/${owner}/${repo}/issues/${number}/lock`, body });
      return { ok: res.meta.status >= 200 && res.meta.status < 300, status: res.meta.status };
    },
  },
  {
    name: 'gh_issue_unlock',
    description: '解除 Issue 讨论锁定。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        number: { type: 'number' },
      },
      required: ['owner', 'repo', 'number'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { owner, repo, number } = issueRef(args);
      const res = await ctx.api({ method: 'DELETE', path: `/repos/${owner}/${repo}/issues/${number}/lock` });
      return { ok: res.meta.status >= 200 && res.meta.status < 300, status: res.meta.status };
    },
  },
  {
    name: 'gh_issue_transfer',
    description: '把 Issue 转移到另一个仓库（当前用户需对目标仓库有写权限）。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        number: { type: 'number' },
        new_owner: { type: 'string' },
        new_repo: { type: 'string' },
      },
      required: ['owner', 'repo', 'number', 'new_owner', 'new_repo'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { owner, repo, number } = issueRef(args);
      const { data } = await ctx.api({
        method: 'POST',
        path: `/repos/${owner}/${repo}/issues/${number}/transfer`,
        body: { new_owner: str(args, 'new_owner', { required: true }), new_repo: str(args, 'new_repo', { required: true }) },
      });
      return { number: data && data.number, html_url: data && data.html_url };
    },
  },
];
