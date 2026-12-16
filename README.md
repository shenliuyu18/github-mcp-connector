# GitHub MCP 连接器（通用）

一次设备流（Device Flow）登录，之后长期免登录调用 GitHub 全功能。基于 MCP（Model Context Protocol）stdio 实现，零第三方依赖，只需本机 Node.js ≥ 18。

## 特性

- **一次登录，长期有效**：支持两种方式 —— ①浏览器输入 8 位验证码完成设备流授权；②直接粘贴 Personal Access Token（PAT）。设备流 token 若带 `refresh_token`，过期时会自动静默续期；PAT 则长期不过期，彻底告别频繁重登。令牌均 AES-256-GCM 加密保存在本机。
- **令牌加密**：AES-256-GCM，密钥绑定当前机器与用户账户，`auth.json` 中不含明文令牌。
- **全功能覆盖**：91 个语义化工具 + 万能 `gh_api`（任意 REST 接口）+ `gh_graphql`（v4 API），GitHub 新接口无需等待连接器升级。
- **双传输、跨 harness**：同一套工具支持 stdio 与 Streamable HTTP / Legacy SSE，可直接接入 Claude Desktop、Cursor、Cline、VS Code、LangChain 等；品牌名与结构化输出可配置。
- **工具集与安全开关**：支持按工具集启用（`GITHUB_TOOLSETS`）、排除指定工具（`GITHUB_EXCLUDE_TOOLS`）、只读模式（`GITHUB_READ_ONLY`）与 Lockdown 内容过滤（`GITHUB_LOCKDOWN`）。
- **对齐官方 MCP 的关键能力**：工具带只读/破坏性注解；`tools/call` 返回 `structuredContent` 结构化输出；提供 Resources（`github-file://`）与常用 Prompts。
- **更全的领域覆盖**：新增 Projects (v2)、Discussions、Dependabot、Code Scanning、Secret Scanning 工具。
- **原生支持 GitHub Enterprise**：工具参数 `host` 或环境变量 `GITHUB_HOST` 指定企业域名即可。

## 一次性准备：创建 GitHub OAuth App（约 30 秒）

设备流需要一个 OAuth App 的 Client ID。每个账号只需创建一次：

1. 打开 <https://github.com/settings/developers>，点 **New OAuth App**。
2. 填写：
   - **Application name**：任意，例如 `CodeArts GitHub Connector`
   - **Homepage URL**：`http://localhost`
   - **Authorization callback URL**：`http://127.0.0.1:8787/callback`（设备流不使用，但表单必填）
3. 创建后在应用详情页勾选 **Enable Device Flow**（必须）。
4. 复制 **Client ID**。

> Client ID 不是密钥，可安全保存。设备流不需要 Client Secret。

## 首次登录

在 CodeArts 对话中让助手调用连接器：

```
调用 gh_login，client_id 填 <你的 Client ID>
```

连接器会自动打开 GitHub 授权页。在页面输入返回的 8 位验证码并确认授权，然后：

```
调用 gh_status 查看登录结果
```

看到 `logged_in: true` 即成功。此后所有工具自动携带令牌，无需再次登录。也可把 Client ID 写入 `config.json` 或环境变量 `GITHUB_CLIENT_ID`，之后 `gh_login` 无需再传参。

## 三种登录方式（按稳定性排序）

1. **环境变量 Token（最稳，推荐用于 CI / 多 harness）**
   在 MCP 配置的 `env` 里设置 `GITHUB_TOKEN`（或 `GH_TOKEN` / `GITHUB_PERSONAL_ACCESS_TOKEN`），启动即生效，不需要 `gh_login`，也不会因为本地登录文件失效而掉线。
