'use strict';

const auth = require('../auth');
const { str, num, bool, obj, UserError } = require('../util');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForLogin(seconds) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    const snap = auth.pendingSnapshot();
    if (snap.status !== 'pending') return snap;
    await sleep(1000);
  }
  return auth.pendingSnapshot();
}

module.exports = [
  {
    name: 'gh_login',
    description:
      'GitHub 设备流登录（只需一次）。返回 8 位验证码与授权链接，在浏览器完成授权后 token 会加密保存在本机。若 GitHub 返回 refresh_token，access_token 过期时会自动续期；若你频繁被要求重登，改用 gh_login_pat 更省心。',
    inputSchema: {
      type: 'object',
      properties: {
        client_id: { type: 'string', description: 'GitHub OAuth App 的 Client ID。首次可传入，之后会记住；也支持环境变量 GITHUB_CLIENT_ID。' },
        scopes: { type: 'string', description: '授权范围，逗号分隔。默认：repo,workflow,gist,read:org,read:user,notifications,user:email' },
        host: { type: 'string', description: 'GitHub 主机；必须与配置（GITHUB_HOST/config host）一致，企业版请改配置而非此参数。' },
        open_browser: { type: 'boolean', description: '是否自动打开浏览器，默认 true。' },
        wait_seconds: { type: 'number', description: '等待授权完成的最长秒数（0 表示立即返回，默认 0）。' },
      },
      additionalProperties: false,
    },
    handler: async (args) => {
      const result = await auth.startDeviceFlow({
        clientId: str(args, 'client_id'),
        scopes: str(args, 'scopes'),
        host: str(args, 'host'),
        open: bool(args, 'open_browser', true),
      });
      const wait = num(args, 'wait_seconds', { def: 0, min: 0, max: 300 });
      if (wait > 0) {
        const snap = await waitForLogin(wait);
        return { ...result, ...snap };
      }
      return result;
    },
  },
  {
    name: 'gh_login_oauth',
    description:
      'GitHub OAuth 授权码登录（Qoder 式体验）：打开浏览器点一下授权即可，免配置——默认走内置 Client ID + OAuth 代理 Worker 换 token（token 经 Worker 转交、不存储），本地 127.0.0.1 回调接收并加密保存，支持无感刷新。若已自备 client_id+client_secret（GITHUB_CLIENT_SECRET 或 config.json），则走直连流程不经代理。',
    inputSchema: {
      type: 'object',
      properties: {
        client_id: { type: 'string', description: '自备 OAuth App Client ID（可选）；不填走免配置代理登录。' },
        scopes: { type: 'string', description: '授权范围，默认使用配置值。' },
        port: { type: 'number', description: '本地回调端口，默认 8787。' },
        open_browser: { type: 'boolean', description: '是否自动打开浏览器，默认 true。' },
        use_proxy: { type: 'boolean', description: 'true 强制免配置代理登录，false 强制自备直连；不填自动判断。' },
      },
      additionalProperties: false,
    },
    handler: async (args) =>
      auth.startOAuthFlow({
        clientId: str(args, 'client_id'),
        scopes: str(args, 'scopes'),
        port: num(args, 'port', { def: 8787, min: 1024, max: 65535 }),
        open: bool(args, 'open_browser', true),
        proxy: typeof args.use_proxy === 'boolean' ? args.use_proxy : undefined,
      }),
  },
  {
    name: 'gh_login_pat',
    description:
      '使用 GitHub Personal Access Token（PAT）直接登录，长期有效，不会像设备流 token 那样每约 8 小时过期，适合一次配置长期免登录。token 会先经 /user 校验，再加密保存在本机。',
    inputSchema: {
      type: 'object',
      properties: {
        token: { type: 'string', description: 'GitHub Personal Access Token（classic 或 fine-grained）。' },
        host: { type: 'string', description: 'GitHub 主机；必须与配置（GITHUB_HOST/config host）一致，企业版请改配置而非此参数。' },
      },
      required: ['token'],
      additionalProperties: false,
    },
    handler: async (args) =>
      auth.savePat({ token: str(args, 'token', { required: true }), host: str(args, 'host') }),
  },
  {
    name: 'gh_status',
    description: '检查 GitHub 登录状态：当前账号、登录方式（设备流/PAT）、授权范围、token 是否有效、是否可自动续期，以及是否有进行中的设备流登录。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: async () => auth.statusInfo(),
  },
  {
    name: 'gh_logout',
    description: '退出登录：删除本机保存的 GitHub 凭证。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: async () => {
      auth.clearAuth();
      // M9：环境变量 token 优先级最高，登出删文件后仍会生效，必须明示
      const envToken = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || process.env.GITHUB_PERSONAL_ACCESS_TOKEN;
      return {
        ok: true,
        message: envToken
          ? '已删除本机保存的 GitHub 凭证。但检测到环境变量 token（GITHUB_TOKEN/GH_TOKEN）仍存在，它优先级最高、仍会生效；如需真正退出请移除该环境变量并重启连接器。'
          : '已删除本机保存的 GitHub 凭证。',
        env_token_present: Boolean(envToken),
      };
    },
  },
  {
    name: 'gh_api',
    description:
      '万能 GitHub REST API 调用。可调用任意官方接口（包括尚未封装的新接口）。path 以 / 开头（如 /repos/owner/repo/issues）；完整 URL 仅允许 api.github.com/uploads.github.com/配置主机同源。',
    inputSchema: {
      type: 'object',
      properties: {
        method: { type: 'string', enum: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'HEAD'], description: 'HTTP 方法，默认 GET。' },
        path: { type: 'string', description: 'API 路径，例如 /repos/octocat/Hello-World 或 /search/code。' },
        query: { type: 'object', description: '查询参数对象，如 {"state":"open","per_page":30}。' },
        body: { type: 'object', description: '请求体（JSON 对象）。' },
        accept: { type: 'string', description: '自定义 Accept 头，例如 application/vnd.github.raw+json 获取原始文件。' },
        raw: { type: 'boolean', description: '为 true 时按纯文本返回（用于 .diff/.patch/raw 内容）。' },
        host: { type: 'string', description: '可选 GitHub 主机；必须与配置一致，企业版请改 GITHUB_HOST/config。' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const res = await ctx.api({
        method: str(args, 'method', { def: 'GET' }),
        path: str(args, 'path', { required: true }),
        query: obj(args, 'query'),
        body: obj(args, 'body'),
        accept: str(args, 'accept'),
        raw: bool(args, 'raw', false),
        host: str(args, 'host'),
      });
      return { status: res.meta.status, data: res.data, meta: res.meta };
    },
  },
  {
    name: 'gh_graphql',
    description: '执行 GitHub GraphQL 查询（v4 API），适合一次性获取关联数据、精确字段与分页。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'GraphQL 查询语句。' },
        variables: { type: 'object', description: 'GraphQL 变量对象。' },
        host: { type: 'string', description: '可选 GitHub 主机；必须与配置一致，企业版请改 GITHUB_HOST/config。' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const res = await ctx.graphql({
        query: str(args, 'query', { required: true }),
        variables: obj(args, 'variables'),
        host: str(args, 'host'),
      });
      if (res.errors) return { errors: res.errors, data: res.data, message: res.text };
      return res.data;
    },
  },
];
