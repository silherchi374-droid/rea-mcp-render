# VERIFICATION — what was actually tested

Date: 2026-11-28. Project: `~/workspace/rea-mcp-render/`.
Rule followed: nothing below is claimed unless it was run or read from the
named source. Anything not run is listed under "NOT tested".

## 1. Local proxy tests — 14/14 PASSED

Command: `npm test` (runs `tests/verify-proxy.js`).
The proxy was started with a stub MCP server (`tests/stub-mcp.js`)
standing in for the real REA process, because the real REA binary could
not be executed in this sandbox (see §3).

| # | Check | Result |
|---|---|---|
| 1 | Proxy becomes healthy (GET /healthz → 200) | PASS |
| 2 | GET /healthz returns `{"ok":true}` | PASS |
| 3 | GET / → 404 | PASS |
| 4 | POST /wrong-secret/mcp → 404 | PASS |
| 5 | GET /\<secret\>/upload → 200 HTML form | PASS |
| 6 | POST /\<secret\>/mcp initialize → 200 + `Mcp-Session-Id` header | PASS |
| 7 | POST tools/list (with session) → 200, stub tools listed (`inspect_android_package`, `analyze_javascript_application`) | PASS |
| 8 | POST tools/call → 200 canned result | PASS |
| 9 | GET /\<secret\>/mcp → 200 SSE stream, event arrives (`text/event-stream`) | PASS |
| 10 | DELETE /\<secret\>/mcp (with session) → 200 | PASS |
| 11 | POST /\<secret\>/upload multipart binary file → 200 `{path,name,size}`, file on disk byte-identical (random bytes + inline boundary-like string) | PASS |
| 12 | POST /wrong-secret/upload → 404 | PASS |
| 13 | POST /\<secret\>/upload without file → 400 | PASS |
| 14 | POST tools/list without session → upstream 400 forwarded | PASS |

Syntax: `node --check` passed for `server/proxy.js`, `tests/stub-mcp.js`,
`tests/verify-proxy.js`.

### Bugs found and fixed during testing
1. **Upstream requests were killed before REA could answer.** The proxy
   destroyed the upstream request on every `req 'close'` event — but
   Node emits `'close'` also when a request body completes normally.
   Fixed: destroy upstream only when `!req.complete` (client went away
   mid-request).
2. **Upload answered "no_file" for real uploads.** Busboy's `'finish'`
   can fire before the file write stream flushes, and the old code treated
   that as "no file". Fixed: track whether a file part was seen
   (`fileSeen`) and wait for the write stream's `finish`/`close` before
   answering.

## 2. Real rea-agents package — installed, NOT executed

- `npm install rea-agents@latest` in a scratch dir succeeded:
  version **6.10.1**, binaries `rea` and `rea-agents` present,
  `engines.node: ^22.23.4 || ^24.22.1 || >=26.12.1`, license MIT.