2. **OAuth 授权码（`gh_login_oauth`，Qoder 式体验，免配置）**
   浏览器点一下授权即可，**无需自备 client ID / secret**：默认使用内置 Client ID，
   经开源的 OAuth 代理 Worker（见 [`worker/`](worker/README.md)）完成授权码换 token，
   token 以表单 POST 交回本地 `127.0.0.1:8787` 并加密保存，过期自动静默刷新。
   若你已自备 `client_id` + `client_secret`（`config.json` 或环境变量
   `GITHUB_CLIENT_SECRET`），则自动改走直连流程，完全不经过代理。
3. **PAT（`gh_login_pat`）**
   粘贴 classic 或 fine-grained PAT，加密保存到本机。classic 可选永不过期，fine-grained 最长 1 年。
4. **设备流（`gh_login`）**
   免创建 PAT，但 access token 约 8 小时过期；只有拿到 `refresh_token` 且刷新请求成功时才会自动续期（GitHub App 刷新还需要 `GITHUB_CLIENT_SECRET`）。若没有 secret，建议改用前三种方式。

### 免配置登录与隐私

`gh_login_oauth` 默认的免配置登录会让 token 经过维护者部署的 Cloudflare Worker
转交一次（Worker 持有 OAuth App 的 client_secret，替你完成换 token）。
Worker 代码在本仓库 [`worker/`](worker/) 开源可审计，设计上：token 不落盘、
不写日志（`observability` 与 `invocation_logs` 均关闭）、不出现在 URL 中，
只以表单 POST 交回你本机后加密保存。如果你介意 token 经过第三方服务器，
请改用自备 `client_id`/`client_secret` 的直连方式，或 PAT / 设备流——
这三种方式完全不经过代理。

> 环境变量 Token 优先级最高，会覆盖 `auth.json`。请使用最小权限的 fine-grained PAT，并避免把 Token 提交到仓库。

## 用 PAT 登录（推荐，不再频繁重登）

设备流签发的 token 若属于「会过期」的类型（GitHub App 或组织强制 token 过期），默认约 8 小时失效。若连接器拿不到 `refresh_token` 就无法自动续期，只能反复登录。最稳的做法是直接用 PAT：

```
调用 gh_login_pat，token 填 ghp_xxx（classic）或 github_pat_xxx（fine-grained）
```

PAT 建议有效期设为最长（fine-grained 最长 1 年；classic 可选 No expiration），即可长期免登录。连接器会先调用 `/user` 校验令牌再加密保存。

> 若你仍偏好设备流：只要 GitHub 返回了 `refresh_token`，连接器会自动续期；可在 `gh_status` 中查看 `refreshable: true` 与 `access_token_expires_at`。

## 配置

