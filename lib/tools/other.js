'use strict';

const { str, num, bool, obj, pick, UserError } = require('../util');

module.exports = [
  {
    name: 'gh_release_list',
    description: '列出仓库的 Release。',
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
        path: `/repos/${str(args, 'owner', { required: true })}/${str(args, 'repo', { required: true })}/releases`,
        query: { per_page: num(args, 'per_page', { def: 30, min: 1, max: 100 }), page: num(args, 'page', { def: 1, min: 1 }) },
      });
      return {
        items: data.map((r) => ({
          id: r.id,
          tag_name: r.tag_name,
          name: r.name,
          draft: r.draft,
          prerelease: r.prerelease,
          published_at: r.published_at,
          html_url: r.html_url,
        })),
        count: data.length,
      };
    },
  },
  {
    name: 'gh_release_create',
    description: '创建 Release（可自动生成发布说明）。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        tag_name: { type: 'string' },
        name: { type: 'string' },
        body: { type: 'string' },
        draft: { type: 'boolean' },
        prerelease: { type: 'boolean' },
        target_commitish: { type: 'string', description: '分支或提交 SHA，默认默认分支。' },
        generate_release_notes: { type: 'boolean' },
      },
      required: ['owner', 'repo', 'tag_name'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const body = {
        tag_name: str(args, 'tag_name', { required: true }),
        name: str(args, 'name'),
        body: str(args, 'body'),
        draft: bool(args, 'draft', false),
        prerelease: bool(args, 'prerelease', false),
        target_commitish: str(args, 'target_commitish'),
        generate_release_notes: bool(args, 'generate_release_notes', false),
      };
      const { data } = await ctx.api({
        method: 'POST',
        path: `/repos/${str(args, 'owner', { required: true })}/${str(args, 'repo', { required: true })}/releases`,
        body,
      });
      return pick(data, ['id', 'tag_name', 'name', 'html_url', 'upload_url']);
    },
  },
  {
    name: 'gh_gist_create',
    description: '创建 Gist。files 为 {文件名: 内容} 的映射；也可用 filename + content 创建单个文件。',
    inputSchema: {
      type: 'object',
      properties: {
        description: { type: 'string' },
        public: { type: 'boolean' },
        files: { type: 'object', description: '文件名到内容的映射，如 {"a.js":"console.log(1)"}。' },
        filename: { type: 'string', description: '单文件模式下的文件名。' },
        content: { type: 'string', description: '单文件模式下的文件内容。' },
      },
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      let files = obj(args, 'files');
      if (!files) {
        const filename = str(args, 'filename');
        const content = str(args, 'content', { allowEmpty: true });
        if (!filename || content === undefined) throw new UserError('请提供 files，或同时提供 filename 与 content');
        files = { [filename]: { content } };
      } else {
        const normalized = {};
        for (const [name, value] of Object.entries(files)) {
          normalized[name] = typeof value === 'string' ? { content: value } : value;
        }
        files = normalized;
      }
      const { data } = await ctx.api({
        method: 'POST',
        path: '/gists',
        body: { description: str(args, 'description'), public: bool(args, 'public', false), files },
      });
      return pick(data, ['id', 'html_url', 'public', 'created_at']);
    },
  },
  {
    name: 'gh_gist_list',
    description: '列出 Gist：默认列出自己的；指定 username 时列出该用户的公开 Gist。',
    inputSchema: {
      type: 'object',
      properties: {
        username: { type: 'string' },
        per_page: { type: 'number' },
        page: { type: 'number' },
      },
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const username = str(args, 'username');
      const { data } = await ctx.api({
        path: username ? `/users/${username}/gists` : '/gists',
        query: { per_page: num(args, 'per_page', { def: 30, min: 1, max: 100 }), page: num(args, 'page', { def: 1, min: 1 }) },
      });
      return {
        items: data.map((g) => ({
          id: g.id,
          description: g.description,
          public: g.public,
          files: Object.keys(g.files || {}),
          html_url: g.html_url,
          updated_at: g.updated_at,
        })),
        count: data.length,
      };
    },
  },
  {
    name: 'gh_org_repos',
    description: '列出组织下的仓库。',
    inputSchema: {
      type: 'object',
      properties: {
        org: { type: 'string' },
        type: { type: 'string', description: 'all/public/private/forks/sources/member。' },
        per_page: { type: 'number' },
        page: { type: 'number' },
      },
      required: ['org'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { data } = await ctx.api({
        path: `/orgs/${str(args, 'org', { required: true })}/repos`,
        query: {
          type: str(args, 'type', { def: 'all' }),
          per_page: num(args, 'per_page', { def: 30, min: 1, max: 100 }),
          page: num(args, 'page', { def: 1, min: 1 }),
        },
      });
      return {
        items: data.map((r) => pick(r, ['full_name', 'private', 'description', 'language', 'stargazers_count', 'updated_at', 'html_url'])),
        count: data.length,
      };
    },
  },
  {
    name: 'gh_org_members',
    description: '列出组织成员。',
    inputSchema: {
      type: 'object',
      properties: {
        org: { type: 'string' },
        role: { type: 'string', description: 'all/admin/member。' },
        per_page: { type: 'number' },
        page: { type: 'number' },
      },
      required: ['org'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { data } = await ctx.api({
        path: `/orgs/${str(args, 'org', { required: true })}/members`,
        query: {
          role: str(args, 'role', { def: 'all' }),
          per_page: num(args, 'per_page', { def: 30, min: 1, max: 100 }),
          page: num(args, 'page', { def: 1, min: 1 }),
        },
      });
      return { items: data.map((u) => pick(u, ['login', 'id', 'html_url', 'avatar_url'])), count: data.length };
    },
  },
  {
    name: 'gh_user_get',
    description: '获取用户资料：不填 username 返回当前登录用户，填了返回指定用户。',
    inputSchema: {
      type: 'object',
      properties: { username: { type: 'string' } },
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const username = str(args, 'username');
      const { data } = await ctx.api({ path: username ? `/users/${username}` : '/user' });
      return pick(data, [
        'login', 'id', 'name', 'email', 'company', 'blog', 'location', 'bio',
        'public_repos', 'public_gists', 'followers', 'following', 'created_at', 'html_url', 'avatar_url',
      ]);
    },
  },
  {
    name: 'gh_notifications',
    description: '列出当前登录用户的通知。',
    inputSchema: {
      type: 'object',
      properties: {
        all: { type: 'boolean', description: '是否包含已读通知。' },
        participating: { type: 'boolean', description: '是否只看已参与的通知。' },
        since: { type: 'string', description: 'ISO8601 时间。' },
        per_page: { type: 'number' },
        page: { type: 'number' },
      },
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { data } = await ctx.api({
        path: '/notifications',
        query: {
          all: bool(args, 'all', false),
          participating: bool(args, 'participating', false),
          since: str(args, 'since'),
          per_page: num(args, 'per_page', { def: 30, min: 1, max: 100 }),
          page: num(args, 'page', { def: 1, min: 1 }),
        },
      });
      return {
        items: data.map((n) => ({
          id: n.id,
          reason: n.reason,
          unread: n.unread,
          updated_at: n.updated_at,
          subject: n.subject && { title: n.subject.title, type: n.subject.type, url: n.subject.url },
          repository: n.repository && n.repository.full_name,
        })),
        count: data.length,
      };
    },
  },
  {
    name: 'gh_label_list',
    description: '列出仓库的标签（label）。',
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
        path: `/repos/${str(args, 'owner', { required: true })}/${str(args, 'repo', { required: true })}/labels`,
        query: { per_page: num(args, 'per_page', { def: 30, min: 1, max: 100 }), page: num(args, 'page', { def: 1, min: 1 }) },
      });
      return {
        items: data.map((l) => ({ name: l.name, color: l.color, description: l.description, default: l.default })),
        count: data.length,
      };
    },
  },
  {
    name: 'gh_label_write',
    description: '创建、更新或删除仓库标签。action=create 需 name+color；update 可改 new_name/color/description；delete 需 name。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        action: { type: 'string', description: 'create/update/delete。' },
        name: { type: 'string', description: '标签名（update/delete 时为原名称）。' },
        new_name: { type: 'string', description: 'update 时的新名称。' },
        color: { type: 'string', description: '十六进制颜色，如 ff0000。' },
        description: { type: 'string', description: '标签描述。' },
      },
      required: ['owner', 'repo', 'action', 'name'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const owner = str(args, 'owner', { required: true });
      const repo = str(args, 'repo', { required: true });
      const action = String(str(args, 'action', { required: true })).toLowerCase();
      const name = str(args, 'name', { required: true });
      if (!['create', 'update', 'delete'].includes(action)) throw new UserError('action 必须是 create/update/delete');
      if (action === 'delete') {
        const res = await ctx.api({ method: 'DELETE', path: `/repos/${owner}/${repo}/labels/${encodeURIComponent(name)}` });
        return { ok: res.meta.status >= 200 && res.meta.status < 300, action, name, status: res.meta.status };
      }
      const body = {};
      if (action === 'create') {
        body.name = name;
        body.color = str(args, 'color');
        if (!body.color) throw new UserError('create 必须提供 color');
      } else {
        const newName = str(args, 'new_name');
        const color = str(args, 'color');
        const description = str(args, 'description', { allowEmpty: true });
        if (newName) body.new_name = newName;
        if (color) body.color = color;
        if (description !== undefined) body.description = description;
        if (Object.keys(body).length === 0) throw new UserError('update 至少提供 new_name/color/description 之一');
      }
      const { data } = await ctx.api({
        method: action === 'create' ? 'POST' : 'PATCH',
        path: action === 'create' ? `/repos/${owner}/${repo}/labels` : `/repos/${owner}/${repo}/labels/${encodeURIComponent(name)}`,
        body,
      });
      return { ok: true, action, name: data && data.name, color: data && data.color, description: data && data.description };
    },
  },
  {
    name: 'gh_tag_list',
    description: '列出仓库的 Tag。',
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
        path: `/repos/${str(args, 'owner', { required: true })}/${str(args, 'repo', { required: true })}/tags`,
        query: { per_page: num(args, 'per_page', { def: 30, min: 1, max: 100 }), page: num(args, 'page', { def: 1, min: 1 }) },
      });
      return {
        items: data.map((t) => ({ name: t.name, sha: t.commit && t.commit.sha, zipball_url: t.zipball_url })),
        count: data.length,
      };
    },
  },
  {
    name: 'gh_tag_create',
    description: '创建 Tag（轻量或附注标签）。提供 message 时创建附注标签。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        tag: { type: 'string', description: '标签名，如 v1.0.0。' },
        ref: { type: 'string', description: '目标分支或 commit SHA，默认默认分支。' },
        message: { type: 'string', description: '附注标签信息；提供则创建 annotated tag。' },
      },
      required: ['owner', 'repo', 'tag'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const owner = str(args, 'owner', { required: true });
      const repo = str(args, 'repo', { required: true });
      const tag = str(args, 'tag', { required: true });
      let sha;
      const ref = str(args, 'ref');
      if (ref) {
        let target;
        try {
          const { data } = await ctx.api({ path: `/repos/${owner}/${repo}/git/ref/heads/${ref}` });
          target = data;
        } catch {
          const { data } = await ctx.api({ path: `/repos/${owner}/${repo}/commits/${ref}` });
          target = data;
        }
        sha = target.object ? target.object.sha : target.sha;
      } else {
        const { data: repoData } = await ctx.api({ path: `/repos/${owner}/${repo}` });
        const { data: head } = await ctx.api({ path: `/repos/${owner}/${repo}/git/ref/heads/${repoData.default_branch}` });
        sha = head.object && head.object.sha;
      }
      if (!sha) throw new UserError('无法解析目标 commit');
      const message = str(args, 'message');
      let targetSha = sha;
      if (message) {
        const { data: tagObject } = await ctx.api({
          method: 'POST',
          path: `/repos/${owner}/${repo}/git/tags`,
          body: { tag, message, object: sha, type: 'commit' },
        });
        targetSha = tagObject.sha;
      }
      const { data: created } = await ctx.api({
        method: 'POST',
        path: `/repos/${owner}/${repo}/git/refs`,
        body: { ref: `refs/tags/${tag}`, sha: targetSha },
      });
      return { tag, sha: targetSha, ref: created.ref, url: created.url, annotated: Boolean(message) };
    },
  },
  {
    name: 'gh_release_update',
    description: '更新 Release（名称、说明、草稿/预发布状态、tag 等）。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        release_id: { type: 'number' },
        tag_name: { type: 'string' },
        name: { type: 'string' },
        body: { type: 'string' },
        draft: { type: 'boolean' },
        prerelease: { type: 'boolean' },
      },
      required: ['owner', 'repo', 'release_id'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const owner = str(args, 'owner', { required: true });
      const repo = str(args, 'repo', { required: true });
      const releaseId = num(args, 'release_id', { required: true, min: 1 });
      const body = {};
      for (const key of ['tag_name', 'name', 'body']) {
        if (args[key] !== undefined) body[key] = args[key];
      }
      if (args.draft !== undefined) body.draft = bool(args, 'draft');
      if (args.prerelease !== undefined) body.prerelease = bool(args, 'prerelease');
      if (Object.keys(body).length === 0) throw new UserError('至少提供一个要修改的字段');
      const { data } = await ctx.api({ method: 'PATCH', path: `/repos/${owner}/${repo}/releases/${releaseId}`, body });
      return { id: data.id, tag_name: data.tag_name, name: data.name, draft: data.draft, prerelease: data.prerelease, html_url: data.html_url };
    },
  },
  {
    name: 'gh_release_delete',
    description: '删除 Release（不删除对应 tag）。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        release_id: { type: 'number' },
      },
      required: ['owner', 'repo', 'release_id'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const res = await ctx.api({
        method: 'DELETE',
        path: `/repos/${str(args, 'owner', { required: true })}/${str(args, 'repo', { required: true })}/releases/${num(args, 'release_id', { required: true, min: 1 })}`,
      });
      return { ok: res.meta.status >= 200 && res.meta.status < 300, status: res.meta.status };
    },
  },
];
