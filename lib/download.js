'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const tls = require('node:tls');
const { URL } = require('node:url');
const dns = require('node:dns').promises;
const crypto = require('node:crypto');
const { isPrivateOrLoopbackHost, assertDownloadTarget } = require('./security');

// 通用"分块 Range + 断点续传 + 重试"下载器，专为慢速/不稳定/会缓冲大响应的网络设计：
// - 采用固定大小 Range 分块，逐块写盘到偏移位置；内存恒定（仅一块大小）。
// - 每块失败/空闲超时自动重试（续传不受影响，因为按偏移写入）。
// - 首先用极小的 Range(0-0) 探测总大小与服务端是否支持 Range；
//   若服务端忽略 Range（返回 200），则退化为一次性流式下载。
// - 自动跟随重定向；跨域不携带任何认证头（SAS/JWT 已在 URL 上）。
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '0.0.0.0']);
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024 * 1024; // 总字节上限默认 2GiB，可用 GITHUB_DOWNLOAD_MAX_BYTES 调整

function allowPrivate() {
  return ['1', 'true', 'yes'].includes(String(process.env.GITHUB_DOWNLOAD_ALLOW_PRIVATE || '').toLowerCase());
}

/**
 * M6：下载/重定向目标校验。
 * - 强制 https（镜像主机与显式允许私网的本地调试除外）；
 * - 私网/loopback/链路本地地址拦截（防 SSRF 读内网）；
 * - 无代理时做 DNS 解析检查，防域名重绑定到私网（代理模式由代理解析，跳过）。
 * 预签名直链域名（*.blob.core.windows.net、*.githubusercontent.com 等）均为公网 https，天然放行。
 */
async function assertDownloadUrl(u, { mirrorHost = null, viaProxy = false } = {}) {
  if (u.username || u.password) throw new Error('下载地址不得包含用户名/密码');
  const host = u.hostname.toLowerCase();
  const isMirror = mirrorHost && host === mirrorHost;
  if (u.protocol !== 'https:' && !(isMirror || allowPrivate())) {
    throw new Error(`拒绝非 https 下载地址：${u.protocol}//${u.host}`);
  }
  if (isPrivateOrLoopbackHost(host) && !allowPrivate()) {
    throw new Error(`拒绝下载私网/本地地址：${host}`);
  }
  if (!viaProxy && !allowPrivate() && !/^\d+\.\d+\.\d+\.\d+$/.test(host) && !host.includes(':')) {
    try {
      const records = await dns.lookup(host, { all: true });
      if (records.some((r) => isPrivateOrLoopbackHost(r.address))) {
        throw new Error(`下载域名解析到私网地址，已拒绝：${host}`);
      }
    } catch (e) {
      if (e && /私网/.test(e.message)) throw e;
      // 解析失败交给后续请求报错，不在此拦截
    }
  }
}