数据目录：`%USERPROFILE%\.codearts\mcp\github-connector\`

| 文件 | 说明 |
|------|------|
| `config.json` | `{"client_id": "...", "scopes": "...", "host": "github.com"}` |
| `auth.json` | 加密后的令牌（AES-256-GCM） |
| `auth.salt` | 本机加盐值 |

默认授权范围：`repo,workflow,gist,read:org,read:user,notifications,user:email`。如需删除仓库，请在 `gh_login` 的 `scopes` 中追加 `delete_repo`。

环境变量（可选）：

| 变量 | 用途 |
|------|------|
| `GITHUB_CLIENT_ID` | OAuth App 的 Client ID |
| `GITHUB_HOST` | 默认 GitHub 主机（企业版域名） |
| `GITHUB_API_BASE` / `GITHUB_OAUTH_BASE` / `GITHUB_GRAPHQL_URL` | 覆盖端点（一般仅测试使用） |

## 高级配置（工具集 / 只读 / Lockdown）

融入官方 GitHub MCP 的配置能力，均通过环境变量控制（写在 `mcp_settings.json` 的 `env` 里即可）：

| 变量 | 作用 | 示例 |
|------|------|------|
| `GITHUB_TOOLSETS` | 只启用指定工具集（逗号分隔）；留空=全部 | `repos,issues,pull_requests` |
| `GITHUB_EXCLUDE_TOOLS` | 排除指定工具（优先级最高） | `gh_repo_delete,gh_pr_merge` |
| `GITHUB_READ_ONLY` | `1` 时只暴露只读工具，并拒绝所有写调用 | `1` |
| `GITHUB_LOCKDOWN` | `1` 时对公开仓库内容按作者 push 权限过滤（best-effort，防提示注入） | `1` |
| `GITHUB_MCP_TRANSPORT` | 传输模式：`stdio`（默认）/`http`/`both` | `http` |
| `GITHUB_MCP_HTTP_HOST` | HTTP 监听地址，默认 `127.0.0.1` | `0.0.0.0` |
| `GITHUB_MCP_HTTP_PORT` | HTTP 端口，默认 `8788`（设置后即使未指定 transport 也会启用 HTTP） | `8788` |
| `GITHUB_MCP_HTTP_TOKEN` | 可选 Bearer Token，设置后所有 HTTP 请求需带 `Authorization: Bearer <token>` | `secret` |
| `GITHUB_MCP_SERVER_NAME` / `GITHUB_MCP_SERVER_TITLE` | 自定义 `serverInfo.name` / `title` | `my-github` |
| `GITHUB_STRUCTURED_CONTENT` | `0` 时只返回文本、不返回 `structuredContent`（兼容严格客户端） | `0` |
| `GITHUB_TOKEN` / `GH_TOKEN` / `GITHUB_PERSONAL_ACCESS_TOKEN` | 直接用环境变量 Token 登录，无需本地登录文件，优先级最高 | `ghp_...` |
| `GITHUB_CLIENT_SECRET` | 刷新设备流 token 时使用的 OAuth App Secret（GitHub App 必填） | `...` |
| `GITHUB_DOWNLOAD_MIRROR` | 大文件下载镜像前缀（如 `https://gh-proxy.com/` 或 `https://ghfast.top/`）。对 Release 资产优先走镜像加速；直连慢/被墙时强烈建议 | `https://gh-proxy.com/` |
| `GITHUB_RESOLVE` | 绕过 hosts 劫持/本地反代的 DNS 覆盖：`1`/`auto` 时对 GitHub 域名用真实 DNS 解析（无视 hosts）；也可写显式映射 `api.github.com=20.205.243.168,github.com=...`；不设=关闭 | `1` |
| `GITHUB_DOWNLOAD_PROXY` | 下载用 HTTP(S) 代理（如 `http://127.0.0.1:7890`）；不设则回退到标准 `HTTPS_PROXY`/`HTTP_PROXY` | `http://127.0.0.1:7890` |
| `GITHUB_DOWNLOAD_CHUNK_BYTES` | 下载分块大小（字节），默认 512KB；遇网关对单块敏感会自动缩小到 64KB | `524288` |
| `GITHUB_DOWNLOAD_IDLE_TIMEOUT_MS` | 下载"空闲"超时（长时间无数据才中断，非总时长），默认 120000 | `120000` |

可用工具集：`context`、`core`、`search`、`repos`、`issues`、`pull_requests`、`actions`、`releases`、`tags`、`labels`、`git`、`gists`、`orgs`、`users`、`notifications`、`projects`、`discussions`、`dependabot`、`code_security`、`secret_protection`。

示例（只读 + 精简）：

```json
{ "mcpServers": { "github": { "command": "node",
  "args": ["C:\\...\\github-connector\\index.js"],
  "env": { "GITHUB_READ_ONLY": "1", "GITHUB_TOOLSETS": "repos,issues,pull_requests" } } } }
```

## MCP 能力（工具注解 / 结构化输出 / Resources / Prompts）

