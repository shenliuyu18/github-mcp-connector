'use strict';

const { str, num, bool, arr, obj, UserError } = require('../util');

function prSummary(pr) {
  return {
    number: pr.number,
    title: pr.title,
    state: pr.state,
    draft: pr.draft,
    author: pr.user && pr.user.login,
    head: pr.head && pr.head.ref,
    base: pr.base && pr.base.ref,
    merged: pr.merged,
    merged_at: pr.merged_at,
    comments: pr.comments,
    created_at: pr.created_at,
    updated_at: pr.updated_at,
    html_url: pr.html_url,
  };
}

function prRef(args) {
  return {
    owner: str(args, 'owner', { required: true }),
    repo: str(args, 'repo', { required: true }),
    number: num(args, 'number', { required: true, min: 1 }),
  };
}

async function gql(ctx, query, variables) {
  const res = await ctx.graphql({ query, variables });
  if (res && res.errors) throw new UserError(`GraphQL 返回错误：${res.errors.join('; ')}`);
  return (res && res.data) || {};
}

/** 取 PR 的 node ID 与草稿状态。 */
async function prNode(ctx, owner, repo, number) {
  const data = await gql(
    ctx,
    'query($owner:String!,$repo:String!,$number:Int!){ repository(owner:$owner,name:$repo){ pullRequest(number:$number){ id isDraft } } }',
    { owner, repo, number }
  );
  const pr = data.repository && data.repository.pullRequest;
  if (!pr) throw new UserError('未找到该 Pull Request');
  return pr;
}

