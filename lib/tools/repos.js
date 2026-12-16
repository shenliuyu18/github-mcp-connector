'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { str, num, bool, arr, obj, pick, toText, UserError } = require('../util');
const { isSecretFilename, isSecretPath, assertPushDirAllowed } = require('../security');

// 整库推送时默认忽略的目录/文件
const DEFAULT_IGNORE = new Set([
  '.git', 'node_modules', 'dist', 'build', 'out', '.next', '.nuxt', '.cache',
  'coverage', 'target', 'vendor', '__pycache__', '.venv', 'venv', '.idea', '.vscode',
]);

function normalizeRel(root, full) {
  return path.relative(root, full).split(path.sep).join('/');
}

/** 文件模式：Windows 统一 100644；POSIX 按可执行位给 100755。 */
function modeFor(stat) {
  if (process.platform === 'win32') return '100644';
  return stat && (stat.mode & 0o111) ? '100755' : '100644';
}

/**
 * 递归读取本地目录，返回可提交的文本文件列表与被跳过的条目。
 * 跳过：符号链接、忽略目录、超过大小上限的文件、二进制文件（含 NUL 字节）。
 */
function collectLocalFiles(root, { includeExts, excludeNames, maxFiles, maxFileSizeKb, includeBinary }) {
  const files = [];
  const skipped = [];
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      skipped.push({ path: normalizeRel(root, dir), reason: `无法读取：${(error && error.message) || error}` });
      continue;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      const rel = normalizeRel(root, full);
      if (ent.isSymbolicLink()) {
        skipped.push({ path: rel, reason: '符号链接' });
        continue;
      }
      if (ent.isDirectory()) {
        if (DEFAULT_IGNORE.has(ent.name) || excludeNames.has(ent.name) || isSecretPath(rel)) {
          skipped.push({ path: `${rel}/`, reason: '忽略目录' });
          continue;
        }
        stack.push(full);
        continue;
      }
      if (!ent.isFile()) {
        skipped.push({ path: rel, reason: '非普通文件' });
        continue;
      }
      // H4：密钥类文件默认排除（.env*、*.pem、id_rsa* 等；.env.example 放行）
      if (isSecretFilename(ent.name) || isSecretPath(rel)) {
        skipped.push({ path: rel, reason: '密钥类文件（默认排除）' });
        continue;
      }
      // 文件名级排除（如本机凭据/配置文件），对文件同样生效
      if (excludeNames.has(ent.name)) {
        skipped.push({ path: rel, reason: '排除文件' });
        continue;
      }
      if (includeExts.length && !includeExts.includes(path.extname(ent.name).toLowerCase())) continue;
      let stat;
      try {
        stat = fs.statSync(full);
      } catch {
        skipped.push({ path: rel, reason: '无法读取' });
        continue;
      }
      if (stat.size > maxFileSizeKb * 1024) {
        skipped.push({ path: rel, reason: `超过 ${maxFileSizeKb}KB` });
        continue;
      }
      let buf;
      try {
        buf = fs.readFileSync(full);
      } catch {
        skipped.push({ path: rel, reason: '无法读取' });
        continue;
      }
      if (buf.includes(0)) {
        if (!includeBinary) {
          skipped.push({ path: rel, reason: '二进制文件（可用 include_binary:true 上传）' });
          continue;
        }
        files.push({ path: rel, content: buf.toString('base64'), encoding: 'base64', bytes: buf.length, mode: modeFor(stat) });
      } else {
        files.push({ path: rel, content: buf.toString('utf8'), bytes: buf.length, mode: modeFor(stat) });
      }
      if (files.length > maxFiles) {
        throw new UserError(`文件数超过上限 ${maxFiles}，请缩小目录、使用 include 过滤，或提高 max_files。`);
      }
    }
  }
  return { files, skipped };
}

/**
 * 基于 Git Data API 创建一次原子提交（供 gh_push_files / gh_push_dir 共用）。
 */
