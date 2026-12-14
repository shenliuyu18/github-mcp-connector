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
    name: 'gh_discussion_list',
    description: '列出仓库的 Discussions（讨论）。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        limit: { type: 'number', description: '返回数量上限，默认 20（最大 100）。' },
      },
      required: ['owner', 'repo'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const owner = str(args, 'owner', { required: true });
      const name = str(args, 'repo', { required: true });
      const first = num(args, 'limit', { def: 20, min: 1, max: 100 });
      const query = `query($owner:String!,$name:String!,$first:Int!){ repository(owner:$owner,name:$name){ discussions(first:$first, orderBy:{field:UPDATED_AT,direction:DESC}){ totalCount nodes { number title url createdAt updatedAt author { login } category { name } comments { totalCount } } } } }`;
      const data = await gql(ctx, query, { owner, name, first });
      const conn = data.repository && data.repository.discussions;
      return { total_count: conn ? conn.totalCount : 0, items: (conn && conn.nodes) || [] };
    },
  },
  {
    name: 'gh_discussion_get',
    description: '获取单个 Discussion 的详情，含最近评论。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        number: { type: 'number', description: '讨论编号。' },
      },
      required: ['owner', 'repo', 'number'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const owner = str(args, 'owner', { required: true });
      const name = str(args, 'repo', { required: true });
      const number = num(args, 'number', { required: true, min: 1 });
      const query = `query($owner:String!,$name:String!,$number:Int!){ repository(owner:$owner,name:$name){ discussion(number:$number){ number title body url createdAt updatedAt author { login } category { name } comments(first:50){ totalCount nodes { author { login } body createdAt } } } } }`;
      const data = await gql(ctx, query, { owner, name, number });
      return (data.repository && data.repository.discussion) || null;
    },
  },
  {
    name: 'gh_discussion_comment',
    description: '为 Discussion 添加评论。discussion_id 为讨论 node ID（可由 gh_discussion_get 的 id 字段获取）。',
    inputSchema: {
      type: 'object',
      properties: {
        discussion_id: { type: 'string', description: 'Discussion 的 node ID（D_...）。' },
        body: { type: 'string', description: '评论内容（Markdown）。' },
      },
      required: ['discussion_id', 'body'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const id = str(args, 'discussion_id', { required: true });
      const body = str(args, 'body', { required: true });
      const mutation = `mutation($id:ID!,$body:String!){ addDiscussionComment(input:{discussionId:$id, body:$body}){ comment { id url body createdAt author { login } } } }`;
      const data = await gql(ctx, mutation, { id, body });
      return data.addDiscussionComment && data.addDiscussionComment.comment;
    },
  },
  {
    name: 'gh_discussion_answer',
    description: '把某条 Discussion 评论标记为答案，或取消答案。comment_id 为 DiscussionComment node ID。',
    inputSchema: {
      type: 'object',
      properties: {
        comment_id: { type: 'string', description: 'DiscussionComment 的 node ID（DC_...）。' },
        answer: { type: 'boolean', description: 'true=标记为答案，false=取消，默认 true。' },
      },
      required: ['comment_id'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const id = str(args, 'comment_id', { required: true });
      const answer = args.answer !== false;
      const mutation = answer
        ? 'mutation($id:ID!){ markDiscussionCommentAsAnswer(input:{commentId:$id}){ comment { id isAnswer } } }'
        : 'mutation($id:ID!){ unmarkDiscussionCommentAsAnswer(input:{commentId:$id}){ comment { id isAnswer } } }';
      const data = await gql(ctx, mutation, { id });
      const payload = data.markDiscussionCommentAsAnswer || data.unmarkDiscussionCommentAsAnswer;
      return { comment_id: id, is_answer: Boolean(payload && payload.comment && payload.comment.isAnswer) };
    },
  },
];
