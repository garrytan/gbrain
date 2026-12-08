# webhook-transforms: Runnable Ingestion Runner & Loopback HTTP Listener

Reference implementation for Phase 3 of [webhook-transforms](SKILL.md). Read
this file in full when scaffolding `$WT_DIR/runner.mjs` (exports `ingest()`,
`reconcilePending()`, and `createServer()`, and listens on `127.0.0.1:8787`
when invoked directly or drains `write_pending` records with `--reconcile`).

### Phase 3: Write the Runnable Ingestion Runner & Loopback HTTP Listener

Write `$WT_DIR/runner.mjs` (exports `ingest()` and starts a loopback HTTP
listener on `127.0.0.1:8787` when invoked directly):

```js
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ALLOWED_SOURCES, MAX_BYTES, verify, transform } from "./transforms/core.mjs";

const BASE = process.env.WEBHOOK_STATE_DIR || path.join(process.env.GBRAIN_HOME || os.homedir(), ".gbrain", "webhook-transforms");
function resolveSyncSource() {
  const src = (process.env.GBRAIN_SYNC_SOURCE || "").trim();
  if (process.env.GBRAIN_AUTOPILOT_LIVE === "1" && !src) throw new Error("GBRAIN_SYNC_SOURCE is required when GBRAIN_AUTOPILOT_LIVE=1");
  return src || null;
}
function writeFileAtomic(filePath, content) {
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}
const LOCK_STALE_MS = 10 * 60 * 1000;
const GBRAIN_TIMEOUT_MS = Number(process.env.WEBHOOK_GBRAIN_TIMEOUT_MS || 15000);

function ensureDirs() {
  for (const sub of ["", "locks", "ledger", "dead-letter", "pending"]) {
    fs.mkdirSync(path.join(BASE, sub), { recursive: true, mode: 0o700 });
  }
}
ensureDirs();

function readLedger(source) {
  const f = path.join(BASE, "ledger", `${source}.jsonl`);
  const map = new Map();
  if (!fs.existsSync(f)) return map;
  for (const line of fs.readFileSync(f, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try { const r = JSON.parse(line); map.set(r.eventId, r); } catch {}
  }
  return map;
}

function appendLedger(source, rec) {
  const f = path.join(BASE, "ledger", `${source}.jsonl`);
  fs.appendFileSync(f, JSON.stringify({ at: new Date().toISOString(), ...rec }) + "\n", { mode: 0o600 });
}

function classifyError(err) {
  const out = String(err?.stdout || "") + " " + String(err?.stderr || "");
  if (/source_binding_required|insufficient_scope/.test(out)) return { http: 403, code: "insufficient_scope" };
  if (err?.status === 2) return { http: 503, code: "cli_usage" };
  if (Number.isInteger(err?.status)) return { http: 503, code: "gbrain_exit_" + err.status };
  return { http: 503, code: "ingest_error" };
}

function writeDeadLetter(source, eventId, code) {
  const dir = path.join(BASE, "dead-letter", source);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const ts = new Date().toISOString().replace(/[:.]/g, "");
  const safeId = String(eventId || "unknown").replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 80);
  const out = path.join(dir, `${ts}-${safeId}.json`);
  // Metadata-allowlist only: NEVER persist raw err.message, stderr, headers, tokens, or bodies
  fs.writeFileSync(out, JSON.stringify({ source, eventId: safeId, error_code: code, at: new Date().toISOString() }) + "\n", { mode: 0o600 });
  return out;
}

function acquireLock(lockPath) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try { return fs.openSync(lockPath, "wx", 0o600); } catch (e) {
      if (e.code !== "EEXIST") throw e;
      try {
        if (Date.now() - fs.statSync(lockPath).mtimeMs > LOCK_STALE_MS) fs.rmSync(lockPath, { force: true });
        else return null;
      } catch { return null; }
    }
  }
  return null;
}

export function ingest(routeSource, rawBodyBuf, headers) {
  if (!ALLOWED_SOURCES.has(routeSource)) return { http: 404, status: "source_not_allowed" };
  const secret = process.env[`WEBHOOK_SECRET_${routeSource.toUpperCase()}`];
  try { verify(rawBodyBuf, headers, secret); } catch (e) { return { http: e.httpStatus || 401, status: e.message }; }

  let payload, doc;
  try {
    payload = JSON.parse(rawBodyBuf.toString("utf8"));
    doc = transform(routeSource, payload);
  } catch (e) {
    return { http: e.httpStatus || 400, status: e.message || "invalid_payload" };
  }

  const lockPath = path.join(BASE, "locks", `${doc.source}-${doc.eventId}.lock`);
  const pendingPath = path.join(BASE, "pending", `${doc.source}-${doc.eventId}.json`);
  const lockFd = acquireLock(lockPath);
  if (lockFd === null) {
    const cur = readLedger(doc.source).get(doc.eventId);
    if (cur?.status === "complete") return { http: 200, status: "duplicate_noop", slug: doc.slug };
    if (cur?.status === "write_pending" && fs.existsSync(pendingPath)) return { http: 202, status: "write_pending", request_id: cur.request_id };
    return { http: 503, status: "in_progress_retry" };
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gbrain-wh-"));
  try {
    const prev = readLedger(doc.source).get(doc.eventId) || { eventId: doc.eventId, status: "new", timeline_done: [] };
    if (prev.status === "complete") return { http: 200, status: "duplicate_noop", slug: doc.slug };

    // Handle prior write_pending: poll GBrain write-request state (queued|running|recovering|committed|conflict|failed|cancelled)
    if (prev.status === "write_pending") {
      if (!prev.request_id) {
        const dl = writeDeadLetter(doc.source, doc.eventId, "write_request_missing_id");
        appendLedger(doc.source, { ...prev, status: "new", request_id: null });
        return { http: 503, status: "dead_lettered", error_code: "write_request_missing_id", dead_letter: dl };
      }
      const stRaw = execFileSync("gbrain", ["write-request", String(prev.request_id), "--json"], { encoding: "utf8", timeout: GBRAIN_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"] });
      const st = JSON.parse(stRaw || "{}");
      if (st.state === "conflict" || st.state === "failed" || st.state === "cancelled") {
        const dl = writeDeadLetter(doc.source, doc.eventId, "write_request_" + st.state);
        appendLedger(doc.source, { ...prev, status: "new", request_id: null });
        return { http: 503, status: "dead_lettered", error_code: "write_request_" + st.state, dead_letter: dl };
      }
      if (st.state !== "committed") return { http: 202, status: "write_pending", request_id: prev.request_id };
      prev.status = "page_written";
      appendLedger(doc.source, prev);
    }

    const syncSource = resolveSyncSource();
    // 1. Write brain page (bound to syncSource when set so put + sync target one source)
    if (prev.status === "new") {
      const stageMd = path.join(tmpDir, "page.md");
      fs.writeFileSync(stageMd, doc.markdown, { mode: 0o600 });
      const putArgs = ["put", doc.slug, "--file", stageMd, "--content-origin", "tool_output", "--json", ...(syncSource ? ["--source-id", syncSource] : [])];
      try {
        execFileSync("gbrain", putArgs, { encoding: "utf8", timeout: GBRAIN_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"] });
      } catch (err) {
        if (err.status === 10) {
          let reqId = null;
          try { reqId = JSON.parse(String(err.stdout || "{}")).request_id ?? null; } catch {}
          if (!reqId) {
            const dl = writeDeadLetter(doc.source, doc.eventId, "write_request_missing_id");
            return { http: 503, status: "dead_lettered", error_code: "write_request_missing_id", dead_letter: dl };
          }
          // Persist minimal private continuation metadata atomically so --reconcile finishes timeline + sync
          writeFileAtomic(pendingPath, JSON.stringify({ source: doc.source, eventId: doc.eventId, slug: doc.slug, contacts: doc.contacts, request_id: reqId, sync_source: syncSource }) + "\n");
          appendLedger(doc.source, { ...prev, status: "write_pending", request_id: reqId, sync_source: syncSource });
          return { http: 202, status: "write_pending", request_id: reqId };
        }
        throw err;
      }
      prev.status = "page_written";
      prev.sync_source = syncSource;
      appendLedger(doc.source, prev);
    }

    return finishPageAndSync({ ...doc, sync_source: prev.sync_source ?? syncSource }, prev);
  } catch (err) {
    const c = classifyError(err);
    const dl = writeDeadLetter(doc.source, doc.eventId, c.code);
    return { http: c.http, status: "dead_lettered", error_code: c.code, dead_letter: dl };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.closeSync(lockFd);
    fs.rmSync(lockPath, { force: true });
  }
}

function finishPageAndSync(doc, prev) {
  const syncSource = doc.sync_source ?? resolveSyncSource();
  // 2. Exact-match person resolution via gbrain whois -> verify source alignment + deduplicate by person slug
  const today = new Date().toISOString().slice(0, 10);
  const doneSlugs = new Set(prev.timeline_slugs || []);
  for (const contact of doc.contacts) {
    if (prev.timeline_done.includes(contact)) continue;
    const whoRaw = execFileSync("gbrain", ["whois", "--", contact, "--json"], { encoding: "utf8", timeout: GBRAIN_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"] });
    const who = JSON.parse(whoRaw || "{}");
    const match = (Array.isArray(who.matches) && who.matches.length === 1 && !who.ambiguous) ? who.matches[0] : null;
    const sameSource = !syncSource || !match?.source_id || match.source_id === syncSource;
    const slug = (match?.slug && sameSource) ? match.slug : null;
    if (slug && !doneSlugs.has(slug)) {
      execFileSync("gbrain", ["timeline-add", slug, today, `Inbound ${doc.source} (${doc.eventId}) -> ${doc.slug}`], { timeout: GBRAIN_TIMEOUT_MS, stdio: "pipe" });
      doneSlugs.add(slug);
    }
    prev.timeline_done.push(contact);
    prev.timeline_slugs = [...doneSlugs];
    appendLedger(doc.source, prev);
  }

  // 3. Sync BEFORE marking complete (require GBRAIN_SYNC_SOURCE when autopilot is live)
  const syncArgs = process.env.GBRAIN_AUTOPILOT_LIVE === "1"
    ? ["sync", "trigger", "--source", syncSource]
    : (syncSource ? ["sync", "--source", syncSource, "--no-pull"] : ["sync", "--no-pull"]);
  execFileSync("gbrain", syncArgs, { timeout: GBRAIN_TIMEOUT_MS, stdio: "pipe" });
  fs.rmSync(path.join(BASE, "pending", `${doc.source}-${doc.eventId}.json`), { force: true });
  appendLedger(doc.source, { ...prev, status: "complete" });
  return { http: 200, status: "complete", slug: doc.slug };
}

// Local reconciler for write_pending deliveries (isolated per file so one corrupt/expired record never blocks later ones)
export function reconcilePending() {
  ensureDirs();
  const pendingDir = path.join(BASE, "pending");
  const results = [];
  for (const file of fs.readdirSync(pendingDir).filter((f) => f.endsWith(".json"))) {
    const p = path.join(pendingDir, file);
    let meta;
    try {
      meta = JSON.parse(fs.readFileSync(p, "utf8"));
      if (!meta?.source || !meta?.eventId || !meta?.request_id) throw new Error("invalid_pending_meta");
    } catch {
      writeDeadLetter("reconcile", file.replace(/\.json$/, ""), "corrupt_pending_record");
      fs.rmSync(p, { force: true });
      results.push({ file, status: "dead_lettered", error_code: "corrupt_pending_record" });
      continue;
    }
    const lockPath = path.join(BASE, "locks", `${meta.source}-${meta.eventId}.lock`);
    const lockFd = acquireLock(lockPath);
    if (lockFd === null) continue;
    try {
      const prev = readLedger(meta.source).get(meta.eventId) || { eventId: meta.eventId, status: "write_pending", request_id: meta.request_id, sync_source: meta.sync_source ?? null, timeline_done: [], timeline_slugs: [] };
      if (prev.status === "complete") { fs.rmSync(p, { force: true }); continue; }
      const stRaw = execFileSync("gbrain", ["write-request", String(meta.request_id), "--json"], { encoding: "utf8", timeout: GBRAIN_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"] });
      const st = JSON.parse(stRaw || "{}");
      if (st.state === "conflict" || st.state === "failed" || st.state === "cancelled") {
        writeDeadLetter(meta.source, meta.eventId, "write_request_" + st.state);
        appendLedger(meta.source, { ...prev, status: "new", request_id: null });
        fs.rmSync(p, { force: true });
        results.push({ eventId: meta.eventId, status: "dead_lettered", state: st.state });
      } else if (st.state === "committed") {
        prev.status = "page_written";
        appendLedger(meta.source, prev);
        results.push(finishPageAndSync(meta, prev));
      } else {
        results.push({ eventId: meta.eventId, status: "write_pending", state: st.state || "queued" });
      }
    } catch (err) {
      const c = classifyError(err);
      const raw = `${err?.stdout || ""}\n${err?.stderr || ""}`;
      if (/not_found/i.test(raw)) {
        writeDeadLetter(meta.source, meta.eventId, "write_request_not_found");
        appendLedger(meta.source, { eventId: meta.eventId, status: "new", request_id: null, timeline_done: [] });
        fs.rmSync(p, { force: true });
        results.push({ eventId: meta.eventId, status: "dead_lettered", error_code: "write_request_not_found" });
      } else {
        writeDeadLetter(meta.source, meta.eventId, c.code);
        results.push({ eventId: meta.eventId, status: "error", error_code: c.code });
      }
    } finally {
      fs.closeSync(lockFd);
      fs.rmSync(lockPath, { force: true });
    }
  }
  return results;
}

// Loopback HTTP listener enforcing route allowlist & streaming <= 1 MiB cap BEFORE buffering
export function createServer() {
  return http.createServer((req, res) => {
    const m = /^\/webhooks\/([a-z0-9_-]+)$/.exec(String(req.url || "").split("?")[0]);
    if (req.method !== "POST" || !m || !ALLOWED_SOURCES.has(m[1])) {
      res.writeHead(404, { "content-type": "application/json" }).end('{"error":"not_found"}\n');
      return;
    }
    const routeSource = m[1];
    const chunks = [];
    let bytes = 0, aborted = false;
    req.on("error", () => { aborted = true; if (!res.writableEnded) res.end(); });
    req.on("data", (c) => {
      if (aborted) return;
      bytes += c.length;
      if (bytes > MAX_BYTES) {
        aborted = true;
        res.writeHead(413, { "content-type": "application/json", connection: "close" }).end('{"error":"payload_too_large"}\n', () => req.destroy());
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (aborted) return;
      try {
        const result = ingest(routeSource, Buffer.concat(chunks), req.headers);
        res.writeHead(result.http, { "content-type": "application/json" }).end(JSON.stringify(result) + "\n");
      } catch {
        if (!res.writableEnded) res.writeHead(500, { "content-type": "application/json" }).end('{"error":"internal_error"}\n');
      }
    });
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  if (process.argv.includes("--reconcile")) {
    console.log(JSON.stringify(reconcilePending()));
  } else {
    const port = Number(process.env.WEBHOOK_PORT || 8787);
    createServer().listen(port, "127.0.0.1", () => console.log(`webhook-transforms listening on http://127.0.0.1:${port}`));
  }
}
```