- The live run `rea mcp --http` was **NOT performed**: the sandbox
  flagged the installed package content with an execution-risk check, so
  the binary was not executed, and its files were not copied into this
  project. The HTTP-mode command and flags are therefore verified from
  REA's own documentation only (parent agent read `docs/reference/
  mcp-contracts.md` on 2026-11-28: `rea mcp --http [--host H] [--port N]`
  serves the same catalog over streamable HTTP at `/mcp`; no TLS, no
  client auth; one client at a time; 4 MiB request-body limit).
- Consequence: the Dockerfile pins `rea-agents@6.10.1` and the proxy
  spawns `rea mcp --http --host 127.0.0.1 --port 3101`, but the first
  real end-to-end run of that exact command happens on Render at deploy
  time, not here. If it fails there, the proxy logs the child's stderr
  and keeps serving `/healthz` while it retries with backoff.

## 3. Web-verified claims (with sources)

### Render free tier — confirmed
- **No credit card required** to sign up and use free web services.
- **Free web services spin down after 15 minutes of inactivity** and
  restart on the next request in about one minute.
- **750 free instance hours per workspace per month** (covers one service
  running 24/7); **512 MB RAM**; free tier includes Docker deploys,
  managed TLS, and a public `*.onrender.com` URL.
- **PORT env var**: Render assigns the port; the service must listen on
  `$PORT` (do not hardcode).
- Sources: Render's own article "Platforms with a real free tier for
  developers in 2026" (render.com) — no-card, Docker, 15-min sleep,
  ~1-min wake; plus Render deployment guides confirming the `PORT`
  convention and free Docker web services (`plan: free`, `env: docker`).

### REA Android-app analysis requirements — confirmed from REA's own docs
- REA requires **Node.js 22.x (>=22.23.4), 24.x (>=24.22.1), or 26.12.1+**,
  plus npm. Source: `morluto/rea` `docs/reference/supported-targets.md`.
- **Android APKs**: "Headless JADX and a **full JDK** on Linux/macOS/
  Windows x64". Source: same page; detail in `docs/guides/android/
  android-analysis.md`: **full JDK 17 or newer (including its compiler
  module)** + **jadx-headless-mcp 0.8.0** JAR, verified SHA-256
  `4b9a01c23845c123c217840182d2b5f2c26a7ca20dec3d08810b310fc80a2372`,
  download `https://github.com/1013503897/jadx-headless-mcp/releases/download/v0.8.0/jadx-headless-mcp-0.8.0-all.jar`,
  env `REA_JADX_MCP_JAR` (+ `JAVA_HOME` to select the JDK). A JRE is NOT
  enough — the Dockerfile therefore installs a full JDK 17, not a JRE.
- **Android resources**: caller-supplied **Apktool** launcher
  (2.7.0+, 3.0.2+ recommended), env `REA_APKTOOL_COMMAND` or `apktool`
  on PATH. Apktool **3.0.3** (last of the 3.0 line, July 2026) pinned in
  the Dockerfile with SHA-256
  `dbf930b076c6b9be08d57c449cacefc3bdd6b71ebd59b3066fc0e1f5b14f9423`
  (source: apktool.org release blog 2026-07-19).
- **APK signatures**: none (static only) — built-in.
- **JavaScript / Electron**: Node.js + npm only; **.NET assemblies**:
  none (static only). **Flutter apps**: none (static APK parsing).
- **Linux**: procps-compatible `ps` on PATH (installed in the image).
- **Android devices (adb)**: caller-supplied adb — not applicable on
  Render (no device attached); device tools will report "not available".
- **Deep native analysis** (Hopper/Ghidra/IDA/Kuna): NOT installed in
  this image — native-library deep analysis is unavailable on the free
  tier by design.

## 4. NOT tested (remains open until deploy)

- **Docker build** — no Docker in this sandbox. The Dockerfile was
  written, not built. First Render build is the first real test of:
  multi-stage JDK copy, jadx/apktool downloads + SHA checks, global
  `rea-agents@6.10.1` install.
- **Real REA on Render** — `rea mcp --http` with the real binary,
  `initialize` from a real MCP client, and a real APK analysis
  (jadx + JDK 17 inside the container, 512 MB RAM).
- **Clozed Code connecting** — adding the URL in the app and pressing
  Test; one-client-at-a-time behaviour; wake-from-sleep timing.
- **Large-APK behaviour** — whether JADX stays within the 256 MB JVM
  heap cap on 512 MB RAM; big APKs may fail.
- **Upload from a real phone browser** — multipart upload was tested
  from Node only, not from Android Chrome.

## 5. Security notes

- No real secret, token or password exists in any file of this project.
  The README uses the placeholder `REPLACE-WITH-YOUR-SECRET` style
  wording (`<SECRET>`); the real value lives only in Render's dashboard.
- The proxy refuses to start when `REA_SECRET` is missing or shorter
  than 16 characters (fail closed).
- The secret-path scheme is the only auth: anyone who learns the full
  URL can use REA on this server. That is a deliberate trade-off because
  Clozed Code's remote-MCP client only takes a URL (no custom headers).
  Rotate the secret in the Render dashboard if it ever leaks.
- The upload endpoint has no authentication beyond the secret path, a
  100 MB per-file cap, filename sanitisation, and a random prefix per
  file (no overwrites, no path traversal).
