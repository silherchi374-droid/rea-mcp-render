'use strict';
/**
 * rea-mcp-render — proxy for the REA MCP server on Render's free tier.
 *
 * What it does:
 *  - Spawns the REA MCP server in its opt-in HTTP mode on loopback
 *    (`rea mcp --http --host 127.0.0.1 --port <internal>`), so REA itself
 *    is never reachable from the internet.
 *  - Listens on Render's $PORT and exposes REA only under a secret path
 *    segment: /<REA_SECRET>/mcp . Requests without the exact secret get 404.
 *  - Streams MCP traffic (POST bodies, SSE responses, DELETE for session
 *    end) without buffering.
 *  - Serves GET /healthz (Render health check) and an upload endpoint
 *    POST|GET /<REA_SECRET>/upload so files (APKs, ...) can be sent to the
 *    server for analysis, because REA on the cloud cannot see the phone.
 *  - Serves GET /<REA_SECRET>/download/<filename> so uploaded files can
 *    be fetched back (e.g. by Muse's VM for local analysis). Same secret,
 *    no directory listing; filenames with '/' or '..' are rejected.
 *
 * Environment:
 *  PORT               Render-assigned public port (default 3000 locally)
 *  REA_SECRET         REQUIRED, >= 16 chars. The secret URL segment.
 *  REA_INTERNAL_PORT  loopback port for the REA child (default 3101)
 *  REA_CMD            command to spawn (default "rea")
 *  REA_CMD_ARGS       args, {port} is replaced (default
 *                     "mcp --http --host 127.0.0.1 --port {port}")
 *  UPLOAD_DIR         where uploaded files are stored (default ./uploads)
 *  MAX_UPLOAD_BYTES   upload size cap (default 100 MB)
 */

const http = require('node:http');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const Busboy = require('busboy');

const PORT = parseInt(process.env.PORT || '3000', 10);
const INTERNAL_PORT = parseInt(process.env.REA_INTERNAL_PORT || '3101', 10);
const SECRET = process.env.REA_SECRET || '';
const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(__dirname, '..', 'uploads');
const MAX_UPLOAD_BYTES = parseInt(process.env.MAX_UPLOAD_BYTES || String(100 * 1024 * 1024), 10);
const REA_CMD = process.env.REA_CMD || 'rea';
const REA_CMD_ARGS = process.env.REA_CMD_ARGS || 'mcp --http --host 127.0.0.1 --port {port}';

// Fail closed: without a secret the MCP endpoint would be public.
if (!SECRET || SECRET.length < 16) {
  console.error('[proxy] FATAL: REA_SECRET is missing or shorter than 16 characters.');
  console.error('[proxy] Set a long random REA_SECRET env var (Render dashboard > Environment).');
  console.error('[proxy] The server refuses to start without it, so REA is never exposed openly.');
  process.exit(1);
}

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

/* ------------------------------------------------------------------ */
/* REA child process                                                   */
/* ------------------------------------------------------------------ */

let reaChild = null;
let reaRestarts = 0;
let shuttingDown = false;

function startRea() {
  const args = REA_CMD_ARGS.replaceAll('{port}', String(INTERNAL_PORT))
    .split(/\s+/)
    .filter(Boolean);
  log(`starting REA: ${REA_CMD} ${args.join(' ')}`);
  let child;
  try {
    child = spawn(REA_CMD, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env },
    });
  } catch (err) {
    log(`REA spawn threw: ${err.message}`);
    scheduleRestart();
    return;
  }
  reaChild = child;
  child.stdout.on('data', (d) => {
    const line = d.toString().trim();
    if (line) log(`[rea stdout] ${line}`);
  });
  child.stderr.on('data', (d) => {
    const line = d.toString().trim();
    if (line) log(`[rea] ${line}`);
  });
  child.on('error', (err) => {
    log(`REA spawn error: ${err.message}`);
    reaChild = null;
    if (!shuttingDown) scheduleRestart();
  });
  child.on('exit', (code, signal) => {
    log(`REA exited (code=${code} signal=${signal})`);
    reaChild = null;
    if (!shuttingDown) scheduleRestart();
  });
}

function scheduleRestart() {
  reaRestarts += 1;
  const delay = Math.min(1000 * 2 ** Math.min(reaRestarts, 5), 30000);
  log(`respawning REA in ${delay} ms (restart #${reaRestarts})`);
  setTimeout(() => {
    if (!shuttingDown) startRea();
  }, delay);
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'te',
  'trailer',
  'proxy-authorization',
  'proxy-authenticate',
  'upgrade',
  'transfer-encoding',
]);