- **工具注解**：每个工具带 `readOnlyHint` / `destructiveHint` / `openWorldHint`，客户端可据此提示风险或在只读沙箱中禁用破坏性操作。
- **结构化输出**：`tools/call` 在文本之外同时返回 `structuredContent`（对象；数组会包装为 `{ items: [...] }`），便于程序化解析。
- **Resources**：资源模板 `github-file://{owner}/{repo}/{path}`，可直接读取仓库文件为纯文本。
- **Prompts**：内置 `summarize_pr`、`review_pr`、`triage_issue` 三个工作流模板。

## 工具清单

**账户**

| 工具 | 说明 |
|------|------|
| `gh_login` | 设备流登录（返回验证码与授权链接；有 refresh_token 时自动续期） |
| `gh_login_pat` | 用 Personal Access Token 直接登录（长期有效，推荐） |
| `gh_status` | 查看登录状态、登录方式、账号、scope、令牌有效性、是否可自动续期 |
| `gh_logout` | 删除本机凭证 |

**通用**

| 工具 | 说明 |
|------|------|
| `gh_api` | 任意 REST 接口（GET/POST/PATCH/PUT/DELETE，自定义 query/body/accept） |
| `gh_graphql` | GraphQL v4 查询 |
| `gh_search` | 搜索代码 / 仓库 / Issue 与 PR / 用户 / 提交 / 主题 |

**仓库与代码**

| 工具 | 说明 |
|------|------|
| `gh_repo_get` / `gh_repo_list` / `gh_repo_create` / `gh_repo_update` / `gh_repo_delete` | 仓库信息与增改删 |
| `gh_repo_contents` | 读取目录或文件（自动 base64 解码文本） |
| `gh_repo_write_file` / `gh_repo_delete_file` | 提交文件的新增/修改/删除 |
| `gh_branch_list` / `gh_branch_create` / `gh_commit_list` | 分支与提交 |
| `gh_push_files` | 一次性批量提交多个文件，等效一次 `git push`（可整库写入/更新/删除，原子提交） |
| `gh_push_dir` | 读取本地目录并递归整库推送到仓库（默认忽略 `.git`/`node_modules` 等，跳过二进制，支持 `dry_run` 预览） |
| `gh_branch_delete` | 删除分支（合并后清理） |
| `gh_git_status` / `gh_git_push` | 查看本地仓库状态、真正执行 `git push`（全程非交互，不弹凭据框） |

**Issue 与 PR**

| 工具 | 说明 |
|------|------|
| `gh_issue_list` / `gh_issue_get` / `gh_issue_create` / `gh_issue_update` / `gh_issue_comment` | Issue 全流程 |
| `gh_pr_list` / `gh_pr_get` / `gh_pr_create` / `gh_pr_update` | PR 查询与创建 |
| `gh_pr_merge` | 合并（merge / squash / rebase） |
| `gh_pr_review` | 审查（批准 / 请求修改 / 评论，支持行内评论） |
| `gh_pr_diff` / `gh_pr_comments` / `gh_pr_checks` | 查看 PR 变更 patch/diff、讨论与审查意见、CI 检查状态 |
| `gh_pr_request_reviewers` / `gh_pr_update_branch` | 请求/移除审查人、更新 PR 分支 |
| `gh_pr_set_draft` / `gh_pr_auto_merge` | 草稿 ↔ 正式切换、开启/关闭自动合并 |
| `gh_pr_review_threads` / `gh_pr_resolve_thread` / `gh_pr_review_reply` | 审查线程列表、解决/重开、回复行内评论 |

**CI/CD、发布及其他**

