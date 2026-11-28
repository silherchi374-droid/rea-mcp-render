'use strict';
/**
 * Minimal stub of REA's streamable-HTTP MCP endpoint, for local testing of
 * server/proxy.js only. It is NOT part of the deployed image (see
 * .dockerignore) and it does no analysis.
 *
 * Implements just enough of the MCP streamable HTTP transport:
 *  - POST /mcp  initialize  -> 200 JSON + Mcp-Session-Id header
 *  - POST /mcp  tools/list  -> 200 JSON with two fake tools (needs session)
 *  - POST /mcp  tools/call  -> 200 JSON canned result (needs session)
 *  - POST /mcp  notifications/initialized -> 202, empty body
 *  - GET  /mcp  -> 200 SSE stream with one event (needs session)
 *  - DELETE /mcp -> 200 {} (needs session)
 *
 * Usage: node tests/stub-mcp.js --port 3101
 */

const http = require('node:http');

const args = process.argv.slice(2);
let port = 3101;
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--port' && args[i + 1]) port = parseInt(args[i + 1], 10);
}

const SESSION = 'stub-session-1';

const TOOLS = [
  {
    name: 'inspect_android_package',
    description: 'Stub: inspect an Android APK package (fake tool for proxy tests).',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
  },
  {
    name: 'analyze_javascript_application',
    description: 'Stub: analyze a JavaScript application (fake tool for proxy tests).',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
  },
];

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json', ...extraHeaders });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname !== '/mcp') {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
    return;
  }

  const sessionId = req.headers['mcp-session-id'];

  if (req.method === 'GET') {
    // SSE stream for server-initiated messages.
    if (sessionId !== SESSION) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'missing or unknown session' }));
      return;
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'mcp-session-id': SESSION,
    });
    res.write('event: message\n');
    res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', method: 'ping', params: { from: 'stub-rea' } })}\n\n`);
    setTimeout(() => res.end(), 200);
    return;
  }

  if (req.method === 'DELETE') {
    if (sessionId !== SESSION) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'missing or unknown session' }));
      return;
    }
    sendJson(res, 200, {});
    return;
  }

  if (req.method !== 'POST') {
    res.writeHead(405, { 'content-type': 'text/plain' });
    res.end('method not allowed');
    return;
  }

  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch (_) {
    sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });
    return;
  }

  // Notification: no response body, 202.
  if (body.method === 'notifications/initialized') {
    res.writeHead(202);
    res.end();
    return;
  }

  if (body.method === 'initialize') {
    sendJson(
      res,
      200,
      {
        jsonrpc: '2.0',
        id: body.id ?? null,
        result: {
          protocolVersion: '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'stub-rea', version: '0.0.0-test' },
        },
      },
      { 'mcp-session-id': SESSION },
    );
    return;
  }

  // Every other method requires the session.
  if (sessionId !== SESSION) {
    sendJson(res, 400, {
      jsonrpc: '2.0',
      id: body.id ?? null,
      error: { code: -32000, message: 'missing or unknown Mcp-Session-Id' },
    });
    return;
  }

  if (body.method === 'tools/list') {
    sendJson(res, 200, { jsonrpc: '2.0', id: body.id ?? null, result: { tools: TOOLS } });
    return;
  }

  if (body.method === 'tools/call') {
    sendJson(res, 200, {
      jsonrpc: '2.0',
      id: body.id ?? null,
      result: {
        content: [{ type: 'text', text: `stub result for tool ${body.params?.name || '?'}` }],
        isError: false,
      },
    });
    return;
  }

  sendJson(res, 404, {
    jsonrpc: '2.0',
    id: body.id ?? null,
    error: { code: -32601, message: 'method not found (stub)' },
  });
});

server.listen(port, '127.0.0.1', () => {
  console.error(`[stub-rea] listening on 127.0.0.1:${port}/mcp`);
});