function secretsEqual(a, b) {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function notFound(res) {
  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('not found');
}

function json(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(body);
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function sanitizeFilename(name) {
  const base = path
    .basename(String(name || 'upload.bin'))
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 100);
  return base || 'upload.bin';
}

/* ------------------------------------------------------------------ */
/* MCP proxy: stream request -> REA on loopback, stream response back  */
/* ------------------------------------------------------------------ */

function proxyToRea(req, res) {
  // Forward all headers except hop-by-hop ones. Host is left for node to
  // set from host/port below (127.0.0.1:<port>) and Origin is stripped:
  // REA binds loopback, so a Host of 127.0.0.1 passes its checks, and a
  // missing Origin passes too. Forwarding the public Host/Origin would
  // make REA refuse the request with 403.
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) {
    const lk = k.toLowerCase();
    if (lk === 'host' || lk === 'origin' || HOP_BY_HOP.has(lk)) continue;
    headers[k] = v;
  }

  const upstream = http.request(
    {
      host: '127.0.0.1',
      port: INTERNAL_PORT,
      path: '/mcp',
      method: req.method,
      headers,
      timeout: 600000, // analysis calls can take minutes; 10 min cap
    },
    (upRes) => {
      const outHeaders = {};
      for (const [k, v] of Object.entries(upRes.headers)) {
        if (HOP_BY_HOP.has(k.toLowerCase())) continue;
        outHeaders[k] = v;
      }
      res.writeHead(upRes.statusCode, outHeaders);
      upRes.pipe(res);
    },
  );

  upstream.on('timeout', () => {
    upstream.destroy(new Error('upstream timeout'));
  });
  upstream.on('error', (err) => {
    log(`upstream error: ${err.message}`);
    if (!res.headersSent) {
      json(res, 502, {
        error: 'rea_unavailable',
        detail: 'REA MCP server is not reachable right now (starting up or restarting). Retry in a few seconds.',
      });
    } else {
      res.end();
    }
  });

  // If the client goes away mid-request (before its body was fully
  // received), stop the upstream request too. NOTE: IncomingMessage emits
  // 'close' also when a request completes normally, so only destroy when
  // the request did NOT complete — destroying on every 'close' would kill
  // the upstream call before REA can answer.
  req.on('close', () => {
    if (!req.complete && !res.writableEnded) upstream.destroy();
  });

  req.pipe(upstream);
}

/* ------------------------------------------------------------------ */
/* Upload endpoint                                                     */
/* ------------------------------------------------------------------ */

function listUploads() {
  try {
    return fs
      .readdirSync(UPLOAD_DIR, { withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => {
        const full = path.join(UPLOAD_DIR, e.name);
        let size = 0;
        try {
          size = fs.statSync(full).size;
        } catch (_) {
          size = 0;
        }
        return { name: e.name, size, fullPath: full };
      })
      .sort((a, b) => b.name.localeCompare(a.name));
  } catch (_) {
    return [];
  }
}

function uploadForm(req, res, secret) {
  const files = listUploads();
  const rows = files
    .map(
      (f) =>
        `<li><code>${escapeHtml(f.fullPath)}</code> — ${(f.size / 1048576).toFixed(2)} MB</li>`,
    )
    .join('\n') || '<li>لا يوجد ملفات بعد — No files yet</li>';
  const html = `<!DOCTYPE html>
<html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>رفع ملف للتحليل — REA</title></head>
<body style="font-family:sans-serif;max-width:640px;margin:2em auto;padding:0 1em">
<h1>رفع ملف للتحليل</h1>
<p>اختار ملف (مثلا APK) وارفعه. بعد الرفع، انسخ <b>مسار السيرفر</b> من القائمة
وأعطه للوكيل في Clozed Code مع سؤالك (مثلا: «حلّل هذا الملف»).</p>
<form method="POST" enctype="multipart/form-data">
<input type="file" name="file" required>
<button type="submit">رفع / Upload</button>
</form>
<p>الحد الأقصى: 100 MB للملف. الملفات تُحفظ على السيرفر فقط، وتضيع عند إعادة النشر أو إعادة التشغيل.</p>
<h2>الملفات المرفوعة</h2>
<ul>${rows}</ul>
</body></html>`;
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(html);
}

function handleUpload(req, res, secret) {
  if (req.method === 'GET') return uploadForm(req, res, secret);
  if (req.method !== 'POST') {
    res.writeHead(405, { 'content-type': 'text/plain' });
    res.end('method not allowed');
    return;
  }

  let bb;
  try {
    bb = Busboy({
      headers: req.headers,
      limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 },
    });
  } catch (err) {
    return json(res, 400, { error: 'bad_request', detail: 'expected multipart/form-data' });
  }

  let saved = null;
  let failure = null;
  let bbFinished = false;
  let writeFinished = false; // true when the file write stream is done (finish or close)
  let fileSeen = false;
  let responded = false;

  function finish() {
    if (responded) return;
    if (!bbFinished || !writeFinished) return;
    responded = true;
    if (failure) {
      const status = failure === 'file_too_large' ? 413 : 500;
      return json(res, status, { error: failure });
    }
    if (!saved) return json(res, 400, { error: 'no_file', detail: 'no file field named "file" was uploaded' });
    return json(res, 200, saved);
  }

  bb.on('file', (fieldName, file, info) => {
    if (fieldName !== 'file') {
      file.resume();
      return;
    }
    fileSeen = true;
    const safe = sanitizeFilename(info.filename || 'upload.bin');
    const storedName = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}-${safe}`;
    const dest = path.join(UPLOAD_DIR, storedName);
    const out = fs.createWriteStream(dest);
    let size = 0;
    file.on('data', (chunk) => {
      size += chunk.length;
    });
    file.on('limit', () => {
      failure = 'file_too_large';
      file.unpipe(out);
      out.destroy();
      fs.unlink(dest, () => {});
    });
    file.on('error', () => {
      failure = failure || 'write_error';
    });
    out.on('error', () => {
      failure = failure || 'write_error';
    });
    out.on('finish', () => {
      if (!failure) saved = { path: dest, name: storedName, size };
      writeFinished = true;
      finish();
    });
    // 'close' fires after 'finish', and also after destroy() (e.g. size
    // limit) where 'finish' never fires. Either way the write is done.
    out.on('close', () => {
      writeFinished = true;
      finish();
    });
    file.pipe(out);
  });

  bb.on('error', (err) => {
    log(`upload parse error: ${err.message}`);
    if (!responded) {
      responded = true;
      json(res, 400, { error: 'bad_upload', detail: err.message });
    }
  });
  bb.on('finish', () => {
    bbFinished = true;
    // No file part ever arrived: nothing will write, so do not wait.
    // When a file part DID arrive, wait for its write stream to finish
    // (busboy 'finish' can fire before the file is fully flushed).
    if (!fileSeen) writeFinished = true;
    finish();
  });

  req.pipe(bb);
}

/* ------------------------------------------------------------------ */
/* Download endpoint: GET /<secret>/download/<filename>               */
/* ------------------------------------------------------------------ */

function handleDownload(req, res, rawName) {
  if (req.method !== 'GET') {
    res.writeHead(405, { 'content-type': 'text/plain' });
    res.end('method not allowed');
    return;
  }

  // Decode first (so %2F / %2E%2E tricks are caught), then reject any
  // name that is not a single plain filename. Belt and braces: basename
  // plus a resolved-path prefix check so nothing can escape UPLOAD_DIR.
  // No directory listing: this route never lists files.
  let name;
  try {
    name = decodeURIComponent(rawName);
  } catch (_) {
    return notFound(res);
  }
  if (!name || name.includes('/') || name.includes('\\') || name.includes('..')) {
    return notFound(res);
  }
  const safe = path.basename(name);
  const uploadRoot = path.resolve(UPLOAD_DIR);
  const full = path.resolve(uploadRoot, safe);
  if (!full.startsWith(uploadRoot + path.sep)) return notFound(res);

  fs.stat(full, (err, st) => {
    if (err || !st.isFile()) return notFound(res);
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': st.size,
      'content-disposition': `attachment; filename="${safe.replace(/"/g, '')}"`,
    });
    const stream = fs.createReadStream(full);
    stream.on('error', () => {
      if (!res.writableEnded) res.destroy();
    });
    stream.pipe(res);
  });
}