// 读取下载/请求代理：优先 GITHUB_DOWNLOAD_PROXY，其次标准的 HTTPS_PROXY/HTTP_PROXY（含大小写）
function parseProxy() {
  const raw = process.env.GITHUB_DOWNLOAD_PROXY || process.env.HTTPS_PROXY || process.env.https_proxy
    || process.env.HTTP_PROXY || process.env.http_proxy;
  if (!raw) return null;
  try {
    const u = new URL(raw.includes('://') ? raw : `http://${raw}`);
    const auth = u.username
      ? 'Basic ' + Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password || '')}`).toString('base64')
      : null;
    return { host: u.hostname, port: Number(u.port) || (u.protocol === 'https:' ? 443 : 80), auth };
  } catch {
    return null;
  }
}

function proxyAuthHeader(proxy) {
  return proxy && proxy.auth ? { 'Proxy-Authorization': proxy.auth } : {};
}

// 单次 GET（带重定向跟随）。配置代理时：http 目标走"绝对地址转发"，https 目标走 CONNECT 隧道。
function rawGet(u, headers, idleTimeoutMs, proxy) {
  return new Promise((resolve, reject) => {
    const finalHeaders = { 'User-Agent': 'codearts-github-connector', ...headers };
    const useProxy = proxy && !LOCAL_HOSTS.has(u.hostname);

    if (!useProxy) {
      const mod = u.protocol === 'http:' ? http : https;
      const req = mod.get(u, { headers: finalHeaders }, resolve);
      req.setTimeout(idleTimeoutMs, () => req.destroy(new Error(`下载空闲超时（${idleTimeoutMs}ms 无数据）`)));
      req.on('error', reject);
      return;
    }

    if (u.protocol === 'http:') {
      const req = http.request({
        host: proxy.host,
        port: proxy.port,
        method: 'GET',
        path: u.href,
        headers: { Host: u.host, ...finalHeaders, ...proxyAuthHeader(proxy) },
      }, resolve);
      req.setTimeout(idleTimeoutMs, () => req.destroy(new Error(`下载空闲超时（${idleTimeoutMs}ms 无数据）`)));
      req.on('error', reject);
      req.end();
      return;
    }

    // https 目标：先 CONNECT 建隧道，再在 socket 上做 TLS
    const target = `${u.hostname}:${u.port || 443}`;
    const creq = http.request({
      host: proxy.host,
      port: proxy.port,
      method: 'CONNECT',
      path: target,
      headers: { Host: target, ...proxyAuthHeader(proxy) },
    });
    creq.on('connect', (cres, socket) => {
      if ((cres.statusCode || 0) !== 200) {
        socket.destroy();
        return reject(new Error(`代理 CONNECT 失败：HTTP ${cres.statusCode}`));
      }
      const req = https.request({
        host: u.hostname,
        port: Number(u.port) || 443,
        path: `${u.pathname}${u.search || ''}`,
        method: 'GET',
        headers: finalHeaders,
        agent: false,
        createConnection: () => tls.connect({ socket, servername: u.hostname }),
      }, resolve);
      req.setTimeout(idleTimeoutMs, () => req.destroy(new Error(`下载空闲超时（${idleTimeoutMs}ms 无数据）`)));
      req.on('error', reject);
      req.end();
    });
    creq.on('error', reject);
    creq.end();
  });
}

function requestOnce(finalUrl, headers, idleTimeoutMs, maxRedirects = 8, mirrorHost = null) {
  const proxy = parseProxy();
  return new Promise((resolve, reject) => {
    let redirects = 0;
    const go = async (currentUrl) => {
      let u;
      try {
        u = new URL(currentUrl);
      } catch {
        return reject(new Error(`无效的下载地址：${currentUrl}`));
      }
      try {
        await assertDownloadUrl(u, { mirrorHost, viaProxy: Boolean(proxy) });
      } catch (e) {
        return reject(e);
      }
      rawGet(u, headers, idleTimeoutMs, proxy).then((res) => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          redirects += 1;
          if (redirects > maxRedirects) return reject(new Error('下载重定向次数过多'));
          return go(new URL(res.headers.location, currentUrl).toString());
        }
        resolve(res);
      }).catch(reject);
    };
    go(finalUrl);
  });
}

function readAll(res, maxBytes = Infinity) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let len = 0;
    res.on('data', (c) => {
      len += c.length;
      if (len > maxBytes) {
        res.destroy();
        reject(new Error(`下载分块超过上限 ${maxBytes} 字节，已中断`));
        return;
      }
      chunks.push(c);
    });
    res.on('end', () => resolve(Buffer.concat(chunks, len)));
    res.on('error', reject);
  });
}

function parseTotal(contentRange) {
  // e.g. "bytes 0-1048575/102959741"
  if (!contentRange) return null;
  const m = /\/(\d+)\s*$/.exec(contentRange);
  return m ? Number(m[1]) : null;
}

async function downloadUrlToFile(url, outPath, opts = {}) {
  const idleTimeoutMs = Number(opts.idleTimeoutMs || process.env.GITHUB_DOWNLOAD_IDLE_TIMEOUT_MS || 120000);
  const chunkSize = Number(opts.chunkSizeBytes || process.env.GITHUB_DOWNLOAD_CHUNK_BYTES || 512 * 1024);
  const maxRetries = Number(opts.maxRetries || 6);
  const MIN_CHUNK = 64 * 1024;
  const mirror = opts.mirror || getMirror();
  const startUrl = applyMirror(url, mirror);
  let mirrorHost = null;
  try { mirrorHost = mirror ? new URL(mirror).hostname.toLowerCase() : null; } catch { /* ignore */ }
  const maxBytes = Number(opts.maxBytes || process.env.GITHUB_DOWNLOAD_MAX_BYTES || DEFAULT_MAX_BYTES);
  // H3：落盘目标校验（敏感路径/符号链接/已存在需显式 overwrite）
  const resolved = assertDownloadTarget(outPath, { overwrite: Boolean(opts.overwrite) });
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  // 随机临时名 + O_EXCL，预置符号链接无法跟随
  const tmp = `${resolved}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.part`;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // 1) 探测：极小 Range 取总大小、判断是否支持 Range
  let total = null;
  let supportsRange = true;
  try {
    const probe = await requestOnce(startUrl, { Range: 'bytes=0-0' }, idleTimeoutMs, 8, mirrorHost);
    if (probe.statusCode === 206) {
      total = parseTotal(probe.headers['content-range']);
      probe.resume();
    } else if (probe.statusCode === 200) {
      supportsRange = false; // 服务端忽略 Range
      total = Number(probe.headers['content-length']) || null;
      probe.resume();
    } else {
      probe.resume();
      throw new Error(`下载失败：HTTP ${probe.statusCode}`);
    }
  } catch (e) {
    // 探测失败，直接尝试流式
    supportsRange = false;
  }

  if (total != null && total > maxBytes) {
    throw new Error(`文件大小 ${total} 超过下载上限 ${maxBytes} 字节（可用 GITHUB_DOWNLOAD_MAX_BYTES 调整）`);
  }

  // 2) 不支持 Range：一次性流式下载
  if (!supportsRange) {
    const res = await requestOnce(startUrl, {}, Math.max(idleTimeoutMs, 300000), 8, mirrorHost);
    if (res.statusCode !== 200 && res.statusCode !== 206) {
      res.resume();
      throw Object.assign(new Error(`下载失败：HTTP ${res.statusCode}`), { status: res.statusCode });
    }
    const ws = fs.createWriteStream(tmp, { flags: 'wx', mode: 0o600 });
    let bytes = 0;
    res.on('data', (c) => {
      bytes += c.length;
      if (bytes > maxBytes) {
        res.destroy();
        ws.destroy();
      }
    });
    try {
      await new Promise((resolve, reject) => {
        res.on('error', reject);
        ws.on('error', reject);
        ws.on('finish', resolve);
        res.pipe(ws);
      });
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      if (bytes > maxBytes) throw new Error(`下载超过上限 ${maxBytes} 字节，已中断`);
      throw e;
    }
    if (bytes > maxBytes) {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      throw new Error(`下载超过上限 ${maxBytes} 字节，已中断`);
    }
    assertDownloadTarget(resolved, { overwrite: Boolean(opts.overwrite) });
    fs.renameSync(tmp, resolved);
    return { path: resolved, bytes, status: res.statusCode };
  }

  // 3) 分块续传下载
  const fd = fs.openSync(tmp, 'wx', 0o600);
  let offset = 0;
  let cur = chunkSize; // 当前块大小，遇顽固失败会自适应缩小
  let stallStreak = 0; // 连续"零进展"的块失败计数；偶发慢块不计入，避免误杀
  try {
    while (offset < total) {
      const end = Math.min(offset + cur - 1, total - 1);
      let ok = false;
      let lastErr;
      for (let attempt = 1; attempt <= maxRetries && !ok; attempt += 1) {
        try {
          const res = await requestOnce(startUrl, { Range: `bytes=${offset}-${end}` }, idleTimeoutMs, 8, mirrorHost);
          if (res.statusCode !== 206 && !(res.statusCode === 200 && offset === 0)) {
            res.resume();
            throw new Error(`分块请求 HTTP ${res.statusCode}`);
          }
          const buf = await readAll(res, end - offset + 1);
          const expected = end - offset + 1;
          if (buf.length !== expected) {
            throw new Error(`分块长度不符：期望 ${expected} 实得 ${buf.length}`);
          }
          fs.writeSync(fd, buf, 0, buf.length, offset);
          offset += buf.length;
          ok = true;
          stallStreak = 0;
        } catch (e) {
          lastErr = e;
          if (attempt < maxRetries) await sleep(Math.min(1000 * attempt, 5000));
        }
      }
      if (!ok) {
        // 有些代理/网关对单块体积敏感（块太大就缓冲卡死）：缩小块大小重试同一偏移
        if (cur > MIN_CHUNK) {
          cur = Math.max(MIN_CHUNK, Math.floor(cur / 2));
          continue;
        }
        // 已到最小块仍失败：允许偶发慢块/瞬断（传输其实未中断），累积过多才放弃
        stallStreak += 1;
        if (stallStreak >= 12) {
          throw new Error(`分块下载失败（偏移 ${offset}/${total}）：${lastErr && lastErr.message}`);
        }
        await sleep(2000);
        continue;
      }
    }
  } finally {
    fs.closeSync(fd);
  }

  const size = fs.statSync(tmp).size;
  if (total != null && size !== total) {
    try { fs.unlinkSync(tmp); } catch {}
    throw new Error(`下载不完整：期望 ${total} 实得 ${size}`);
  }
  assertDownloadTarget(resolved, { overwrite: Boolean(opts.overwrite) });
  fs.renameSync(tmp, resolved);
  return { path: resolved, bytes: size, status: 206 };
}

// 镜像加速：GITHUB_DOWNLOAD_MIRROR（如 https://gh-proxy.com/ 或 https://ghfast.top/）
// 仅对 github.com / raw.githubusercontent.com / codeload / objects 这类公开直链生效；
// 对象存储的预签名 SAS（release-assets、blob.core.windows.net）不加前缀。
function getMirror() {
  const m = process.env.GITHUB_DOWNLOAD_MIRROR;
  if (!m) return null;
  return m.replace(/\/+$/, '') + '/';
}

function applyMirror(url, mirror) {
  if (!mirror) return url;
  if (!/^https?:\/\/(github\.com|raw\.githubusercontent\.com|codeload\.github\.com|objects\.githubusercontent\.com)/i.test(url)) {
    return url;
  }
  return mirror.replace(/\/+$/, '') + '/' + url;
}

module.exports = { downloadUrlToFile, getMirror, applyMirror, assertDownloadUrl, readAll };
