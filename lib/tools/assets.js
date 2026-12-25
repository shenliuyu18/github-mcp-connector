'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { str, num, bool, UserError } = require('../util');
const { isSecretPath, safeWriteFileSync } = require('../security');
const { downloadUrlToFile, getMirror } = require('../download');

function readLocalFile(filePath) {
  const resolved = path.resolve(filePath);
  // H4：密钥类文件禁止上传（含符号链接指向的真实路径）
  let real = resolved;
  try { real = fs.realpathSync(resolved); } catch { /* 不存在时下方报错 */ }
  if (isSecretPath(resolved) || isSecretPath(real)) {
    throw new UserError(`拒绝上传密钥类文件：${resolved}`);
  }
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new UserError(`本地文件不存在：${resolved}`);
  }
  if (!stat.isFile()) throw new UserError(`不是文件：${resolved}`);
  return { resolved, buffer: fs.readFileSync(resolved), size: stat.size };
}

function writeLocalFile(outPath, buffer, overwrite) {
  return safeWriteFileSync(outPath, buffer, { overwrite: Boolean(overwrite) });
}

module.exports = [
  {
    name: 'gh_release_upload_asset',
    description: '上传本地文件作为 Release 资产（支持任意二进制，如 zip/jar/安装包）。密钥类文件（.env/*.pem/id_rsa 等）会被拒绝。',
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
    description: '下载 Release 资产到本地文件（写本地文件，非只读）。目标已存在默认拒绝覆盖，需 overwrite:true。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        asset_id: { type: 'number' },
        out_path: { type: 'string', description: '本地保存路径（含文件名）。敏感路径/符号链接会被拒绝。' },
        overwrite: { type: 'boolean', description: '目标已存在时是否覆盖，默认 false（拒绝覆盖）。' },
      },
      required: ['owner', 'repo', 'asset_id', 'out_path'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const owner = str(args, 'owner', { required: true });
      const repo = str(args, 'repo', { required: true });
      const assetId = num(args, 'asset_id', { required: true, min: 1 });
      const outPath = str(args, 'out_path', { required: true });

      // 若配置了镜像加速（GITHUB_DOWNLOAD_MIRROR）：优先用公开下载直链 + 镜像，无需走 API 302
      const mirror = getMirror();
      if (mirror) {
        try {
          const meta = await ctx.api({ path: `/repos/${owner}/${repo}/releases/assets/${assetId}`, accept: 'application/vnd.github+json' });
          const bdu = meta && meta.data && meta.data.browser_download_url;
          if (bdu) {
            const r = await downloadUrlToFile(bdu, outPath, { mirror, overwrite: bool(args, 'overwrite', false) });
            return { path: r.path, bytes: r.bytes, via: 'mirror' };
          }
        } catch (e) {
          // 镜像失败：回退到直连
        }
      }

      // 第一步：用 octet-stream 向资产端点请求。GitHub 会返回 302，Location 指向
      // release-assets.githubusercontent.com 的预签名直链（若直接 200 则已拿到二进制）。
      const first = await ctx.api({
        path: `/repos/${owner}/${repo}/releases/assets/${assetId}`,
        accept: 'application/octet-stream',
        binary: true,
        redirect: 'manual',
      });
      const location = first.meta && first.meta.location;
      if (location) {
        // 直链：流式/分块写盘（慢速持续下载不被总超时打断、内存恒定、跨域不带 Authorization）
        const r = await downloadUrlToFile(location, outPath, { overwrite: bool(args, 'overwrite', false) });
        return { path: r.path, bytes: r.bytes };
      }
      if (!first.data) throw new UserError('资产下载失败：GitHub 未返回下载直链。');
      const out = writeLocalFile(outPath, first.data, bool(args, 'overwrite', false));
      return { path: out, bytes: first.data.length };
    },
  },
  {
    name: 'gh_actions_artifact_download',
    description: '下载 Actions 构建产物（zip）到本地文件（写本地文件，非只读）。目标已存在默认拒绝覆盖，需 overwrite:true。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        artifact_id: { type: 'number' },
        out_path: { type: 'string', description: '本地保存路径（建议 .zip）。敏感路径/符号链接会被拒绝。' },
        overwrite: { type: 'boolean', description: '目标已存在时是否覆盖，默认 false（拒绝覆盖）。' },
      },
      required: ['owner', 'repo', 'artifact_id', 'out_path'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const owner = str(args, 'owner', { required: true });
      const repo = str(args, 'repo', { required: true });
      const artifactId = num(args, 'artifact_id', { required: true, min: 1 });
      const outPath = str(args, 'out_path', { required: true });
      const overwrite = bool(args, 'overwrite', false);
      try {
        // 第一步：向 GitHub 制品端点请求（必须只接受 JSON，否则 GitHub 回 415），
        // 该端点返回 302，Location 指向 Azure Blob 的预签名直链。
        const first = await ctx.api({
          path: `/repos/${owner}/${repo}/actions/artifacts/${artifactId}/zip`,
          accept: 'application/json',
          redirect: 'manual',
        });
        const location = first.meta && first.meta.location;
        if (location) {
          // 直链（Azure Blob SAS）：并发分块写盘；不带 Authorization
          const r = await downloadUrlToFile(location, outPath, { overwrite });
          return { path: r.path, bytes: r.bytes, via: r.via || 'direct' };
        }
        if (!first.data) throw new UserError('制品下载失败：GitHub 未返回下载直链。');
        const out = writeLocalFile(outPath, first.data, overwrite);
        return { path: out, bytes: first.data.length, via: 'direct' };
      } catch (directErr) {
        // 兜底：nightly.link 公开直链（仅公开仓库；该服务偶有 500/504，
        // 只作失败兜底不作主路）。GITHUB_ARTIFACT_NIGHTLY_FALLBACK=0 可关。
        if (process.env.GITHUB_ARTIFACT_NIGHTLY_FALLBACK === '0') throw directErr;
        try {
          const meta = await ctx.api({ path: `/repos/${owner}/${repo}/actions/artifacts/${artifactId}` });
          const name = meta && meta.data && meta.data.name;
          const runId = meta && meta.data && meta.data.workflow_run && meta.data.workflow_run.id;
          const expectedSize = meta && meta.data && meta.data.size_in_bytes;
          if (!name || !runId) throw directErr;
          const url = `https://nightly.link/${owner}/${repo}/actions/runs/${runId}/${encodeURIComponent(name)}.zip`;
          const r = await downloadUrlToFile(url, outPath, { overwrite });
          if (expectedSize && r.bytes !== expectedSize) {
            try { fs.unlinkSync(r.path); } catch { /* ignore */ }
            throw new Error(`nightly.link 下载大小不符：期望 ${expectedSize} 实得 ${r.bytes}`);
          }
          return { path: r.path, bytes: r.bytes, via: 'nightly.link' };
        } catch {
          throw directErr;
        }
      }
    },
  },
];