'use strict';

/**
 * 共享安全校验：路径编码、密钥文件识别、敏感落盘路径、私网地址判断等。
 * 零依赖；所有校验失败抛 UserError（或返回布尔供调用方决定）。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { UserError } = require('./util');

// ---------- API 路径编码（M4） ----------

/** 单个路径段编码：先尝试解码避免双重编码，`.`/`..` 段强制转义防穿越。 */
function encodeSegment(seg) {
  const s = String(seg);
  if (s === '.' || s === '..') return s.split('').map(() => '%2E').join('');
  let decoded = s;
  try {
    decoded = decodeURIComponent(s);
  } catch {
    /* 含裸 % 等非法序列时按原文编码 */
  }
  return encodeURIComponent(decoded);
}

/** 逐段编码 API 路径（保留 / 分隔与已有 query 的 ? 之后部分由调用方处理）。 */
function encodeApiPath(p) {
  const [pathname, ...rest] = String(p).split('?');
  const encoded = pathname.split('/').map(encodeSegment).join('/');
  return rest.length ? `${encoded}?${rest.join('?')}` : encoded;
}

/** owner/repo 字符集校验（GitHub 命名规则的宽松版）。 */
function assertOwnerRepo(owner, repo) {
  const ok = (v) => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(v) && !v.includes('..');
  if (owner !== undefined && !ok(owner)) throw new UserError(`owner 名称非法：${owner}`);
  if (repo !== undefined && !ok(repo)) throw new UserError(`repo 名称非法：${repo}`);
}

// ---------- 主机 / URL 校验（H2 / M6） ----------

function isPrivateOrLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  // IPv4 字面量
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    return false;
  }
  // IPv6 字面量：回环 / 链路本地 / 唯一本地
  if (h.includes(':')) {
    if (h === '::1' || h === '::') return true;
    if (/^fe[89ab]/.test(h) || /^f[cd]/.test(h)) return true;
    if (h.startsWith('::ffff:')) return isPrivateOrLoopbackHost(h.slice(7));
  }
  return false;
}

function isLocalhostHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1';
}

/** 校验部署者/用户给出的主机名格式（防路径/凭据注入）。返回小写主机名。 */
function assertValidHostname(host, label = 'host') {
  const h = String(host || '').trim().toLowerCase();
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(:\d{1,5})?$/.test(h) &&
      !isLocalhostHost(h.replace(/:\d+$/, ''))) {
    throw new UserError(`${label} 主机名非法：${host}`);
  }
  return h;
}

// ---------- 密钥文件识别（H4） ----------

const SECRET_FILE_PATTERNS = [
  /^\.env($|\..*)/i, // .env / .env.local 等（.env.example 等模板在下方放行）
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)($|\..*)/i,
  /^\.npmrc$/i,
  /^\.pypirc$/i,
  /^\.netrc$/i,
  /^credentials.*\.json$/i,
  /^.*-credentials\.json$/i,
  /^service-account.*\.json$/i,
  /^\.aws$/i,
  /^auth\.json$/i,
  /^auth\.salt$/i,
  /\.keystore$/i,
  /^.*_rsa$/i,
];
const SECRET_FILE_ALLOW = [/^\.env\.(example|sample|template|dist)$/i, /\.pub$/i];

function isSecretFilename(name) {
  const base = path.basename(String(name || ''));
  if (SECRET_FILE_ALLOW.some((re) => re.test(base))) return false;
  return SECRET_FILE_PATTERNS.some((re) => re.test(base));
}

const SECRET_DIRS = new Set(['.ssh', '.aws', '.gnupg', '.kube', '.docker']);
function isSecretPath(p) {
  const parts = String(p || '').split(/[\\/]/).filter(Boolean);
  if (parts.some((part) => SECRET_DIRS.has(part.toLowerCase()))) return true;
  return isSecretFilename(parts[parts.length - 1] || '');
}

// ---------- 敏感落盘路径（H3） ----------

const SENSITIVE_BASENAMES = new Set([
  'authorized_keys', 'known_hosts', 'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519',
  '.bashrc', '.zshrc', '.profile', '.bash_profile', '.zprofile', '.bash_login',
  '.zshenv', '.zlogin', '.config.fish', 'config.fish', '.gitconfig', '.npmrc',
  '.netrc', 'credentials', 'shadow', 'passwd', 'sudoers',
]);
const SENSITIVE_DIRS = new Set(['.ssh', '.aws', '.gnupg', '.kube']);
const SYSTEM_PREFIXES = ['/etc', '/usr', '/bin', '/sbin', '/boot', '/sys', '/proc', '/dev', '/var/lib', '/var/spool/cron'];

