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
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ALLOWED_SOURCES, MAX_BYTES, verify, transform } from "./transforms/core.mjs";

const BASE = process.env.WEBHOOK_STATE_DIR || path.join(process.env.GBRAIN_HOME || os.homedir(), ".gbrain", "webhook-transforms");
const LOCK_STALE_MS = 10 * 60 * 1000;
const GBRAIN_TIMEOUT_MS = Number(process.env.WEBHOOK_GBRAIN_TIMEOUT_MS || 15000);
const SYNC_TIMEOUT_MS = Number(process.env.WEBHOOK_SYNC_TIMEOUT_MS || 60000);

function eventKey(source, eventId) {
  return crypto.createHash("sha256").update(`${source}:${eventId}`).digest("hex");
}
function resolveSyncSource() {
  const src = (process.env.GBRAIN_SYNC_SOURCE || "").trim();
  if (process.env.GBRAIN_AUTOPILOT_LIVE === "1" && !src) {
    throw new Error("GBRAIN_SYNC_SOURCE is required when GBRAIN_AUTOPILOT_LIVE=1");
  }
  return src || null;
}
function gbrainEnv(syncSource) {
  return syncSource ? { ...process.env, GBRAIN_SOURCE: syncSource } : process.env;
}
function writeFileAtomic(filePath, content) {
  const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomUUID()}`;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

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
    try { const rec = JSON.parse(line); if (rec.eventId) map.set(rec.eventId, rec); } catch {}
  }
  return map;
}

function appendLedger(source, rec) {
  const f = path.join(BASE, "ledger", `${source}.jsonl`);
  fs.appendFileSync(f, JSON.stringify({ ...rec, updatedAt: new Date().toISOString() }) + "\n", { mode: 0o600 });
}

function archiveReplay(pendingPath, source, eventId) {
  if (!pendingPath || !fs.existsSync(pendingPath)) return null;
  const dst = path.join(BASE, "dead-letter", `replay-${Date.now()}-${eventKey(source, eventId).slice(0, 16)}.json`);
  fs.renameSync(pendingPath, dst);
  return dst;
}

function writeDeadLetter(source, eventId, errorCode, extra = {}) {
  const file = path.join(BASE, "dead-letter", `${Date.now()}-${eventKey(source, eventId).slice(0, 16)}.json`);
  const body = { source, eventId, error_code: errorCode, failedAt: new Date().toISOString(), ...extra };
  writeFileAtomic(file, JSON.stringify(body, null, 2) + "\n");
  return file;
}

function classifyError(err) {
  if (err?.code === "ETIMEDOUT") return { http: 503, code: "gbrain_timeout" };
  const raw = `${err?.stdout || ""}\n${err?.stderr || ""}`;
  if (/\b(confirmation_required|exit 3)\b/i.test(raw) || err?.status === 3) return { http: 422, code: "confirmation_required" };
  if (/\b(permission_denied|forbidden|auth|unauthorized)\b/i.test(raw)) return { http: 403, code: "auth_or_scope_refused" };
  if (/\b(invalid_|usage|unknown option)\b/i.test(raw) || err?.status === 2) return { http: 503, code: "cli_usage" };
  return { http: 503, code: err?.status ? `gbrain_exit_${err.status}` : "internal_error" };
}

function acquireLock(lockPath) {
  const owner = `${process.pid}:${crypto.randomUUID()}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      fs.writeSync(fd, owner);
      return { fd, owner };
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      try {
        if (Date.now() - fs.statSync(lockPath).mtimeMs > LOCK_STALE_MS) fs.rmSync(lockPath, { force: true });
        else return null;
      } catch { return null; }
    }
  }
  return null;
}

