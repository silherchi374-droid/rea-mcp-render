'use strict';
/**
 * Local verification for server/proxy.js.
 *
 * Starts the proxy with a stub MCP server (tests/stub-mcp.js) standing in
 * for the real REA process, then checks through the proxy:
 *   1. /healthz -> 200 {"ok":true}
 *   2. GET / -> 404
 *   3. POST /wrong-secret/mcp -> 404 (secret required)
 *   4. GET /<secret>/upload -> 200 HTML form
 *   5. POST /<secret>/mcp initialize -> 200 + Mcp-Session-Id header
 *   6. POST /<secret>/mcp tools/list (with session) -> 200, stub tools present
 *   7. POST /<secret>/mcp tools/call -> 200 canned result
 *   8. GET /<secret>/mcp (with session) -> 200 SSE stream, event arrives
 *   9. DELETE /<secret>/mcp (with session) -> 200
 *  10. POST /<secret>/upload multipart binary file -> 200 {path,name,size},
 *      file on disk byte-identical
 *  11. POST /wrong-secret/upload -> 404
 *  12. POST /<secret>/upload with no file -> 400
 *  13. POST /<secret>/mcp tools/list without session -> 400 forwarded
 *
 * Run: npm test   (or: node tests/verify-proxy.js)
 * Exits 0 when every check passes, 1 otherwise.
 */

const http = require('node:http');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');

const ROOT = path.join(__dirname, '..');
const PROXY_PORT = 3456;
const INTERNAL_PORT = 3101;
const SECRET = 'test-secret-0123456789abcdef-test';
const UPLOAD_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rea-proxy-test-uploads-'));

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

function request({ method = 'GET', path: p, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const cleanHeaders = {};
    for (const [k, v] of Object.entries(headers)) {
      if (v !== undefined && v !== null) cleanHeaders[k] = v;
    }
    const req = http.request(
      { host: '127.0.0.1', port: PROXY_PORT, path: p, method, headers: cleanHeaders },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }),
        );
      },
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForHealth(timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await request({ path: '/healthz' });
      if (r.status === 200) return true;
    } catch (_) {
      // not up yet
    }
    await sleep(250);
  }
  return false;
}

function buildMultipart(boundary, fileName, fileContent) {
  const parts = [];
  parts.push(Buffer.from(`--${boundary}\r\n`));
  parts.push(
    Buffer.from(
      `Content-Disposition: form-data; name="file"; filename="${fileName}"\r\n` +
        'Content-Type: application/octet-stream\r\n\r\n',
    ),
  );
  parts.push(fileContent);
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));
  return Buffer.concat(parts);
}