function assertSafeOutPath(outPath) {
  const resolved = path.resolve(String(outPath));
  const parts = resolved.split(path.sep).filter(Boolean);
  const base = path.basename(resolved);
  if (SENSITIVE_BASENAMES.has(base.toLowerCase())) {
    throw new UserError(`拒绝写入敏感文件：${resolved}`);
  }
  if (parts.some((part) => SENSITIVE_DIRS.has(part.toLowerCase()))) {
    throw new UserError(`拒绝写入敏感目录：${resolved}`);
  }
  if (process.platform !== 'win32') {
    const lower = resolved.toLowerCase();
    if (SYSTEM_PREFIXES.some((p) => lower === p || lower.startsWith(`${p}/`))) {
      throw new UserError(`拒绝写入系统目录：${resolved}`);
    }
    // crontab / autostart 等持久化位置
    if (/(^|\/)(\.config\/autostart|LaunchAgents|LaunchDaemons)(\/|$)/.test(resolved)) {
      throw new UserError(`拒绝写入自启动目录：${resolved}`);
    }
  } else if (/^[a-z]:\\(windows|program files|programdata)\\/i.test(resolved)) {
    throw new UserError(`拒绝写入系统目录：${resolved}`);
  }
  return resolved;
}

/**
 * 安全落盘：目标为符号链接时拒绝；已存在且未显式 overwrite 时拒绝；
 * 先写同目录 O_EXCL 随机临时文件，再 rename（不跟随符号链接）。
 */
function safeWriteFileSync(outPath, buffer, { overwrite = false } = {}) {
  const resolved = assertSafeOutPath(outPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  let st = null;
  try {
    st = fs.lstatSync(resolved);
  } catch {
    /* 不存在 */
  }
  if (st && st.isSymbolicLink()) throw new UserError(`拒绝写入符号链接目标：${resolved}`);
  if (st && !overwrite) {
    throw new UserError(`文件已存在：${resolved}。如需覆盖请显式传 overwrite:true。`);
  }
  const tmp = path.join(
    path.dirname(resolved),
    `.${path.basename(resolved)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
  );
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    fs.writeSync(fd, buffer);
    fs.closeSync(fd);
  } catch (e) {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
  fs.renameSync(tmp, resolved);
  return resolved;
}

/** 下载前检查目标：敏感路径/符号链接/已存在未授权覆盖。返回解析后路径。 */
function assertDownloadTarget(outPath, { overwrite = false } = {}) {
  const resolved = assertSafeOutPath(outPath);
  let st = null;
  try {
    st = fs.lstatSync(resolved);
  } catch {
    /* 不存在 */
  }
  if (st && st.isSymbolicLink()) throw new UserError(`拒绝写入符号链接目标：${resolved}`);
  if (st && !overwrite) {
    throw new UserError(`文件已存在：${resolved}。如需覆盖请显式传 overwrite:true。`);
  }
  return resolved;
}

// ---------- 整库推送目录范围（H4） ----------

function assertPushDirAllowed(dir) {
  const resolved = path.resolve(String(dir));
  const home = path.resolve(os.homedir());
  if (resolved === home) throw new UserError('拒绝整库推送 home 根目录，请指定具体项目目录。');
  if (resolved === path.parse(resolved).root) throw new UserError('拒绝整库推送文件系统根目录。');
  if (process.platform !== 'win32') {
    const lower = resolved.toLowerCase();
    if (SYSTEM_PREFIXES.some((p) => lower === p || lower.startsWith(`${p}/`))) {
      throw new UserError(`拒绝整库推送系统目录：${resolved}`);
    }
  }
  const parts = resolved.split(path.sep).filter(Boolean);
  if (parts.some((part) => SECRET_DIRS.has(part.toLowerCase()))) {
    throw new UserError(`拒绝整库推送敏感目录：${resolved}`);
  }
  return resolved;
}

// ---------- 限长读取（L1 / M6） ----------

const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

/** 流式读取响应体并限长，超限抛错（避免全量读入内存被打爆）。 */
async function readResponseLimited(response, maxBytes = DEFAULT_MAX_RESPONSE_BYTES) {
  const limit = Number(process.env.GITHUB_MAX_RESPONSE_BYTES || maxBytes);
  if (!response.body || typeof response.body.getReader !== 'function') {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.length > limit) throw new UserError(`响应体超过上限 ${limit} 字节，已中断。`);
    return buf;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > limit) {
      try { await reader.cancel(); } catch { /* ignore */ }
      throw new UserError(`响应体超过上限 ${limit} 字节，已中断。`);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total);
}

/** remote_url 回显脱敏：去掉 userinfo（L3）。 */
function redactRemoteUrl(url) {
  const s = String(url || '');
  return s.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]+@/i, '$1***@');
}

module.exports = {
  encodeSegment,
  encodeApiPath,
  assertOwnerRepo,
  isPrivateOrLoopbackHost,
  isLocalhostHost,
  assertValidHostname,
  isSecretFilename,
  isSecretPath,
  assertSafeOutPath,
  safeWriteFileSync,
  assertDownloadTarget,
  assertPushDirAllowed,
  readResponseLimited,
  redactRemoteUrl,
  DEFAULT_MAX_RESPONSE_BYTES,
};
