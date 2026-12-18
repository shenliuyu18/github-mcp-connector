'use strict';

/**
 * 工具注册表：在每个工具定义之上叠加「工具集（toolset）+ 只读/破坏性」元数据，
 * 并按环境变量做启用/排除/只读过滤。集中一处维护，避免散落到各工具文件。
 *
 * 支持的环境变量：
 *   GITHUB_TOOLSETS        允许的工具集（逗号分隔；留空=全部）
 *   GITHUB_EXCLUDE_TOOLS   要排除的工具名（逗号分隔）
 *   GITHUB_READ_ONLY       1/true 时只暴露只读工具，并阻止所有写操作
 */

const core = require('./core');
const repos = require('./repos');
const issues = require('./issues');
const pulls = require('./pulls');
const search = require('./search');
const actions = require('./actions');
const other = require('./other');
const projects = require('./projects');
const discussions = require('./discussions');
const security = require('./security');
const assets = require('./assets');
const settings = require('./settings');
const git = require('./git');

const raw = [
  ...core,
  ...repos,
  ...issues,
  ...pulls,
  ...search,
  ...actions,
  ...other,
  ...projects,
  ...discussions,
  ...security,
  ...assets,
  ...settings,
  ...git,
];

// toolset: 工具集；readOnly: 是否只读；destructive: 是否具破坏性（删除/覆盖/合并等）；
// idempotent: 写操作中重复调用无额外效果的（状态设定/删除类；创建/追加/触发类不标，只读工具恒为 true）
const META = {
  // context
  gh_login: { toolset: 'context', readOnly: false },
  gh_login_pat: { toolset: 'context', readOnly: false },
  gh_login_oauth: { toolset: 'context', readOnly: false },
  gh_status: { toolset: 'context', readOnly: true },
  gh_logout: { toolset: 'context', readOnly: false, destructive: true , idempotent: true},
  // core 透传
  gh_api: { toolset: 'core', readOnly: false, destructive: true },
  gh_graphql: { toolset: 'core', readOnly: false, destructive: true },
  // search
  gh_search: { toolset: 'search', readOnly: true },
  // repos
  gh_repo_get: { toolset: 'repos', readOnly: true },
  gh_repo_list: { toolset: 'repos', readOnly: true },
  gh_repo_contents: { toolset: 'repos', readOnly: true },
  gh_branch_list: { toolset: 'repos', readOnly: true },
  gh_commit_list: { toolset: 'repos', readOnly: true },
  gh_repo_create: { toolset: 'repos', readOnly: false },
  gh_repo_update: { toolset: 'repos', readOnly: false , idempotent: true},
  gh_repo_delete: { toolset: 'repos', readOnly: false, destructive: true , idempotent: true},
  gh_repo_write_file: { toolset: 'repos', readOnly: false , idempotent: true},
  gh_repo_delete_file: { toolset: 'repos', readOnly: false, destructive: true , idempotent: true},
  gh_branch_create: { toolset: 'repos', readOnly: false },
  gh_branch_delete: { toolset: 'repos', readOnly: false, destructive: true , idempotent: true},
  gh_push_files: { toolset: 'repos', readOnly: false },
  gh_push_dir: { toolset: 'repos', readOnly: false, destructive: true },
  // issues
  gh_issue_list: { toolset: 'issues', readOnly: true },
  gh_issue_get: { toolset: 'issues', readOnly: true },
  gh_issue_create: { toolset: 'issues', readOnly: false },
  gh_issue_update: { toolset: 'issues', readOnly: false , idempotent: true},
  gh_issue_comment: { toolset: 'issues', readOnly: false },
  gh_issue_lock: { toolset: 'issues', readOnly: false , idempotent: true},
  gh_issue_unlock: { toolset: 'issues', readOnly: false , idempotent: true},
  gh_issue_transfer: { toolset: 'issues', readOnly: false, destructive: true },
  // pull requests
  gh_pr_list: { toolset: 'pull_requests', readOnly: true },
  gh_pr_get: { toolset: 'pull_requests', readOnly: true },
  gh_pr_create: { toolset: 'pull_requests', readOnly: false },
  gh_pr_update: { toolset: 'pull_requests', readOnly: false , idempotent: true},
  gh_pr_merge: { toolset: 'pull_requests', readOnly: false, destructive: true , idempotent: true},
  gh_pr_review: { toolset: 'pull_requests', readOnly: false },
  gh_pr_diff: { toolset: 'pull_requests', readOnly: true },
  gh_pr_comments: { toolset: 'pull_requests', readOnly: true },
  gh_pr_checks: { toolset: 'pull_requests', readOnly: true },
  gh_pr_request_reviewers: { toolset: 'pull_requests', readOnly: false , idempotent: true},
  gh_pr_update_branch: { toolset: 'pull_requests', readOnly: false },
  gh_pr_set_draft: { toolset: 'pull_requests', readOnly: false , idempotent: true},
  gh_pr_auto_merge: { toolset: 'pull_requests', readOnly: false , idempotent: true},
  gh_pr_review_threads: { toolset: 'pull_requests', readOnly: true },
  gh_pr_resolve_thread: { toolset: 'pull_requests', readOnly: false , idempotent: true},
  gh_pr_review_reply: { toolset: 'pull_requests', readOnly: false },
  // actions
  gh_actions_runs: { toolset: 'actions', readOnly: true },
  gh_actions_run: { toolset: 'actions', readOnly: true },
  gh_actions_logs: { toolset: 'actions', readOnly: true },
  gh_actions_dispatch: { toolset: 'actions', readOnly: false },
  gh_actions_cancel: { toolset: 'actions', readOnly: false , idempotent: true},
  gh_actions_rerun: { toolset: 'actions', readOnly: false },
  gh_actions_jobs: { toolset: 'actions', readOnly: true },
  gh_actions_artifacts: { toolset: 'actions', readOnly: true },
  gh_actions_artifact_download: { toolset: 'actions', readOnly: false, destructive: true , idempotent: true}, // 写本地文件
  gh_actions_workflows: { toolset: 'actions', readOnly: true },
  gh_actions_workflow_toggle: { toolset: 'actions', readOnly: false , idempotent: true},
  gh_commit_status_create: { toolset: 'actions', readOnly: false },
  // releases
  gh_release_list: { toolset: 'releases', readOnly: true },
  gh_release_create: { toolset: 'releases', readOnly: false },
  gh_release_update: { toolset: 'releases', readOnly: false , idempotent: true},
  gh_release_delete: { toolset: 'releases', readOnly: false, destructive: true , idempotent: true},
  gh_release_upload_asset: { toolset: 'releases', readOnly: false },
  gh_release_download_asset: { toolset: 'releases', readOnly: false, destructive: true , idempotent: true}, // 写本地文件
  // tags
  gh_tag_list: { toolset: 'tags', readOnly: true },
  gh_tag_create: { toolset: 'tags', readOnly: false },
  // labels
  gh_label_list: { toolset: 'labels', readOnly: true },
  gh_label_write: { toolset: 'labels', readOnly: false, destructive: true },
  // gists
  gh_gist_list: { toolset: 'gists', readOnly: true },
  gh_gist_create: { toolset: 'gists', readOnly: false },
  // orgs
  gh_org_repos: { toolset: 'orgs', readOnly: true },
  gh_org_members: { toolset: 'orgs', readOnly: true },
  // users
  gh_user_get: { toolset: 'users', readOnly: true },
  // notifications
  gh_notifications: { toolset: 'notifications', readOnly: true },
  // projects
  gh_project_list: { toolset: 'projects', readOnly: true },
  gh_project_items: { toolset: 'projects', readOnly: true },
  // discussions
  gh_discussion_list: { toolset: 'discussions', readOnly: true },
  gh_discussion_get: { toolset: 'discussions', readOnly: true },
  gh_discussion_comment: { toolset: 'discussions', readOnly: false },
  gh_discussion_answer: { toolset: 'discussions', readOnly: false , idempotent: true},
  // security
  gh_dependabot_alerts: { toolset: 'dependabot', readOnly: true },
  gh_dependabot_alert: { toolset: 'dependabot', readOnly: true },
  gh_code_scanning_alerts: { toolset: 'code_security', readOnly: true },
  gh_secret_scanning_alerts: { toolset: 'secret_protection', readOnly: true },
  // settings
  gh_repo_topics: { toolset: 'repos', readOnly: true },
  gh_repo_topics_set: { toolset: 'repos', readOnly: false , idempotent: true},
  gh_repo_collaborators: { toolset: 'repos', readOnly: true },
  gh_repo_collaborator_set: { toolset: 'repos', readOnly: false , idempotent: true},
  gh_repo_collaborator_remove: { toolset: 'repos', readOnly: false, destructive: true , idempotent: true},
  gh_branch_protection: { toolset: 'repos', readOnly: true },
  // local git
  gh_git_status: { toolset: 'git', readOnly: true },
  gh_git_push: { toolset: 'git', readOnly: false, destructive: true , idempotent: true},
};