function releaseLock(lockPath, lock) {
  try { fs.closeSync(lock.fd); } catch {}
  try {
    if (fs.readFileSync(lockPath, "utf8") === lock.owner) fs.rmSync(lockPath, { force: true });
  } catch {}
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

  const key = eventKey(doc.source, doc.eventId);
  const lockPath = path.join(BASE, "locks", `${key}.lock`);
  const pendingPath = path.join(BASE, "pending", `${key}.json`);
  const lock = acquireLock(lockPath);
  if (lock === null) {
    const cur = readLedger(doc.source).get(doc.eventId);
    if (cur?.status === "complete") return { http: 200, status: "duplicate_noop", slug: doc.slug };
    if (cur?.status === "write_pending" && fs.existsSync(pendingPath)) return { http: 202, status: "write_pending", request_id: cur.request_id };
    return { http: 503, status: "in_progress_retry" };
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gbrain-wh-"));
  try {
    const prev = readLedger(doc.source).get(doc.eventId) || { eventId: doc.eventId, status: "new", timeline_done: [] };
    if (prev.status === "complete") return { http: 200, status: "duplicate_noop", slug: doc.slug };
    if (prev.status === "dead_lettered") {
      // Never auto-complete or silently retry a dead-lettered write; require explicit requeueDeadLetter() after inspection.
      return { http: 503, status: "dead_lettered", error_code: "previously_dead_lettered" };
    }

    const syncSource = prev.sync_source ?? resolveSyncSource();
    const env = gbrainEnv(syncSource);

    // Handle prior write_pending: poll GBrain write-request state
    if (prev.status === "write_pending") {
      if (!prev.request_id) {
        const dl = writeDeadLetter(doc.source, doc.eventId, "write_request_missing_id");
        appendLedger(doc.source, { ...prev, status: "dead_lettered", request_id: null });
        return { http: 503, status: "dead_lettered", error_code: "write_request_missing_id", dead_letter: dl };
      }
      let st;
      try {
        const stRaw = execFileSync("gbrain", ["write-request", String(prev.request_id), "--json"], { env, encoding: "utf8", timeout: GBRAIN_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"] });
        st = JSON.parse(stRaw || "{}");
      } catch (err) {
        const raw = `${err?.stdout || ""}\n${err?.stderr || ""}`;
        if (/not_found/i.test(raw)) {
          const replay = archiveReplay(pendingPath, doc.source, doc.eventId);
          const dl = writeDeadLetter(doc.source, doc.eventId, "write_request_not_found", replay ? { replay_path: replay } : {});
          appendLedger(doc.source, { ...prev, status: "dead_lettered", request_id: null });
          return { http: 503, status: "dead_lettered", error_code: "write_request_not_found", dead_letter: dl };
        }
        throw err;
      }
      if (st.state === "conflict" || st.state === "failed" || st.state === "cancelled") {
        const replay = archiveReplay(pendingPath, doc.source, doc.eventId);
        const dl = writeDeadLetter(doc.source, doc.eventId, "write_request_" + st.state, replay ? { replay_path: replay } : {});
        appendLedger(doc.source, { ...prev, status: "dead_lettered", request_id: null });
        return { http: 503, status: "dead_lettered", error_code: "write_request_" + st.state, dead_letter: dl };
      }
      if (st.state !== "committed") return { http: 202, status: "write_pending", request_id: prev.request_id };
      prev.status = "page_written";
      appendLedger(doc.source, prev);
    }

    // 1. Write brain page (bound to syncSource when set so put, whois, timeline-add, and sync target one source)
    if (prev.status === "new") {
      const stageMd = path.join(tmpDir, "page.md");
      fs.writeFileSync(stageMd, doc.markdown, { mode: 0o600 });
      const putArgs = ["put", doc.slug, "--file", stageMd, "--content-origin", "tool_output", "--json", ...(syncSource ? ["--source-id", syncSource] : [])];
      try {
        execFileSync("gbrain", putArgs, { env, encoding: "utf8", timeout: GBRAIN_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"] });
      } catch (err) {
        if (err.status === 10) {
          let reqId = null;
          try { reqId = JSON.parse(String(err.stdout || "{}")).request_id ?? null; } catch {}
          if (!reqId) {
            const dl = writeDeadLetter(doc.source, doc.eventId, "write_request_missing_id");
            return { http: 503, status: "dead_lettered", error_code: "write_request_missing_id", dead_letter: dl };
          }
          // Persist private 0600 continuation + replay copy atomically until committed and synced
          writeFileAtomic(pendingPath, JSON.stringify({ source: doc.source, eventId: doc.eventId, slug: doc.slug, contacts: doc.contacts, request_id: reqId, sync_source: syncSource, markdown: doc.markdown }) + "\n");
          appendLedger(doc.source, { ...prev, status: "write_pending", request_id: reqId, sync_source: syncSource });
          return { http: 202, status: "write_pending", request_id: reqId };
        }
        throw err;
      }
      prev.status = "page_written";
      prev.sync_source = syncSource;
      appendLedger(doc.source, prev);
    }

    if (prev.status !== "page_written") {
      throw new Error(`unexpected_ledger_state:${prev.status}`);
    }
    return finishPageAndSync({ ...doc, sync_source: syncSource }, prev, pendingPath);
  } catch (err) {
    const c = classifyError(err);
    const dl = writeDeadLetter(doc.source, doc.eventId, c.code);
    return { http: c.http, status: "dead_lettered", error_code: c.code, dead_letter: dl };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    releaseLock(lockPath, lock);
  }
}

function finishPageAndSync(doc, prev, pendingPath) {
  const syncSource = doc.sync_source ?? resolveSyncSource();
  const env = gbrainEnv(syncSource);
  // 2. Exact-match person resolution & timeline-add bound to the same GBRAIN_SOURCE
  const today = new Date().toISOString().slice(0, 10);
  const doneSlugs = new Set(prev.timeline_slugs || []);
  for (const contact of doc.contacts) {
    if (prev.timeline_done.includes(contact)) continue;
    const whoRaw = execFileSync("gbrain", ["whois", "--", contact, "--json"], { env, encoding: "utf8", timeout: GBRAIN_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"] });
    const who = JSON.parse(whoRaw || "{}");
    const match = (Array.isArray(who.matches) && who.matches.length === 1 && !who.ambiguous) ? who.matches[0] : null;
    const sameSource = !syncSource || !match?.source_id || match.source_id === syncSource;
    const slug = (match?.slug && sameSource) ? match.slug : null;
    if (slug && !doneSlugs.has(slug)) {
      execFileSync("gbrain", ["timeline-add", slug, today, `Inbound ${doc.source} (${doc.eventId}) -> ${doc.slug}`], { env, timeout: GBRAIN_TIMEOUT_MS, stdio: "pipe" });
      doneSlugs.add(slug);
    }
    prev.timeline_done.push(contact);
    prev.timeline_slugs = [...doneSlugs];
    appendLedger(doc.source, prev);
  }

  // 3. Sync BEFORE marking complete (treat repo-less default brain's sync_not_applicable as already indexed)
  const syncArgs = process.env.GBRAIN_AUTOPILOT_LIVE === "1"
    ? ["sync", "trigger", "--source", syncSource]
    : (syncSource ? ["sync", "--source", syncSource, "--no-pull"] : ["sync", "--no-pull"]);
  try {
    execFileSync("gbrain", syncArgs, { env, encoding: "utf8", timeout: SYNC_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"] });
  } catch (err) {
    const raw = `${err?.stdout || ""}\n${err?.stderr || ""}`;
    if (!/sync_not_applicable/i.test(raw)) throw err;
  }
  fs.rmSync(pendingPath, { force: true });
  appendLedger(doc.source, { ...prev, status: "complete" });
  return { http: 200, status: "complete", slug: doc.slug };
}

// Explicit operator replay transition after inspecting dead-letter/<source>/ and pending/replay/
export function requeueDeadLetter(source, eventId) {
  ensureDirs();
  const lockPath = path.join(BASE, "locks", `${eventKey(source, eventId)}.lock`);
  const lock = acquireLock(lockPath);
  if (!lock) return { status: "busy", eventId };
  try {
    const prev = readLedger(source).get(eventId);
    if (!prev || prev.status !== "dead_lettered") return { status: "not_dead_lettered", eventId };
    appendLedger(source, { ...prev, status: "new", request_id: null });
    return { status: "requeued", eventId };
  } finally {
    releaseLock(lockPath, lock);
  }
}

// Local reconciler for write_pending deliveries (isolated per file; not_found scoped ONLY to write-request)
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
    const key = eventKey(meta.source, meta.eventId);
    const lockPath = path.join(BASE, "locks", `${key}.lock`);
    const lock = acquireLock(lockPath);
    if (lock === null) continue;
    try {
      const prev = readLedger(meta.source).get(meta.eventId) || { eventId: meta.eventId, status: "write_pending", request_id: meta.request_id, sync_source: meta.sync_source ?? null, timeline_done: [], timeline_slugs: [] };
      if (prev.status === "complete") { fs.rmSync(p, { force: true }); continue; }
      if (prev.status !== "write_pending" && prev.status !== "page_written") {
        const replay = archiveReplay(p, meta.source, meta.eventId);
        results.push({ eventId: meta.eventId, status: prev.status, replay_path: replay });
        continue;
      }
      const env = gbrainEnv(meta.sync_source ?? prev.sync_source ?? resolveSyncSource());
      if (prev.status === "write_pending") {
        let st;
        try {
          const stRaw = execFileSync("gbrain", ["write-request", String(meta.request_id), "--json"], { env, encoding: "utf8", timeout: GBRAIN_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"] });
          st = JSON.parse(stRaw || "{}");
        } catch (err) {
          const raw = `${err?.stdout || ""}\n${err?.stderr || ""}`;
          if (/not_found/i.test(raw)) {
            const replay = archiveReplay(p, meta.source, meta.eventId);
            writeDeadLetter(meta.source, meta.eventId, "write_request_not_found", replay ? { replay_path: replay } : {});
            appendLedger(meta.source, { ...prev, status: "dead_lettered", request_id: null });
            results.push({ eventId: meta.eventId, status: "dead_lettered", error_code: "write_request_not_found" });
            continue;
          }
          throw err;
        }
        if (st.state === "conflict" || st.state === "failed" || st.state === "cancelled") {
          const replay = archiveReplay(p, meta.source, meta.eventId);
          writeDeadLetter(meta.source, meta.eventId, "write_request_" + st.state, replay ? { replay_path: replay } : {});
          appendLedger(meta.source, { ...prev, status: "dead_lettered", request_id: null });
          results.push({ eventId: meta.eventId, status: "dead_lettered", state: st.state });
          continue;
        }
        if (st.state !== "committed") {
          results.push({ eventId: meta.eventId, status: "write_pending", state: st.state || "queued" });
          continue;
        }
        prev.status = "page_written";
        appendLedger(meta.source, prev);
      }
      // Only confirmed page_written reaches finishPageAndSync; downstream errors keep pending for retry
      if (prev.status === "page_written") results.push(finishPageAndSync(meta, prev, p));
    } catch (err) {
      const c = classifyError(err);
      writeDeadLetter(meta.source, meta.eventId, c.code);
      results.push({ eventId: meta.eventId, status: "error", error_code: c.code });
    } finally {
      releaseLock(lockPath, lock);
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
    req.on("data", (c) => {
      bytes += c.length;
      if (bytes > MAX_BYTES) {
        aborted = true;
        res.writeHead(413, { "content-type": "application/json" }).end('{"error":"payload_too_large"}\n');
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (aborted) return;
      const out = ingest(routeSource, Buffer.concat(chunks), req.headers);
      res.writeHead(out.http, { "content-type": "application/json" }).end(JSON.stringify(out) + "\n");
    });
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--reconcile")) {
    console.log(JSON.stringify(reconcilePending()));
  } else {
    const port = Number(process.env.WEBHOOK_PORT || 8787);
    createServer().listen(port, "127.0.0.1", () => console.log(`webhook-transforms listening on http://127.0.0.1:${port}`));
  }
}
```