async function createCommit(ctx, { owner, repo, branch, message, entries, authorName, authorEmail, committerName, committerEmail }) {
  if (!Array.isArray(entries) || entries.length === 0) throw new UserError('没有可提交的文件条目');
  let target = branch;
  if (!target) {
    const { data: repoData } = await ctx.api({ path: `/repos/${owner}/${repo}` });
    target = repoData.default_branch;
  }
  const { data: ref } = await ctx.api({ path: `/repos/${owner}/${repo}/git/ref/heads/${target}` });
  const parentSha = ref.object && ref.object.sha;
  if (!parentSha) throw new UserError(`无法读取分支 ${target} 的 head`);

  const { data: parent } = await ctx.api({ path: `/repos/${owner}/${repo}/git/commits/${parentSha}` });
  const baseTree = parent.tree && parent.tree.sha;

  // base64 内容需先创建 blob，再在 tree 中引用其 sha
  const finalEntries = [];
  for (const entry of entries) {
    if (entry && entry.encoding === 'base64') {
      const { data: blob } = await ctx.api({
        method: 'POST',
        path: `/repos/${owner}/${repo}/git/blobs`,
        body: { content: entry.content, encoding: 'base64' },
      });
      finalEntries.push({ path: entry.path, mode: entry.mode || '100644', type: 'blob', sha: blob.sha });
    } else {
      finalEntries.push(entry);
    }
  }

  const { data: tree } = await ctx.api({
    method: 'POST',
    path: `/repos/${owner}/${repo}/git/trees`,
    body: { base_tree: baseTree, tree: finalEntries },
  });

  const commitBody = { message, tree: tree.sha, parents: [parentSha] };
  if (authorName && authorEmail) {
    commitBody.author = { name: authorName, email: authorEmail };
    commitBody.committer = { name: committerName || authorName, email: committerEmail || authorEmail };
  } else if (committerName && committerEmail) {
    commitBody.committer = { name: committerName, email: committerEmail };
  }
  const { data: commit } = await ctx.api({ method: 'POST', path: `/repos/${owner}/${repo}/git/commits`, body: commitBody });

  const { data: updated } = await ctx.api({
    method: 'PATCH',
    path: `/repos/${owner}/${repo}/git/refs/heads/${target}`,
    body: { sha: commit.sha, force: false },
  });

  return {
    branch: target,
    parent_sha: parentSha,
    commit_sha: commit.sha,
    commit_url: commit.html_url,
    files: entries.length,
    ref_sha: updated.object && updated.object.sha,
  };
}

function repoSummary(repo) {
  return {
    full_name: repo.full_name,
    name: repo.name,
    owner: repo.owner && repo.owner.login,
    private: repo.private,
    description: repo.description,
    default_branch: repo.default_branch,
    stargazers_count: repo.stargazers_count,
    forks_count: repo.forks_count,
    open_issues_count: repo.open_issues_count,
    language: repo.language,
    archived: repo.archived,
    updated_at: repo.updated_at,
    pushed_at: repo.pushed_at,
    clone_url: repo.clone_url,
    ssh_url: repo.ssh_url,
    html_url: repo.html_url,
    visibility: repo.visibility,
  };
}