async function main() {
  const proxy = spawn('node', [path.join(ROOT, 'server', 'proxy.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(PROXY_PORT),
      REA_SECRET: SECRET,
      REA_INTERNAL_PORT: String(INTERNAL_PORT),
      REA_CMD: 'node',
      REA_CMD_ARGS: `${path.join(ROOT, 'tests', 'stub-mcp.js')} --port {port}`,
      UPLOAD_DIR,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proxy.stdout.on('data', (d) => process.stdout.write(`[proxy] ${d}`));
  proxy.stderr.on('data', (d) => process.stderr.write(`[proxy:err] ${d}`));

  let sessionId = null;
  try {
    check('proxy becomes healthy', await waitForHealth(), 'GET /healthz -> 200');

    // 1. healthz body
    {
      const r = await request({ path: '/healthz' });
      const body = JSON.parse(r.body.toString());
      check('GET /healthz returns {"ok":true}', r.status === 200 && body.ok === true);
    }

    // 2. root 404
    {
      const r = await request({ path: '/' });
      check('GET / -> 404', r.status === 404);
    }

    // 3. wrong secret -> 404
    {
      const r = await request({
        method: 'POST',
        path: '/wrong-secret/mcp',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      });
      check('POST /wrong-secret/mcp -> 404', r.status === 404);
    }

    // 4. upload form
    {
      const r = await request({ path: `/${SECRET}/upload` });
      check(
        'GET /<secret>/upload -> 200 HTML form',
        r.status === 200 && r.body.toString().includes('<form'),
        `status=${r.status}`,
      );
    }

    // 5. initialize through the proxy
    {
      const r = await request({
        method: 'POST',
        path: `/${SECRET}/mcp`,
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'verify', version: '0' } },
        }),
      });
      sessionId = r.headers['mcp-session-id'];
      const body = JSON.parse(r.body.toString());
      check(
        'POST /<secret>/mcp initialize -> 200 + Mcp-Session-Id',
        r.status === 200 && sessionId === 'stub-session-1' && body.result?.serverInfo?.name === 'stub-rea',
        `status=${r.status} session=${sessionId}`,
      );
    }

    // 6-9. Session-dependent checks (skipped as failures if initialize failed).
    if (!sessionId) {
      for (const n of ['POST tools/list -> 200, stub tools listed', 'POST tools/call -> 200 canned result', 'GET /<secret>/mcp -> SSE stream arrives', 'DELETE /<secret>/mcp -> 200']) {
        check(`${n} (skipped)`, false, 'initialize failed, no session id');
      }
    } else {
    // 6. tools/list with session
    {
      const r = await request({
        method: 'POST',
        path: `/${SECRET}/mcp`,
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-session-id': sessionId,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      });
      const body = JSON.parse(r.body.toString());
      const names = (body.result?.tools || []).map((t) => t.name);
      check(
        'POST tools/list -> 200, stub tools listed',
        r.status === 200 && names.includes('inspect_android_package'),
        `tools=${names.join(',')}`,
      );
    }

    // 7. tools/call
    {
      const r = await request({
        method: 'POST',
        path: `/${SECRET}/mcp`,
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-session-id': sessionId,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'inspect_android_package', arguments: { path: '/x.apk' } },
        }),
      });
      const body = JSON.parse(r.body.toString());
      check(
        'POST tools/call -> 200 canned result',
        r.status === 200 && body.result?.content?.[0]?.text?.includes('stub result'),
        `status=${r.status}`,
      );
    }

    // 8. SSE stream via GET
    {
      const r = await request({
        method: 'GET',
        path: `/${SECRET}/mcp`,
        headers: { accept: 'text/event-stream', 'mcp-session-id': sessionId },
      });
      const text = r.body.toString();
      check(
        'GET /<secret>/mcp -> SSE stream arrives',
        r.status === 200 &&
          String(r.headers['content-type'] || '').includes('text/event-stream') &&
          text.includes('event: message') &&
          text.includes('ping'),
        `status=${r.status} ct=${r.headers['content-type']}`,
      );
    }

    // 9. DELETE session
    {
      const r = await request({
        method: 'DELETE',
        path: `/${SECRET}/mcp`,
        headers: { 'mcp-session-id': sessionId },
      });
      check('DELETE /<secret>/mcp -> 200', r.status === 200, `status=${r.status}`);
    }
    }

    // 10. binary upload through the proxy
    {
      const boundary = '----testboundary1234';
      // Binary content incl. the boundary string inline (not a real delimiter)
      // and random bytes, to prove the upload is binary-safe.
      const fileContent = Buffer.concat([
        Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff, 0x00, 0xfe]),
        crypto.randomBytes(4096),
        Buffer.from('----testboundary1234-not-a-delimiter'),
        crypto.randomBytes(1024),
      ]);
      const body = buildMultipart(boundary, 'my-app.apk', fileContent);
      const r = await request({
        method: 'POST',
        path: `/${SECRET}/upload`,
        headers: {
          'content-type': `multipart/form-data; boundary=${boundary}`,
          'content-length': String(body.length),
        },
        body,
      });
      let saved = null;
      try {
        saved = JSON.parse(r.body.toString());
      } catch (_) {
        saved = null;
      }
      let onDiskOk = false;
      if (saved?.path) {
        try {
          const disk = fs.readFileSync(saved.path);
          onDiskOk = disk.equals(fileContent) && saved.size === fileContent.length;
        } catch (_) {
          onDiskOk = false;
        }
      }
      check(
        'POST /<secret>/upload stores binary file byte-identical',
        r.status === 200 && !!saved?.path && onDiskOk,
        `status=${r.status} saved=${saved?.path || r.body.toString().slice(0, 120)}`,
      );
    }

    // 11. upload with wrong secret -> 404
    {
      const r = await request({
        method: 'POST',
        path: '/wrong-secret/upload',
        headers: { 'content-type': 'multipart/form-data; boundary=x' },
        body: Buffer.from('--x--\r\n'),
      });
      check('POST /wrong-secret/upload -> 404', r.status === 404);
    }

    // 12. upload with no file -> 400
    {
      const boundary = '----emptyboundary';
      const body = Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="note"\r\n\r\nhello\r\n--${boundary}--\r\n`,
      );
      const r = await request({
        method: 'POST',
        path: `/${SECRET}/upload`,
        headers: {
          'content-type': `multipart/form-data; boundary=${boundary}`,
          'content-length': String(body.length),
        },
        body,
      });
      check('POST /<secret>/upload without file -> 400', r.status === 400, `status=${r.status}`);
    }

    // 13. tools/list without session -> upstream 400 forwarded
    {
      const r = await request({
        method: 'POST',
        path: `/${SECRET}/mcp`,
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list', params: {} }),
      });
      check('POST tools/list without session -> 400 forwarded', r.status === 400, `status=${r.status}`);
    }
  } finally {
    proxy.kill('SIGTERM');
    await new Promise((resolve) => {
      proxy.on('exit', resolve);
      setTimeout(resolve, 5000);
    });
    fs.rmSync(UPLOAD_DIR, { recursive: true, force: true });
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) {
    console.log(`FAILED: ${failed.map((f) => f.name).join(' | ')}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('verification crashed:', err);
  process.exit(1);
});
