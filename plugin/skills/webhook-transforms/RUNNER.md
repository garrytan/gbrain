# webhook-transforms: Runnable Ingestion Runner & Loopback HTTP Listener

Reference implementation for Phase 3 of [webhook-transforms](SKILL.md). Read
this file in full when scaffolding `$WT_DIR/runner.mjs` (exports `ingest()`,
`reconcilePending()`, `requeueDeadLetter()`, `pruneExpiredArtifacts()`,
`startReconcileLoop()`, and `createServer()`). When invoked directly, it
starts the loopback HTTP listener on `127.0.0.1:8787` alongside an in-process
background reconciler + retention sweep (`--reconcile` runs one sweep,
`--prune` runs artifact retention cleanup).

### Phase 3: Write the Runnable Ingestion Runner & Loopback HTTP Listener

Write `$WT_DIR/runner.mjs` (non-blocking async `execFile` worker pool with
bounded concurrency, deterministic `--request-id` on both `put` and
`timeline-add`, per-event indexed ledger state, immediate cleanup of resolved
`replay/` payloads, and scheduled background reconciliation):

```js
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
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
const MAX_CONCURRENCY = Math.max(1, Number(process.env.WEBHOOK_MAX_CONCURRENCY || 4));
const MAX_QUEUE = Math.max(1, Number(process.env.WEBHOOK_MAX_QUEUE || 64));
const RECONCILE_INTERVAL_MS = process.env.WEBHOOK_RECONCILE_INTERVAL_MS === "0"
  ? 0
  : Math.max(1000, Number(process.env.WEBHOOK_RECONCILE_INTERVAL_MS || 30_000));
const LEDGER_RETENTION_DAYS = Math.max(1, Number(process.env.WEBHOOK_LEDGER_RETENTION_DAYS || 90));
const DEAD_LETTER_RETENTION_DAYS = Math.max(1, Number(process.env.WEBHOOK_DEAD_LETTER_RETENTION_DAYS || 14));
const REPLAY_RETENTION_DAYS = Math.max(1, Number(process.env.WEBHOOK_REPLAY_RETENTION_DAYS || 14));
const PRUNE_INTERVAL_MS = Math.max(60_000, Number(process.env.WEBHOOK_PRUNE_INTERVAL_MS || 6 * 60 * 60 * 1000));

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
function putRequestId(source, eventId, slug, attempt = 0) {
  const seed = attempt > 0 ? `wt-put:${source}:${eventId}:${slug}:r${attempt}` : `wt-put:${source}:${eventId}:${slug}`;
  return deterministicUuid(seed);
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
  return new Promise((resolve) => setTimeout(resolve, ms));
}
function writeFileAtomic(filePath, content) {
  const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomUUID()}`;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

// Non-blocking async GBrain subprocess runner so HTTP handling never blocks on CLI work.
function runGbrain(args, { env, timeout }) {
  return new Promise((resolve, reject) => {
    execFile(
      "gbrain",
      args,
      { env, encoding: "utf8", timeout, maxBuffer: 10 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          err.stdout = stdout ?? "";
          err.stderr = stderr ?? "";
          if (typeof err.code === "number" && err.status === undefined) err.status = err.code;
          if (err.killed && (err.code === null || err.code === undefined)) err.code = "ETIMEDOUT";
          return reject(err);
        }
        resolve(stdout ?? "");
      },
    );
  });
}

// Saves a page only if gbrain read exactly this markdown. A gbrain older than --expect-sha256 refuses the flag before
// it reads the page, so the same put is sent without it.
async function runGbrainPut(args, markdown, opts) {
  const sha256 = crypto.createHash("sha256").update(markdown, "utf8").digest("hex");
  try {
    return await runGbrain([...args, "--expect-sha256", sha256], opts);
  } catch (err) {
    if (err.status !== 2 || !`${err.stdout}${err.stderr}`.includes("unknown flag --expect-sha256")) throw err;
    return runGbrain(args, opts);
  }
}

// Bounded concurrency limiter shared by HTTP ingest and background reconciliation.
let activeWorkers = 0;
const waitQueue = [];
async function withConcurrencyLimit(fn) {
  if (activeWorkers >= MAX_CONCURRENCY) {
    if (waitQueue.length >= MAX_QUEUE) {
      throw Object.assign(new Error("concurrency_limit"), { code: "concurrency_limit", httpStatus: 503 });
    }
    await new Promise((resolve) => waitQueue.push(resolve));
  }
  activeWorkers += 1;
  try {
    return await fn();
  } finally {
    activeWorkers -= 1;
    const next = waitQueue.shift();
    if (next) next();
  }
}

function ensureDirs() {
  for (const sub of ["", "locks", "ledger", "dead-letter", "pending", "replay"]) {
    fs.mkdirSync(path.join(BASE, sub), { recursive: true, mode: 0o700 });
  }
}

