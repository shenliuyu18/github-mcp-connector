'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { str, num, UserError } = require('../util');

function readLocalFile(filePath) {
  const resolved = path.resolve(filePath);
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new UserError(`本地文件不存在：${resolved}`);
  }
  if (!stat.isFile()) throw new UserError(`不是文件：${resolved}`);
  return { resolved, buffer: fs.readFileSync(resolved), size: stat.size };
}

function writeLocalFile(outPath, buffer) {
  const resolved = path.resolve(outPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, buffer);
  return resolved;
}

module.exports = [
  {
    name: 'gh_release_upload_asset',
    description: '上传本地文件作为 Release 资产（支持任意二进制，如 zip/jar/安装包）。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        release_id: { type: 'number' },
        file_path: { type: 'string', description: '本地文件绝对路径。' },
        name: { type: 'string', description: '资产名，默认取文件名。' },
        label: { type: 'string', description: '资产标签（可选）。' },
        content_type: { type: 'string', description: 'MIME 类型，默认 application/octet-stream。' },
      },
      required: ['owner', 'repo', 'release_id', 'file_path'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const owner = str(args, 'owner', { required: true });
      const repo = str(args, 'repo', { required: true });
      const releaseId = num(args, 'release_id', { required: true, min: 1 });
      const { resolved, buffer, size } = readLocalFile(str(args, 'file_path', { required: true }));

      const { data: release } = await ctx.api({ path: `/repos/${owner}/${repo}/releases/${releaseId}` });
      const uploadUrl = String((release && release.upload_url) || '').replace(/\{.*\}$/, '');
      if (!uploadUrl) throw new UserError('Release 未返回 upload_url');

      const name = str(args, 'name') || path.basename(resolved);
      const query = new URLSearchParams({ name });
      const label = str(args, 'label');
      if (label) query.set('label', label);
      const url = `${uploadUrl}?${query.toString()}`;

      const { data } = await ctx.api({
        method: 'POST',
        path: url,
        body: buffer,
        headers: { 'Content-Type': str(args, 'content_type') || 'application/octet-stream' },
      });
      return {
        id: data.id,
        name: data.name,
        size: data.size || size,
        url: data.browser_download_url,
        local_path: resolved,
      };
    },
  },
  {
    name: 'gh_release_download_asset',
    description: '下载 Release 资产到本地文件。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        asset_id: { type: 'number' },
        out_path: { type: 'string', description: '本地保存路径（含文件名）。' },
      },
      required: ['owner', 'repo', 'asset_id', 'out_path'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const owner = str(args, 'owner', { required: true });
      const repo = str(args, 'repo', { required: true });
      const assetId = num(args, 'asset_id', { required: true, min: 1 });
      const { data } = await ctx.api({
        path: `/repos/${owner}/${repo}/releases/assets/${assetId}`,
        accept: 'application/octet-stream',
        binary: true,
      });
      const out = writeLocalFile(str(args, 'out_path', { required: true }), data);
      return { path: out, bytes: data.length };
    },
  },
  {
    name: 'gh_actions_artifact_download',
    description: '下载 Actions 构建产物（zip）到本地文件。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        artifact_id: { type: 'number' },
        out_path: { type: 'string', description: '本地保存路径（建议 .zip）。' },
      },
      required: ['owner', 'repo', 'artifact_id', 'out_path'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const owner = str(args, 'owner', { required: true });
      const repo = str(args, 'repo', { required: true });
      const artifactId = num(args, 'artifact_id', { required: true, min: 1 });
      const { data } = await ctx.api({
        path: `/repos/${owner}/${repo}/actions/artifacts/${artifactId}/zip`,
        accept: 'application/octet-stream',
        binary: true,
      });
      const out = writeLocalFile(str(args, 'out_path', { required: true }), data);
      return { path: out, bytes: data.length };
    },
  },
];