module.exports = [
  {
    name: 'gh_pr_list',
    description: '列出 Pull Request。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        state: { type: 'string', description: 'open/closed/all。' },
        head: { type: 'string', description: '过滤 head，格式 user:branch。' },
        base: { type: 'string', description: '过滤 base 分支。' },
        sort: { type: 'string', description: 'created/updated/popularity/long-running。' },
        direction: { type: 'string', description: 'asc/desc。' },
        per_page: { type: 'number' },
        page: { type: 'number' },
      },
      required: ['owner', 'repo'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { data } = await ctx.api({
        path: `/repos/${str(args, 'owner', { required: true })}/${str(args, 'repo', { required: true })}/pulls`,
        query: {
          state: str(args, 'state', { def: 'open' }),
          head: str(args, 'head'),
          base: str(args, 'base'),
          sort: str(args, 'sort'),
          direction: str(args, 'direction'),
          per_page: num(args, 'per_page', { def: 30, min: 1, max: 100 }),
          page: num(args, 'page', { def: 1, min: 1 }),
        },
      });
      return { items: data.map(prSummary), count: data.length };
    },
  },
  {
    name: 'gh_pr_get',
    description: '获取 Pull Request 详情，可选附带变更文件列表与提交列表。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        number: { type: 'number' },
        include_files: { type: 'boolean', description: '是否附带变更文件列表。' },
        include_commits: { type: 'boolean', description: '是否附带提交列表。' },
      },
      required: ['owner', 'repo', 'number'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { owner, repo, number } = prRef(args);
      const { data } = await ctx.api({ path: `/repos/${owner}/${repo}/pulls/${number}` });
      const result = data;
      if (bool(args, 'include_files', false)) {
        const { data: files } = await ctx.api({ path: `/repos/${owner}/${repo}/pulls/${number}/files`, query: { per_page: 100 } });
        result.files = files.map((f) => ({ filename: f.filename, status: f.status, additions: f.additions, deletions: f.deletions, changes: f.changes }));
      }
      if (bool(args, 'include_commits', false)) {
        const { data: commits } = await ctx.api({ path: `/repos/${owner}/${repo}/pulls/${number}/commits`, query: { per_page: 100 } });
        result.commits = commits.map((c) => ({ sha: c.sha, message: c.commit && c.commit.message }));
      }
      return result;
    },
  },
  {
    name: 'gh_pr_create',
    description: '创建 Pull Request。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        title: { type: 'string' },
        head: { type: 'string', description: '源分支（跨仓库时为 user:branch）。' },
        base: { type: 'string', description: '目标分支。' },
        body: { type: 'string' },
        draft: { type: 'boolean' },
        maintainer_can_modify: { type: 'boolean' },
      },
      required: ['owner', 'repo', 'title', 'head', 'base'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const body = {
        title: str(args, 'title', { required: true }),
        head: str(args, 'head', { required: true }),
        base: str(args, 'base', { required: true }),
        body: str(args, 'body'),
        draft: bool(args, 'draft', false),
        maintainer_can_modify: bool(args, 'maintainer_can_modify', true),
      };
      const { data } = await ctx.api({
        method: 'POST',
        path: `/repos/${str(args, 'owner', { required: true })}/${str(args, 'repo', { required: true })}/pulls`,
        body,
      });
      return prSummary(data);
    },
  },
  {
    name: 'gh_pr_update',
    description: '更新 Pull Request（标题、正文、状态、目标分支等）。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        number: { type: 'number' },
        title: { type: 'string' },
        body: { type: 'string' },
        state: { type: 'string', description: 'open/closed。' },
        base: { type: 'string' },
        maintainer_can_modify: { type: 'boolean' },
        labels: { type: 'array', items: { type: 'string' }, description: '替换标签列表。' },
        assignees: { type: 'array', items: { type: 'string' }, description: '替换负责人列表。' },
        milestone: { type: 'number', description: '里程碑编号，0 表示清除。' },
      },
      required: ['owner', 'repo', 'number'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { owner, repo, number } = prRef(args);
      const body = {};
      for (const key of ['title', 'body', 'state', 'base']) {
        if (args[key] !== undefined) body[key] = args[key];
      }
      if (args.maintainer_can_modify !== undefined) body.maintainer_can_modify = bool(args, 'maintainer_can_modify');
      const metaBody = {};
      if (args.labels !== undefined) metaBody.labels = arr(args, 'labels');
      if (args.assignees !== undefined) metaBody.assignees = arr(args, 'assignees');
      if (args.milestone !== undefined) metaBody.milestone = num(args, 'milestone');
      if (!Object.keys(body).length && !Object.keys(metaBody).length) {
        throw new UserError('至少提供一个要修改的字段');
      }
      let result = null;
      if (Object.keys(body).length) {
        const { data } = await ctx.api({ method: 'PATCH', path: `/repos/${owner}/${repo}/pulls/${number}`, body });
        result = data;
      }
      // 标签/负责人/里程碑属于 issue 维度，需走 issues 接口
      if (Object.keys(metaBody).length) {
        const { data: issue } = await ctx.api({ method: 'PATCH', path: `/repos/${owner}/${repo}/issues/${number}`, body: metaBody });
        if (!result) result = issue;
      }
      if (!result) {
        const { data } = await ctx.api({ path: `/repos/${owner}/${repo}/pulls/${number}` });
        result = data;
      }
      return { ...prSummary(result), meta_updated: Object.keys(metaBody).length > 0 };
    },
  },
  {
    name: 'gh_pr_merge',
    description: '合并 Pull Request（支持 merge / squash / rebase）。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        number: { type: 'number' },
        commit_title: { type: 'string' },
        commit_message: { type: 'string' },
        merge_method: { type: 'string', description: 'merge/squash/rebase，默认 merge。' },
        sha: { type: 'string', description: '要求 head 必须为该 SHA 才合并（乐观锁）。' },
      },
      required: ['owner', 'repo', 'number'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { owner, repo, number } = prRef(args);
      const body = {
        commit_title: str(args, 'commit_title'),
        commit_message: str(args, 'commit_message'),
        merge_method: str(args, 'merge_method', { def: 'merge' }),
        sha: str(args, 'sha'),
      };
      const { data } = await ctx.api({ method: 'PUT', path: `/repos/${owner}/${repo}/pulls/${number}/merge`, body });
      return data;
    },
  },
  {
    name: 'gh_pr_review',
    description: '提交 Pull Request 审查（批准 / 请求修改 / 评论），可附加行内评论。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        number: { type: 'number' },
        event: { type: 'string', description: 'APPROVE / REQUEST_CHANGES / COMMENT。' },
        body: { type: 'string', description: '审查说明。' },
        comments: {
          type: 'array',
          description: '行内评论列表：[{path, line, body, side?}]，可选。',
          items: { type: 'object' },
        },
      },
      required: ['owner', 'repo', 'number', 'event'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { owner, repo, number } = prRef(args);
      const event = str(args, 'event', { required: true });
      if (!['APPROVE', 'REQUEST_CHANGES', 'COMMENT'].includes(event)) {
        throw new UserError('event 必须是 APPROVE / REQUEST_CHANGES / COMMENT 之一');
      }
      const body = { event, body: str(args, 'body') };
      const comments = arr(args, 'comments');
      if (comments) body.comments = comments.map((c) => obj({ comment: c }, 'comment'));
      const { data } = await ctx.api({ method: 'POST', path: `/repos/${owner}/${repo}/pulls/${number}/reviews`, body });
      return { id: data.id, state: data.state, submitted_at: data.submitted_at, html_url: data.html_url };
    },
  },
  {
    name: 'gh_pr_diff',
    description: '查看 Pull Request 的变更：逐文件 patch（默认）或完整统一 diff，适合代码审查。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        number: { type: 'number' },
        format: { type: 'string', description: 'patch（逐文件 patch）或 diff（完整统一 diff），默认 patch。' },
        per_page: { type: 'number' },
        page: { type: 'number' },
      },
      required: ['owner', 'repo', 'number'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { owner, repo, number } = prRef(args);
      const format = String(str(args, 'format', { def: 'patch' })).toLowerCase();
      if (format === 'diff') {
        const { data } = await ctx.api({
          path: `/repos/${owner}/${repo}/pulls/${number}`,
          accept: 'application/vnd.github.diff',
        });
        return { format: 'diff', diff: typeof data === 'string' ? data : JSON.stringify(data) };
      }
      if (format !== 'patch') throw new UserError('format 必须是 patch 或 diff');
      const { data: files } = await ctx.api({
        path: `/repos/${owner}/${repo}/pulls/${number}/files`,
        query: { per_page: num(args, 'per_page', { def: 100, min: 1, max: 100 }), page: num(args, 'page', { def: 1, min: 1 }) },
      });
      return {
        count: files.length,
        files: files.map((f) => ({
          filename: f.filename,
          previous_filename: f.previous_filename,
          status: f.status,
          additions: f.additions,
          deletions: f.deletions,
          changes: f.changes,
          patch: f.patch,
        })),
      };
    },
  },
  {
    name: 'gh_pr_comments',
    description: '读取 PR 的讨论：普通评论、行内审查评论与审查结论。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        number: { type: 'number' },
        per_page: { type: 'number' },
      },
      required: ['owner', 'repo', 'number'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { owner, repo, number } = prRef(args);
      const query = { per_page: num(args, 'per_page', { def: 30, min: 1, max: 100 }) };
      const { data: issueComments } = await ctx.api({ path: `/repos/${owner}/${repo}/issues/${number}/comments`, query });
      const { data: reviewComments } = await ctx.api({ path: `/repos/${owner}/${repo}/pulls/${number}/comments`, query });
      const { data: reviews } = await ctx.api({ path: `/repos/${owner}/${repo}/pulls/${number}/reviews`, query });
      return {
        issue_comments: issueComments.map((c) => ({
          id: c.id,
          author: c.user && c.user.login,
          body: c.body,
          created_at: c.created_at,
          html_url: c.html_url,
        })),
        review_comments: reviewComments.map((c) => ({
          id: c.id,
          author: c.user && c.user.login,
          body: c.body,
          path: c.path,
          line: c.line,
          created_at: c.created_at,
          html_url: c.html_url,
        })),
        reviews: reviews.map((r) => ({
          id: r.id,
          author: r.user && r.user.login,
          state: r.state,
          body: r.body,
          submitted_at: r.submitted_at,
        })),
        counts: { issue_comments: issueComments.length, review_comments: reviewComments.length, reviews: reviews.length },
      };
    },
  },
  {
    name: 'gh_pr_checks',
    description: '查看某个提交或 PR 的 CI 检查状态（check runs + commit status 汇总）。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        ref: { type: 'string', description: '分支名或 commit SHA。' },
        number: { type: 'number', description: 'PR 编号；提供时自动取其 head SHA。' },
      },
      required: ['owner', 'repo'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const owner = str(args, 'owner', { required: true });
      const repo = str(args, 'repo', { required: true });
      let ref = str(args, 'ref');
      const number = num(args, 'number');
      if (!ref && number) {
        const { data: pr } = await ctx.api({ path: `/repos/${owner}/${repo}/pulls/${number}` });
        ref = pr.head && pr.head.sha;
      }
      if (!ref) throw new UserError('需要提供 ref（分支/SHA）或 number（PR 编号）');
      const { data: runs } = await ctx.api({
        path: `/repos/${owner}/${repo}/commits/${ref}/check-runs`,
        query: { per_page: 100 },
      });
      const { data: status } = await ctx.api({
        path: `/repos/${owner}/${repo}/commits/${ref}/status`,
        query: { per_page: 100 },
      });
      return {
        ref,
        state: status && status.state,
        total_count: (runs && runs.total_count) || 0,
        check_runs: ((runs && runs.check_runs) || []).map((c) => ({
          name: c.name,
          status: c.status,
          conclusion: c.conclusion,
          started_at: c.started_at,
          completed_at: c.completed_at,
          html_url: c.html_url,
        })),
        statuses: ((status && status.statuses) || []).map((s) => ({
          context: s.context,
          state: s.state,
          description: s.description,
          target_url: s.target_url,
        })),
      };
    },
  },
  {
    name: 'gh_pr_request_reviewers',
    description: '请求或移除 PR 审查人（用户/团队）。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        number: { type: 'number' },
        reviewers: { type: 'array', items: { type: 'string' }, description: '审查人用户名列表。' },
        team_reviewers: { type: 'array', items: { type: 'string' }, description: '团队 slug 列表。' },
        action: { type: 'string', description: 'add（默认）或 remove。' },
      },
      required: ['owner', 'repo', 'number'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { owner, repo, number } = prRef(args);
      const action = String(str(args, 'action', { def: 'add' })).toLowerCase();
      if (!['add', 'remove'].includes(action)) throw new UserError('action 必须是 add 或 remove');
      const body = {
        reviewers: arr(args, 'reviewers') || [],
        team_reviewers: arr(args, 'team_reviewers') || [],
      };
      if (!body.reviewers.length && !body.team_reviewers.length) {
        throw new UserError('至少提供 reviewers 或 team_reviewers');
      }
      const res = await ctx.api({
        method: action === 'remove' ? 'DELETE' : 'POST',
        path: `/repos/${owner}/${repo}/pulls/${number}/requested_reviewers`,
        body,
      });
      return { ok: res.meta.status >= 200 && res.meta.status < 300, action, status: res.meta.status };
    },
  },
  {
    name: 'gh_pr_update_branch',
    description: '把 PR 分支更新到最新 base（等价于“Update branch”按钮）。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        number: { type: 'number' },
        expected_head_sha: { type: 'string', description: '可选：要求 head 为该 SHA 才更新。' },
      },
      required: ['owner', 'repo', 'number'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { owner, repo, number } = prRef(args);
      const body = {};
      const expected = str(args, 'expected_head_sha');
      if (expected) body.expected_head_sha = expected;
      const res = await ctx.api({ method: 'PUT', path: `/repos/${owner}/${repo}/pulls/${number}/update-branch`, body });
      return { ok: res.meta.status >= 200 && res.meta.status < 300, message: res.data && res.data.message, status: res.meta.status };
    },
  },
  {
    name: 'gh_pr_set_draft',
    description: '把 PR 转为草稿（draft=true）或标记为可正式审查（draft=false）。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        number: { type: 'number' },
        draft: { type: 'boolean', description: 'true=转草稿，false=转正式，默认 true。' },
      },
      required: ['owner', 'repo', 'number'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { owner, repo, number } = prRef(args);
      const wantDraft = bool(args, 'draft', true);
      const pr = await prNode(ctx, owner, repo, number);
      if (Boolean(pr.isDraft) === wantDraft) {
        return { id: pr.id, is_draft: Boolean(pr.isDraft), changed: false };
      }
      const query = wantDraft
        ? 'mutation($id:ID!){ convertPullRequestToDraft(input:{pullRequestId:$id}){ pullRequest { id isDraft } } }'
        : 'mutation($id:ID!){ markPullRequestReadyForReview(input:{pullRequestId:$id}){ pullRequest { id isDraft } } }';
      const data = await gql(ctx, query, { id: pr.id });
      const payload = data.convertPullRequestToDraft || data.markPullRequestReadyForReview;
      return { id: pr.id, is_draft: Boolean(payload && payload.pullRequest && payload.pullRequest.isDraft), changed: true };
    },
  },
  {
    name: 'gh_pr_auto_merge',
    description: '开启或关闭 PR 自动合并（条件满足后自动合并）。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        number: { type: 'number' },
        enable: { type: 'boolean', description: 'true=开启，false=关闭，默认 true。' },
        merge_method: { type: 'string', description: 'MERGE/SQUASH/REBASE，默认 MERGE。' },
      },
      required: ['owner', 'repo', 'number'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { owner, repo, number } = prRef(args);
      const enable = bool(args, 'enable', true);
      const pr = await prNode(ctx, owner, repo, number);
      if (!enable) {
        const data = await gql(
          ctx,
          'mutation($id:ID!){ disablePullRequestAutoMerge(input:{pullRequestId:$id}){ pullRequest { autoMergeRequest { enabledAt } } } }',
          { id: pr.id }
        );
        const pr2 = data.disablePullRequestAutoMerge && data.disablePullRequestAutoMerge.pullRequest;
        return { id: pr.id, enabled: Boolean(pr2 && pr2.autoMergeRequest) };
      }
      const method = String(str(args, 'merge_method', { def: 'MERGE' })).toUpperCase();
      if (!['MERGE', 'SQUASH', 'REBASE'].includes(method)) {
        throw new UserError('merge_method 必须是 MERGE/SQUASH/REBASE');
      }
      const data = await gql(
        ctx,
        'mutation($id:ID!,$method:PullRequestMergeMethod!){ enablePullRequestAutoMerge(input:{pullRequestId:$id, mergeMethod:$method}){ pullRequest { autoMergeRequest { enabledAt mergeMethod } } } }',
        { id: pr.id, method }
      );
      const pr2 = data.enablePullRequestAutoMerge && data.enablePullRequestAutoMerge.pullRequest;
      return { id: pr.id, enabled: Boolean(pr2 && pr2.autoMergeRequest), merge_method: method };
    },
  },
  {
    name: 'gh_pr_review_threads',
    description: '列出 PR 的审查线程（含是否已解决与评论内容）。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        number: { type: 'number' },
        limit: { type: 'number' },
      },
      required: ['owner', 'repo', 'number'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { owner, repo, number } = prRef(args);
      const first = num(args, 'limit', { def: 50, min: 1, max: 100 });
      const data = await gql(
        ctx,
        'query($owner:String!,$repo:String!,$number:Int!,$first:Int!){ repository(owner:$owner,name:$repo){ pullRequest(number:$number){ reviewThreads(first:$first){ totalCount nodes { id isResolved isOutdated path line comments(first:20){ nodes { id body author { login } createdAt } } } } } } }',
        { owner, repo, number, first }
      );
      const pr = data.repository && data.repository.pullRequest;
      const conn = pr && pr.reviewThreads;
      return { total_count: conn ? conn.totalCount : 0, threads: (conn && conn.nodes) || [] };
    },
  },
  {
    name: 'gh_pr_resolve_thread',
    description: '解决或重新打开一条 PR 审查线程。thread_id 来自 gh_pr_review_threads。',
    inputSchema: {
      type: 'object',
      properties: {
        thread_id: { type: 'string', description: '审查线程 node ID。' },
        resolve: { type: 'boolean', description: 'true=解决，false=重新打开，默认 true。' },
      },
      required: ['thread_id'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const threadId = str(args, 'thread_id', { required: true });
      const resolve = bool(args, 'resolve', true);
      const query = resolve
        ? 'mutation($id:ID!){ resolveReviewThread(input:{threadId:$id}){ thread { id isResolved } } }'
        : 'mutation($id:ID!){ unresolveReviewThread(input:{threadId:$id}){ thread { id isResolved } } }';
      const data = await gql(ctx, query, { id: threadId });
      const payload = data.resolveReviewThread || data.unresolveReviewThread;
      return { thread_id: threadId, is_resolved: Boolean(payload && payload.thread && payload.thread.isResolved) };
    },
  },
  {
    name: 'gh_pr_review_reply',
    description: '回复某条 PR 行内审查评论。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        number: { type: 'number' },
        comment_id: { type: 'number', description: '被回复的审查评论 ID。' },
        body: { type: 'string' },
      },
      required: ['owner', 'repo', 'number', 'comment_id', 'body'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { owner, repo, number } = prRef(args);
      const commentId = num(args, 'comment_id', { required: true, min: 1 });
      const { data } = await ctx.api({
        method: 'POST',
        path: `/repos/${owner}/${repo}/pulls/${number}/comments/${commentId}/replies`,
        body: { body: str(args, 'body', { required: true }) },
      });
      return { id: data.id, author: data.user && data.user.login, body: data.body, html_url: data.html_url };
    },
  },
];