// Bounded O(1) per-event indexed state under ledger/<source>/<eventKey>.json.
// Legacy ledger/<source>.jsonl files are migrated ONCE at startup (never scanned on hot-path misses).
function eventStatePath(source, eventId) {
  return path.join(BASE, "ledger", source, `${eventKey(source, eventId)}.json`);
}
export function migrateLegacyLedgers() {
  ensureDirs();
  const ledgerRoot = path.join(BASE, "ledger");
  let migratedSources = 0;
  for (const name of fs.readdirSync(ledgerRoot)) {
    if (!name.endsWith(".jsonl")) continue;
    const source = name.slice(0, -".jsonl".length);
    if (!source || !ALLOWED_SOURCES.has(source)) continue;
    const legacy = path.join(ledgerRoot, name);
    const dir = path.join(ledgerRoot, source);
    const stageDir = path.join(ledgerRoot, `.migrating-${source}-${process.pid}-${crypto.randomBytes(4).toString("hex")}`);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(stageDir, { recursive: true, mode: 0o700 });
    const persistLine = (line) => {
      if (!line.trim()) return;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        return;
      }
      if (rec?.eventId) {
        const dst = path.join(stageDir, `${eventKey(source, rec.eventId)}.json`);
        writeFileAtomic(dst, JSON.stringify(rec) + "\n");
      }
    };
    try {
      const fd = fs.openSync(legacy, "r");
      try {
        const buf = Buffer.allocUnsafe(65536);
        const decoder = new StringDecoder("utf8");
        let leftover = "";
        while (true) {
          const n = fs.readSync(fd, buf, 0, buf.length, null);
          if (n <= 0) break;
          const text = leftover + decoder.write(buf.subarray(0, n));
          const parts = text.split("\n");
          leftover = parts.pop() ?? "";
          for (const line of parts) persistLine(line);
        }
        const tail = leftover + decoder.end();
        if (tail) persistLine(tail);
      } finally {
        fs.closeSync(fd);
      }
      for (const file of fs.readdirSync(stageDir)) {
        const src = path.join(stageDir, file);
        const dst = path.join(dir, file);
        if (!fs.existsSync(dst)) {
          fs.renameSync(src, dst);
        } else {
          try { fs.unlinkSync(src); } catch {}
        }
      }
      try { fs.rmdirSync(stageDir); } catch {}
      fs.renameSync(legacy, `${legacy}.migrated`);
    } catch (err) {
      try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch {}
      throw err;
    }
    migratedSources += 1;
  }
  return migratedSources;
}
migrateLegacyLedgers();

function readEventState(source, eventId) {
  const p = eventStatePath(source, eventId);
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
}
function readEventStateByKey(source, key) {
  const p = path.join(BASE, "ledger", source, `${key}.json`);
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}
function writeEventState(source, eventId, rec) {
  const dir = path.join(BASE, "ledger", source);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileAtomic(eventStatePath(source, eventId), JSON.stringify({ ...rec, eventId, updatedAt: new Date().toISOString() }) + "\n");
}

function writePendingRecord(pendingPath, meta) {
  writeFileAtomic(pendingPath, JSON.stringify(meta) + "\n");
}

function archiveReplay(pendingPath, source, eventId) {
  if (!pendingPath || !fs.existsSync(pendingPath)) return null;
  const archivedMs = Date.now();
  const dst = path.join(BASE, "replay", `replay-${archivedMs}-${crypto.randomUUID().slice(0, 8)}-${eventKey(source, eventId).slice(0, 16)}.json`);
  fs.renameSync(pendingPath, dst);
  // Reset mtime to archival time so an old pending file is never pruned immediately upon archival.
  const now = new Date(archivedMs);
  try { fs.utimesSync(dst, now, now); } catch {}
  return dst;
}

function removeConfinedReplay(replayPath) {
  if (typeof replayPath !== "string" || !replayPath) return false;
  const replayRoot = path.resolve(BASE, "replay");
  const target = path.resolve(replayPath);
  if (!target.startsWith(replayRoot + path.sep)) return false;
  try { fs.rmSync(target, { force: true }); return true; } catch { return false; }
}

function writeDeadLetter(source, eventId, errorCode, extra = {}) {
  const file = path.join(BASE, "dead-letter", `${Date.now()}-${crypto.randomUUID().slice(0, 8)}-${eventKey(source, eventId).slice(0, 16)}.json`);
  const body = { source, eventId, error_code: errorCode, failedAt: new Date().toISOString(), ...extra };
  writeFileAtomic(file, JSON.stringify(body, null, 2) + "\n");
  return file;
}