| 工具 | 说明 |
|------|------|
| `gh_actions_runs` / `gh_actions_run` / `gh_actions_logs` | 运行记录、详情、日志 |
| `gh_actions_dispatch` / `gh_actions_cancel` / `gh_actions_rerun` | 触发、取消、重跑 |
| `gh_actions_jobs` / `gh_actions_artifacts` | 作业明细（含步骤结果）、构建产物列表 |
| `gh_actions_artifact_download` | 下载构建产物（zip）到本地 |
| `gh_actions_workflows` / `gh_actions_workflow_toggle` | workflow 列表与启用/禁用 |
| `gh_commit_status_create` | 上报 commit 状态（外部 CI） |
| `gh_release_list` / `gh_release_create` / `gh_release_update` / `gh_release_delete` | 发布管理全流程 |
| `gh_release_upload_asset` / `gh_release_download_asset` | Release 资产（二进制）上传/下载 |
| `gh_tag_list` / `gh_tag_create` | Tag 列表与创建（轻量/附注） |
| `gh_label_list` / `gh_label_write` | 标签列表与增改删 |
| `gh_gist_create` / `gh_gist_list` | Gist |
| `gh_org_repos` / `gh_org_members` / `gh_user_get` / `gh_notifications` | 组织、用户、通知 |

**协作与仓库设置**

| 工具 | 说明 |
|------|------|
| `gh_repo_topics` / `gh_repo_topics_set` | 仓库 topics 查询与全量设置 |
| `gh_repo_collaborators` / `gh_repo_collaborator_set` / `gh_repo_collaborator_remove` | 协作者列表、授权与移除 |
| `gh_branch_protection` | 查询分支保护规则（未保护返回 protected=false） |
| `gh_issue_lock` / `gh_issue_unlock` / `gh_issue_transfer` | Issue 锁定/解锁/跨仓库转移 |
| `gh_discussion_answer` | 标记/取消 Discussion 答案 |

**项目 / 讨论 / 安全**

| 工具 | 说明 |
|------|------|
| `gh_project_list` / `gh_project_items` | 列出 Projects (v2) 及其条目（GraphQL） |
| `gh_discussion_list` / `gh_discussion_get` / `gh_discussion_comment` | Discussions 列表、详情与评论 |
| `gh_dependabot_alerts` / `gh_dependabot_alert` | Dependabot 依赖漏洞告警 |
| `gh_code_scanning_alerts` | Code Scanning 告警 |
| `gh_secret_scanning_alerts` | Secret Scanning 告警 |

## 安全说明

- 令牌仅保存在本机数据目录，文件权限已限制为当前用户（Windows ACL / `mode 0600`）。
- 写操作（合并 PR、改文件、删仓库等）会真实作用于 GitHub，请确认目标后再执行。
- `gh_push_dir` 会读取本机指定目录的文件并上传，请仅指向预期目录，建议先设 `dry_run: true` 预览。
- `gh_release_upload_asset` / `gh_release_download_asset` / `gh_actions_artifact_download` 会读写本机文件，请确认路径。
- GitHub API 无法代替用户生成 GPG/SSH 签名提交；需要签名时请在本地签名后用 `gh_push_files` / `gh_push_dir` 推送。
- `gh_git_push` 会执行本机 `git push` 并读取本机 git 凭据；已强制非交互（`GIT_TERMINAL_PROMPT=0`、`GCM_INTERACTIVE=never`、`GIT_ASKPASS` 指向失败脚本、SSH `BatchMode`），**绝不会弹出凭据选择框**，无凭据时直接失败。
- 删除仓库需在授权范围中包含 `delete_repo`，默认未开启。
- 如需彻底注销，可调用 `gh_logout`，并在 GitHub → Settings → Applications 中撤销该 OAuth App 的授权。

## 本地 git 推送（非交互）

`gh_git_push` 的凭据来源，全程静默：

1. 用 `git credential fill` 读取本机 credential helper 已保存的凭据；
2. 读不到且目标是本连接器配置的 GitHub 主机时，回退使用连接器已保存的 token；
3. SSH 远端直接使用本机 ssh-agent / key（`BatchMode=yes`，不会提示密码或口令）。

HTTPS 认证通过 `http.extraheader` 以环境变量注入，不出现在命令行参数里。若从未保存过凭据，请先在命令行成功执行一次 `git push`（让 Git Credential Manager 保存），或改用 SSH key + ssh-agent；否则工具会立即失败而不是等待输入。

