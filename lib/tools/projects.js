'use strict';

const { str, num, UserError } = require('../util');

function gql(ctx, query, variables) {
  return ctx.graphql({ query, variables }).then((res) => {
    if (res && res.errors) {
      throw new UserError(`GraphQL 返回错误：${res.errors.join('; ')}`);
    }
    return (res && res.data) || {};
  });
}

module.exports = [
  {
    name: 'gh_project_list',
    description: '列出用户或组织的 GitHub Projects (v2)。type=user 时 owner 为用户名，type=org 时 owner 为组织名。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string', description: '用户名或组织名。' },
        type: { type: 'string', description: 'user 或 org，默认 user。' },
        limit: { type: 'number', description: '返回数量上限，默认 20（最大 100）。' },
      },
      required: ['owner'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const owner = str(args, 'owner', { required: true });
      const type = String(str(args, 'type', { def: 'user' })).toLowerCase();
      if (!['user', 'org'].includes(type)) throw new UserError('type 必须是 user 或 org');
      const first = num(args, 'limit', { def: 20, min: 1, max: 100 });
      const field = type === 'org' ? 'organization' : 'user';
      const query = `query($login:String!,$first:Int!){ ${field}(login:$login){ login projectsV2(first:$first){ totalCount nodes { id number title shortDescription public closed createdAt updatedAt url } } } }`;
      const data = await gql(ctx, query, { login: owner, first });
      const conn = data[field] && data[field].projectsV2;
      return { owner, type, total_count: conn ? conn.totalCount : 0, items: (conn && conn.nodes) || [] };
    },
  },
  {
    name: 'gh_project_items',
    description: '列出某个 GitHub Project (v2) 的条目。project_id 为项目 node ID（可由 gh_project_list 获取）。',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string', description: 'ProjectV2 的 node ID（PVT_...）。' },
        limit: { type: 'number', description: '返回数量上限，默认 30（最大 100）。' },
      },
      required: ['project_id'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const id = str(args, 'project_id', { required: true });
      const first = num(args, 'limit', { def: 30, min: 1, max: 100 });
      const query = `query($id:ID!,$first:Int!){ node(id:$id){ ... on ProjectV2 { id title items(first:$first){ totalCount nodes { id type content { __typename ... on Issue { number title state url } ... on PullRequest { number title state url } ... on DraftIssue { title } } } } } } }`;
      const data = await gql(ctx, query, { id, first });
      const p = data.node;
      return {
        id,
        title: p && p.title,
        total_count: p && p.items ? p.items.totalCount : 0,
        items: (p && p.items && p.items.nodes) || [],
      };
    },
  },
];
