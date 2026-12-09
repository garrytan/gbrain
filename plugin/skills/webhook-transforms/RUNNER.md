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
const LOCK_GUARD_STALE_MS = 30 * 1000;
const GBRAIN_TIMEOUT_MS = Number(process.env.WEBHOOK_GBRAIN_TIMEOUT_MS || 15000);
const SYNC_TIMEOUT_MS = Number(process.env.WEBHOOK_SYNC_TIMEOUT_MS || 60000);
const RECONCILE_MAX_RETRIES = Math.max(1, Number(process.env.WEBHOOK_RECONCILE_MAX_RETRIES || 5));
const RECONCILE_BACKOFF_BASE_MS = Math.max(1000, Number(process.env.WEBHOOK_RECONCILE_BACKOFF_BASE_MS || 30_000));
const RECONCILE_BACKOFF_MAX_MS = Math.max(RECONCILE_BACKOFF_BASE_MS, Number(process.env.WEBHOOK_RECONCILE_BACKOFF_MAX_MS || 15 * 60 * 1000));

function eventKey(source, eventId) {
  return crypto.createHash("sha256").update(`${source}:${eventId}`).digest("hex");
}
// Deterministic RFC 4122 UUID matching GBrain's write-request validator (src/core/persistence/types.ts)
function deterministicUuid(seed) {
  const h = crypto.createHash("sha256").update(seed).digest();
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const hex = h.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}
function resolveSyncSource() {
  const src = (process.env.GBRAIN_SYNC_SOURCE || "").trim();
  if (process.env.GBRAIN_AUTOPILOT_LIVE === "1" && !src) {
    throw new Error("GBRAIN_SYNC_SOURCE is required when GBRAIN_AUTOPILOT_LIVE=1");
  }
  return src || null;
}
function gbrainEnv(syncSource) {
  // Never inherit GBRAIN_ACCEPT_PENDING=1, which would mask pending writes as exit 0.
  const { GBRAIN_ACCEPT_PENDING: _, ...baseEnv } = process.env;
  return syncSource ? { ...baseEnv, GBRAIN_SOURCE: syncSource } : baseEnv;
}
function parsePendingReceipt(stdout) {
  try {
    const d = JSON.parse(String(stdout || "{}"));
    if (d && (d.state === "queued" || d.state === "running" || d.state === "recovering")) {
      return d.request_id ?? null;
    }
  } catch {}
  return null;
}
function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
function writeFileAtomic(filePath, content) {
  const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomUUID()}`;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function ensureDirs() {
  for (const sub of ["", "locks", "ledger", "dead-letter", "pending", "replay"]) {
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

function writePendingRecord(pendingPath, meta) {
  writeFileAtomic(pendingPath, JSON.stringify(meta) + "\n");
}

function archiveReplay(pendingPath, source, eventId) {
  if (!pendingPath || !fs.existsSync(pendingPath)) return null;
  const dst = path.join(BASE, "replay", `replay-${Date.now()}-${crypto.randomUUID().slice(0, 8)}-${eventKey(source, eventId).slice(0, 16)}.json`);
  fs.renameSync(pendingPath, dst);
  return dst;
}

function writeDeadLetter(source, eventId, errorCode, extra = {}) {
  const file = path.join(BASE, "dead-letter", `${Date.now()}-${crypto.randomUUID().slice(0, 8)}-${eventKey(source, eventId).slice(0, 16)}.json`);
  const body = { source, eventId, error_code: errorCode, failedAt: new Date().toISOString(), ...extra };
  writeFileAtomic(file, JSON.stringify(body, null, 2) + "\n");
  return file;
}

function classifyError(err) {
  if (err?.code === "ETIMEDOUT") return { http: 503, code: "gbrain_timeout", permanent: false };
  const raw = `${err?.stdout || ""}\n${err?.stderr || ""}`;
  if (/\b(confirmation_required|exit 3)\b/i.test(raw) || err?.status === 3) return { http: 422, code: "confirmation_required", permanent: true };
  if (/\b(permission_denied|forbidden|auth|unauthorized|source_binding_required|insufficient_scope)\b/i.test(raw)) return { http: 403, code: "auth_or_scope_refused", permanent: true };
  if (/\b(invalid_|usage|unknown option)\b/i.test(raw) || err?.status === 2) return { http: 503, code: "cli_usage", permanent: true };
  return { http: 503, code: err?.status ? `gbrain_exit_${err.status}` : "internal_error", permanent: false };
}

function openExclusiveLock(lockPath, owner) {
  const fd = fs.openSync(lockPath, "wx", 0o600);
  try {
    fs.writeSync(fd, owner);
    fs.fsyncSync(fd);
    const ino = fs.fstatSync(fd).ino;
    return { fd, owner, ino };
  } catch (e) {
    try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(lockPath); } catch {}
    throw e;
  }
}

// Serialize normal acquire, release, and stale-lock takeover behind one exclusive
// .guard mutex so no worker can unlink a lock acquired after an owner's release.
function withLockGuard(lockPath, fn, maxWaitMs = 2000) {
  const guardPath = `${lockPath}.guard`;
  const guardOwner = `${process.pid}:${crypto.randomUUID()}`;
  const deadline = Date.now() + maxWaitMs;
  let guard = null;
  while (!guard) {
    try {
      guard = openExclusiveLock(guardPath, guardOwner);
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      let reclaimed = false;
      try {
        const st = fs.statSync(guardPath);
        if (Date.now() - st.mtimeMs > LOCK_GUARD_STALE_MS) {
          const tomb = `${guardPath}.stale.${crypto.randomUUID()}`;
          try {
            fs.renameSync(guardPath, tomb);
            try { fs.unlinkSync(tomb); } catch {}
            reclaimed = true;
          } catch (re) {
            if (re?.code === "ENOENT") reclaimed = true;
          }
        }
      } catch (se) {
        if (se?.code === "ENOENT") reclaimed = true;
      }
      if (Date.now() >= deadline) return { busy: true, value: null };
      if (reclaimed) continue;
      sleepMs(5);
    }
  }
  try {
    return { busy: false, value: fn() };
  } finally {
    try { fs.closeSync(guard.fd); } catch {}
    try {
      const st = fs.statSync(guardPath);
      if (st.ino === guard.ino && fs.readFileSync(guardPath, "utf8") === guard.owner) {
        fs.unlinkSync(guardPath);
      }
    } catch {}
  }
}

function acquireLock(lockPath) {
  const owner = `${process.pid}:${crypto.randomUUID()}`;
  const res = withLockGuard(lockPath, () => {
    try {
      return openExclusiveLock(lockPath, owner);
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
    let st;
    try { st = fs.statSync(lockPath); } catch { return null; }
    if (Date.now() - st.mtimeMs <= LOCK_STALE_MS) return null;
    fs.unlinkSync(lockPath);
    return openExclusiveLock(lockPath, owner);
  }, 500);
  return res.busy ? null : res.value;
}

function releaseLock(lockPath, lock) {
  try { fs.closeSync(lock.fd); } catch {}
  withLockGuard(lockPath, () => {
    try {
      const st = fs.statSync(lockPath);
      if (st.ino === lock.ino && fs.readFileSync(lockPath, "utf8") === lock.owner) {
        fs.unlinkSync(lockPath);
      }
    } catch {}
  }, 2000);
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
  let prev = null;
  try {
    prev = readLedger(doc.source).get(doc.eventId) || { eventId: doc.eventId, slug: doc.slug, status: "new", timeline_done: [] };
    if (prev.status === "complete") return { http: 200, status: "duplicate_noop", slug: doc.slug };
    if (prev.status === "dead_lettered") {
      // Never auto-complete or silently retry a dead-lettered write; require explicit requeueDeadLetter() after inspection.
      return { http: 503, status: "dead_lettered", error_code: "previously_dead_lettered" };
    }

    const syncSource = prev.sync_source ?? resolveSyncSource();
    const env = gbrainEnv(syncSource);

    // After explicit operator requeue when the archived replay was missing/corrupt, allow a
    // verified signed provider redelivery to rebuild the continuation at its recorded stage.
    if (prev.status === "awaiting_redelivery") {
      if (prev.resume_stage === "page_written") {
        prev.status = "page_written";
        prev.resume_stage = null;
        prev.slug = prev.slug || doc.slug;
        prev.sync_source = syncSource;
        prev.timeline_date = prev.timeline_date || new Date().toISOString().slice(0, 10);
        writePendingRecord(pendingPath, { source: doc.source, eventId: doc.eventId, slug: prev.slug, contacts: doc.contacts, request_id: null, status: "page_written", sync_source: syncSource, timeline_date: prev.timeline_date, timeline_pending: null, retry_count: 0, next_retry_at: 0 });
        appendLedger(doc.source, prev);
      } else {
        prev.status = "new";
        prev.resume_stage = null;
        prev.request_id = null;
        appendLedger(doc.source, prev);
      }
    }

    // Handle prior write_pending: poll GBrain write-request state
    if (prev.status === "write_pending") {
      if (!prev.request_id) {
        const replay = archiveReplay(pendingPath, doc.source, doc.eventId);
        const dl = writeDeadLetter(doc.source, doc.eventId, "write_request_missing_id", replay ? { replay_path: replay } : {});
        appendLedger(doc.source, { ...prev, status: "dead_lettered", dead_letter_stage: "write_pending", replay_path: replay ?? null, request_id: null });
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
          appendLedger(doc.source, { ...prev, status: "dead_lettered", dead_letter_stage: "write_pending", replay_path: replay ?? null, request_id: null });
          return { http: 503, status: "dead_lettered", error_code: "write_request_not_found", dead_letter: dl };
        }
        throw err;
      }
      if (st.state === "conflict" || st.state === "failed" || st.state === "cancelled") {
        const replay = archiveReplay(pendingPath, doc.source, doc.eventId);
        const dl = writeDeadLetter(doc.source, doc.eventId, "write_request_" + st.state, replay ? { replay_path: replay } : {});
        appendLedger(doc.source, { ...prev, status: "dead_lettered", dead_letter_stage: "write_pending", replay_path: replay ?? null, request_id: null });
        return { http: 503, status: "dead_lettered", error_code: "write_request_" + st.state, dead_letter: dl };
      }
      if (st.state !== "committed") return { http: 202, status: "write_pending", request_id: prev.request_id };
      prev.status = "page_written";
      prev.timeline_date = prev.timeline_date || new Date().toISOString().slice(0, 10);
      writePendingRecord(pendingPath, { source: doc.source, eventId: doc.eventId, slug: doc.slug, contacts: doc.contacts, request_id: prev.request_id, status: "page_written", sync_source: syncSource, timeline_date: prev.timeline_date, retry_count: 0, next_retry_at: 0 });
      appendLedger(doc.source, prev);
    }

    // 1. Write brain page (bound to syncSource when set so put, whois, timeline-add, and sync target one source)
    if (prev.status === "new" || prev.status === "reput_pending") {
      const stageMd = path.join(tmpDir, "page.md");
      fs.writeFileSync(stageMd, doc.markdown, { mode: 0o600 });
      const putArgs = ["put", doc.slug, "--file", stageMd, "--content-origin", "tool_output", "--json", ...(syncSource ? ["--source-id", syncSource] : [])];
      let pendingPutReqId = null;
      try {
        const putOut = execFileSync("gbrain", putArgs, { env, encoding: "utf8", timeout: GBRAIN_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"] });
        pendingPutReqId = parsePendingReceipt(putOut);
      } catch (err) {
        if (err.status === 10) {
          try { pendingPutReqId = JSON.parse(String(err.stdout || "{}")).request_id ?? null; } catch {}
          if (!pendingPutReqId) {
            const dl = writeDeadLetter(doc.source, doc.eventId, "write_request_missing_id");
            return { http: 503, status: "dead_lettered", error_code: "write_request_missing_id", dead_letter: dl };
          }
        } else {
          throw err;
        }
      }
      if (pendingPutReqId) {
        // Persist private 0600 continuation + replay copy atomically until committed and synced
        writePendingRecord(pendingPath, { source: doc.source, eventId: doc.eventId, slug: doc.slug, contacts: doc.contacts, request_id: pendingPutReqId, status: "write_pending", sync_source: syncSource, markdown: doc.markdown, retry_count: 0, next_retry_at: 0 });
        appendLedger(doc.source, { ...prev, status: "write_pending", request_id: pendingPutReqId, sync_source: syncSource });
        return { http: 202, status: "write_pending", request_id: pendingPutReqId };
      }
      prev.status = "page_written";
      prev.sync_source = syncSource;
      prev.timeline_date = prev.timeline_date || new Date().toISOString().slice(0, 10);
      // Persist pending continuation record BEFORE post-put timeline/sync so a
      // sync failure never strands a delivery in page_written without recovery.
      writePendingRecord(pendingPath, { source: doc.source, eventId: doc.eventId, slug: doc.slug, contacts: doc.contacts, request_id: null, status: "page_written", sync_source: syncSource, timeline_date: prev.timeline_date, retry_count: 0, next_retry_at: 0 });
      appendLedger(doc.source, prev);
    }

    if (prev.status !== "page_written") {
      throw new Error(`unexpected_ledger_state:${prev.status}`);
    }
    if (!fs.existsSync(pendingPath)) {
      prev.timeline_date = prev.timeline_date || new Date().toISOString().slice(0, 10);
      writePendingRecord(pendingPath, { source: doc.source, eventId: doc.eventId, slug: doc.slug, contacts: doc.contacts, request_id: prev.request_id ?? null, status: "page_written", sync_source: syncSource, timeline_date: prev.timeline_date, timeline_pending: prev.timeline_pending ?? null, retry_count: 0, next_retry_at: 0 });
    }
    return finishPageAndSync({ ...doc, sync_source: syncSource }, prev, pendingPath);
  } catch (err) {
    const c = classifyError(err);
    if ((prev?.status === "page_written" || prev?.status === "write_pending" || prev?.status === "reput_pending") && !c.permanent) {
      // Keep the pending replay record on disk so reconcilePending() or a retry
      // finishes write-request polling, timeline-add, and sync without stranding.
      return { http: c.http, status: "retry_pending", error_code: c.code };
    }
    const replay = archiveReplay(pendingPath, doc.source, doc.eventId);
    const dl = writeDeadLetter(doc.source, doc.eventId, c.code, replay ? { replay_path: replay } : {});
    if (c.permanent && prev) {
      appendLedger(doc.source, { ...prev, status: "dead_lettered", dead_letter_stage: prev.status, replay_path: replay ?? null, request_id: null });
    }
    return { http: c.http, status: "dead_lettered", error_code: c.code, dead_letter: dl };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    releaseLock(lockPath, lock);
  }
}

function finishPageAndSync(doc, prev, pendingPath) {
  const syncSource = doc.sync_source ?? resolveSyncSource();
  const env = gbrainEnv(syncSource);
  // 2. Exact-match person resolution & idempotent timeline-add bound to GBRAIN_SOURCE
  if (!prev.timeline_date) {
    prev.timeline_date = doc.timeline_date || new Date().toISOString().slice(0, 10);
    appendLedger(doc.source, prev);
  }
  const entryDate = prev.timeline_date;
  if (!Array.isArray(prev.timeline_done)) prev.timeline_done = [];
  const doneSlugs = new Set(prev.timeline_slugs || []);

  // Poll any outstanding journaled timeline-add write-request before adding more
  const tlPending = prev.timeline_pending || doc.timeline_pending || null;
  if (tlPending?.request_id) {
    let st;
    try {
      const stRaw = execFileSync("gbrain", ["write-request", String(tlPending.request_id), "--json"], { env, encoding: "utf8", timeout: GBRAIN_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"] });
      st = JSON.parse(stRaw || "{}");
    } catch (err) {
      const raw = `${err?.stdout || ""}\n${err?.stderr || ""}`;
      if (/not_found/i.test(raw)) {
        const replay = archiveReplay(pendingPath, doc.source, doc.eventId);
        const dl = writeDeadLetter(doc.source, doc.eventId, "timeline_write_request_not_found", replay ? { replay_path: replay } : {});
        appendLedger(doc.source, { ...prev, status: "dead_lettered", dead_letter_stage: "page_written", replay_path: replay ?? null, timeline_pending: null });
        return { http: 503, status: "dead_lettered", error_code: "timeline_write_request_not_found", dead_letter: dl };
      }
      throw err;
    }
    if (st.state === "conflict" || st.state === "failed" || st.state === "cancelled") {
      const replay = archiveReplay(pendingPath, doc.source, doc.eventId);
      const code = "timeline_write_request_" + st.state;
      const dl = writeDeadLetter(doc.source, doc.eventId, code, replay ? { replay_path: replay } : {});
      appendLedger(doc.source, { ...prev, status: "dead_lettered", dead_letter_stage: "page_written", replay_path: replay ?? null, timeline_pending: null });
      return { http: 503, status: "dead_lettered", error_code: code, dead_letter: dl };
    }
    if (st.state !== "committed") {
      // Queued/running timeline write does not consume failure retry budget.
      return { http: 202, status: "write_pending", request_id: tlPending.request_id };
    }
    if (tlPending.slug) doneSlugs.add(tlPending.slug);
    if (tlPending.contact && !prev.timeline_done.includes(tlPending.contact)) prev.timeline_done.push(tlPending.contact);
    prev.timeline_slugs = [...doneSlugs];
    prev.timeline_pending = null;
    writePendingRecord(pendingPath, { source: doc.source, eventId: doc.eventId, slug: doc.slug, contacts: doc.contacts || [], request_id: null, status: "page_written", sync_source: syncSource, timeline_date: entryDate, timeline_pending: null, retry_count: 0, next_retry_at: 0 });
    appendLedger(doc.source, prev);
  }

  for (const contact of doc.contacts || []) {
    if (prev.timeline_done.includes(contact)) continue;
    const whoRaw = execFileSync("gbrain", ["whois", "--", contact, "--json"], { env, encoding: "utf8", timeout: GBRAIN_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"] });
    const who = JSON.parse(whoRaw || "{}");
    const match = (Array.isArray(who.matches) && who.matches.length === 1 && !who.ambiguous) ? who.matches[0] : null;
    const sameSource = !syncSource || !match?.source_id || match.source_id === syncSource;
    const slug = (match?.slug && sameSource) ? match.slug : null;
    if (slug && !doneSlugs.has(slug)) {
      const tlAttempt = Number(prev.timeline_attempt) || 0;
      const tlSeed = tlAttempt > 0 ? `wt-tl:${doc.source}:${doc.eventId}:${slug}:r${tlAttempt}` : `wt-tl:${doc.source}:${doc.eventId}:${slug}`;
      const tlReqId = deterministicUuid(tlSeed);
      let pendingTlId = null;
      try {
        const tlOut = execFileSync(
          "gbrain",
          ["timeline-add", slug, entryDate, `Inbound ${doc.source} (${doc.eventId}) -> ${doc.slug}`, "--request-id", tlReqId, "--json"],
          { env, encoding: "utf8", timeout: GBRAIN_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"] },
        );
        pendingTlId = parsePendingReceipt(tlOut);
      } catch (err) {
        if (err.status === 10) {
          try { pendingTlId = JSON.parse(String(err.stdout || "{}")).request_id ?? null; } catch {}
          if (!pendingTlId) {
            const replay = archiveReplay(pendingPath, doc.source, doc.eventId);
            const dl = writeDeadLetter(doc.source, doc.eventId, "timeline_write_request_missing_id", replay ? { replay_path: replay } : {});
            appendLedger(doc.source, { ...prev, status: "dead_lettered", dead_letter_stage: "page_written", replay_path: replay ?? null, timeline_pending: null });
            return { http: 503, status: "dead_lettered", error_code: "timeline_write_request_missing_id", dead_letter: dl };
          }
        } else {
          throw err;
        }
      }
      if (pendingTlId) {
        // Persist minimal continuation (no markdown body) without consuming retry budget.
        prev.timeline_pending = { contact, slug, request_id: pendingTlId };
        writePendingRecord(pendingPath, { source: doc.source, eventId: doc.eventId, slug: doc.slug, contacts: doc.contacts || [], request_id: null, status: "page_written", sync_source: syncSource, timeline_date: entryDate, timeline_pending: prev.timeline_pending, retry_count: 0, next_retry_at: 0 });
        appendLedger(doc.source, prev);
        return { http: 202, status: "write_pending", request_id: pendingTlId };
      }
      doneSlugs.add(slug);
    }
    prev.timeline_done.push(contact);
    prev.timeline_slugs = [...doneSlugs];
    appendLedger(doc.source, prev);
  }

  // 3. Sync synchronously BEFORE marking complete (never treat fire-and-forget sync trigger or
  //    exit-0 resumable/partial outcomes as synced; treat sync_not_applicable as already indexed)
  const syncArgs = syncSource ? ["sync", "--source", syncSource, "--no-pull", "--json"] : ["sync", "--no-pull", "--json"];
  try {
    const syncOut = execFileSync("gbrain", syncArgs, { env, encoding: "utf8", timeout: SYNC_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"] });
    let syncRes = null;
    try { syncRes = JSON.parse(String(syncOut || "{}")); } catch {}
    if (syncRes && typeof syncRes === "object") {
      const incomplete = syncRes.outcome === "resumable" || syncRes.outcome === "blocked"
        || syncRes.status === "partial" || syncRes.status === "blocked_by_failures"
        || syncRes.reason === "drain_lease_held";
      if (incomplete) throw Object.assign(new Error("sync_incomplete"), { code: "sync_incomplete" });
    }
  } catch (err) {
    const raw = `${err?.stdout || ""}\n${err?.stderr || ""}`;
    if (!/sync_not_applicable/i.test(raw)) throw err;
  }
  fs.rmSync(pendingPath, { force: true });
  appendLedger(doc.source, { ...prev, status: "complete", timeline_pending: null });
  return { http: 200, status: "complete", slug: doc.slug };
}

function loadValidatedReplay(replayPath, source, eventId, requireMarkdown) {
  if (typeof replayPath !== "string" || !replayPath) return { state: "missing" };
  let raw;
  try {
    raw = fs.readFileSync(replayPath, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return { state: "missing" };
    return { state: "transient_error", code: err?.code || "read_error" };
  }
  let meta;
  try {
    meta = JSON.parse(raw);
  } catch {
    return { state: "invalid" };
  }
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return { state: "invalid" };
  if (meta.source !== source || meta.eventId !== eventId) return { state: "invalid" };
  if (typeof meta.slug !== "string" || !meta.slug) return { state: "invalid" };
  if (!Array.isArray(meta.contacts)) return { state: "invalid" };
  if (requireMarkdown && (typeof meta.markdown !== "string" || !meta.markdown)) return { state: "invalid" };
  return { state: "ok", meta };
}

// Explicit operator replay transition after inspecting dead-letter/ and replay/
export function requeueDeadLetter(source, eventId) {
  ensureDirs();
  const key = eventKey(source, eventId);
  const lockPath = path.join(BASE, "locks", `${key}.lock`);
  const pendingPath = path.join(BASE, "pending", `${key}.json`);
  const lock = acquireLock(lockPath);
  if (!lock) return { status: "busy", eventId };
  try {
    const prev = readLedger(source).get(eventId);
    if (!prev || prev.status !== "dead_lettered") return { status: "not_dead_lettered", eventId };
    if (prev.dead_letter_stage === "page_written") {
      // Bump timeline_attempt on explicit operator requeue so a confirmed terminal timeline
      // failure admits a fresh --request-id instead of returning GBrain's retained receipt.
      const nextAttempt = (Number(prev.timeline_attempt) || 0) + 1;
      // Require an intact archived replay to resume locally; if missing/corrupt, mark
      // awaiting_redelivery so a verified signed provider redelivery can resume without re-putting.
      const loaded = loadValidatedReplay(prev.replay_path, source, eventId, false);
      if (loaded.state === "transient_error") {
        return { status: "retry_pending", error_code: "replay_read_error", stage: "page_written", eventId };
      }
      if (loaded.state !== "ok") {
        appendLedger(source, { ...prev, status: "awaiting_redelivery", resume_stage: "page_written", dead_letter_stage: null, replay_path: null, timeline_pending: null, timeline_attempt: nextAttempt, request_id: null });
        return { status: "replay_missing_needs_redelivery", stage: "page_written", eventId };
      }
      const meta = loaded.meta;
      const restored = {
        ...meta,
        source,
        eventId,
        slug: meta.slug,
        contacts: meta.contacts,
        request_id: null,
        status: "page_written",
        sync_source: meta.sync_source ?? prev.sync_source ?? null,
        timeline_date: prev.timeline_date ?? meta.timeline_date ?? null,
        timeline_pending: null,
        timeline_attempt: nextAttempt,
        retry_count: 0,
        next_retry_at: 0,
      };
      writePendingRecord(pendingPath, restored);
      appendLedger(source, { ...prev, status: "page_written", slug: meta.slug, dead_letter_stage: null, replay_path: null, timeline_pending: null, timeline_attempt: nextAttempt });
      return { status: "requeued", stage: "page_written", eventId };
    }
    if (prev.dead_letter_stage === "write_pending" || prev.dead_letter_stage === "reput_pending") {
      // Provider already received 202 and will not redeliver: restore the archived markdown
      // so reconcilePending() re-puts the page and completes timeline-add + sync.
      const loaded = loadValidatedReplay(prev.replay_path, source, eventId, true);
      if (loaded.state === "transient_error") {
        return { status: "retry_pending", error_code: "replay_read_error", stage: "write_pending", eventId };
      }
      if (loaded.state !== "ok") {
        appendLedger(source, { ...prev, status: "awaiting_redelivery", resume_stage: "write_pending", dead_letter_stage: null, replay_path: null, timeline_pending: null, request_id: null });
        return { status: "replay_missing_needs_redelivery", stage: "write_pending", eventId };
      }
      const meta = loaded.meta;
      const restored = {
        ...meta,
        source,
        eventId,
        slug: meta.slug,
        contacts: meta.contacts,
        markdown: meta.markdown,
        request_id: null,
        status: "reput_pending",
        sync_source: meta.sync_source ?? prev.sync_source ?? null,
        retry_count: 0,
        next_retry_at: 0,
      };
      writePendingRecord(pendingPath, restored);
      appendLedger(source, { ...prev, status: "reput_pending", slug: meta.slug, request_id: null, dead_letter_stage: null, replay_path: null, timeline_pending: null });
      return { status: "requeued", stage: "write_pending", eventId };
    }
    appendLedger(source, { ...prev, status: "new", request_id: null, dead_letter_stage: null, replay_path: null, timeline_pending: null });
    return { status: "requeued", stage: "new", eventId };
  } finally {
    releaseLock(lockPath, lock);
  }
}

// Local reconciler for write_pending, reput_pending, and page_written deliveries (locks BEFORE reading)
export function reconcilePending() {
  ensureDirs();
  const pendingDir = path.join(BASE, "pending");
  const results = [];
  const parsePendingMeta = (rawText) => {
    const m = JSON.parse(rawText);
    const valid = m && typeof m === "object" && !Array.isArray(m)
      && typeof m.source === "string" && m.source
      && typeof m.eventId === "string" && m.eventId
      && (m.request_id || m.status === "page_written" || (m.status === "reput_pending" && typeof m.markdown === "string" && m.markdown.length > 0 && typeof m.slug === "string" && m.slug.length > 0));
    if (!valid) throw new Error("invalid_pending_meta");
    return m;
  };
  for (const file of fs.readdirSync(pendingDir).filter((f) => f.endsWith(".json"))) {
    const p = path.join(pendingDir, file);
    const fileStem = file.replace(/\.json$/, "");
    // Acquire event lock from the filename stem BEFORE reading/validating so concurrent
    // reconcilers never observe a stale snapshot or quarantine a file mid-transition.
    const fileLockPath = path.join(BASE, "locks", `${fileStem}.lock`);
    const fileLock = acquireLock(fileLockPath);
    if (fileLock === null) continue;
    let extraLockPath = null;
    let extraLock = null;
    let meta = null;
    let prev = null;
    try {
      let rawText;
      try {
        rawText = fs.readFileSync(p, "utf8");
      } catch (err) {
        if (err?.code === "ENOENT") continue;
        // Keep transient I/O/read errors pending for retry; never delete the replay record.
        results.push({ file, status: "retry_pending", error_code: "pending_read_error" });
        continue;
      }
      try {
        meta = parsePendingMeta(rawText);
      } catch {
        try {
          let matchedSource = null;
          let matchedRec = null;
          if (/^[0-9a-f]{64}$/.test(fileStem)) {
            for (const src of ALLOWED_SOURCES) {
              for (const [evId, rec] of readLedger(src)) {
                if (rec.status !== "complete" && rec.status !== "dead_lettered" && eventKey(src, evId) === fileStem) {
                  matchedSource = src;
                  matchedRec = rec;
                  break;
                }
              }
              if (matchedRec) break;
            }
          }
          const dlSource = matchedSource || "reconcile";
          const dlEventId = matchedRec?.eventId || fileStem;
          const replay = archiveReplay(p, dlSource, dlEventId);
          writeDeadLetter(dlSource, dlEventId, "corrupt_pending_record", replay ? { replay_path: replay } : {});
          if (matchedSource && matchedRec) {
            const stage = matchedRec.status === "reput_pending" ? "write_pending" : matchedRec.status;
            appendLedger(matchedSource, { ...matchedRec, status: "dead_lettered", dead_letter_stage: stage, replay_path: replay ?? null, request_id: null });
          }
          results.push({ file, status: "dead_lettered", error_code: "corrupt_pending_record", ...(replay ? { replay_path: replay } : {}) });
        } catch {
          results.push({ file, status: "retry_pending", error_code: "quarantine_failed" });
        }
        continue;
      }
      const key = eventKey(meta.source, meta.eventId);
      if (key !== fileStem) {
        extraLockPath = path.join(BASE, "locks", `${key}.lock`);
        extraLock = acquireLock(extraLockPath);
        if (extraLock === null) continue;
        try {
          meta = parsePendingMeta(fs.readFileSync(p, "utf8"));
        } catch (err) {
          if (err?.code === "ENOENT") continue;
          results.push({ file, status: "retry_pending", error_code: "pending_read_error" });
          continue;
        }
      }
      if (typeof meta.next_retry_at === "number" && Date.now() < meta.next_retry_at) {
        results.push({ eventId: meta.eventId, status: "backoff", next_retry_at: meta.next_retry_at });
        continue;
      }
      prev = readLedger(meta.source).get(meta.eventId) || {
        eventId: meta.eventId,
        slug: meta.slug || "",
        status: meta.status === "page_written" ? "page_written" : (meta.status === "reput_pending" ? "reput_pending" : "write_pending"),
        request_id: meta.request_id ?? null,
        sync_source: meta.sync_source ?? null,
        timeline_date: meta.timeline_date ?? null,
        timeline_done: [],
        timeline_slugs: [],
      };
      if (prev.status === "complete") { fs.rmSync(p, { force: true }); continue; }
      if (prev.status !== "write_pending" && prev.status !== "page_written" && prev.status !== "reput_pending") {
        const replay = archiveReplay(p, meta.source, meta.eventId);
        results.push({ eventId: meta.eventId, status: prev.status, replay_path: replay });
        continue;
      }
      const syncSource = meta.sync_source ?? prev.sync_source ?? resolveSyncSource();
      const env = gbrainEnv(syncSource);
      if (prev.status === "reput_pending") {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gbrain-wh-reput-"));
        let pendingPutReqId = null;
        try {
          const stageMd = path.join(tmpDir, "page.md");
          fs.writeFileSync(stageMd, meta.markdown, { mode: 0o600 });
          const putArgs = ["put", meta.slug, "--file", stageMd, "--content-origin", "tool_output", "--json", ...(syncSource ? ["--source-id", syncSource] : [])];
          try {
            const putOut = execFileSync("gbrain", putArgs, { env, encoding: "utf8", timeout: GBRAIN_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"] });
            pendingPutReqId = parsePendingReceipt(putOut);
          } catch (err) {
            if (err.status === 10) {
              try { pendingPutReqId = JSON.parse(String(err.stdout || "{}")).request_id ?? null; } catch {}
              if (!pendingPutReqId) {
                const replay = archiveReplay(p, meta.source, meta.eventId);
                writeDeadLetter(meta.source, meta.eventId, "write_request_missing_id", replay ? { replay_path: replay } : {});
                appendLedger(meta.source, { ...prev, status: "dead_lettered", dead_letter_stage: "write_pending", replay_path: replay ?? null, request_id: null });
                results.push({ eventId: meta.eventId, status: "dead_lettered", error_code: "write_request_missing_id" });
                continue;
              }
            } else {
              throw err;
            }
          }
        } finally {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
        if (pendingPutReqId) {
          writePendingRecord(p, { ...meta, status: "write_pending", request_id: pendingPutReqId, sync_source: syncSource, retry_count: 0, next_retry_at: 0 });
          appendLedger(meta.source, { ...prev, status: "write_pending", request_id: pendingPutReqId, sync_source: syncSource });
          results.push({ eventId: meta.eventId, status: "write_pending", request_id: pendingPutReqId });
          continue;
        }
        prev.status = "page_written";
        prev.sync_source = syncSource;
        prev.timeline_date = prev.timeline_date || new Date().toISOString().slice(0, 10);
        writePendingRecord(p, { source: meta.source, eventId: meta.eventId, slug: meta.slug, contacts: meta.contacts || [], request_id: null, status: "page_written", sync_source: syncSource, timeline_date: prev.timeline_date, retry_count: 0, next_retry_at: 0 });
        appendLedger(meta.source, prev);
      }
      if (prev.status === "write_pending") {
        const activeReqId = prev.request_id || meta.request_id;
        if (!activeReqId) {
          const replay = archiveReplay(p, meta.source, meta.eventId);
          writeDeadLetter(meta.source, meta.eventId, "write_request_missing_id", replay ? { replay_path: replay } : {});
          appendLedger(meta.source, { ...prev, status: "dead_lettered", dead_letter_stage: "write_pending", replay_path: replay ?? null, request_id: null });
          results.push({ eventId: meta.eventId, status: "dead_lettered", error_code: "write_request_missing_id" });
          continue;
        }
        let st;
        try {
          const stRaw = execFileSync("gbrain", ["write-request", String(activeReqId), "--json"], { env, encoding: "utf8", timeout: GBRAIN_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"] });
          st = JSON.parse(stRaw || "{}");
        } catch (err) {
          const raw = `${err?.stdout || ""}\n${err?.stderr || ""}`;
          if (/not_found/i.test(raw)) {
            const replay = archiveReplay(p, meta.source, meta.eventId);
            writeDeadLetter(meta.source, meta.eventId, "write_request_not_found", replay ? { replay_path: replay } : {});
            appendLedger(meta.source, { ...prev, status: "dead_lettered", dead_letter_stage: "write_pending", replay_path: replay ?? null, request_id: null });
            results.push({ eventId: meta.eventId, status: "dead_lettered", error_code: "write_request_not_found" });
            continue;
          }
          throw err;
        }
        if (st.state === "conflict" || st.state === "failed" || st.state === "cancelled") {
          const replay = archiveReplay(p, meta.source, meta.eventId);
          writeDeadLetter(meta.source, meta.eventId, "write_request_" + st.state, replay ? { replay_path: replay } : {});
          appendLedger(meta.source, { ...prev, status: "dead_lettered", dead_letter_stage: "write_pending", replay_path: replay ?? null, request_id: null });
          results.push({ eventId: meta.eventId, status: "dead_lettered", state: st.state });
          continue;
        }
        if (st.state !== "committed") {
          results.push({ eventId: meta.eventId, status: "write_pending", state: st.state || "queued" });
          continue;
        }
        prev.status = "page_written";
        prev.timeline_date = prev.timeline_date || new Date().toISOString().slice(0, 10);
        writePendingRecord(p, { source: meta.source, eventId: meta.eventId, slug: meta.slug, contacts: meta.contacts || [], request_id: null, status: "page_written", sync_source: syncSource, timeline_date: prev.timeline_date, retry_count: 0, next_retry_at: 0 });
        appendLedger(meta.source, prev);
      }
      // Only confirmed page_written reaches finishPageAndSync; downstream errors schedule bounded retries
      if (prev.status === "page_written") results.push(finishPageAndSync(meta, prev, p));
    } catch (err) {
      const c = classifyError(err);
      const retries = (Number(meta.retry_count) || 0) + 1;
      if (c.permanent || retries >= RECONCILE_MAX_RETRIES) {
        const replay = archiveReplay(p, meta.source, meta.eventId);
        writeDeadLetter(meta.source, meta.eventId, c.code, { retries, ...(replay ? { replay_path: replay } : {}) });
        if (prev) appendLedger(meta.source, { ...prev, status: "dead_lettered", dead_letter_stage: prev.status === "reput_pending" ? "write_pending" : prev.status, replay_path: replay ?? null, request_id: null });
        results.push({ eventId: meta.eventId, status: "dead_lettered", error_code: c.code, retries });
      } else {
        const delayMs = Math.min(RECONCILE_BACKOFF_BASE_MS * (2 ** (retries - 1)), RECONCILE_BACKOFF_MAX_MS);
        const nextRetryAt = Date.now() + delayMs;
        writePendingRecord(p, { ...meta, status: prev?.status || meta.status, timeline_date: prev?.timeline_date ?? meta.timeline_date ?? null, timeline_pending: prev?.timeline_pending ?? null, retry_count: retries, next_retry_at: nextRetryAt, last_error_code: c.code });
        results.push({ eventId: meta.eventId, status: "retry_scheduled", error_code: c.code, retries, next_retry_at: nextRetryAt });
      }
    } finally {
      if (extraLock && extraLockPath) releaseLock(extraLockPath, extraLock);
      releaseLock(fileLockPath, fileLock);
    }
  }
  return results;
}

// Loopback HTTP listener enforcing route allowlist & streaming <= 1 MiB cap BEFORE buffering
export function createServer(ingestFn = ingest) {
  return http.createServer((req, res) => {
    const m = /^\/webhooks\/([a-z0-9_-]+)$/.exec(String(req.url || "").split("?")[0]);
    if (req.method !== "POST" || !m || !ALLOWED_SOURCES.has(m[1])) {
      res.writeHead(404, { "content-type": "application/json" }).end('{"error":"not_found"}\n');
      return;
    }
    const routeSource = m[1];
    const chunks = [];
    let bytes = 0, aborted = false;
    req.on("error", (err) => {
      aborted = true;
      const code = typeof err?.code === "string" && /^[A-Z0-9_]+$/i.test(err.code) ? err.code : "stream_error";
      console.error(`[webhook-transforms] request stream error (${routeSource}): ${code}`);
      if (!res.headersSent) res.writeHead(400, { "content-type": "application/json" }).end('{"error":"request_stream_error"}\n');
    });
    req.on("data", (c) => {
      if (aborted) return;
      bytes += c.length;
      if (bytes > MAX_BYTES) {
        aborted = true;
        res.writeHead(413, { "content-type": "application/json" }).end('{"error":"payload_too_large"}\n', () => req.destroy());
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (aborted) return;
      Promise.resolve()
        .then(() => ingestFn(routeSource, Buffer.concat(chunks), req.headers))
        .then((out) => {
          const status = Number.isInteger(out?.http) ? out.http : 500;
          if (!res.headersSent) res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(out) + "\n");
        })
        .catch((err) => {
          const code = typeof err?.code === "string" && /^[A-Z0-9_]+$/i.test(err.code) ? err.code : "internal_error";
          console.error(`[webhook-transforms] unhandled ingest error (${routeSource}): ${code}`);
          if (!res.headersSent) res.writeHead(503, { "content-type": "application/json" }).end('{"http":503,"status":"error","error_code":"internal_error"}\n');
        });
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
