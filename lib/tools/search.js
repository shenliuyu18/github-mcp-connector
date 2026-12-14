'use strict';

const { str, num, UserError } = require('../util');

const TYPE_MAP = {
  code: 'code',
  repositories: 'repositories',
  repos: 'repositories',
  issues: 'issues',
  pulls: 'issues',
  prs: 'issues',
  users: 'users',
  commits: 'commits',
  topics: 'topics',
};

function slimSearchItem(type, item) {
  if (!item) return item;
  switch (type) {
    case 'code':
      return {
        name: item.name,
        path: item.path,
        repository: item.repository && item.repository.full_name,
        html_url: item.html_url,
        score: item.score,
      };
    case 'repositories':
      return {
        full_name: item.full_name,
        description: item.description,
        private: item.private,
        stargazers_count: item.stargazers_count,
        language: item.language,
        updated_at: item.updated_at,
        html_url: item.html_url,
      };
    case 'issues':
      return {
        number: item.number,
        title: item.title,
        state: item.state,
        repository_url: item.repository_url,
        is_pull_request: Boolean(item.pull_request),
        user: item.user && item.user.login,
        comments: item.comments,
        created_at: item.created_at,
        html_url: item.html_url,
      };
    case 'users':
      return { login: item.login, type: item.type, html_url: item.html_url, score: item.score };
    case 'commits':
      return {
        sha: item.sha,
        message: item.commit && item.commit.message,
        repository: item.repository && item.repository.full_name,
        html_url: item.html_url,
      };
    case 'topics':
      return { name: item.name, display_name: item.display_name, description: item.description };
    default:
      return item;
  }
}

module.exports = [
  {
    name: 'gh_search',
    description:
      '在 GitHub 上搜索。支持类型：code（代码）、repositories（仓库）、issues（Issue 与 PR）、users（用户）、commits（提交）、topics（主题）。q 支持 GitHub 搜索语法（如 "language:js repo:owner/name"）。',
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string', description: '搜索关键词或查询表达式。' },
        type: { type: 'string', description: 'code/repositories/issues/users/commits/topics，默认 repositories。' },
        sort: { type: 'string', description: '排序字段（依类型而定，如 stars/updated）。' },
        order: { type: 'string', description: 'asc/desc。' },
        per_page: { type: 'number' },
        page: { type: 'number' },
      },
      required: ['q'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const type = TYPE_MAP[String(str(args, 'type', { def: 'repositories' })).toLowerCase()];
      if (!type) throw new UserError('type 必须是 code/repositories/issues/users/commits/topics 之一');
      const { data } = await ctx.api({
        path: `/search/${type}`,
        query: {
          q: str(args, 'q', { required: true }),
          sort: str(args, 'sort'),
          order: str(args, 'order'),
          per_page: num(args, 'per_page', { def: 20, min: 1, max: 100 }),
          page: num(args, 'page', { def: 1, min: 1 }),
        },
      });
      return {
        total_count: data.total_count,
        incomplete_results: data.incomplete_results,
        items: (data.items || []).map((item) => slimSearchItem(type, item)),
        count: (data.items || []).length,
      };
    },
  },
];