/* ------------------------------------------------------------------ */
/* HTTP server                                                         */
/* ------------------------------------------------------------------ */

const server = http.createServer((req, res) => {
  let pathname;
  try {
    pathname = new URL(req.url, 'http://127.0.0.1').pathname;
  } catch (_) {
    return notFound(res);
  }

  // Public health check for Render (no secret).
  if (req.method === 'GET' && pathname === '/healthz') {
    return json(res, 200, { ok: true });
  }

  // Secret-gated routes: /<secret>/mcp, /<secret>/upload and
  // /<secret>/download/<filename>. Anything else (or a wrong secret) is 404.
  const dl = pathname.match(/^\/([^/]+)\/download\/(.+)$/);
  if (dl) {
    if (!secretsEqual(dl[1], SECRET)) return notFound(res); // 404, do not reveal the endpoint
    return handleDownload(req, res, dl[2]);
  }
  const m = pathname.match(/^\/([^/]+)\/(mcp|upload)$/);
  if (!m) return notFound(res);
  if (!secretsEqual(m[1], SECRET)) return notFound(res); // 404, do not reveal the endpoint

  if (m[2] === 'mcp') return proxyToRea(req, res);
  return handleUpload(req, res, m[1]);
});

server.requestTimeout = 600000; // 10 min: analysis calls can be slow
server.headersTimeout = 60000;

server.on('error', (err) => {
  log(`server error: ${err.message}`);
});

function shutdown(signal) {
  log(`received ${signal}, shutting down`);
  shuttingDown = true;
  server.close(() => {
    if (reaChild) reaChild.kill('SIGTERM');
    process.exit(0);
  });
  setTimeout(() => {
    if (reaChild) reaChild.kill('SIGKILL');
    process.exit(0);
  }, 5000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

/* ------------------------------------------------------------------ */

fs.mkdirSync(UPLOAD_DIR, { recursive: true });
startRea();
server.listen(PORT, '0.0.0.0', () => {
  log(`proxy listening on 0.0.0.0:${PORT} (public) -> REA on 127.0.0.1:${INTERNAL_PORT}`);
  log(`MCP endpoint: /<secret>/mcp | upload page: /<secret>/upload | download: /<secret>/download/<file> | health: /healthz`);
});
