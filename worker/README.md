# OAuth 代理 Worker

让连接器用户**无需自备 client ID / secret**，在浏览器点一下授权即可登录。
Worker 持有 OAuth App 的 `client_secret`，替用户完成「授权码换 token」，
再把 token 交回用户本机的连接器（`http://127.0.0.1:8787/callback`）。

## 流程

```
连接器 gh_login_oauth
  → 打开 GitHub 授权页（redirect_uri = 本 Worker 的 /callback，state 随机生成）
  → 用户授权，GitHub 回调 Worker /callback?code=...&state=...
  → Worker 用 client_secret 向 GitHub 换 token
  → 返回自动提交表单，POST 把 token+state 交回 127.0.0.1:8787/callback
  → 连接器校验 state 后 AES-256-GCM 加密保存 token
```

代理模式下本地没有 secret，`refresh_token` 续期同样经 Worker 的
`POST /refresh` 转交（请求/响应 JSON，token 不落盘）。

## 部署（维护者一次性操作）

1. 注册 Cloudflare 账号（免费版即可：每天 10 万次请求，本服务用不完）。
2. 安装 Wrangler 并登录：

   ```bash
   cd worker
   npm install
   npx wrangler login
   ```

3. 存入 OAuth App 的 client_secret（加密存储，上传后后台也看不到明文；
   **不要**把 secret 写进代码或 wrangler.toml）：

   ```bash
   npx wrangler secret put GITHUB_CLIENT_SECRET
   ```

4. 部署，记下输出的地址（如 `https://github-mcp-connector-oauth.<账号>.workers.dev`）：

   ```bash
   npx wrangler deploy
   ```

5. 到 GitHub OAuth App 设置页，把 **Authorization callback URL** 改为
   `https://<Worker 地址>/callback`。
6. 启用令牌过期与自动续期：在该 OAuth App 设置页左侧进入
   **Optional features**，找到 **Token expiration** 并加入（按钮显示
   **Opt-out** 即表示已启用；旧版界面里它叫
   “Expire user authorization tokens”，不在 General 页）。
   启用后 access_token 约 8 小时过期，GitHub 同时下发 `refresh_token`，
   连接器会经 Worker 的 `POST /refresh` 自动续期，用户无需反复重登。
   注意：启用前已发出的 token 不受影响、也不会补发 `refresh_token`，
   已登录用户需先在 GitHub「Settings → Applications → Authorized OAuth Apps」
   撤销该应用的旧授权，再重新跑 `gh_login_oauth`，全新 grant 才会带上。
7. 把真实地址填回连接器：修改 `lib/config.js` 中的
   `OAUTH_PROXY_CALLBACK_URL` 常量（部署前是占位符），发布新版连接器。
   临时验证也可让用户设置环境变量 `GITHUB_OAUTH_PROXY_URL=https://<Worker 地址>/callback`。

> 注意：OAuth App 只有一个 callback URL。改成 Worker 地址后，
> 自备 client_id/secret 的直连老流程需要用户自己的 OAuth App
> （callback 填 `http://127.0.0.1:8787/callback`），互不影响。

## 隐私说明

- token 只在 Worker 内存中过一遍：**不落盘、不写 KV/数据库、不打日志**。
- `wrangler.toml` 中 `observability.enabled = false` 且
  `invocation_logs = false`，避免回调 URL（含 code）被 Workers Logs 记录。
  代码中也禁止 `console.log` 任何 token / code / secret。
- token 通过表单 **POST** 交回本机，**不出现在 URL 中**（不进浏览器历史与各类日志）。
- 错误页面不回显任何细节。
- 用户本质上是在信任这份开源代码与部署者；介意的用户可在连接器里
  自备 client_id/secret 走直连流程，或改用 PAT / 设备流，完全不经过本 Worker。

## 滥用防护

- 代码内用 Cache API 做 per-IP 简单限流：`/refresh` 每分钟 10 次、
  `/callback` 每分钟 20 次，超限返回 429。注意 Workers Cache 按数据中心
  独立计数、非强一致，这是零成本缓解；生产环境建议再在 Cloudflare 后台
  对自定义域名配置 Rate Limiting 规则做硬限制。
- `wrangler.toml` 已设 `workers_dev = false`：生产入口只有自定义域名，
  关闭 workers.dev 第二入口，避免绕过域名上的 WAF/限流。部署前请确认
  自定义域名路由已绑定，否则 Worker 将无入口。
- `state` 必须为连接器生成格式（32 位十六进制 + 本地端口），否则 400；
  回调页 CSP 的 `form-action` 精确限定到该本地端口。
