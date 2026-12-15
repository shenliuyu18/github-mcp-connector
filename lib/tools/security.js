'use strict';

const { str, num } = require('../util');

function dependabotSummary(alert) {
  const dep = alert.dependency || {};
  const pkg = dep.package || {};
  const adv = alert.security_advisory || {};
  return {
    number: alert.number,
    state: alert.state,
    dependency: pkg.name ? `${pkg.name}${pkg.ecosystem ? ` (${pkg.ecosystem})` : ''}` : undefined,
    manifest_path: dep.manifest_path,
    severity: adv.severity,
    summary: adv.summary,
    ghsa_id: adv.ghsa_id,
    cve_id: adv.cve_id,
    created_at: alert.created_at,
    html_url: alert.html_url,
  };
}

function codeScanningSummary(alert) {
  const rule = alert.rule || {};
  const instance = alert.most_recent_instance || {};
  const loc = instance.location || {};
  return {
    number: alert.number,
    state: alert.state,
    rule_id: rule.id,
    severity: rule.severity || rule.security_severity_level,
    description: rule.description,
    tool: alert.tool && alert.tool.name,
    path: loc.path,
    start_line: loc.start_line,
    created_at: alert.created_at,
    html_url: alert.html_url,
  };
}

function secretScanningSummary(alert) {
  return {
    number: alert.number,
    state: alert.state,
    secret_type: alert.secret_type,
    secret_type_display_name: alert.secret_type_display_name,
    created_at: alert.created_at,
    resolved_at: alert.resolved_at,
    html_url: alert.html_url,
  };
}

module.exports = [
  {
    name: 'gh_dependabot_alerts',
    description: '列出仓库的 Dependabot 依赖漏洞告警。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        state: { type: 'string', description: 'open/dismissed/fixed/auto_dismissed，默认 open。' },
        severity: { type: 'string', description: 'low/medium/high/critical（可选）。' },
        per_page: { type: 'number' },
        after: { type: 'string', description: '游标分页：传入上一次返回的 next 游标获取下一页（该端点不支持 page）。' },
      },
      required: ['owner', 'repo'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { data, meta } = await ctx.api({
        path: `/repos/${str(args, 'owner', { required: true })}/${str(args, 'repo', { required: true })}/dependabot/alerts`,
        query: {
          state: str(args, 'state', { def: 'open' }),
          severity: str(args, 'severity'),
          per_page: num(args, 'per_page', { def: 30, min: 1, max: 100 }),
          after: str(args, 'after'),
        },
      });
      const items = Array.isArray(data) ? data : [];
      return { count: items.length, next: meta && meta.nextPage, items: items.map(dependabotSummary) };
    },
  },
  {
    name: 'gh_dependabot_alert',
    description: '获取单个 Dependabot 告警详情。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        alert_number: { type: 'number' },
      },
      required: ['owner', 'repo', 'alert_number'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { data } = await ctx.api({
        path: `/repos/${str(args, 'owner', { required: true })}/${str(args, 'repo', { required: true })}/dependabot/alerts/${num(args, 'alert_number', { required: true, min: 1 })}`,
      });
      return data;
    },
  },
  {
    name: 'gh_code_scanning_alerts',
    description: '列出仓库的 Code Scanning（代码扫描）告警。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        state: { type: 'string', description: 'open/dismissed/fixed，默认 open。' },
        per_page: { type: 'number' },
        page: { type: 'number' },
      },
      required: ['owner', 'repo'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { data } = await ctx.api({
        path: `/repos/${str(args, 'owner', { required: true })}/${str(args, 'repo', { required: true })}/code-scanning/alerts`,
        query: {
          state: str(args, 'state', { def: 'open' }),
          per_page: num(args, 'per_page', { def: 30, min: 1, max: 100 }),
          page: num(args, 'page', { def: 1, min: 1 }),
        },
      });
      const items = Array.isArray(data) ? data : [];
      return { count: items.length, items: items.map(codeScanningSummary) };
    },
  },
  {
    name: 'gh_secret_scanning_alerts',
    description: '列出仓库的 Secret Scanning（密钥扫描）告警。',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        state: { type: 'string', description: 'open/resolved，默认 open。' },
        per_page: { type: 'number' },
        page: { type: 'number' },
      },
      required: ['owner', 'repo'],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const { data } = await ctx.api({
        path: `/repos/${str(args, 'owner', { required: true })}/${str(args, 'repo', { required: true })}/secret-scanning/alerts`,
        query: {
          state: str(args, 'state', { def: 'open' }),
          per_page: num(args, 'per_page', { def: 30, min: 1, max: 100 }),
          page: num(args, 'page', { def: 1, min: 1 }),
        },
      });
      const items = Array.isArray(data) ? data : [];
      return { count: items.length, items: items.map(secretScanningSummary) };
    },
  },
];