module.exports = [
  {
    name: 'gh_repo_get',
    description: '获取单个仓库的详细信息。',
    inputSchema: {
      type: 'object',
      properties: { owner: { type: 'string' }, repo: { type: 'string' } },
      required: ['owner', 'repo'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { data } = await ctx.api({ path: `/repos/${str(args, 'owner', { required: true })}/${str(args, 'repo', { required: true })}` });
      return data;
    },
  },
  {
    name: 'gh_repo_list',
    description: '列出仓库：不填 owner 时列出当前登录用户的仓库；填 owner 时列出该用户/组织的公开仓库。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string', description: '用户名或组织名，留空则列出自己的仓库。' },
        type: { type: 'string', description: 'all/owner/public/private/member（仅自己仓库时有效）。' },
        sort: { type: 'string', description: 'created/updated/pushed/full_name。' },
        direction: { type: 'string', description: 'asc/desc。' },
        visibility: { type: 'string', description: 'all/public/private（自己的仓库时有效）。' },
        per_page: { type: 'number' },
        page: { type: 'number' },
      },
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const owner = str(args, 'owner');
      const path = owner ? `/users/${owner}/repos` : '/user/repos';
      const query = {
        type: str(args, 'type', { def: owner ? undefined : 'all' }),
        sort: str(args, 'sort'),
        direction: str(args, 'direction'),
        visibility: str(args, 'visibility'),
        per_page: num(args, 'per_page', { def: 30, min: 1, max: 100 }),
        page: num(args, 'page', { def: 1, min: 1 }),
      };
      const { data } = await ctx.api({ path, query });
      return { items: data.map(repoSummary), count: data.length };
    },
  },
  {
    name: 'gh_repo_create',
    description: '创建仓库。填 organization 时在组织下创建，否则在当前用户名下创建。',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        description: { type: 'string' },
        private: { type: 'boolean' },
        auto_init: { type: 'boolean', description: '是否自动创建 README 初始化。' },
        homepage: { type: 'string' },
        organization: { type: 'string', description: '组织名（可选）。' },
        topics: { type: 'array', items: { type: 'string' } },
      },
      required: ['name'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const organization = str(args, 'organization');
      const body = {
        name: str(args, 'name', { required: true }),
        description: str(args, 'description'),
        private: bool(args, 'private', false),
        auto_init: bool(args, 'auto_init', false),
        homepage: str(args, 'homepage'),
        topics: arr(args, 'topics'),
      };
      const path = organization ? `/orgs/${organization}/repos` : '/user/repos';
      const { data } = await ctx.api({ method: 'POST', path, body });
      return data;
    },
  },
  {
    name: 'gh_repo_update',
    description: '更新仓库设置（描述、可见性、归档、默认分支、功能开关、topics 等）。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        description: { type: 'string' },
        private: { type: 'boolean' },
        archived: { type: 'boolean' },
        topics: { type: 'array', items: { type: 'string' } },
        default_branch: { type: 'string' },
        has_issues: { type: 'boolean' },
        has_wiki: { type: 'boolean' },
        has_projects: { type: 'boolean' },
        homepage: { type: 'string' },
        allow_squash_merge: { type: 'boolean' },
        allow_merge_commit: { type: 'boolean' },
        allow_rebase_merge: { type: 'boolean' },
        delete_branch_on_merge: { type: 'boolean' },
      },
      required: ['owner', 'repo'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const body = {};
      for (const key of ['description', 'private', 'archived', 'topics', 'default_branch', 'has_issues', 'has_wiki', 'has_projects', 'homepage', 'allow_squash_merge', 'allow_merge_commit', 'allow_rebase_merge', 'delete_branch_on_merge']) {
        if (args[key] !== undefined) body[key] = args[key];
      }
      if (Object.keys(body).length === 0) throw new UserError('至少提供一个要修改的字段');
      const { data } = await ctx.api({
        method: 'PATCH',
        path: `/repos/${str(args, 'owner', { required: true })}/${str(args, 'repo', { required: true })}`,
        body,
      });
      return data;
    },
  },
  {
    name: 'gh_repo_delete',
    description: '删除仓库（需要 delete_repo 权限，操作不可恢复）。',
    inputSchema: {
      type: 'object',
      properties: { owner: { type: 'string' }, repo: { type: 'string' } },
      required: ['owner', 'repo'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const res = await ctx.api({ method: 'DELETE', path: `/repos/${str(args, 'owner', { required: true })}/${str(args, 'repo', { required: true })}` });
      return { ok: res.meta.status === 204, status: res.meta.status };
    },
  },
  {
    name: 'gh_repo_contents',
    description: '读取仓库目录或文件。path 为空时读取根目录；对文件默认返回解码后的文本内容（二进制文件只返回元数据）。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        path: { type: 'string', description: '文件或目录路径，留空为根目录。' },
        ref: { type: 'string', description: '分支、标签或 commit SHA。' },
        raw: { type: 'boolean', description: '为 true 时返回文件原始文本（不经过 base64）。' },
      },
      required: ['owner', 'repo'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const owner = str(args, 'owner', { required: true });
      const repo = str(args, 'repo', { required: true });
      const filePath = str(args, 'path', { def: '' });
      const ref = str(args, 'ref');
      const apiPath = `/repos/${owner}/${repo}/contents/${filePath.replace(/^\/+/, '')}`;
      if (bool(args, 'raw', false)) {
        const res = await ctx.api({ path: apiPath, query: { ref }, raw: true });
        return res.data;
      }
      const { data } = await ctx.api({ path: apiPath, query: { ref } });
      if (Array.isArray(data)) {
        return {
          type: 'dir',
          items: data.map((item) => pick(item, ['name', 'path', 'type', 'size', 'sha', 'download_url'])),
          count: data.length,
        };
      }
      const result = pick(data, ['name', 'path', 'sha', 'size', 'type', 'encoding', 'download_url', 'html_url', 'git_url']);
      if (data.type === 'file' && data.content && data.encoding === 'base64') {
        const buffer = Buffer.from(data.content, 'base64');
        if (buffer.includes(0)) {
          result.note = '二进制文件，未返回内容。可通过 raw=true 或 download_url 获取。';
        } else if (buffer.length > 200000) {
          result.note = `文件较大（${buffer.length} 字节），未内联返回；请使用 raw=true 或 download_url。`;
        } else {
          result.content = buffer.toString('utf8');
        }
      }
      return result;
    },
  },
  {
    name: 'gh_repo_write_file',
    description: '创建或更新仓库中的文件（提交到指定分支）。更新已有文件时必须提供其当前 sha（可先用 gh_repo_contents 获取）。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        path: { type: 'string', description: '文件路径，如 src/index.js' },
        content: { type: 'string', description: '文件内容（默认按 UTF-8 文本提交）。' },
        message: { type: 'string', description: '提交信息。' },
        branch: { type: 'string', description: '目标分支，默认仓库默认分支。' },
        sha: { type: 'string', description: '更新已有文件时必填，当前文件 blob sha。' },
        encoding: { type: 'string', description: 'content 的编码，默认 utf-8。' },
      },
      required: ['owner', 'repo', 'path', 'content', 'message'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const encoding = str(args, 'encoding', { def: 'utf-8' });
      const content = str(args, 'content', { required: true, allowEmpty: true });
      const body = {
        message: str(args, 'message', { required: true }),
        content: encoding === 'base64' ? content : Buffer.from(content, 'utf8').toString('base64'),
        branch: str(args, 'branch'),
        sha: str(args, 'sha'),
      };
      if (!body.branch) delete body.branch;
      if (!body.sha) delete body.sha;
      const { data } = await ctx.api({
        method: 'PUT',
        path: `/repos/${str(args, 'owner', { required: true })}/${str(args, 'repo', { required: true })}/contents/${str(args, 'path', { required: true }).replace(/^\/+/, '')}`,
        body,
      });
      return {
        path: data.content && data.content.path,
        content_sha: data.content && data.content.sha,
        commit_sha: data.commit && data.commit.sha,
        commit_url: data.commit && data.commit.html_url,
        message: data.commit && data.commit.message,
      };
    },
  },
  {
    name: 'gh_repo_delete_file',
    description: '删除仓库中的文件（必须提供文件当前 sha）。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        path: { type: 'string' },
        message: { type: 'string' },
        sha: { type: 'string' },
        branch: { type: 'string' },
      },
      required: ['owner', 'repo', 'path', 'message', 'sha'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const body = {
        message: str(args, 'message', { required: true }),
        sha: str(args, 'sha', { required: true }),
        branch: str(args, 'branch'),
      };
      if (!body.branch) delete body.branch;
      const { data } = await ctx.api({
        method: 'DELETE',
        path: `/repos/${str(args, 'owner', { required: true })}/${str(args, 'repo', { required: true })}/contents/${str(args, 'path', { required: true }).replace(/^\/+/, '')}`,
        body,
      });
      return {
        commit_sha: data.commit && data.commit.sha,
        commit_url: data.commit && data.commit.html_url,
        message: data.commit && data.commit.message,
      };
    },
  },
  {
    name: 'gh_branch_list',
    description: '列出仓库分支。',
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
        path: `/repos/${str(args, 'owner', { required: true })}/${str(args, 'repo', { required: true })}/branches`,
        query: { per_page: num(args, 'per_page', { def: 30, min: 1, max: 100 }), page: num(args, 'page', { def: 1, min: 1 }) },
      });
      return { items: data.map((b) => ({ name: b.name, sha: b.commit && b.commit.sha, protected: b.protected })), count: data.length };
    },
  },
  {
    name: 'gh_branch_create',
    description: '基于已有分支/提交创建新分支。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        name: { type: 'string', description: '新分支名。' },
        from: { type: 'string', description: '源分支名或 commit SHA。' },
      },
      required: ['owner', 'repo', 'name', 'from'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const owner = str(args, 'owner', { required: true });
      const repo = str(args, 'repo', { required: true });
      const from = str(args, 'from', { required: true });
      const { data: ref } = await ctx.api({ path: `/repos/${owner}/${repo}/git/ref/heads/${from}` }).catch(async () => {
        // from 可能是 SHA
        return ctx.api({ path: `/repos/${owner}/${repo}/commits/${from}` });
      });
      const sha = ref.object ? ref.object.sha : ref.sha;
      const { data } = await ctx.api({
        method: 'POST',
        path: `/repos/${owner}/${repo}/git/refs`,
        body: { ref: `refs/heads/${str(args, 'name', { required: true })}`, sha },
      });
      return data;
    },
  },
  {
    name: 'gh_push_files',
    description:
      '一次性批量提交多个文件到同一分支（等效于一次 git push 的原子提交，可整库写入/更新/删除）。基于 Git Data API：读取分支 head → 生成 tree → 创建 commit → 更新 ref。适合批量改动，避免逐文件产生多次 commit。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        branch: { type: 'string', description: '目标分支，默认仓库默认分支。' },
        message: { type: 'string', description: '提交信息。' },
        files: {
          type: 'array',
          description: '要提交的文件列表，每项 { path, content?, delete? }。delete=true 表示删除该路径。',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              content: { type: 'string', description: '文本内容。' },
              content_base64: { type: 'string', description: '二进制内容的 base64（自动创建 blob）。' },
              mode: { type: 'string', description: '文件模式，默认 100644；可执行用 100755。' },
              delete: { type: 'boolean' },
            },
            required: ['path'],
          },
        },
        author_name: { type: 'string', description: '可选提交作者名。' },
        author_email: { type: 'string', description: '可选提交作者邮箱。' },
        committer_name: { type: 'string', description: '可选提交者名（默认同作者）。' },
        committer_email: { type: 'string', description: '可选提交者邮箱。' },
      },
      required: ['owner', 'repo', 'message', 'files'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const owner = str(args, 'owner', { required: true });
      const repo = str(args, 'repo', { required: true });
      const message = str(args, 'message', { required: true });

      let files = args && args.files;
      if (typeof files === 'string') {
        try {
          files = JSON.parse(files);
        } catch {
          throw new UserError('files 必须是数组或 JSON 字符串');
        }
      }
      if (!Array.isArray(files) || files.length === 0) throw new UserError('files 必须是非空数组');
      const entries = files.map((f, i) => {
        if (!f || typeof f !== 'object' || !f.path) throw new UserError(`files[${i}] 缺少 path`);
        const path = String(f.path).replace(/^\/+/, '');
        if (path.split('/').includes('..') || path.includes('\\')) {
          throw new UserError(`files[${i}] path 非法：${f.path}`);
        }
        // L5：mode 白名单，拒绝符号链接(120000)/子模块(160000)/目录(040000)
        const mode = f.mode || '100644';
        if (!['100644', '100755'].includes(mode)) {
          throw new UserError(`files[${i}] mode 不允许：${mode}（仅 100644 / 100755）`);
        }
        if (f.delete) return { path, mode: '100644', type: 'blob', sha: null };
        if (f.content_base64 !== undefined && f.content_base64 !== null) {
          return { path, mode, type: 'blob', encoding: 'base64', content: String(f.content_base64) };
        }
        if (f.content === undefined || f.content === null) {
          throw new UserError(`files[${i}] 缺少 content 或 content_base64（如需删除请设 delete:true）`);
        }
        return { path, mode, type: 'blob', content: String(f.content) };
      });

      return createCommit(ctx, {
        owner,
        repo,
        message,
        branch: str(args, 'branch'),
        entries,
        authorName: str(args, 'author_name'),
        authorEmail: str(args, 'author_email'),
        committerName: str(args, 'committer_name'),
        committerEmail: str(args, 'committer_email'),
      });
    },
  },
  {
    name: 'gh_push_dir',
    description:
      '把本地目录递归读取后一次性整库推送到仓库分支（等效于整库 git push）。默认忽略 .git/node_modules/dist 等与密钥类文件（.env*、*.pem、id_rsa* 等），跳过二进制与超大文件；home 根/系统目录会被拒绝。可用 include 只推指定扩展名，用 dry_run 先预览。注意：本工具会读取本机文件，请确认目录范围。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        dir: { type: 'string', description: '本地目录绝对路径。' },
        branch: { type: 'string', description: '目标分支，默认仓库默认分支。' },
        message: { type: 'string', description: '提交信息。' },
        include: { type: 'string', description: '仅包含的扩展名，逗号分隔，如 .js,.ts,.md；留空=全部。' },
        exclude: { type: 'string', description: '额外忽略的目录/文件名，逗号分隔。' },
        max_files: { type: 'number', description: '文件数上限，默认 2000。' },
        max_file_size_kb: { type: 'number', description: '单文件大小上限（KB），默认 512。' },
        dry_run: { type: 'boolean', description: '为 true 时只返回将要提交的文件清单，不实际推送。' },
        include_binary: { type: 'boolean', description: '是否包含二进制文件（自动创建 blob），默认 false。' },
        author_name: { type: 'string' },
        author_email: { type: 'string' },
        committer_name: { type: 'string' },
        committer_email: { type: 'string' },
      },
      required: ['owner', 'repo', 'dir', 'message'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const owner = str(args, 'owner', { required: true });
      const repo = str(args, 'repo', { required: true });
      const message = str(args, 'message', { required: true });
      const dir = assertPushDirAllowed(str(args, 'dir', { required: true }));

      let stat;
      try {
        stat = fs.lstatSync(dir);
      } catch {
        throw new UserError(`本地目录不存在：${dir}`);
      }
      if (stat.isSymbolicLink()) throw new UserError(`拒绝整库推送符号链接目录：${dir}`);
      if (!stat.isDirectory()) throw new UserError(`不是目录：${dir}`);

      const includeExts = (arr(args, 'include') || []).map((e) => e.toLowerCase());
      const excludeNames = new Set(arr(args, 'exclude') || []);
      const maxFiles = num(args, 'max_files', { def: 2000, min: 1, max: 10000 });
      const maxFileSizeKb = num(args, 'max_file_size_kb', { def: 512, min: 1, max: 10240 });
      const includeBinary = bool(args, 'include_binary', false);

      const { files, skipped } = collectLocalFiles(dir, { includeExts, excludeNames, maxFiles, maxFileSizeKb, includeBinary });
      if (!files.length) throw new UserError('目录中没有可提交的文本文件（可能都被忽略或属于二进制）。');

      const totalBytes = files.reduce((sum, f) => sum + f.bytes, 0);
      const entries = files.map((f) => (f.encoding === 'base64'
        ? { path: f.path, mode: f.mode, type: 'blob', encoding: 'base64', content: f.content }
        : { path: f.path, mode: f.mode, type: 'blob', content: f.content }));
      const branch = str(args, 'branch');
      const dryRun = bool(args, 'dry_run', false);

      if (dryRun) {
        return {
          dry_run: true,
          branch: branch || '(默认分支)',
          files: entries.length,
          total_bytes: totalBytes,
          skipped_count: skipped.length,
          skipped: skipped.slice(0, 50),
          paths: entries.slice(0, 200).map((e) => e.path),
        };
      }

      const result = await createCommit(ctx, {
        owner,
        repo,
        message,
        branch,
        entries,
        authorName: str(args, 'author_name'),
        authorEmail: str(args, 'author_email'),
        committerName: str(args, 'committer_name'),
        committerEmail: str(args, 'committer_email'),
      });
      return {
        ...result,
        total_bytes: totalBytes,
        skipped_count: skipped.length,
        skipped: skipped.slice(0, 50),
      };
    },
  },
  {
    name: 'gh_commit_list',
    description: '列出仓库提交记录（可按分支/SHA、文件路径过滤）。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        sha: { type: 'string', description: '分支名或 commit SHA。' },
        path: { type: 'string', description: '只统计该路径下的提交。' },
        per_page: { type: 'number' },
        page: { type: 'number' },
      },
      required: ['owner', 'repo'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { data } = await ctx.api({
        path: `/repos/${str(args, 'owner', { required: true })}/${str(args, 'repo', { required: true })}/commits`,
        query: {
          sha: str(args, 'sha'),
          path: str(args, 'path'),
          per_page: num(args, 'per_page', { def: 30, min: 1, max: 100 }),
          page: num(args, 'page', { def: 1, min: 1 }),
        },
      });
      return {
        items: data.map((c) => ({
          sha: c.sha,
          message: c.commit && c.commit.message,
          author: c.commit && c.commit.author && c.commit.author.name,
          date: c.commit && c.commit.author && c.commit.author.date,
          html_url: c.html_url,
        })),
        count: data.length,
      };
    },
  },
  {
    name: 'gh_branch_delete',
    description: '删除分支（常用于合并后清理特性分支）；默认分支或受保护分支会删除失败。',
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
      const res = await ctx.api({ method: 'DELETE', path: `/repos/${owner}/${repo}/git/refs/heads/${branch}` });
      return { ok: res.meta.status >= 200 && res.meta.status < 300, branch, status: res.meta.status };
    },
  },
];
