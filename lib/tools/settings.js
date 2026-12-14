'use strict';

const { str, num, arr, UserError } = require('../util');

module.exports = [
  {
    name: 'gh_repo_topics',
    description: '获取仓库的 topics 列表。',
    inputSchema: {
      type: 'object',
      properties: { owner: { type: 'string' }, repo: { type: 'string' } },
      required: ['owner', 'repo'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { data } = await ctx.api({
        path: `/repos/${str(args, 'owner', { required: true })}/${str(args, 'repo', { required: true })}/topics`,
      });
      return { names: (data && data.names) || [] };
    },
  },
  {
    name: 'gh_repo_topics_set',
    description: '设置仓库的 topics（全量替换）。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        names: { type: 'array', items: { type: 'string' }, description: 'topic 名称列表。' },
      },
      required: ['owner', 'repo', 'names'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { data } = await ctx.api({
        method: 'PUT',
        path: `/repos/${str(args, 'owner', { required: true })}/${str(args, 'repo', { required: true })}/topics`,
        body: { names: arr(args, 'names') || [] },
      });
      return { names: (data && data.names) || [] };
    },
  },
  {
    name: 'gh_repo_collaborators',
    description: '列出仓库协作者及其权限。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        affiliation: { type: 'string', description: 'outside/direct/all。' },
        per_page: { type: 'number' },
        page: { type: 'number' },
      },
      required: ['owner', 'repo'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { data } = await ctx.api({
        path: `/repos/${str(args, 'owner', { required: true })}/${str(args, 'repo', { required: true })}/collaborators`,
        query: {
          affiliation: str(args, 'affiliation'),
          per_page: num(args, 'per_page', { def: 30, min: 1, max: 100 }),
          page: num(args, 'page', { def: 1, min: 1 }),
        },
      });
      return {
        items: data.map((c) => ({
          login: c.login,
          role_name: c.role_name,
          permissions: c.permissions,
        })),
        count: data.length,
      };
    },
  },
  {
    name: 'gh_repo_collaborator_set',
    description: '添加或更新仓库协作者权限（pull/triage/push/maintain/admin）。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        username: { type: 'string' },
        permission: { type: 'string', description: 'pull/triage/push/maintain/admin，默认 push。' },
      },
      required: ['owner', 'repo', 'username'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const res = await ctx.api({
        method: 'PUT',
        path: `/repos/${str(args, 'owner', { required: true })}/${str(args, 'repo', { required: true })}/collaborators/${str(args, 'username', { required: true })}`,
        body: { permission: str(args, 'permission', { def: 'push' }) },
      });
      return { ok: res.meta.status >= 200 && res.meta.status < 300, status: res.meta.status };
    },
  },
  {
    name: 'gh_repo_collaborator_remove',
    description: '移除仓库协作者。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        username: { type: 'string' },
      },
      required: ['owner', 'repo', 'username'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const res = await ctx.api({
        method: 'DELETE',
        path: `/repos/${str(args, 'owner', { required: true })}/${str(args, 'repo', { required: true })}/collaborators/${str(args, 'username', { required: true })}`,
      });
      return { ok: res.meta.status >= 200 && res.meta.status < 300, status: res.meta.status };
    },
  },
  {
    name: 'gh_branch_protection',
    description: '查询分支保护规则；未保护时返回 protected=false。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        branch: { type: 'string' },
      },
      required: ['owner', 'repo', 'branch'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const owner = str(args, 'owner', { required: true });
      const repo = str(args, 'repo', { required: true });
      const branch = str(args, 'branch', { required: true });
      try {
        const { data } = await ctx.api({ path: `/repos/${owner}/${repo}/branches/${branch}/protection` });
        return { protected: true, rules: data };
      } catch (error) {
        if (error && error.status === 404) return { protected: false };
        throw error;
      }
    },
  },
  {
    name: 'gh_actions_workflows',
    description: '列出仓库的 Actions 工作流。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        per_page: { type: 'number' },
        page: { type: 'number' },
      },
      required: ['owner', 'repo'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { data } = await ctx.api({
        path: `/repos/${str(args, 'owner', { required: true })}/${str(args, 'repo', { required: true })}/actions/workflows`,
        query: { per_page: num(args, 'per_page', { def: 30, min: 1, max: 100 }), page: num(args, 'page', { def: 1, min: 1 }) },
      });
      return {
        count: data.total_count,
        items: (data.workflows || []).map((w) => ({ id: w.id, name: w.name, path: w.path, state: w.state })),
      };
    },
  },
  {
    name: 'gh_actions_workflow_toggle',
    description: '启用或禁用 Actions 工作流。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        workflow_id: { type: 'number' },
        enable: { type: 'boolean', description: 'true=启用，false=禁用。' },
      },
      required: ['owner', 'repo', 'workflow_id', 'enable'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const owner = str(args, 'owner', { required: true });
      const repo = str(args, 'repo', { required: true });
      const workflowId = num(args, 'workflow_id', { required: true, min: 1 });
      const enable = args.enable !== false;
      const res = await ctx.api({
        method: 'PUT',
        path: `/repos/${owner}/${repo}/actions/workflows/${workflowId}/${enable ? 'enable' : 'disable'}`,
      });
      return { ok: res.meta.status >= 200 && res.meta.status < 300, status: res.meta.status, enabled: enable };
    },
  },
];