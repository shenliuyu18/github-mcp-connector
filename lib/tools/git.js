'use strict';

/**
 * 本地 git 操作工具：
 * - gh_git_status：查看本地仓库状态
 * - gh_git_push：真正执行 git push
 *
 * 强制非交互（绝不弹凭据框）：
 * - GIT_TERMINAL_PROMPT=0
 * - GCM_INTERACTIVE=never
 * - GIT_ASKPASS 指向一个必然失败的脚本
 * - SSH 使用 BatchMode=yes（无密码/口令提示）
 *
 * 凭据来源（自动、静默，按优先级）：
 * 1) 连接器已保存的 token（目标须为连接器配置的 GitHub 主机）；
 * 2) `git credential fill` 读取本机 credential helper 已保存的凭据；
 * 3) SSH 远端走 ssh-agent。
 * 通过 http.extraheader（环境变量注入，避免出现在命令行）完成 HTTPS 认证。
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { str, num, bool, UserError } = require('../util');
const { DATA_DIR } = require('../config');
const { getValidAuth } = require('../auth');
const { loadConfig, normalizeHost } = require('../config');
const { redactRemoteUrl } = require('../security');

const MAX_OUTPUT = 4000;

function clip(text) {
  if (!text) return '';
  return text.length > MAX_OUTPUT ? `${text.slice(0, MAX_OUTPUT)}\n…（输出已截断）` : text;
}

// M2：子进程环境白名单——只透传运行 git/ssh 必需变量，剔除全部 GITHUB_* 密钥
const ENV_ALLOW = [
  'PATH', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'SystemRoot', 'windir',
  'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'SSH_AUTH_SOCK',
  'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'XDG_CONFIG_HOME', 'APPDATA', 'LOCALAPPDATA',
  'HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy', 'NO_PROXY', 'no_proxy',
];
function childEnv(extra) {
  const env = {};
  for (const key of ENV_ALLOW) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return { ...env, ...(extra || {}) };
}

// M2：硬化参数——禁用恶意仓库 .git/config 的 fsmonitor/hooksPath/ext 传输等命令执行面。
// 注意 credential helper 保留系统默认（本机凭据读取依赖它），但仓库级 helper 无法在此区分，
// 故额外用 -c credential.helper= 清空后由系统配置重新提供？git -c 优先级最高会连系统一起清掉，
// 因此不清空 helper，改为依赖环境白名单限制其泄露面（见 README 安全说明）。
const GIT_HARDENING = [
  '-c', 'core.fsmonitor=',
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'protocol.ext.allow=never',
  '-c', 'protocol.allow=user',
  '-c', 'core.pager=cat',
  '-c', 'core.sshCommand=ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new',
];

function runGit(args, { cwd, env, input, timeoutMs = 30000 } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn('git', [...GIT_HARDENING, ...args], {
        cwd,
        env: childEnv(env),
        windowsHide: true,
        shell: false,
      });
    } catch (error) {
      resolve({ ok: false, code: -1, stdout: '', stderr: String((error && error.message) || error) });
      return;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ ok: false, code: -1, stdout, stderr: `${stderr}${(error && error.message) || error}` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0 && !timedOut, code, stdout, stderr, timedOut });
    });
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

// 一个必然失败的 askpass，确保 git 不会以任何形式弹窗询问凭据
function askpassPath() {
  const file = path.join(DATA_DIR, process.platform === 'win32' ? 'askpass.cmd' : 'askpass.sh');
  try {
    if (!fs.existsSync(file)) {
      fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
      fs.writeFileSync(
        file,
        process.platform === 'win32' ? '@exit /b 1\r\n' : '#!/bin/sh\nexit 1\n',
        { mode: 0o700 }
      );
      if (process.platform !== 'win32') fs.chmodSync(file, 0o700);
    }
    return file;
  } catch {
    return null;
  }
}

function nonInteractiveEnv() {
  const env = {
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new',
  };
  const askpass = askpassPath();
  if (askpass) env.GIT_ASKPASS = askpass;
  return env;
}

function parseRemoteUrl(url) {
  const trimmed = String(url || '').trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      return { protocol: u.protocol.replace(':', '').toLowerCase(), host: u.host, username: u.username };
    } catch {
      return null;
    }
  }
  // Windows 本地路径（如 C:\repo.git）不是 scp 形式的 SSH 地址
  if (/^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith('\\\\')) {
    return { protocol: 'file', host: null };
  }
  const m = /^(?:([^@]+)@)?([^:]+):(.+)$/.exec(trimmed);
  return m ? { protocol: 'ssh', host: m[2], username: m[1], path: m[3] } : null;
}

/** 静默读取本机已保存的 git 凭据（不交互）。 */
async function readStoredCredential(url) {
  const info = parseRemoteUrl(url);
  if (!info || !['http', 'https'].includes(info.protocol)) return null;
  const input = `protocol=${info.protocol}\nhost=${info.host}\n\n`;
  const res = await runGit(['credential', 'fill'], { env: nonInteractiveEnv(), input, timeoutMs: 5000 });
  if (!res.ok) return null;
  const username = /^username=(.*)$/m.exec(res.stdout);
  const password = /^password=(.*)$/m.exec(res.stdout);
  if (!username || !password || !username[1]) return null;
  return { username: username[1], password: password[1], source: 'git-credential' };
}

