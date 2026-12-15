'use strict';

/**
 * GITHUB_RESOLVE：绕过 hosts 劫持 / 本地反代的 DNS 覆盖层。
 *
 * 取值：
 *   - 不设 / off：不启用（默认，行为不变）
 *   - 1 / true / on / auto / bypass：对 GitHub 相关域名用真实 DNS（dns.resolve4，无视 hosts）解析
 *   - 显式映射：如 "api.github.com=20.205.243.168,github.com=20.6.7.17"
 *
 * 原理：Node 的 fetch(undici)、http/https、tls 最终都通过 dns.lookup 解析主机名；
 * 这里在进程内改写 dns.lookup（仅对匹配域名生效，其余原样委派），从而让
 * API 与下载都直接连真实 IP，不再依赖 127.0.0.1 上的本地加速代理。
 * TLS 的 SNI/servername 与 Host 头仍使用原域名，证书校验不受影响。
 */

const dns = require('node:dns');

const GITHUB_HOST_RE = /(^|\.)(github\.com|githubusercontent\.com)$/i;

let installed = null;

function parseSpec(spec) {
  const s = String(spec || '').trim();
  if (!s) return { mode: 'off' };
  if (/^(1|true|on|auto|bypass|yes)$/i.test(s)) return { mode: 'auto' };
  const map = new Map();
  for (const pair of s.split(/[;,\s]+/)) {
    const m = /^([^=\s]+)=([0-9a-fA-F:.]+)$/.exec(pair);
    if (m) map.set(m[1].toLowerCase(), m[2]);
  }
  return map.size ? { mode: 'map', map } : { mode: 'off' };
}

function resolveList(hostname, cfg) {
  const host = String(hostname).toLowerCase().replace(/\.$/, '');
  if (cfg.map && cfg.map.has(host)) {
    return Promise.resolve([{ address: cfg.map.get(host), family: 4 }]);
  }
  if (cfg.mode === 'auto' && GITHUB_HOST_RE.test(host)) {
    return new Promise((resolve, reject) => {
      dns.resolve4(hostname, (err, addrs) => {
        if (err) return reject(err);
        resolve((addrs || []).map((a) => ({ address: a, family: 4 })));
      });
    });
  }
  return Promise.resolve(null);
}

function install(spec) {
  const cfg = parseSpec(spec !== undefined ? spec : process.env.GITHUB_RESOLVE);
  if (cfg.mode === 'off') return { mode: 'off' };
  if (installed) return installed;

  const origLookup = dns.lookup;
  const origLookupP = dns.promises && dns.promises.lookup;

  dns.lookup = function patchedLookup(hostname, options, callback) {
    if (typeof options === 'function') {
      callback = options;
      options = {};
    }
    const opts = typeof options === 'number' ? { family: options } : (options || {});
    resolveList(hostname, cfg).then((list) => {
      if (!list || !list.length) return origLookup.call(dns, hostname, options, callback);
      if (opts.all) return callback(null, list);
      return callback(null, list[0].address, list[0].family);
    }).catch(() => origLookup.call(dns, hostname, options, callback));
  };

  if (origLookupP) {
    dns.promises.lookup = async function patchedLookupP(hostname, options) {
      const opts = typeof options === 'number' ? { family: options } : (options || {});
      const list = await resolveList(hostname, cfg).catch(() => null);
      if (!list || !list.length) return origLookupP.call(dns.promises, hostname, options);
      if (opts.all) return list;
      return { address: list[0].address, family: list[0].family };
    };
  }

  installed = { mode: cfg.mode, hosts: cfg.map ? [...cfg.map.keys()] : 'github-*' };
  return installed;
}

module.exports = { install, parseSpec };

// 环境变量存在时，模块被 require 即自动安装
try {
  if (process.env.GITHUB_RESOLVE) install();
} catch {
  /* 忽略 */
}