// Prune aged dead-letter metadata, aged replay/ continuations (holding SMS/social payloads),
// and aged completed per-event ledger records (never pruning active or dead_lettered state).
export function pruneExpiredArtifacts(nowMs = Date.now()) {
  ensureDirs();
  const dlCutoff = nowMs - DEAD_LETTER_RETENTION_DAYS * 86_400_000;
  const replayCutoff = nowMs - REPLAY_RETENTION_DAYS * 86_400_000;
  const ledgerCutoff = nowMs - LEDGER_RETENTION_DAYS * 86_400_000;
  let dead_letter_pruned = 0;
  let replay_pruned = 0;
  let ledger_pruned = 0;

  const pruneDirFiles = (dir, cutoff, useReplayArchiveTs = false) => {
    let count = 0;
    if (!fs.existsSync(dir)) return count;
    for (const name of fs.readdirSync(dir)) {
      const p = path.join(dir, name);
      try {
        const st = fs.lstatSync(p);
        if (!st.isFile()) continue;
        // For replay/ files, measure retention from archival time (filename timestamp or mtime, whichever is newer).
        const tsMatch = useReplayArchiveTs ? /^replay-(\d{13,})-/.exec(name) : null;
        const ageMs = tsMatch ? Math.max(st.mtimeMs, Number(tsMatch[1])) : st.mtimeMs;
        if (ageMs < cutoff) {
          fs.rmSync(p, { force: true });
          count += 1;
        }
      } catch {}
    }
    return count;
  };

  dead_letter_pruned = pruneDirFiles(path.join(BASE, "dead-letter"), dlCutoff, false);
  replay_pruned = pruneDirFiles(path.join(BASE, "replay"), replayCutoff, true);

  const ledgerRoot = path.join(BASE, "ledger");
  if (fs.existsSync(ledgerRoot)) {
    for (const entry of fs.readdirSync(ledgerRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const srcDir = path.join(ledgerRoot, entry.name);
      for (const name of fs.readdirSync(srcDir)) {
        if (!name.endsWith(".json")) continue;
        const p = path.join(srcDir, name);
        try {
          const st = fs.lstatSync(p);
          if (!st.isFile() || st.mtimeMs >= ledgerCutoff) continue;
          const rec = JSON.parse(fs.readFileSync(p, "utf8"));
          if (rec?.status === "complete") {
            fs.rmSync(p, { force: true });
            ledger_pruned += 1;
          }
        } catch {}
      }
    }
  }
  return { dead_letter_pruned, replay_pruned, ledger_pruned };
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
// .guard mutex without blocking Node's event loop.
async function withLockGuard(lockPath, fn, maxWaitMs = 2000) {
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
      await sleepMs(5);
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

async function acquireLock(lockPath) {
  const owner = `${process.pid}:${crypto.randomUUID()}`;
  const res = await withLockGuard(lockPath, () => {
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

async function releaseLock(lockPath, lock) {
  try { fs.closeSync(lock.fd); } catch {}
  await withLockGuard(lockPath, () => {
    try {
      const st = fs.statSync(lockPath);
      if (st.ino === lock.ino && fs.readFileSync(lockPath, "utf8") === lock.owner) {
        fs.unlinkSync(lockPath);
      }
    } catch {}
  }, 2000);
}

export async function ingest(routeSource, rawBodyBuf, headers) {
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

  try {
    return await withConcurrencyLimit(() => ingestVerified(doc));
  } catch (err) {
    if (err?.code === "concurrency_limit") {
      return { http: 503, status: "overloaded", error_code: "concurrency_limit" };
    }
    throw err;
  }
}

async function ingestVerified(doc) {
  const key = eventKey(doc.source, doc.eventId);
  const lockPath = path.join(BASE, "locks", `${key}.lock`);
  const pendingPath = path.join(BASE, "pending", `${key}.json`);
  const lock = await acquireLock(lockPath);
  if (lock === null) {
    const cur = readEventState(doc.source, doc.eventId);
    if (cur?.status === "complete") return { http: 200, status: "duplicate_noop", slug: doc.slug };
    if (cur?.status === "write_pending" && fs.existsSync(pendingPath)) return { http: 202, status: "write_pending", request_id: cur.request_id };
    return { http: 503, status: "in_progress_retry" };
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gbrain-wh-"));
  let prev = null;
  try {
    prev = readEventState(doc.source, doc.eventId) || { eventId: doc.eventId, slug: doc.slug, status: "new", timeline_done: [] };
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
        writeEventState(doc.source, doc.eventId, prev);
      } else {
        prev.status = "new";
        prev.resume_stage = null;
        prev.request_id = null;
        writeEventState(doc.source, doc.eventId, prev);
      }
    }

    // Handle prior write_pending: poll GBrain write-request state
    if (prev.status === "write_pending") {
      if (!prev.request_id) {
        const replay = archiveReplay(pendingPath, doc.source, doc.eventId);
        const dl = writeDeadLetter(doc.source, doc.eventId, "write_request_missing_id", replay ? { replay_path: replay } : {});
        writeEventState(doc.source, doc.eventId, { ...prev, status: "dead_lettered", dead_letter_stage: "write_pending", replay_path: replay ?? null, request_id: null });
        return { http: 503, status: "dead_lettered", error_code: "write_request_missing_id", dead_letter: dl };
      }
      let st;
      try {
        const stRaw = await runGbrain(["write-request", String(prev.request_id), "--json"], { env, timeout: GBRAIN_TIMEOUT_MS });
        st = JSON.parse(stRaw || "{}");
      } catch (err) {
        const raw = `${err?.stdout || ""}\n${err?.stderr || ""}`;
        if (/not_found/i.test(raw)) {
          const replay = archiveReplay(pendingPath, doc.source, doc.eventId);
          const dl = writeDeadLetter(doc.source, doc.eventId, "write_request_not_found", replay ? { replay_path: replay } : {});
          writeEventState(doc.source, doc.eventId, { ...prev, status: "dead_lettered", dead_letter_stage: "write_pending", replay_path: replay ?? null, request_id: null });
          return { http: 503, status: "dead_lettered", error_code: "write_request_not_found", dead_letter: dl };
        }
        throw err;
      }
      if (st.state === "conflict" || st.state === "failed" || st.state === "cancelled") {
        const replay = archiveReplay(pendingPath, doc.source, doc.eventId);
        const dl = writeDeadLetter(doc.source, doc.eventId, "write_request_" + st.state, replay ? { replay_path: replay } : {});
        writeEventState(doc.source, doc.eventId, { ...prev, status: "dead_lettered", dead_letter_stage: "write_pending", replay_path: replay ?? null, request_id: null });
        return { http: 503, status: "dead_lettered", error_code: "write_request_" + st.state, dead_letter: dl };
      }
      if (st.state !== "committed") return { http: 202, status: "write_pending", request_id: prev.request_id };
      prev.status = "page_written";
      prev.timeline_date = prev.timeline_date || new Date().toISOString().slice(0, 10);
      writePendingRecord(pendingPath, { source: doc.source, eventId: doc.eventId, slug: doc.slug, contacts: doc.contacts, request_id: prev.request_id, status: "page_written", sync_source: syncSource, timeline_date: prev.timeline_date, retry_count: 0, next_retry_at: 0 });
      writeEventState(doc.source, doc.eventId, prev);
    }

    // 1. Write brain page with deterministic --request-id so crash/timeout replay cannot overwrite intervening human edits
    if (prev.status === "new" || prev.status === "reput_pending") {
      const stageMd = path.join(tmpDir, "page.md");
      fs.writeFileSync(stageMd, doc.markdown, { mode: 0o600 });
      const putAttempt = Number(prev.put_attempt) || 0;
      const putReqId = putRequestId(doc.source, doc.eventId, doc.slug, putAttempt);
      const putArgs = ["put", doc.slug, "--file", stageMd, "--content-origin", "tool_output", "--request-id", putReqId, "--json", ...(syncSource ? ["--source-id", syncSource] : [])];
      let pendingPutReqId = null;
      try {
        const putOut = await runGbrainPut(putArgs, doc.markdown, { env, timeout: GBRAIN_TIMEOUT_MS });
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
        writePendingRecord(pendingPath, { source: doc.source, eventId: doc.eventId, slug: doc.slug, contacts: doc.contacts, request_id: pendingPutReqId, status: "write_pending", sync_source: syncSource, markdown: doc.markdown, put_attempt: putAttempt, retry_count: 0, next_retry_at: 0 });
        writeEventState(doc.source, doc.eventId, { ...prev, status: "write_pending", request_id: pendingPutReqId, sync_source: syncSource, put_attempt: putAttempt });
        return { http: 202, status: "write_pending", request_id: pendingPutReqId };
      }
      prev.status = "page_written";
      prev.sync_source = syncSource;
      prev.timeline_date = prev.timeline_date || new Date().toISOString().slice(0, 10);
      // Persist pending continuation record BEFORE post-put timeline/sync so a
      // sync failure never strands a delivery in page_written without recovery.
      writePendingRecord(pendingPath, { source: doc.source, eventId: doc.eventId, slug: doc.slug, contacts: doc.contacts, request_id: null, status: "page_written", sync_source: syncSource, timeline_date: prev.timeline_date, retry_count: 0, next_retry_at: 0 });
      writeEventState(doc.source, doc.eventId, prev);
    }

    if (prev.status !== "page_written") {
      throw new Error(`unexpected_ledger_state:${prev.status}`);
    }
    if (!fs.existsSync(pendingPath)) {
      prev.timeline_date = prev.timeline_date || new Date().toISOString().slice(0, 10);
      writePendingRecord(pendingPath, { source: doc.source, eventId: doc.eventId, slug: doc.slug, contacts: doc.contacts, request_id: prev.request_id ?? null, status: "page_written", sync_source: syncSource, timeline_date: prev.timeline_date, timeline_pending: prev.timeline_pending ?? null, retry_count: 0, next_retry_at: 0 });
    }
    return await finishPageAndSync({ ...doc, sync_source: syncSource }, prev, pendingPath);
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
      writeEventState(doc.source, doc.eventId, { ...prev, status: "dead_lettered", dead_letter_stage: prev.status, replay_path: replay ?? null, request_id: null });
    }
    return { http: c.http, status: "dead_lettered", error_code: c.code, dead_letter: dl };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await releaseLock(lockPath, lock);
  }
}

async function finishPageAndSync(doc, prev, pendingPath) {
  const syncSource = doc.sync_source ?? resolveSyncSource();
  const env = gbrainEnv(syncSource);
  // 2. Exact-match person resolution & idempotent timeline-add bound to GBRAIN_SOURCE
  if (!prev.timeline_date) {
    prev.timeline_date = doc.timeline_date || new Date().toISOString().slice(0, 10);
    writeEventState(doc.source, doc.eventId, prev);
  }
  const entryDate = prev.timeline_date;
  if (!Array.isArray(prev.timeline_done)) prev.timeline_done = [];
  const doneSlugs = new Set(prev.timeline_slugs || []);

  // Poll any outstanding journaled timeline-add write-request before adding more
  const tlPending = prev.timeline_pending || doc.timeline_pending || null;
  if (tlPending?.request_id) {
    let st;
    try {
      const stRaw = await runGbrain(["write-request", String(tlPending.request_id), "--json"], { env, timeout: GBRAIN_TIMEOUT_MS });
      st = JSON.parse(stRaw || "{}");
    } catch (err) {
      const raw = `${err?.stdout || ""}\n${err?.stderr || ""}`;
      if (/not_found/i.test(raw)) {
        const replay = archiveReplay(pendingPath, doc.source, doc.eventId);
        const dl = writeDeadLetter(doc.source, doc.eventId, "timeline_write_request_not_found", replay ? { replay_path: replay } : {});
        writeEventState(doc.source, doc.eventId, { ...prev, status: "dead_lettered", dead_letter_stage: "page_written", replay_path: replay ?? null, timeline_pending: null });
        return { http: 503, status: "dead_lettered", error_code: "timeline_write_request_not_found", dead_letter: dl };
      }
      throw err;
    }
    if (st.state === "conflict" || st.state === "failed" || st.state === "cancelled") {
      const replay = archiveReplay(pendingPath, doc.source, doc.eventId);
      const code = "timeline_write_request_" + st.state;
      const dl = writeDeadLetter(doc.source, doc.eventId, code, replay ? { replay_path: replay } : {});
      writeEventState(doc.source, doc.eventId, { ...prev, status: "dead_lettered", dead_letter_stage: "page_written", replay_path: replay ?? null, timeline_pending: null });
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
    writeEventState(doc.source, doc.eventId, prev);
  }

  for (const contact of doc.contacts || []) {
    if (prev.timeline_done.includes(contact)) continue;
    const whoRaw = await runGbrain(["whois", "--", contact, "--json"], { env, timeout: GBRAIN_TIMEOUT_MS });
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
        const tlOut = await runGbrain(
          ["timeline-add", slug, entryDate, `Inbound ${doc.source} (${doc.eventId}) -> ${doc.slug}`, "--request-id", tlReqId, "--json"],
          { env, timeout: GBRAIN_TIMEOUT_MS },
        );
        pendingTlId = parsePendingReceipt(tlOut);
      } catch (err) {
        if (err.status === 10) {
          try { pendingTlId = JSON.parse(String(err.stdout || "{}")).request_id ?? null; } catch {}
          if (!pendingTlId) {
            const replay = archiveReplay(pendingPath, doc.source, doc.eventId);
            const dl = writeDeadLetter(doc.source, doc.eventId, "timeline_write_request_missing_id", replay ? { replay_path: replay } : {});
            writeEventState(doc.source, doc.eventId, { ...prev, status: "dead_lettered", dead_letter_stage: "page_written", replay_path: replay ?? null, timeline_pending: null });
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
        writeEventState(doc.source, doc.eventId, prev);
        return { http: 202, status: "write_pending", request_id: pendingTlId };
      }
      doneSlugs.add(slug);
    }
    prev.timeline_done.push(contact);
    prev.timeline_slugs = [...doneSlugs];
    writeEventState(doc.source, doc.eventId, prev);
  }

  // 3. Sync off the event loop BEFORE marking complete (never treat fire-and-forget sync trigger or
  //    exit-0 resumable/partial outcomes as synced; treat sync_not_applicable as already indexed)
  const syncArgs = syncSource ? ["sync", "--source", syncSource, "--no-pull", "--json"] : ["sync", "--no-pull", "--json"];
  try {
    const syncOut = await runGbrain(syncArgs, { env, timeout: SYNC_TIMEOUT_MS });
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
  if (prev.replay_path) removeConfinedReplay(prev.replay_path);
  writeEventState(doc.source, doc.eventId, { ...prev, status: "complete", timeline_pending: null, replay_path: null });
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

// Explicit operator replay transition after inspecting dead-letter/ and replay/.
// Immediately removes the consumed replay/ payload file once restored into pending/.
export async function requeueDeadLetter(source, eventId) {
  ensureDirs();
  const key = eventKey(source, eventId);
  const lockPath = path.join(BASE, "locks", `${key}.lock`);
  const pendingPath = path.join(BASE, "pending", `${key}.json`);
  const lock = await acquireLock(lockPath);
  if (!lock) return { status: "busy", eventId };
  try {
    const prev = readEventState(source, eventId);
    if (!prev || prev.status !== "dead_lettered") return { status: "not_dead_lettered", eventId };
    if (prev.dead_letter_stage === "page_written") {
      const nextAttempt = (Number(prev.timeline_attempt) || 0) + 1;
      const loaded = loadValidatedReplay(prev.replay_path, source, eventId, false);
      if (loaded.state === "transient_error") {
        return { status: "retry_pending", error_code: "replay_read_error", stage: "page_written", eventId };
      }
      if (loaded.state !== "ok") {
        writeEventState(source, eventId, { ...prev, status: "awaiting_redelivery", resume_stage: "page_written", dead_letter_stage: null, replay_path: null, timeline_pending: null, timeline_attempt: nextAttempt, request_id: null });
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
      writeEventState(source, eventId, { ...prev, status: "page_written", slug: meta.slug, dead_letter_stage: null, replay_path: null, timeline_pending: null, timeline_attempt: nextAttempt });
      removeConfinedReplay(prev.replay_path);
      return { status: "requeued", stage: "page_written", eventId };
    }
    if (prev.dead_letter_stage === "write_pending" || prev.dead_letter_stage === "reput_pending") {
      // Bump put_attempt on explicit operator requeue so a confirmed terminal write failure
      // admits a fresh deterministic --request-id instead of re-reading the terminal receipt.
      const nextPutAttempt = (Number(prev.put_attempt) || 0) + 1;
      const loaded = loadValidatedReplay(prev.replay_path, source, eventId, true);
      if (loaded.state === "transient_error") {
        return { status: "retry_pending", error_code: "replay_read_error", stage: "write_pending", eventId };
      }
      if (loaded.state !== "ok") {
        writeEventState(source, eventId, { ...prev, status: "awaiting_redelivery", resume_stage: "write_pending", dead_letter_stage: null, replay_path: null, timeline_pending: null, put_attempt: nextPutAttempt, request_id: null });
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
        put_attempt: nextPutAttempt,
        retry_count: 0,
        next_retry_at: 0,
      };
      writePendingRecord(pendingPath, restored);
      writeEventState(source, eventId, { ...prev, status: "reput_pending", slug: meta.slug, request_id: null, dead_letter_stage: null, replay_path: null, timeline_pending: null, put_attempt: nextPutAttempt });
      removeConfinedReplay(prev.replay_path);
      return { status: "requeued", stage: "write_pending", eventId };
    }
    const nextPutAttempt = (Number(prev.put_attempt) || 0) + 1;
    writeEventState(source, eventId, { ...prev, status: "new", request_id: null, dead_letter_stage: null, replay_path: null, timeline_pending: null, put_attempt: nextPutAttempt });
    if (prev.replay_path) removeConfinedReplay(prev.replay_path);
    return { status: "requeued", stage: "new", eventId };
  } finally {
    await releaseLock(lockPath, lock);
  }
}

// Local reconciler for write_pending, reput_pending, and page_written deliveries (locks BEFORE reading)
export async function reconcilePending() {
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
    const fileLock = await acquireLock(fileLockPath);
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
              const rec = readEventStateByKey(src, fileStem);
              if (rec && rec.status !== "complete" && rec.status !== "dead_lettered") {
                matchedSource = src;
                matchedRec = rec;
                break;
              }
            }
          }
          const dlSource = matchedSource || "reconcile";
          const dlEventId = matchedRec?.eventId || fileStem;
          const replay = archiveReplay(p, dlSource, dlEventId);
          writeDeadLetter(dlSource, dlEventId, "corrupt_pending_record", replay ? { replay_path: replay } : {});
          if (matchedSource && matchedRec) {
            const stage = matchedRec.status === "reput_pending" ? "write_pending" : matchedRec.status;
            writeEventState(matchedSource, matchedRec.eventId, { ...matchedRec, status: "dead_lettered", dead_letter_stage: stage, replay_path: replay ?? null, request_id: null });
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
        extraLock = await acquireLock(extraLockPath);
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
      prev = readEventState(meta.source, meta.eventId) || {
        eventId: meta.eventId,
        slug: meta.slug || "",
        status: meta.status === "page_written" ? "page_written" : (meta.status === "reput_pending" ? "reput_pending" : "write_pending"),
        request_id: meta.request_id ?? null,
        sync_source: meta.sync_source ?? null,
        timeline_date: meta.timeline_date ?? null,
        put_attempt: meta.put_attempt ?? 0,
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

      const itemResult = await withConcurrencyLimit(async () => {
        if (prev.status === "reput_pending") {
          const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gbrain-wh-reput-"));
          let pendingPutReqId = null;
          try {
            const stageMd = path.join(tmpDir, "page.md");
            fs.writeFileSync(stageMd, meta.markdown, { mode: 0o600 });
            const putAttempt = Number(prev.put_attempt ?? meta.put_attempt) || 0;
            const putReqId = putRequestId(meta.source, meta.eventId, meta.slug, putAttempt);
            const putArgs = ["put", meta.slug, "--file", stageMd, "--content-origin", "tool_output", "--request-id", putReqId, "--json", ...(syncSource ? ["--source-id", syncSource] : [])];
            try {
              const putOut = await runGbrainPut(putArgs, meta.markdown, { env, timeout: GBRAIN_TIMEOUT_MS });
              pendingPutReqId = parsePendingReceipt(putOut);
            } catch (err) {
              if (err.status === 10) {
                try { pendingPutReqId = JSON.parse(String(err.stdout || "{}")).request_id ?? null; } catch {}
                if (!pendingPutReqId) {
                  const replay = archiveReplay(p, meta.source, meta.eventId);
                  writeDeadLetter(meta.source, meta.eventId, "write_request_missing_id", replay ? { replay_path: replay } : {});
                  writeEventState(meta.source, meta.eventId, { ...prev, status: "dead_lettered", dead_letter_stage: "write_pending", replay_path: replay ?? null, request_id: null });
                  return { eventId: meta.eventId, status: "dead_lettered", error_code: "write_request_missing_id" };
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
            writeEventState(meta.source, meta.eventId, { ...prev, status: "write_pending", request_id: pendingPutReqId, sync_source: syncSource });
            return { eventId: meta.eventId, status: "write_pending", request_id: pendingPutReqId };
          }
          prev.status = "page_written";
          prev.sync_source = syncSource;
          prev.timeline_date = prev.timeline_date || new Date().toISOString().slice(0, 10);
          writePendingRecord(p, { source: meta.source, eventId: meta.eventId, slug: meta.slug, contacts: meta.contacts || [], request_id: null, status: "page_written", sync_source: syncSource, timeline_date: prev.timeline_date, retry_count: 0, next_retry_at: 0 });
          writeEventState(meta.source, meta.eventId, prev);
        }
        if (prev.status === "write_pending") {
          const activeReqId = prev.request_id || meta.request_id;
          if (!activeReqId) {
            const replay = archiveReplay(p, meta.source, meta.eventId);
            writeDeadLetter(meta.source, meta.eventId, "write_request_missing_id", replay ? { replay_path: replay } : {});
            writeEventState(meta.source, meta.eventId, { ...prev, status: "dead_lettered", dead_letter_stage: "write_pending", replay_path: replay ?? null, request_id: null });
            return { eventId: meta.eventId, status: "dead_lettered", error_code: "write_request_missing_id" };
          }
          let st;
          try {
            const stRaw = await runGbrain(["write-request", String(activeReqId), "--json"], { env, timeout: GBRAIN_TIMEOUT_MS });
            st = JSON.parse(stRaw || "{}");
          } catch (err) {
            const raw = `${err?.stdout || ""}\n${err?.stderr || ""}`;
            if (/not_found/i.test(raw)) {
              const replay = archiveReplay(p, meta.source, meta.eventId);
              writeDeadLetter(meta.source, meta.eventId, "write_request_not_found", replay ? { replay_path: replay } : {});
              writeEventState(meta.source, meta.eventId, { ...prev, status: "dead_lettered", dead_letter_stage: "write_pending", replay_path: replay ?? null, request_id: null });
              return { eventId: meta.eventId, status: "dead_lettered", error_code: "write_request_not_found" };
            }
            throw err;
          }
          if (st.state === "conflict" || st.state === "failed" || st.state === "cancelled") {
            const replay = archiveReplay(p, meta.source, meta.eventId);
            writeDeadLetter(meta.source, meta.eventId, "write_request_" + st.state, replay ? { replay_path: replay } : {});
            writeEventState(meta.source, meta.eventId, { ...prev, status: "dead_lettered", dead_letter_stage: "write_pending", replay_path: replay ?? null, request_id: null });
            return { eventId: meta.eventId, status: "dead_lettered", state: st.state };
          }
          if (st.state !== "committed") {
            return { eventId: meta.eventId, status: "write_pending", state: st.state || "queued" };
          }
          prev.status = "page_written";
          prev.timeline_date = prev.timeline_date || new Date().toISOString().slice(0, 10);
          writePendingRecord(p, { source: meta.source, eventId: meta.eventId, slug: meta.slug, contacts: meta.contacts || [], request_id: null, status: "page_written", sync_source: syncSource, timeline_date: prev.timeline_date, retry_count: 0, next_retry_at: 0 });
          writeEventState(meta.source, meta.eventId, prev);
        }
        // Only confirmed page_written reaches finishPageAndSync; downstream errors schedule bounded retries
        if (prev.status === "page_written") return await finishPageAndSync(meta, prev, p);
        return null;
      });
      if (itemResult) results.push(itemResult);
    } catch (err) {
      if (err?.code === "concurrency_limit") {
        // Pool saturated during live burst; defer to next reconcile tick without burning retry budget.
        results.push({ eventId: meta?.eventId || fileStem, status: "deferred_busy", error_code: "concurrency_limit" });
        continue;
      }
      const c = classifyError(err);
      const retries = (Number(meta.retry_count) || 0) + 1;
      if (c.permanent || retries >= RECONCILE_MAX_RETRIES) {
        const replay = archiveReplay(p, meta.source, meta.eventId);
        writeDeadLetter(meta.source, meta.eventId, c.code, { retries, ...(replay ? { replay_path: replay } : {}) });
        if (prev) writeEventState(meta.source, meta.eventId, { ...prev, status: "dead_lettered", dead_letter_stage: prev.status === "reput_pending" ? "write_pending" : prev.status, replay_path: replay ?? null, request_id: null });
        results.push({ eventId: meta.eventId, status: "dead_lettered", error_code: c.code, retries });
      } else {
        const delayMs = Math.min(RECONCILE_BACKOFF_BASE_MS * (2 ** (retries - 1)), RECONCILE_BACKOFF_MAX_MS);
        const nextRetryAt = Date.now() + delayMs;
        writePendingRecord(p, { ...meta, status: prev?.status || meta.status, timeline_date: prev?.timeline_date ?? meta.timeline_date ?? null, timeline_pending: prev?.timeline_pending ?? null, retry_count: retries, next_retry_at: nextRetryAt, last_error_code: c.code });
        results.push({ eventId: meta.eventId, status: "retry_scheduled", error_code: c.code, retries, next_retry_at: nextRetryAt });
      }
    } finally {
      if (extraLock && extraLockPath) await releaseLock(extraLockPath, extraLock);
      await releaseLock(fileLockPath, fileLock);
    }
  }
  return results;
}

// Non-overlapping background reconciler & retention loop scheduled alongside the live HTTP server.
export function startReconcileLoop({
  intervalMs = RECONCILE_INTERVAL_MS,
  pruneIntervalMs = PRUNE_INTERVAL_MS,
  onError,
} = {}) {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    return { stop() {}, runNow: () => Promise.resolve([]) };
  }
  let stopped = false;
  let inFlight = false;
  let lastPruneAt = 0;

  const runNow = async () => {
    if (stopped || inFlight) return [];
    inFlight = true;
    try {
      const res = await reconcilePending();
      const now = Date.now();
      if (now - lastPruneAt >= pruneIntervalMs) {
        lastPruneAt = now;
        pruneExpiredArtifacts(now);
      }
      return res;
    } catch (err) {
      const code = typeof err?.code === "string" && /^[A-Z0-9_]+$/i.test(err.code) ? err.code : "reconcile_error";
      if (onError) onError(err);
      else console.error(`[webhook-transforms] reconcile tick error: ${code}`);
      return [];
    } finally {
      inFlight = false;
    }
  };

  const initial = setTimeout(() => { void runNow(); }, 0);
  initial.unref();
  const timer = setInterval(() => { void runNow(); }, intervalMs);
  timer.unref();

  return {
    stop() {
      stopped = true;
      clearTimeout(initial);
      clearInterval(timer);
    },
    runNow,
  };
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
    reconcilePending().then((r) => console.log(JSON.stringify(r)));
  } else if (process.argv.includes("--prune")) {
    console.log(JSON.stringify(pruneExpiredArtifacts()));
  } else {
    const port = Number(process.env.WEBHOOK_PORT || 8787);
    const server = createServer();
    const reconciler = startReconcileLoop();
    server.on("close", () => reconciler.stop());
    for (const sig of ["SIGINT", "SIGTERM"]) {
      process.on(sig, () => {
        reconciler.stop();
        server.close();
      });
    }
    server.listen(port, "127.0.0.1", () => console.log(`webhook-transforms listening on http://127.0.0.1:${port}`));
  }
}
```
