'use strict';

/** gh_actions_logs 截断/grep/失败标注测试（mock ctx.api，不访问外网）。 */
const assert = require('node:assert');
const actions = require('../lib/tools/actions');
const tool = actions.find((t) => t.name === 'gh_actions_logs');
assert(tool, 'gh_actions_logs 存在');

const bigLog = Array.from({ length: 1000 }, (_, i) => `line ${i + 1}`).join('\n') + '\nERROR boom\nlast line';
const ctx = {
  api: async ({ path }) => {
    if (path.endsWith('/logs')) return { data: bigLog };
    if (path.endsWith('/jobs')) return { data: { jobs: [
      { id: 1, name: 'build', status: 'completed', conclusion: 'failure', steps: [{ name: 'test', conclusion: 'failure' }, { name: 'setup', conclusion: 'success' }] },
      { id: 2, name: 'lint', status: 'completed', conclusion: 'success', steps: [] },
    ] } };
    throw new Error('unexpected ' + path);
  },
};

(async () => {
  const tail = await tool.handler({ owner: 'o', repo: 'r', job_id: 9 }, ctx);
  assert.strictEqual(tail.truncated, true);
  assert.strictEqual(tail.returned_lines, 200);
  assert(tail.log.endsWith('last line'));
  assert.strictEqual(tail.total_lines, 1002);

  const full = await tool.handler({ owner: 'o', repo: 'r', job_id: 9, full: true }, ctx);
  assert.strictEqual(full.truncated, false);
  assert(full.log.startsWith('line 1'));

  const grep = await tool.handler({ owner: 'o', repo: 'r', job_id: 9, grep: 'error' }, ctx);
  assert(grep.log.includes('1001: ERROR boom'));
  assert(grep.log.includes('1002: last line'));

  const list = await tool.handler({ owner: 'o', repo: 'r', run_id: 5 }, ctx);
  assert.deepStrictEqual(list.failed_jobs, [1]);
  assert.deepStrictEqual(list.jobs[0].failed_steps, ['test']);
  assert.strictEqual(list.jobs[1].failed, false);

  console.log('actions-logs: 4/4 通过');
})().catch((e) => { console.error(e); process.exit(1); });