## 在其他 harness 中使用

连接器不依赖 CodeArts：纯 Node ≥ 18，标准 MCP 协议。以下均指同一个 `index.js`。

**Claude Desktop / Cursor / Cline（stdio）**

```json
{
  "mcpServers": {
    "github": {
      "command": "node",
      "args": ["<ABS_PATH>/github-connector/index.js"],
      "env": { "GITHUB_MCP_SERVER_NAME": "my-github" }
    }
  }
}
```

- Claude Desktop：`claude_desktop_config.json`
- Cursor：`.cursor/mcp.json`（同上结构）
- Cline：MCP Servers 设置里粘贴同一段 JSON

**VS Code（`.vscode/mcp.json`）**

```json
{
  "servers": {
    "github": {
      "type": "stdio",
      "command": "node",
      "args": ["<ABS_PATH>/github-connector/index.js"]
    }
  }
}
```

**LangChain / LangGraph（Python）**

```python
from langchain_mcp_adapters.client import MultiServerMCPClient

client = MultiServerMCPClient({
    "github": {
        "transport": "stdio",
        "command": "node",
        "args": ["<ABS_PATH>/github-connector/index.js"],
    }
})
tools = await client.get_tools()
```

**只支持 URL 的远程 harness（HTTP/SSE）**

```bash
# 启动 HTTP 传输（仅 HTTP）
GITHUB_MCP_TRANSPORT=http GITHUB_MCP_HTTP_PORT=8788 \
GITHUB_MCP_HTTP_TOKEN=your-token node index.js
```

```json
{
  "mcpServers": {
    "github": {
      "type": "http",
      "url": "http://127.0.0.1:8788/mcp",
      "headers": { "Authorization": "Bearer your-token" }
    }
  }
}
```

- Streamable HTTP：`POST /mcp`（`Accept: text/event-stream` 时以 SSE 返回）；`DELETE /mcp` 关闭会话。
- Legacy SSE：`GET /sse` 获取 endpoint，随后向 `/messages?sessionId=...` POST。
- 健康检查：`GET /health`。
- 默认只监听 `127.0.0.1`；跨机器访问请显式设置 `GITHUB_MCP_HTTP_HOST=0.0.0.0` **并务必配置 `GITHUB_MCP_HTTP_TOKEN`**。

**结构化输出兼容**：若客户端严格校验 `structuredContent`，设置 `GITHUB_STRUCTURED_CONTENT=0` 即可退回纯文本结果。

## 许可证

MIT，见 [LICENSE](./LICENSE)。

## 开发与测试

```powershell
cd <ABS_PATH>/github-connector
npm test
```

`test/e2e.js` 会启动本地 mock GitHub，验证 MCP 握手、设备流/PAT 登录、注解、structuredContent、Resources/Prompts、加密落盘、REST/GraphQL 与错误透传；`test/refresh.js` 覆盖令牌续期与 PAT 校验；`test/lockdown.js` 覆盖内容过滤；`test/modes.js` 覆盖工具集/只读/排除过滤。六套共 70 项断言（另含 HTTP/SSE 9 项）；`test/scenario-dev.js` 另有 38 步真实开发闭环审计。

## 故障排查

| 现象 | 处理 |
|------|------|
| `device_flow_disabled` | 在 OAuth App 设置页勾选 Enable Device Flow |
| 隔几小时就要重登 | 设备流 token 过期且拿不到 refresh_token；改用 `gh_login_pat` 填长效 PAT，或用 `gh_status` 查看 `refreshable` |
| `尚未登录 GitHub` | 先调用 `gh_login` |
| 401 / 403 | 令牌失效或 scope 不足，重新 `gh_login` 或在 `scopes` 增加权限 |
| 网络超时 | 检查代理；企业版请设置 `host` |
| 令牌解密失败 | 更换机器或用户后旧 `auth.json` 无法解密，删除后重新登录 |
