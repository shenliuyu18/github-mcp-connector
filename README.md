# GitHub MCP 连接器

[![M8ven Score](https://m8ven.ai/badge/mcp/shenliuyu18/github-mcp-connector)](https://m8ven.ai/mcp/shenliuyu18/github-mcp-connector?s=readme)
[![CI](https://github.com/shenliuyu18/github-mcp-connector/actions/workflows/ci.yml/badge.svg)](https://github.com/shenliuyu18/github-mcp-connector/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

**零第三方依赖的 GitHub MCP（Model Context Protocol）服务器**：只需本机 Node.js ≥ 18，浏览器里点一下授权即可免配置登录，之后长期免登录地让 AI 助手调用 GitHub 全功能——92 个语义化工具覆盖仓库、Issue、PR、Actions、Release、Projects、Discussions、安全告警与本地 `git push`，另有万能 REST / GraphQL 透传兜底。当前版本 v1.0.0。

- [特性](#特性)
- [快速开始](#快速开始)
- [使用说明](#使用说明)
- [工具一览](#工具一览)
- [配置](#配置)
- [安全与隐私](#安全与隐私)
- [开发与测试](#开发与测试)
- [项目结构](#项目结构)
- [常见问题](#常见问题)
- [许可证](#许可证)

## 特性

- **免配置登录（默认）**：调用 `gh_login_oauth`，浏览器打开 GitHub 授权页，点一下「Authorize」就完成——不需要自己创建 OAuth App、不需要填 client ID / secret。原理见[登录方式](#登录方式)与[Worker 代理与自部署](#worker-代理与自部署)。
- **五种登录方式**：免配置 OAuth 代理、自备 client_id/secret 直连、PAT、设备流、环境变量 token，按需选用；带 `refresh_token` 时过期自动静默续期（约 6 个月有效）。
- **92 个工具 + 万能透传**：语义化工具之外，`gh_api` 可调用任意 REST 接口、`gh_graphql` 可执行任意 GraphQL 查询，GitHub 出新接口不用等连接器升级。其中 41 个只读、51 个写工具。
- **双传输**：默认 stdio；也可开 Streamable HTTP / Legacy SSE（`POST /mcp`、`GET /sse`），接入只支持 URL 的客户端。HTTP 模式强制 Bearer token。
- **安全开关**：工具集过滤（`GITHUB_TOOLSETS`）、排除指定工具（`GITHUB_EXCLUDE_TOOLS`）、只读模式（`GITHUB_READ_ONLY`）、Lockdown 内容过滤（`GITHUB_LOCKDOWN`，防公开仓库提示注入）。
- **对齐 MCP 规范**：工具四注解齐全（`readOnlyHint` / `destructiveHint` / `idempotentHint` / `openWorldHint`）；`tools/call` 同时返回文本与 `structuredContent`；提供 Resources（`github-file://{owner}/{repo}/{path}`）与 Prompts（`summarize_pr`、`review_pr`、`triage_issue`）。
- **令牌加密落盘**：token 以 AES-256-GCM 加密保存在本机数据目录，密钥由机器名 + 用户名 + 本机随机盐经 scrypt 派生，`auth.json` 里没有明文（加密边界见[安全与隐私](#安全与隐私)）。
- **本地 git 推送**：`gh_git_push` 在本机仓库真正执行 `git push`，全程非交互、绝不弹凭据框；网络失败时可自动改走 GitHub API 兜底同步。
- **弱网友好**：本地代理（`github_proxy` / `HTTPS_PROXY`）、Worker 中继（`relay_url`）、大文件下载镜像/分块/空闲超时、`GITHUB_RESOLVE` 绕过 hosts 劫持，专治国内直连 GitHub 不稳定。
- **GitHub Enterprise**：`GITHUB_HOST`（或 `config.json` 的 `host`）指定企业域名即可；工具参数 `host` 与配置不一致会被拒绝，防 token 被指向任意服务器。

## 快速开始

### 1. 获取代码

要求 Node.js ≥ 18，零第三方依赖，无需 `npm install`：

```bash
git clone https://github.com/shenliuyu18/github-mcp-connector.git
cd github-mcp-connector
node --version   # 需要 >= 18
```

### 2. 接入 MCP 客户端（stdio）

把下面这段加进你的 MCP 客户端配置（Claude Desktop 的 `claude_desktop_config.json`、Cursor 的 `.cursor/mcp.json`、Cline 的 MCP 设置等结构相同），路径换成克隆目录的绝对路径：

```json
{
  "mcpServers": {
    "github": {
      "command": "node",
      "args": ["/absolute/path/to/github-mcp-connector/index.js"],
      "env": {}
    }
  }
}
```

Windows 路径注意转义反斜杠，例如 `"C:\\Users\\you\\github-mcp-connector\\index.js"`。

VS Code（`.vscode/mcp.json`）用 `servers` 键：

```json
{
  "servers": {
    "github": {
      "type": "stdio",
      "command": "node",
      "args": ["/absolute/path/to/github-mcp-connector/index.js"]
    }
  }
}
```

### 3. 登录并验证

在对话里让助手调用：

```
调用 gh_login_oauth 登录 GitHub
```

浏览器会自动打开 GitHub 授权页，点授权即可。完成后调用 `gh_status`，看到 `logged_in: true` 即成功。此后所有工具自动携带令牌，无需再次登录。试一句：

```
列出我最近更新的仓库，并看看有没有失败的 Actions 运行
```

> ⚠️ **默认授权范围较大**：`repo,workflow,gist,read:org,read:user,notifications,user:email`——含私有仓库读写、Actions workflow 修改、gist 与通知。默认未含 `delete_repo`（删仓库需在 `scopes` 追加）。不需要全功能时可在登录时传更小的 `scopes`（如只读场景 `public_repo,read:user`，但部分工具会因权限不足失败）；撤销授权：GitHub → Settings → Applications → Authorized OAuth Apps → 撤销本应用。

> ℹ️ **从旧版本升级**：免配置登录的回调域名已迁至 `oauth.shenliuyu18.ccwu.cc`，旧域名 `oauth.slysly.ccwu.cc` 已于 2026-12-20 解绑停用。旧版本连接器请更新代码后重新登录一次。

### HTTP / SSE 传输（可选）

只支持 URL 的客户端可以走 HTTP：

```bash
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

- Streamable HTTP：`POST /mcp`（请求头 `Accept: text/event-stream` 时以 SSE 返回）；`DELETE /mcp` 关闭会话。
- Legacy SSE：`GET /sse` 拿到 endpoint 后，向 `/messages?sessionId=...` POST。
- 健康检查：`GET /health`。
- 默认只监听 `127.0.0.1:8788`。**HTTP 模式强制 token**：未设置 `GITHUB_MCP_HTTP_TOKEN` 时启动会自动生成随机 token 并打印到 stderr，客户端请求必须带 `Authorization: Bearer <token>`；固定部署请显式设置该变量。回环绑定时还校验 `Host`/`Origin` 为 localhost 白名单，CORS 仅回环来源（防任意网站驱动本地连接器）。跨机器访问需显式设置 `GITHUB_MCP_HTTP_HOST=0.0.0.0` 并务必固定配置 token。
- `GITHUB_MCP_TRANSPORT` 取值：不设 / `stdio`（默认，仅 stdio）、`http`（仅 HTTP）、`both`（两者同时）。只设置 `GITHUB_MCP_HTTP_PORT` 也会启用 HTTP（与 stdio 并存）。

## 使用说明

### 登录方式

五种方式任选其一。环境变量 token 优先级最高，会覆盖本机登录文件；其余方式登录后都把凭证加密保存在本机。

#### 1. 免配置 OAuth（默认，推荐）

```
调用 gh_login_oauth
```

- 无需任何配置：连接器内置 OAuth App 的 Client ID（`Ov23liI1QOeuszYJWO12`，公开值、非密钥），授权回调指向维护者部署的开源代理 Worker（`https://oauth.shenliuyu18.ccwu.cc/callback`），由 Worker 持有 client_secret 完成「授权码换 token」。
- token 由 Worker 以表单 POST 交回本机 `127.0.0.1:8787/callback`（端口可用 `port` 参数改），连接器校验随机 `state` 后加密保存；`state` 不匹配的请求一律拒绝。
- 代理模式下本地没有 secret，`refresh_token` 续期同样经 Worker 的 `POST /refresh` 转交。
- 隐私取舍见[安全与隐私](#安全与隐私)；介意的话用下面任意一种方式，完全不经过代理。
- 参数：`scopes`（授权范围）、`port`（本地回调端口，默认 8787）、`open_browser`（默认 true）、`use_proxy`（`true` 强制代理、`false` 强制直连、不填自动判断）。

#### 2. 自备 client_id / secret 直连

在 [GitHub Developer settings](https://github.com/settings/developers) 创建自己的 OAuth App，**Authorization callback URL** 填 `http://127.0.0.1:8787/callback`，然后把 client_id 与 client_secret 提供给连接器（任一方式）：

- 环境变量 `GITHUB_CLIENT_ID` + `GITHUB_CLIENT_SECRET`（写在 MCP 配置的 `env` 里）；或
- 数据目录 `config.json` 里的 `client_id` / `client_secret` 字段；或
- 调用 `gh_login_oauth` 时传 `client_id` 参数（secret 仍需来自环境变量或 config.json）。

检测到自备 secret 时自动改走直连：GitHub 直接回调本机，本地用 secret 换 token，全程不经过代理。注意：只自备 client_id、没有 secret 时仍走免配置代理（除非 `use_proxy: false`，那会因缺 secret 报错）。

#### 3. PAT（`gh_login_pat`）

```
调用 gh_login_pat，token 填 ghp_xxx（classic）或 github_pat_xxx（fine-grained）
```

连接器先调用 `/user` 校验，再加密保存。classic 可选永不过期，fine-grained 最长 1 年；适合一次配置、长期免登录。请使用最小权限，并避免把 token 提交到仓库。

#### 4. 设备流（`gh_login`）

需要自备 OAuth App 的 Client ID（创建步骤同上，另需在应用详情页勾选 **Enable Device Flow**；设备流不需要 secret）：

```
调用 gh_login，client_id 填 <你的 Client ID>
```

返回 8 位验证码与授权链接，在浏览器输入验证码完成授权，连接器后台轮询并保存 token；之后 `client_id` 会记在 `config.json` 里，不用重复传。注意设备流 token 若属于「会过期」类型（约 8 小时），只有拿到 `refresh_token` 才能自动续期（GitHub App 续期还需 `GITHUB_CLIENT_SECRET`）；频繁被要求重登时改用免配置 OAuth 或 PAT。用 `gh_status` 可查看 `refreshable` 与 `access_token_expires_at`。

#### 5. 环境变量 Token（CI / 多客户端推荐）

在 MCP 配置的 `env` 里设置 `GITHUB_TOKEN`（或 `GH_TOKEN` / `GITHUB_PERSONAL_ACCESS_TOKEN`），启动即生效：不需要任何登录工具、不读本机登录文件，也不会因登录文件失效而掉线。优先级最高，覆盖 `auth.json`。

#### 查看与退出

- `gh_status`：登录状态、账号、登录方式（`oauth-proxy` / `oauth` / `device` / `pat` / `env`）、授权范围、token 是否有效、是否可自动续期、进行中的登录流程。
- `gh_logout`：删除本机保存的凭证。若环境变量 token（`GITHUB_TOKEN` 等）存在，它优先级最高仍会生效，工具会明确提示，需移除环境变量才算真正退出。如需彻底注销，再到 GitHub → Settings → Applications 撤销该 OAuth App 的授权。

### 常用场景示例

直接用自然语言让助手调用即可，例如：

- 「看一下 shenliuyu18/github-mcp-connector 最近 5 次提交和失败的 CI」
- 「给这个仓库开一个 Issue，标题……，正文……，打上 bug 标签」
- 「把当前目录的改动提交并 push 到 origin/main」（走 `gh_git_status` + `gh_git_push`）
- 「批量把这 3 个文件写进仓库的 docs/ 目录，一次提交」（走 `gh_push_files`）
- 「用 GraphQL 查我所有仓库的 star 数和最近推送时间」（走 `gh_graphql`）

### 本地 Git 推送

`gh_git_status` 查看本地仓库状态（分支、远端、未提交改动、领先/落后上游提交数）；`gh_git_push` 在本地仓库真正执行 `git push`（参数：`repo_dir` 必填，`remote` 默认 `origin`，`branch` 默认当前分支，`remote_branch`，`set_upstream`，`force_with_lease`——不提供裸 force，`dry_run`，`timeout_seconds` 默认 120、最大 600）。

凭据按以下优先级静默选用，全程非交互：

1. **连接器登录 token**：远端为 http/https 且 host 与连接器配置的 GitHub 主机一致时，用已登录的 token（免配置 OAuth / PAT / 环境变量 token 均可）经 `http.extraheader` 以环境变量注入认证，不出现在命令行参数里。也就是说登录过连接器，push 不需要本机再存一份 git 凭据。
2. **本机 git 凭据**：连接器无可用 token 时，用 `git credential fill` 静默读取 credential helper 已保存的凭据。
3. **SSH agent**：远端为 SSH 地址时走本机 ssh-agent / key。

注意这是**选用顺序**，不是失败重试：选中的凭据若已失效，push 会直接认证失败，不会自动改用下一级；SSH 也只对 SSH 远端生效。

非交互保证：`GIT_TERMINAL_PROMPT=0`、`GCM_INTERACTIVE=never`、`GIT_ASKPASS` 指向必然失败的脚本、SSH `BatchMode=yes`——**绝不会弹出凭据选择框**，无可用凭据时立即失败并返回提示，不会挂起等待输入。返回结果含 `credential_source`（`connector-token` / `git-credential` / `null`）与 `auth_mode`，方便确认实际用了哪级凭据。

**API 兜底同步**：`gh_git_push` 因网络失败（连接重置/超时/DNS 失败等）且使用连接器 token 时，自动改走 GitHub Git Data API，把本地已提交改动叠加到远端分支 HEAD 上生成新提交——远端新增提交不会被覆盖；本地与远端改了同一文件、本地无远端跟踪引用等情形会明确报错让你手动处理，绝不强推。兜底会把本地多个提交合并为一个，成功后本地历史与远端分叉，下次请先 `git fetch` 再 reset/rebase 到远端。返回结果的 `api_fallback` 字段会注明是否走了兜底。

### Worker 代理与自部署

免配置登录靠一个 Cloudflare Worker 持有 OAuth App 的 client_secret：

```
连接器 gh_login_oauth
  → 打开 GitHub 授权页（redirect_uri = Worker 的 /callback，state 随机生成）
  → 用户授权，GitHub 回调 Worker /callback?code=...&state=...
  → Worker 用 client_secret 向 GitHub 换 token
  → 返回自动提交表单，POST 把 token+state 交回 127.0.0.1:8787/callback
  → 连接器校验 state 后 AES-256-GCM 加密保存 token
```

当前维护者部署的地址：`https://oauth.shenliuyu18.ccwu.cc`（回调 `/callback`、续期 `/refresh`，另提供可选的 API/git 中继 `/gh-api/*`、`/gh-uploads/*`、`/gh-git/*`）。旧地址 `oauth.slysly.ccwu.cc` 已于 2026-12-20 解绑停用。

想自己部署一份（用自己的 OAuth App + 自己的 Cloudflare 账号，免费版额度足够）：见 [`worker/README.md`](worker/README.md)（含启用 Token expiration 拿 `refresh_token` 自动续期的步骤，它在 OAuth App 设置页左侧 Optional features 里，不在 General 页）。部署后把连接器指向你的 Worker：设置环境变量 `GITHUB_OAUTH_PROXY_URL=https://<你的 Worker 地址>/callback`，或在 `config.json` 写 `oauth_proxy_url`；同时把你 OAuth App 的 Authorization callback URL 改为该地址。注意 OAuth App 只有一个 callback URL：改成 Worker 地址后，直连流程需另建一个 callback 填 `http://127.0.0.1:8787/callback` 的 OAuth App。

## 工具一览

共 92 个工具（41 只读 / 51 写），按工具集（toolset）分类。只读模式（`GITHUB_READ_ONLY=1`）下只暴露只读工具。每个工具的完整参数见其 `inputSchema`（客户端 `tools/list` 可见）。

| 工具集 | 数量 | 工具集 | 数量 |
| --- | ---: | --- | ---: |
| `context` 账户与登录 | 5 | `releases` Release | 6 |
| `core` 通用透传 | 2 | `tags` Tag | 2 |
| `search` 搜索 | 1 | `labels` Label | 2 |
| `repos` 仓库与代码 | 20 | `gists` Gist | 2 |
| `issues` Issue | 8 | `orgs` 组织 | 2 |
| `pull_requests` Pull Request | 16 | `users` 用户 | 1 |
| `actions` Actions / CI | 12 | `notifications` 通知 | 1 |
| `projects` Projects (v2) | 2 | `discussions` Discussions | 4 |
| `dependabot` Dependabot | 2 | `code_security` Code Scanning | 1 |
| `secret_protection` Secret Scanning | 1 | `git` 本地 Git | 2 |

### 账户与登录（`context`，5 个）

| 工具 | 类型 | 用途 |
| --- | --- | --- |
| `gh_login` | 写 | GitHub 设备流登录（只需一次） |
| `gh_login_oauth` | 写 | GitHub OAuth 授权码登录（Qoder 式体验）：打开浏览器点一下授权即可，免配置——默认走内置 Client ID + OAuth 代理 Worker |
| `gh_login_pat` | 写 | 使用 GitHub Personal Access Token（PAT）直接登录，长期有效，不会像设备流 token 那样每约 8 小时过期 |
| `gh_status` | 只读 | 检查 GitHub 登录状态：当前账号、登录方式（设备流/PAT）、授权范围、token 是否有效、是否可自动续期，以及是否有进行中的登录流程 |
| `gh_logout` | 写 | 退出登录：删除本机保存的 GitHub 凭证 |

### 通用透传（`core`，2 个）

| 工具 | 类型 | 用途 |
| --- | --- | --- |
| `gh_api` | 写 | 万能 GitHub REST API 调用 |
| `gh_graphql` | 写 | 执行 GitHub GraphQL 查询（v4 API），适合一次性获取关联数据、精确字段与分页 |

### 搜索（`search`，1 个）

| 工具 | 类型 | 用途 |
| --- | --- | --- |
| `gh_search` | 只读 | 在 GitHub 上搜索 |

### 仓库与代码（`repos`，20 个）

| 工具 | 类型 | 用途 |
| --- | --- | --- |
| `gh_repo_get` | 只读 | 获取单个仓库的详细信息 |
| `gh_repo_list` | 只读 | 列出仓库：不填 owner 时列出当前登录用户的仓库；填 owner 时列出该用户/组织的公开仓库 |
| `gh_repo_create` | 写 | 创建仓库 |
| `gh_repo_update` | 写 | 更新仓库设置（描述、可见性、归档、默认分支、功能开关、topics 等） |
| `gh_repo_delete` | 写 | 删除仓库（需要 delete_repo 权限，操作不可恢复） |
| `gh_repo_contents` | 只读 | 读取仓库目录或文件 |
| `gh_repo_write_file` | 写 | 创建或更新仓库中的文件（提交到指定分支） |
| `gh_repo_delete_file` | 写 | 删除仓库中的文件（必须提供文件当前 sha） |
| `gh_branch_list` | 只读 | 列出仓库分支 |
| `gh_branch_create` | 写 | 基于已有分支/提交创建新分支 |
| `gh_push_files` | 写 | 一次性批量提交多个文件到同一分支（等效于一次 git push 的原子提交，可整库写入/更新/删除） |
| `gh_push_dir` | 写 | 把本地目录递归读取后一次性整库推送到仓库分支（等效于整库 git push） |
| `gh_commit_list` | 只读 | 列出仓库提交记录（可按分支/SHA、文件路径过滤） |
| `gh_branch_delete` | 写 | 删除分支（常用于合并后清理特性分支）；默认分支或受保护分支会删除失败 |
| `gh_repo_topics` | 只读 | 获取仓库的 topics 列表 |
| `gh_repo_topics_set` | 写 | 设置仓库的 topics（全量替换） |
| `gh_repo_collaborators` | 只读 | 列出仓库协作者及其权限 |
| `gh_repo_collaborator_set` | 写 | 添加或更新仓库协作者权限（pull/triage/push/maintain/admin） |
| `gh_repo_collaborator_remove` | 写 | 移除仓库协作者 |
| `gh_branch_protection` | 只读 | 查询分支保护规则；未保护时返回 protected=false |

### Issue（`issues`，8 个）

| 工具 | 类型 | 用途 |
| --- | --- | --- |
| `gh_issue_list` | 只读 | 列出仓库 Issue（可过滤状态、标签、负责人、创建者、里程碑等） |
| `gh_issue_get` | 只读 | 获取单个 Issue 详情 |
| `gh_issue_create` | 写 | 创建 Issue |
| `gh_issue_update` | 写 | 更新 Issue（标题、正文、状态、标签、负责人、里程碑等） |
| `gh_issue_comment` | 写 | 给 Issue 或 PR 添加评论（GitHub 上 PR 的普通评论也走此接口） |
| `gh_issue_lock` | 写 | 锁定 Issue 的讨论（可指定原因） |
| `gh_issue_unlock` | 写 | 解除 Issue 讨论锁定 |
| `gh_issue_transfer` | 写 | 把 Issue 转移到另一个仓库（当前用户需对目标仓库有写权限） |

### Pull Request（`pull_requests`，16 个）

| 工具 | 类型 | 用途 |
| --- | --- | --- |
| `gh_pr_list` | 只读 | 列出 Pull Request |
| `gh_pr_get` | 只读 | 获取 Pull Request 详情，可选附带变更文件列表与提交列表 |
| `gh_pr_create` | 写 | 创建 Pull Request |
| `gh_pr_update` | 写 | 更新 Pull Request（标题、正文、状态、目标分支等） |
| `gh_pr_merge` | 写 | 合并 Pull Request（支持 merge / squash / rebase） |
| `gh_pr_review` | 写 | 提交 Pull Request 审查（批准 / 请求修改 / 评论），可附加行内评论 |
| `gh_pr_diff` | 只读 | 查看 Pull Request 的变更：逐文件 patch（默认）或完整统一 diff，适合代码审查 |
| `gh_pr_comments` | 只读 | 读取 PR 的讨论：普通评论、行内审查评论与审查结论 |
| `gh_pr_checks` | 只读 | 查看某个提交或 PR 的 CI 检查状态（check runs + commit status 汇总） |
| `gh_pr_request_reviewers` | 写 | 请求或移除 PR 审查人（用户/团队） |
| `gh_pr_update_branch` | 写 | 把 PR 分支更新到最新 base（等价于“Update branch”按钮） |
| `gh_pr_set_draft` | 写 | 把 PR 转为草稿（draft=true）或标记为可正式审查（draft=false） |
| `gh_pr_auto_merge` | 写 | 开启或关闭 PR 自动合并（条件满足后自动合并） |
| `gh_pr_review_threads` | 只读 | 列出 PR 的审查线程（含是否已解决与评论内容） |
| `gh_pr_resolve_thread` | 写 | 解决或重新打开一条 PR 审查线程 |
| `gh_pr_review_reply` | 写 | 回复某条 PR 行内审查评论 |

### Actions / CI（`actions`，12 个）

| 工具 | 类型 | 用途 |
| --- | --- | --- |
| `gh_actions_runs` | 只读 | 列出仓库的 Actions 工作流运行记录（可按工作流、分支、状态、事件、触发者过滤） |
| `gh_actions_run` | 只读 | 获取单次 Actions 运行的详情，可选择附带各作业（job）的执行情况 |
| `gh_actions_logs` | 只读 | 获取 Actions 日志文本 |
| `gh_actions_dispatch` | 写 | 手动触发 workflow_dispatch 类型的工作流 |
| `gh_actions_cancel` | 写 | 取消一次正在进行的 Actions 运行 |
| `gh_actions_rerun` | 写 | 重新运行一次 Actions 工作流（可只重跑失败的作业） |
| `gh_actions_jobs` | 只读 | 列出某次 Actions 运行的作业（job）明细，含步骤结果，便于定位失败原因 |
| `gh_actions_artifacts` | 只读 | 列出构建产物（artifact）：提供 run_id 时列出该次运行，否则列出仓库全部 |
| `gh_commit_status_create` | 写 | 为某个 commit 上报提交状态（外部 CI 常用） |
| `gh_actions_artifact_download` | 只读 | 下载 Actions 构建产物（zip）到本地文件 |
| `gh_actions_workflows` | 只读 | 列出仓库的 Actions 工作流 |
| `gh_actions_workflow_toggle` | 写 | 启用或禁用 Actions 工作流 |

### Release（`releases`，6 个）

| 工具 | 类型 | 用途 |
| --- | --- | --- |
| `gh_release_list` | 只读 | 列出仓库的 Release |
| `gh_release_create` | 写 | 创建 Release（可自动生成发布说明） |
| `gh_release_update` | 写 | 更新 Release（名称、说明、草稿/预发布状态、tag 等） |
| `gh_release_delete` | 写 | 删除 Release（不删除对应 tag） |
| `gh_release_upload_asset` | 写 | 上传本地文件作为 Release 资产（支持任意二进制，如 zip/jar/安装包） |
| `gh_release_download_asset` | 只读 | 下载 Release 资产到本地文件 |

### Tag（`tags`，2 个）

| 工具 | 类型 | 用途 |
| --- | --- | --- |
| `gh_tag_list` | 只读 | 列出仓库的 Tag |
| `gh_tag_create` | 写 | 创建 Tag（轻量或附注标签） |

### Label（`labels`，2 个）

| 工具 | 类型 | 用途 |
| --- | --- | --- |
| `gh_label_list` | 只读 | 列出仓库的标签（label） |
| `gh_label_write` | 写 | 创建、更新或删除仓库标签 |

### Gist（`gists`，2 个）

| 工具 | 类型 | 用途 |
| --- | --- | --- |
| `gh_gist_create` | 写 | 创建 Gist |
| `gh_gist_list` | 只读 | 列出 Gist：默认列出自己的；指定 username 时列出该用户的公开 Gist |

### 组织（`orgs`，2 个）

| 工具 | 类型 | 用途 |
| --- | --- | --- |
| `gh_org_repos` | 只读 | 列出组织下的仓库 |
| `gh_org_members` | 只读 | 列出组织成员 |

### 用户（`users`，1 个）

| 工具 | 类型 | 用途 |
| --- | --- | --- |
| `gh_user_get` | 只读 | 获取用户资料：不填 username 返回当前登录用户，填了返回指定用户 |

### 通知（`notifications`，1 个）

| 工具 | 类型 | 用途 |
| --- | --- | --- |
| `gh_notifications` | 只读 | 列出当前登录用户的通知 |

### Projects (v2)（`projects`，2 个）

| 工具 | 类型 | 用途 |
| --- | --- | --- |
| `gh_project_list` | 只读 | 列出用户或组织的 GitHub Projects (v2) |
| `gh_project_items` | 只读 | 列出某个 GitHub Project (v2) 的条目 |

### Discussions（`discussions`，4 个）

| 工具 | 类型 | 用途 |
| --- | --- | --- |
| `gh_discussion_list` | 只读 | 列出仓库的 Discussions（讨论） |
| `gh_discussion_get` | 只读 | 获取单个 Discussion 的详情，含最近评论 |
| `gh_discussion_comment` | 写 | 为 Discussion 添加评论 |
| `gh_discussion_answer` | 写 | 把某条 Discussion 评论标记为答案，或取消答案 |

### Dependabot（`dependabot`，2 个）

| 工具 | 类型 | 用途 |
| --- | --- | --- |
| `gh_dependabot_alerts` | 只读 | 列出仓库的 Dependabot 依赖漏洞告警 |
| `gh_dependabot_alert` | 只读 | 获取单个 Dependabot 告警详情 |

### Code Scanning（`code_security`，1 个）

| 工具 | 类型 | 用途 |
| --- | --- | --- |
| `gh_code_scanning_alerts` | 只读 | 列出仓库的 Code Scanning（代码扫描）告警 |

### Secret Scanning（`secret_protection`，1 个）

| 工具 | 类型 | 用途 |
| --- | --- | --- |
| `gh_secret_scanning_alerts` | 只读 | 列出仓库的 Secret Scanning（密钥扫描）告警 |

### 本地 Git（`git`，2 个）

| 工具 | 类型 | 用途 |
| --- | --- | --- |
| `gh_git_status` | 只读 | 查看本地 git 仓库状态：当前分支、远端地址、是否有未提交改动、领先/落后上游的提交数 |
| `gh_git_push` | 写 | 在本地 git 仓库真正执行 git push |

## 配置

### 数据目录与文件

默认数据目录：`~/.codearts/mcp/github-connector/`（Windows 为 `%USERPROFILE%\.codearts\mcp\github-connector\`），可用环境变量 `CODEARTS_GITHUB_CONNECTOR_DIR` 改到别处。

| 文件 | 说明 |
| --- | --- |
| `config.json` | 非凭证配置（见下表），权限 `0600` |
| `auth.json` | AES-256-GCM 加密后的凭证（token / refresh_token 等），无明文，权限 `0600` |
| `auth.salt` | 本机随机盐（32 字节），参与密钥派生，权限 `0600` |
| `askpass.cmd` / `askpass.sh` | `gh_git_push` 用的必然失败 askpass 脚本，防凭据弹窗 |

换机器或换用户后，旧 `auth.json` 因密钥绑定机器名 + 用户名而无法解密，删除后重新登录即可。

### config.json 字段

登录工具会自动写入/更新这些字段，一般不用手改：

| 字段 | 说明 |
| --- | --- |
| `client_id` | 自备 OAuth App 的 Client ID |
| `client_secret_enc` | 自备 OAuth App 的 Client Secret（直连登录成功后与 token 同机制 AES-256-GCM 加密保存；旧版明文 `client_secret` 仍可读，重新登录后自动迁移加密） |
| `scopes` | 上次登录用的授权范围 |
| `host` | 默认 GitHub 主机，默认 `github.com`；Enterprise 填企业域名 |
| `oauth_proxy_url` | 覆盖免配置代理的回调地址（自建 Worker 时用），默认 `https://oauth.shenliuyu18.ccwu.cc/callback` |
| `github_proxy` | 本地代理地址（如 FlClash 的 `http://127.0.0.1:7890`），API 请求、下载与 `gh_git_push` 的 git 子进程统一走它；环境变量 `HTTPS_PROXY`/`HTTP_PROXY` 优先于此配置 |
| `relay_url` | Worker 中继地址（如 `https://oauth.shenliuyu18.ccwu.cc`），设置后 API 改道 `{relay}/gh-api/*`、上传改道 `{relay}/gh-uploads/*`、git 推送改道 `{relay}/gh-git/*` 经 Worker 转发 GitHub；必须 https（localhost 除外）。环境变量 `GITHUB_RELAY_URL` 优先于此配置 |

### 国内网络不稳定：代理 / 中继 / API 兜底

直连 GitHub 经常被重置时，三条通路按需组合（都不设则直连，行为不变）：

1. **本地代理**：本机有 FlClash 等代理时，在 `config.json` 写 `"github_proxy": "http://127.0.0.1:7890"`（端口按你的代理软件改），或在 MCP 配置 `env` 里设 `HTTPS_PROXY`。API、下载、git 推送统一生效。
2. **Worker 中继**：没有本地代理时写 `"relay_url": "https://oauth.shenliuyu18.ccwu.cc"`，流量经 Cloudflare Worker 转发到固定 GitHub 主机（只转发 `api.github.com`/`uploads.github.com`/`github.com` 的 git 端点，不是开放代理；token 只随请求头转交、不记录）。自建 Worker 见 `worker/README.md`，把 `relay_url` 换成你自己的 Worker 地址。
3. **API 兜底同步**：`gh_git_push` 网络失败时自动改走 Git Data API 同步，见[本地 Git 推送](#本地-git-推送)。

### 环境变量

写在 MCP 配置的 `env` 里即可。全部可选，不设则用默认值。

**登录与主机**

| 变量 | 说明 | 默认 |
| --- | --- | --- |
| `GITHUB_TOKEN` / `GH_TOKEN` / `GITHUB_PERSONAL_ACCESS_TOKEN` | 直接用 token 登录，优先级最高，覆盖本机登录文件 | — |
| `GITHUB_CLIENT_ID` | 自备 OAuth App 的 Client ID | 内置 `Ov23liI1QOeuszYJWO12`（仅代理模式） |
| `GITHUB_CLIENT_SECRET` | 自备 OAuth App 的 Client Secret；设置后 `gh_login_oauth` 改走直连 | — |
| `GITHUB_OAUTH_PROXY_URL` | 覆盖免配置代理回调地址（自建 Worker） | 维护者部署的 Worker 地址 |
| `GITHUB_HOST` | 默认 GitHub 主机（Enterprise 域名） | `github.com` |
| `CODEARTS_GITHUB_CONNECTOR_DIR` | 数据目录 | `~/.codearts/mcp/github-connector` |

**工具集与安全开关**

| 变量 | 说明 | 示例 |
| --- | --- | --- |
| `GITHUB_TOOLSETS` | 只启用指定工具集（逗号分隔）；留空 = 全部。可用值见[工具一览](#工具一览) | `repos,issues,pull_requests` |
| `GITHUB_EXCLUDE_TOOLS` | 排除指定工具（优先级最高） | `gh_repo_delete,gh_pr_merge` |
| `GITHUB_READ_ONLY` | `1`/`true`/`yes`/`on` 时只暴露只读工具，写工具直接禁用 | `1` |
| `GITHUB_LOCKDOWN` | `1` 等真值时开启 Lockdown：公开仓库中，无 push 权限作者的内容文本被占位过滤（best-effort，防提示注入；私有仓库不受影响） | `1` |

示例（只读 + 精简工具集）：

```json
{
  "mcpServers": {
    "github": {
      "command": "node",
      "args": ["/absolute/path/to/github-mcp-connector/index.js"],
      "env": { "GITHUB_READ_ONLY": "1", "GITHUB_TOOLSETS": "repos,issues,pull_requests" }
    }
  }
}
```

**传输与服务端**

| 变量 | 说明 | 默认 |
| --- | --- | --- |
| `GITHUB_MCP_TRANSPORT` | `stdio` / `http` / `both` | `stdio`（仅 stdio） |
| `GITHUB_MCP_HTTP_HOST` | HTTP 监听地址 | `127.0.0.1` |
| `GITHUB_MCP_HTTP_PORT` | HTTP 端口；设置后即使未指定 transport 也启用 HTTP | `8788` |
| `GITHUB_MCP_HTTP_TOKEN` | HTTP 请求需带 `Authorization: Bearer <token>`；不设时自动生成随机 token 打印到 stderr | 自动生成 |
| `GITHUB_MCP_SERVER_NAME` / `GITHUB_MCP_SERVER_TITLE` | 自定义 `serverInfo.name` / `title` | `codearts-github-connector` / `GitHub` |
| `GITHUB_STRUCTURED_CONTENT` | `0`/`false`/`no`/`off` 时只返回文本、不返回 `structuredContent`（兼容严格客户端） | 开启 |

**网络与下载**

| 变量 | 说明 | 默认 |
| --- | --- | --- |
| `HTTPS_PROXY` / `HTTP_PROXY`（含小写） | 本地代理，优先于 `config.json` 的 `github_proxy`；API、下载、git 子进程统一生效 | — |
| `NO_PROXY`（含小写） | 不走代理的主机列表，透传给 git 子进程 | — |
| `GITHUB_RELAY_URL` | Worker 中继地址，优先于 `config.json` 的 `relay_url` | — |
| `GITHUB_REQUEST_TIMEOUT_MS` | REST 请求超时（毫秒） | `30000` |
| `GITHUB_DOWNLOAD_MIRROR` | 大文件下载镜像前缀（如 `https://gh-proxy.com/`）；Release 资产优先走镜像 | — |
| `GITHUB_DOWNLOAD_PROXY` | 下载用 HTTP(S) 代理（如 `http://127.0.0.1:7890`）；不设回退 `HTTPS_PROXY` / `HTTP_PROXY` | — |
| `GITHUB_DOWNLOAD_CHUNK_BYTES` | 下载分块大小（字节）；整块反复失败会自动拆半 | `1048576`（1 MB） |
| `GITHUB_DOWNLOAD_CONCURRENCY` | 下载并发连接数（1-16）；单连接被限速时并发叠加吞吐，设 `1` 为串行 | `8` |
| `GITHUB_DOWNLOAD_VIA_RELAY` | 设 `0` 关闭「配置了 `relay_url` 时 artifact/资产直链经 Worker `/gh-blob/` 转发」（默认开，先探测、不可用自动直连） | 开 |
| `GITHUB_ARTIFACT_NIGHTLY_FALLBACK` | 设 `0` 关闭 artifact 直连失败时 nightly.link 公开直链兜底（仅公开仓库） | 开 |
| `GITHUB_DOWNLOAD_IDLE_TIMEOUT_MS` | 下载空闲超时（长时间无数据才中断，非总时长） | `120000` |
| `GITHUB_DOWNLOAD_MAX_BYTES` | 单次下载总字节上限 | `2147483648`（2 GiB） |
| `GITHUB_DOWNLOAD_ALLOW_PRIVATE` | `1` 时允许下载指向私网/loopback/http（仅本地调试，生产勿开） | 关闭 |
| `GITHUB_MAX_RESPONSE_BYTES` | API 响应体上限 | `67108864`（64 MiB） |
| `GITHUB_RESOLVE` | DNS 覆盖，绕过 hosts 劫持/本地反代：`1`/`auto` 用真实 DNS 解析 GitHub 域名；或写显式映射 `api.github.com=20.205.243.168,github.com=...` | 关闭 |

**端点覆盖（一般仅测试 / 特殊部署）**

| 变量 | 说明 |
| --- | --- |
| `GITHUB_API_BASE` | 覆盖 REST API 基础地址 |
| `GITHUB_OAUTH_BASE` | 覆盖 OAuth / 设备流端点基础地址 |
| `GITHUB_GRAPHQL_URL` | 覆盖 GraphQL 端点 |

## 安全与隐私

- **凭证只在本机**：token 以 AES-256-GCM 加密保存在数据目录（密钥由机器名 + 用户名 + 本机随机盐经 scrypt 派生），文件权限 `0600`、目录 `0700`；自备 `client_secret` 直连登录后同样加密保存。⚠️ **加密边界**：密钥材料（盐）与密文同在数据目录，加密防的是随手翻看与单文件外泄，**不防数据目录整体被拷走**（拿到目录 + 机器名/用户名即可离线解密）；系统钥匙串集成暂未做，介意者请用环境变量 token 并保护好数据目录权限。
- **免配置登录的取舍**：⚠️ 默认代理模式下，access token 与 **refresh_token** 在换取/续期（约每 8 小时）时都会经过维护者的 Cloudflare Worker 转交。Worker 不存储，但其运营者与 Cloudflare 基础设施在技术上能看到转交瞬间的明文——这是免配置的固有信任假设。Worker 代码在本仓库 [`worker/`](worker/) 开源可审计，设计上 token 不落盘、不写 KV/数据库、不打日志（`observability` 与 `invocation_logs` 均关闭，代码禁止打印 token/code/secret）、不出现在 URL 中（表单 POST 交回本机）、错误页不回显细节。介意的用户请改用自备直连、PAT、设备流或环境变量 token——这些方式完全不经过代理。
- **写操作是真的**：合并 PR、改文件、删仓库等会真实作用于 GitHub，执行前请确认目标。删仓库需授权范围含 `delete_repo`，默认未开启。
- **本机文件读写**：`gh_push_dir` 会递归读取指定本地目录并上传（默认忽略 `.git`/`node_modules`/`dist` 等、跳过二进制与超大文件，**默认排除 `.env*`/`*.pem`/`*.key`/`id_rsa*`/`.npmrc`/`credentials*.json` 等密钥类文件与 `.ssh`/`.aws` 等敏感目录，`.env.example` 放行**；`dir` 为 home 根/系统目录时拒绝），建议先 `dry_run: true` 预览。`gh_release_upload_asset` 命中密钥类文件时拒绝上传。下载工具（`gh_release_download_asset` / `gh_actions_artifact_download`）为非只读：目标已存在时默认拒绝、需显式 `overwrite: true`；敏感路径（`.ssh`、shell 启动文件、系统目录）与符号链接目标一律拒绝；下载强制 https 并拦截私网/loopback 重定向（镜像主机与 `GITHUB_DOWNLOAD_ALLOW_PRIVATE=1` 除外）。
- **签名提交**：GitHub API 无法代替用户生成 GPG/SSH 签名提交；需要签名时请本地签名后用 `gh_git_push` 推送。
- **最小权限建议**：不放心全量工具时，用 `GITHUB_READ_ONLY=1`、`GITHUB_TOOLSETS`、`GITHUB_EXCLUDE_TOOLS` 收窄暴露面；公开仓库内容场景可开 `GITHUB_LOCKDOWN=1` 降低提示注入风险（best-effort，非权限边界）。
- **Lockdown 覆盖范围**：REST 仓库内容与搜索结果按作者 push 权限递归过滤（含嵌套评论/审查）；**`gh_graphql` 在 Lockdown 下直接禁用**（响应无法按仓库/作者可靠过滤）；notifications/gists/raw 文件等无法归属仓库的内容不过滤，仍需人工警惕。
- **只读副作用说明**：标「只读」的工具仍可能有轻微本地副作用——`gh_status` 触发续期时写回加密凭证、`gh_git_status` 在本地执行 git 命令；下载类工具已改标非只读。
- **token 出境防护**：`gh_api` 完整 URL 仅允许 `api.github.com`/`uploads.github.com`/配置主机同源（配置了 `relay_url` 时另允许中继源），工具参数 `host` 不得偏离配置；API 路径参数统一逐段编码防端点穿越。
- **本地 git 硬化**：git 子进程只透传白名单环境变量（不带 `GITHUB_*` 密钥），并禁用仓库级 fsmonitor/hooks/ext 传输；分支/远端名做 refspec 注入校验，remote 必须存在于 `git remote` 列表。
- **HTTP 传输**：默认只监听回环地址且强制 token（未配置自动生成并打印 stderr）；回环绑定校验 Host/Origin 白名单、CORS 仅回环来源。对外监听务必固定配置 `GITHUB_MCP_HTTP_TOKEN`。

## 开发与测试

零依赖，克隆后直接跑测试（全部使用本地 mock，不访问真实 GitHub）：

```bash
npm test
```

依次运行 `test/` 下十套测试：`e2e.js`（MCP 握手、登录、注解、structuredContent、Resources/Prompts、加密落盘、REST/GraphQL）、`refresh.js`（令牌续期与 PAT 校验）、`lockdown.js`（内容过滤）、`modes.js`（工具集/只读/排除过滤）、`git-push.js`（本地推送与凭据）、`http.js`（HTTP/SSE 传输）、`scenario-dev.js`（开发闭环场景）、`oauth-proxy.js`（免配置代理登录与 Worker 回调）、`security.js`（安全修复回归：HTTP token/Origin、URL 白名单、密钥排除、限流、Lockdown 递归等）、`proxy-relay.js`（本地代理、Worker 中继与 API 兜底同步）。CI（GitHub Actions，Node 22）在 push 到 `main` 与 PR 时自动运行同一套测试。

## 项目结构

```
index.js            入口：MCP 协议分发 + stdio / HTTP·SSE 传输
lib/config.js       数据目录、配置、主机与端点、内置 Client ID 与代理地址
lib/auth.js         五种登录、凭证加密存取、自动续期
lib/api.js          GitHub REST / GraphQL 请求
lib/proxy.js        本地代理、Worker 中继改道与代理 fetch
lib/tools/          92 个工具定义（按领域分文件）与工具集注册表
lib/download.js     大文件下载（镜像/代理/分块）
lib/security.js     共享安全层（路径编码、密钥识别、安全落盘、限长读取）
lib/lockdown.js     Lockdown 内容过滤
lib/prompts.js      MCP Prompts 模板
lib/resolve.js      GITHUB_RESOLVE 的 DNS 覆盖
lib/util.js         通用工具函数
worker/             OAuth 代理 Worker（Cloudflare，独立部署，含中继）
test/               测试套件（十套，本地 mock）
```

## 常见问题

| 现象 | 处理 |
| --- | --- |
| 调用工具报「尚未登录 GitHub」 | 先调用 `gh_login_oauth`（免配置）或任一登录工具；或设置 `GITHUB_TOKEN` 环境变量 |
| 免配置登录浏览器没打开 | 工具返回的 `auth_url` 手动打开即可；或检查 `open_browser` 参数 |
| 免配置登录授权后没反应 | 确认本机 `127.0.0.1:8787` 未被占用（可用 `port` 参数换端口）；授权流程 10 分钟超时，超时后重新调用 |
| 本地 config 里留有旧 `client_secret` 导致直连失败 | 删掉 `config.json` 里的 `client_secret`（及自备 `client_id`），即恢复免配置代理；或传 `use_proxy: true` 强制代理 |
| `device_flow_disabled` | 设备流需在 OAuth App 设置页勾选 Enable Device Flow |
| 隔几小时就要重登 | 设备流 token 过期且无 `refresh_token`；改用免配置 OAuth 或长效 PAT；用 `gh_status` 看 `refreshable` |
| 免配置登录后 `refreshable=false` | 旧授权被复用时 GitHub 不再下发 `refresh_token`；到 GitHub「Settings → Applications → Authorized OAuth Apps」撤销该应用后重新授权，全新 grant 才会带 `refresh_token`（约 6 个月有效，之后自动无感续期） |
| 401 / 403 | token 失效或 scope 不足；重新登录，或登录时在 `scopes` 里补权限（如删仓库需 `delete_repo`） |
| `gh_git_push` 认证失败 | 先确认连接器已登录（`gh_status`）；凭据是选用顺序不自动重试，失效的连接器 token 需重新登录；SSH 远端确认 ssh-agent 已加载 key |
| 令牌解密失败 / 换了机器 | 旧 `auth.json` 与机器绑定无法解密，删除数据目录后重新登录 |
| 网络超时 / 下载慢 | 检查代理；大文件可设 `GITHUB_DOWNLOAD_MIRROR` 镜像或 `GITHUB_DOWNLOAD_PROXY`；hosts 被劫持时设 `GITHUB_RESOLVE=1` |
| 企业版连不上 | 设置 `GITHUB_HOST=<企业域名>`（或 config 的 `host`）；工具参数 `host` 与配置不一致会被拒绝；免配置代理仅适用于 github.com，企业版请用自备直连 / PAT / 设备流 |
| 客户端报 structuredContent 校验错误 | 设置 `GITHUB_STRUCTURED_CONTENT=0` 退回纯文本结果 |

## 许可证

MIT，见 [LICENSE](./LICENSE)。
