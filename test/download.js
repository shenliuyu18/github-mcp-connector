'use strict';

/**
 * 并发分块下载 / Worker 中继改写测试（全部本地 mock，不访问外网）。
 * 运行：node test/download.js
 */

const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

// 本地 mock 服务器需要放行私网，且不能被环境代理劫走
process.env.GITHUB_DOWNLOAD_ALLOW_PRIVATE = '1';
for (const k of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'GITHUB_DOWNLOAD_PROXY']) {
  delete process.env[k];
}

const { downloadUrlToFile, rewriteDownloadForRelay } = require('../lib/download');

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push(true);
    console.log(`  ✓ ${name}`);
  } catch (e) {
    results.push(false);
    console.error(`  ✗ ${name}\n    ${e.message}`);
  }
}

async function main() {
  const data = crypto.randomBytes(5 * 1024 * 1024 + 123);
  let reqs = 0;
  let maxInFlight = 0;
  let inFlight = 0;
  const srv = http.createServer((req, res) => {
    reqs += 1;
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    const done = () => { inFlight -= 1; };
    const m = /bytes=(\d+)-(\d+)/.exec(req.headers.range || '');
    // 每 3 个分块请求失败一次，锻炼重试路径
    if (m && Number(m[1]) > 0 && reqs % 3 === 0) {
      res.writeHead(500);
      res.end(done);
      return;
    }
    // 人为延迟，让并发可观测
    setTimeout(() => {
      if (m) {
        const s = Number(m[1]);
        const e = Math.min(Number(m[2]), data.length - 1);
        res.writeHead(206, {
          'Content-Range': `bytes ${s}-${e}/${data.length}`,
          'Content-Length': e - s + 1,
        });
        res.end(data.subarray(s, e + 1), done);
      } else {
        res.writeHead(200, { 'Content-Length': data.length });
        res.end(data, done);
      }
    }, 30);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const out = path.join(os.tmpdir(), `gh-dl-test-${Date.now()}.bin`);

  await check('并发分块下载完整且内容一致（失败重试后）', async () => {
    const r = await downloadUrlToFile(`${base}/f.zip`, out, {
      overwrite: true, concurrency: 6, chunkSizeBytes: 512 * 1024,
    });
    assert.strictEqual(r.bytes, data.length);
    assert.ok(fs.readFileSync(out).equals(data));
    assert.ok(maxInFlight > 1, `应有并发请求，实际峰值 ${maxInFlight}`);
  });

  await check('concurrency=1 串行下载同样完整', async () => {
    const r = await downloadUrlToFile(`${base}/f.zip`, out, {
      overwrite: true, concurrency: 1, chunkSizeBytes: 1024 * 1024,
    });
    assert.strictEqual(r.bytes, data.length);
    assert.ok(fs.readFileSync(out).equals(data));
  });

  await check('中继改写只放行 Blob/githubusercontent 主机', async () => {
    const relay = 'https://oauth.example.com';
    assert.strictEqual(
      rewriteDownloadForRelay('https://pipelines.actions.githubusercontent.com/x/y.zip?sig=1', relay),
      'https://oauth.example.com/gh-blob/pipelines.actions.githubusercontent.com/x/y.zip?sig=1'
    );
    assert.strictEqual(
      rewriteDownloadForRelay('https://productionresultssa1.blob.core.windows.net/a/b?se=1', relay),
      'https://oauth.example.com/gh-blob/productionresultssa1.blob.core.windows.net/a/b?se=1'
    );
    assert.strictEqual(rewriteDownloadForRelay('https://evil.example.com/x.zip', relay), null);
    assert.strictEqual(rewriteDownloadForRelay('https://api.github.com/repos/a/b', relay), null);
    assert.strictEqual(rewriteDownloadForRelay('http://x.blob.core.windows.net/a', relay), null);
    assert.strictEqual(rewriteDownloadForRelay('https://x.blob.core.windows.net/a', null), null);
  });

  srv.close();
  fs.rmSync(out, { force: true });
  const passed = results.filter(Boolean).length;
  console.log(`download: ${passed}/${results.length} 通过`);
  if (passed !== results.length) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
