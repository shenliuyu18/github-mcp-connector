'use strict';

/**
 * MCP Prompts：常用的工作流提示模板，供客户端直接选用。
 */

const PROMPTS = [
  {
    name: 'summarize_pr',
    description: '总结一个 Pull Request 的变更目的、关键改动与风险',
    arguments: [
      { name: 'owner', description: '仓库所有者', required: true },
      { name: 'repo', description: '仓库名', required: true },
      { name: 'number', description: 'PR 编号', required: true },
    ],
  },
  {
    name: 'review_pr',
    description: '对 Pull Request 做代码审查并给出结论建议',
    arguments: [
      { name: 'owner', description: '仓库所有者', required: true },
      { name: 'repo', description: '仓库名', required: true },
      { name: 'number', description: 'PR 编号', required: true },
    ],
  },
  {
    name: 'triage_issue',
    description: '分析 Issue 的严重程度、根因与处理建议',
    arguments: [
      { name: 'owner', description: '仓库所有者', required: true },
      { name: 'repo', description: '仓库名', required: true },
      { name: 'number', description: 'Issue 编号', required: true },
    ],
  },
];

function list() {
  return PROMPTS.map((p) => ({ name: p.name, description: p.description, arguments: p.arguments }));
}

function build(name, args) {
  const owner = args.owner || '<owner>';
  const repo = args.repo || '<repo>';
  const number = args.number || '<number>';
  switch (name) {
    case 'summarize_pr':
      return `请调用 gh_pr_get 获取 ${owner}/${repo} 的 PR #${number}，然后总结：1) 变更目的与范围；2) 关键代码改动；3) 潜在风险与测试建议。`;
    case 'review_pr':
      return `请对 ${owner}/${repo} 的 PR #${number} 进行代码审查：先调用 gh_pr_get 拉取详情与变更文件，再逐项指出正确性、安全性、可维护性与测试覆盖方面的问题，最后给出 APPROVE 或 REQUEST_CHANGES 的建议及理由。`;
    case 'triage_issue':
      return `请分析 ${owner}/${repo} 的 Issue #${number}：调用 gh_issue_get 读取详情，判断严重程度与影响范围，给出复现步骤、可能的根因与处理建议，并推荐合适的标签。`;
    default:
      return '';
  }
}

function get(name, args = {}) {
  const prompt = PROMPTS.find((p) => p.name === name);
  if (!prompt) return null;
  return {
    description: prompt.description,
    messages: [{ role: 'user', content: { type: 'text', text: build(name, args) } }],
  };
}

module.exports = { list, get, PROMPTS };