function parseList(value) {
  if (!value) return [];
  return String(value)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function toBool(value) {
  return ['1', 'true', 'yes', 'on'].includes(String(value || '').trim().toLowerCase());
}

const config = {
  requestedToolsets: parseList(process.env.GITHUB_TOOLSETS),
  excludeTools: parseList(process.env.GITHUB_EXCLUDE_TOOLS),
  readOnlyMode: toBool(process.env.GITHUB_READ_ONLY),
};

function decorate(tool) {
  const m = META[tool.name] || {};
  const readOnly = m.readOnly === true;
  const destructive = m.destructive === true;
  const idempotent = readOnly || m.idempotent === true;
  const openWorld = m.openWorld !== false;
  return {
    ...tool,
    toolset: m.toolset || 'core',
    readOnly,
    destructive,
    annotations: {
      readOnlyHint: readOnly,
      destructiveHint: destructive,
      idempotentHint: idempotent,
      openWorldHint: openWorld,
    },
  };
}

// 先全量校验（启动期暴露问题，而不是调用时才发现）
const all = raw.map(decorate);
const seen = new Set();
for (const tool of all) {
  if (!tool || !tool.name || typeof tool.handler !== 'function' || !tool.inputSchema) {
    throw new Error(`工具定义非法：${tool && tool.name ? tool.name : JSON.stringify(tool)}`);
  }
  if (seen.has(tool.name)) throw new Error(`重复的工具名：${tool.name}`);
  seen.add(tool.name);
}

// 按配置过滤出最终暴露给 LLM 的工具集合
const excludeSet = new Set(config.excludeTools);
const enabled = all.filter((tool) => {
  if (excludeSet.has(tool.name)) return false;
  if (config.requestedToolsets.length && !config.requestedToolsets.includes(tool.toolset)) return false;
  if (config.readOnlyMode && !tool.readOnly) return false;
  return true;
});

module.exports = enabled;
module.exports.all = all;
module.exports.config = config;
module.exports.getTool = (name) => all.find((t) => t.name === name) || null;
module.exports.isEnabled = (name) => enabled.some((t) => t.name === name);
module.exports.getMeta = (name) => {
  const t = all.find((x) => x.name === name);
  return t ? { toolset: t.toolset, readOnly: t.readOnly, destructive: t.destructive } : null;
};
module.exports.toolsets = () => [...new Set(all.map((t) => t.toolset))].sort();