/** 回退：使用连接器已保存的 GitHub token（同样是本机静态凭据）。 */
async function connectorCredential(host) {
  const auth = await getValidAuth();
  if (!auth || !auth.token) return null;
  const config = loadConfig();
  const configured = normalizeHost(undefined, config);
  if (String(host || '').toLowerCase() !== configured.toLowerCase()) return null;
  return { username: auth.login || 'x-access-token', password: auth.token, source: 'connector-token' };
}

function authEnv(credential) {
  if (!credential) return {};
  const basic = Buffer.from(`${credential.username}:${credential.password}`).toString('base64');
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.extraheader',
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
  };
}

/** M1：分支/ref 名校验——拒绝选项注入与 refspec 注入。 */
function assertValidRef(name, label) {
  const v = String(name || '');
  if (
    !v || v.startsWith('-') || v.startsWith('+') || v.startsWith('/') || v.endsWith('/') ||
    v.includes(':') || v.includes('..') || v.includes('//') || v.includes('@{') ||
    /[\s~^?*[\\]/.test(v) || v.endsWith('.lock') || v === 'HEAD'
  ) {
    throw new UserError(`${label} 名称非法：${name}`);
  }
  return v;
}

function repoArgs(args) {
  return {
    owner: str(args, 'owner', { required: true }),
    repo: str(args, 'repo', { required: true }),
  };
}

module.exports = [
  {
    name: 'gh_git_status',
    description: '查看本地 git 仓库状态：当前分支、远端地址、是否有未提交改动、领先/落后上游的提交数。',
    inputSchema: {
      type: 'object',
      properties: {
        repo_dir: { type: 'string', description: '本地仓库目录（绝对路径或相对路径）。' },
        remote: { type: 'string', description: '远端名，默认 origin。' },
      },
      required: ['repo_dir'],
      additionalProperties: false,
    },
    handler: async (args) => {
      const dir = path.resolve(str(args, 'repo_dir', { required: true }));
      const remote = assertValidRef(str(args, 'remote', { def: 'origin' }), 'remote');
      const env = nonInteractiveEnv();
      const root = await runGit(['rev-parse', '--show-toplevel'], { cwd: dir, env, timeoutMs: 10000 });
      if (!root.ok) throw new UserError(`不是 git 仓库或无法读取：${dir}\n${clip(root.stderr)}`);
      const branch = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir, env, timeoutMs: 10000 });
      const status = await runGit(['status', '--porcelain'], { cwd: dir, env, timeoutMs: 15000 });
      const remoteUrl = await runGit(['remote', 'get-url', remote], { cwd: dir, env, timeoutMs: 10000 });
      const ahead = await runGit(['rev-list', '--count', '@{u}..HEAD'], { cwd: dir, env, timeoutMs: 10000 });
      const behind = await runGit(['rev-list', '--count', 'HEAD..@{u}'], { cwd: dir, env, timeoutMs: 10000 });
      const head = await runGit(['rev-parse', '--short', 'HEAD'], { cwd: dir, env, timeoutMs: 10000 });
      const changes = status.ok ? status.stdout.split('\n').filter(Boolean) : [];
      return {
        repo_dir: root.stdout.trim() || dir,
        branch: branch.ok ? branch.stdout.trim() : null,
        head: head.ok ? head.stdout.trim() : null,
        remote,
        remote_url: remoteUrl.ok ? redactRemoteUrl(remoteUrl.stdout.trim()) : null,
        dirty: changes.length > 0,
        changes_count: changes.length,
        changes: changes.slice(0, 50),
        ahead: ahead.ok ? Number(ahead.stdout.trim()) : null,
        behind: behind.ok ? Number(behind.stdout.trim()) : null,
      };
    },
  },
  {
    name: 'gh_git_push',
    description:
      '在本地 git 仓库真正执行 git push。凭据优先级：连接器登录 token → 本机 git 凭据 → SSH agent。全程非交互，绝不弹出凭据框：无可用凭据时直接失败，不会等待输入。',
    inputSchema: {
      type: 'object',
      properties: {
        repo_dir: { type: 'string', description: '本地仓库目录。' },
        remote: { type: 'string', description: '远端名，默认 origin。' },
        branch: { type: 'string', description: '本地分支，默认当前分支。' },
        remote_branch: { type: 'string', description: '远端分支，默认与本地同名。' },
        set_upstream: { type: 'boolean', description: '是否设置上游（git push -u）。' },
        force_with_lease: { type: 'boolean', description: '使用 --force-with-lease（不提供裸 force）。' },
        dry_run: { type: 'boolean', description: '只演练不实际推送。' },
        timeout_seconds: { type: 'number', description: '超时秒数，默认 120（最大 600）。' },
      },
      required: ['repo_dir'],
      additionalProperties: false,
    },
    handler: async (args) => {
      const dir = path.resolve(str(args, 'repo_dir', { required: true }));
      const remote = assertValidRef(str(args, 'remote', { def: 'origin' }), 'remote');
      const env = nonInteractiveEnv();

      const root = await runGit(['rev-parse', '--show-toplevel'], { cwd: dir, env, timeoutMs: 10000 });
      if (!root.ok) throw new UserError(`不是 git 仓库或无法读取：${dir}\n${clip(root.stderr)}`);

      let branch = str(args, 'branch');
      if (!branch) {
        const current = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir, env, timeoutMs: 10000 });
        if (!current.ok) throw new UserError(`无法确定当前分支：\n${clip(current.stderr)}`);
        branch = current.stdout.trim();
      }
      if (!branch || branch === 'HEAD') throw new UserError('当前处于游离 HEAD，请指定 branch。');
      assertValidRef(branch, 'branch');
      const remoteBranch = assertValidRef(str(args, 'remote_branch') || branch, 'remote_branch');
      // remote 必须存在于 git remote 列表（防把任意字符串当远端/选项）
      const remotes = await runGit(['remote'], { cwd: dir, env, timeoutMs: 10000 });
      const remoteNames = remotes.ok ? remotes.stdout.split('\n').map((x) => x.trim()).filter(Boolean) : [];
      if (!remoteNames.includes(remote)) {
        throw new UserError(`远端 ${remote} 不在 git remote 列表中（现有：${remoteNames.join(', ') || '无'}）`);
      }

      const urlResult = await runGit(['remote', 'get-url', remote], { cwd: dir, env, timeoutMs: 10000 });
      if (!urlResult.ok) throw new UserError(`找不到远端 ${remote}：\n${clip(urlResult.stderr)}`);
      const remoteUrl = urlResult.stdout.trim();

      // 凭据优先级：连接器 token → 本机 git 凭据 → SSH agent；始终不交互
      const remoteInfo = parseRemoteUrl(remoteUrl);
      let credential = null;
      if (remoteInfo && ['http', 'https'].includes(remoteInfo.protocol)) {
        credential = await connectorCredential(remoteInfo.host);
      }
      if (!credential) credential = await readStoredCredential(remoteUrl);

      const pushArgs = [];
      if (bool(args, 'dry_run', false)) pushArgs.push('--dry-run');
      if (bool(args, 'set_upstream', false)) pushArgs.push('-u');
      if (bool(args, 'force_with_lease', false)) pushArgs.push('--force-with-lease');
      pushArgs.push('--', remote, `${branch}:${remoteBranch}`);

      const timeoutMs = num(args, 'timeout_seconds', { def: 120, min: 5, max: 600 }) * 1000;
      const result = await runGit(['push', ...pushArgs], {
        cwd: dir,
        env: { ...env, ...authEnv(credential) },
        timeoutMs,
      });

      const info = parseRemoteUrl(remoteUrl);
      const authMode = credential ? 'https-basic' : info && info.protocol === 'ssh' ? 'ssh-agent' : 'none';
      const output = {
        ok: result.ok,
        code: result.code,
        timed_out: result.timedOut,
        repo_dir: root.stdout.trim() || dir,
        remote,
        remote_url: redactRemoteUrl(remoteUrl),
        branch,
        remote_branch: remoteBranch,
        dry_run: bool(args, 'dry_run', false),
        credential_source: credential ? credential.source : null,
        auth_mode: authMode,
        stdout: clip(result.stdout),
        stderr: clip(result.stderr),
      };
      if (!result.ok && !result.timedOut) {
        const stderr = result.stderr || '';
        if (/Authentication failed|could not read Username|terminal prompts disabled|Permission denied|publickey/i.test(stderr)) {
          output.hint =
            '已禁用所有交互提示，未找到可用凭据。请先用连接器登录（gh_login_oauth / gh_login_pat），或在命令行执行一次 git push 保存本机凭据，或使用 SSH key + ssh-agent。';
        }
      }
      if (result.timedOut) {
        output.hint = `git push 超时（${timeoutMs / 1000}s）。已禁用交互提示，若网络需要代理请先配置 git 代理。`;
      }
      return output;
    },
  },
];