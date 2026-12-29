import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { access, constants, mkdir, open, rename, stat as fsStat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { configDir, configPath } from '../config.ts';
import type { BrainEngine } from '../engine.ts';
import { episodeOwner, episodeTransaction, episodeWriter, type EpisodeEnrollment, type EpisodeState, type EpisodeStore } from '../engine-sql/episodes.ts';
import { acquireNativeLock } from '../persistence/native-lock.ts';
import { boundedFile, type Fixture } from './portable.ts';
import type { EpisodeEvent, EpisodeObservation, EpisodePolicy, EpisodeQuery, EpisodeRead, EpisodeScope } from './types.ts';
import { digest, failure, parsePolicy, requireValid, sanitizeEvent, scopeOf, token } from './validate.ts';

type Selection = Pick<EpisodeScope, 'source_id' | 'project'>;

export const DEFAULT_RETAINED_EVENTS = 50000;
export const MAX_RETAINED_EVENTS = 250000;
export const MAX_PERSONAL_DEFAULT_STREAM_BYTES = 2 * 1024 * 1024;
const EMPTY_STREAM_ANCHOR = createHash('sha256').update(Buffer.alloc(0)).digest('hex');

export const requireOwner = episodeOwner;

export function localPolicyDir() {
  return join(configDir(), 'episode-inputs');
}

export function localPersonalDefaultStreamPath(sourceId: string, project: string): string {
  requireValid(/^[a-z0-9][a-z0-9-]{0,31}$/.test(sourceId) && token(project));
  return join(localPolicyDir(), `personal-default-${sourceId}--${project}.jsonl`);
}

async function tryAcquireLockFile(lockPath: string): Promise<Awaited<ReturnType<typeof open>> | null> {
  try {
    return await open(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return null;
    throw err;
  }
}

async function withLocalStreamLock<T>(streamPath: string, fn: () => Promise<T>): Promise<T> {
  const lockPath = `${streamPath}.lock`;
  let lockFd: Awaited<ReturnType<typeof open>> | null = null;
  try {
    await mkdir(localPolicyDir(), { recursive: true, mode: 0o700 });
    const deadline = Date.now() + 5000;
    while (!lockFd) {
      lockFd = await tryAcquireLockFile(lockPath);
      if (lockFd) break;
      const st = await fsStat(lockPath).catch(() => null);
      if (st && Date.now() - st.mtimeMs > 15000) {
        await unlink(lockPath).catch(() => undefined);
        continue;
      }
      if (Date.now() >= deadline) throw failure('episodes_busy');
      await new Promise((r) => setTimeout(r, 15));
    }
    return await fn();
  } finally {
    if (lockFd) {
      await lockFd.close().catch(() => undefined);
      await unlink(lockPath).catch(() => undefined);
    }
  }
}

export async function ensureLocalEpisodeStreamFile(streamPath: string): Promise<void> {
  await withLocalStreamLock(streamPath, async () => {
    await mkdir(localPolicyDir(), { recursive: true, mode: 0o700 });
    const fh = await open(streamPath, constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      if (!(await fh.stat()).isFile()) throw failure('episodes_invalid');
    } finally {
      await fh.close();
    }
  });
}

export async function appendLocalEpisodeStreamLines(
  streamPath: string,
  payload: string,
  maxBytes = MAX_PERSONAL_DEFAULT_STREAM_BYTES,
): Promise<void> {
  const addBytes = Buffer.byteLength(payload);
  await withLocalStreamLock(streamPath, async () => {
    const fh = await open(streamPath, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const st = await fh.stat();
      if (!st.isFile()) throw failure('episodes_invalid');
      if (st.size + addBytes > maxBytes) throw failure('episodes_limit');
      await fh.writeFile(payload);
      await fh.sync();
    } finally {
      await fh.close();
    }
  });
}

async function computeFileAnchor(fh: Awaited<ReturnType<typeof open>>, pos: number): Promise<string> {
  const size = Math.min(pos, 256);
  const buf = Buffer.alloc(size);
  if (size > 0) {
    const r = await fh.read(buf, 0, size, pos - size);
    if (r.bytesRead !== size) throw failure('episodes_generation_changed');
  }
  return createHash('sha256').update(buf).digest('hex');
}

/**
 * Safely compact consumed prefix [0 .. consumedOffset) out of a GBrain-owned
 * personal-default JSONL stream file while preserving any unread tail appended
 * concurrently, then returning the replacement portable cursor.
 */
export async function compactLocalEpisodeStream(
  streamPath: string,
  consumedOffset: number,
  expectedGeneration: string,
  expectedAnchor: string,
): Promise<{ generation: string; offset: number; anchor: string; discard: boolean } | null> {
  if (!Number.isSafeInteger(consumedOffset) || consumedOffset <= 0) return null;
  return withLocalStreamLock(streamPath, async () => {
    let tail: Buffer;
    let srcFh: Awaited<ReturnType<typeof open>>;
    try {
      srcFh = await open(streamPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
    try {
      const st = await srcFh.stat();
      if (!st.isFile()) return null;
      const gen = `${st.dev}:${st.ino}`;
      if (gen !== expectedGeneration || consumedOffset > st.size) return null;
      const actualAnchor = await computeFileAnchor(srcFh, consumedOffset);
      if (actualAnchor !== expectedAnchor) return null;
      const unreadLen = st.size - consumedOffset;
      if (unreadLen > MAX_PERSONAL_DEFAULT_STREAM_BYTES) return null;
      tail = Buffer.alloc(unreadLen);
      let readTotal = 0;
      while (readTotal < unreadLen) {
        const chunk = await srcFh.read(tail, readTotal, unreadLen - readTotal, consumedOffset + readTotal);
        if (!chunk.bytesRead) break;
        readTotal += chunk.bytesRead;
      }
      if (readTotal !== unreadLen) return null;
    } finally {
      await srcFh.close();
    }

    const tmpPath = `${streamPath}.compact.${randomUUID()}`;
    const tmpFh = await open(tmpPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    let generation: string;
    try {
      if (tail.length > 0) await tmpFh.writeFile(tail);
      await tmpFh.sync();
      const newSt = await tmpFh.stat();
      generation = `${newSt.dev}:${newSt.ino}`;
    } catch (err) {
      await tmpFh.close().catch(() => undefined);
      await unlink(tmpPath).catch(() => undefined);
      throw err;
    }
    await tmpFh.close();
    try {
      await rename(tmpPath, streamPath);
    } catch (err) {
      await unlink(tmpPath).catch(() => undefined);
      throw err;
    }
    return { generation, offset: 0, anchor: EMPTY_STREAM_ANCHOR, discard: false };
  });
}

export async function truncateLocalEpisodeStream(
  streamPath: string,
): Promise<{ generation: string; offset: number; anchor: string; discard: boolean } | null> {
  return withLocalStreamLock(streamPath, async () => {
    let exists = true;
    try {
      const fh = await open(streamPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        if (!(await fh.stat()).isFile()) return null;
      } finally {
        await fh.close();
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') exists = false;
      else throw err;
    }
    if (!exists) return null;
    const tmpPath = `${streamPath}.trunc.${randomUUID()}`;
    const tmpFh = await open(tmpPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    let generation: string;
    try {
      await tmpFh.sync();
      const st = await tmpFh.stat();
      generation = `${st.dev}:${st.ino}`;
    } catch (err) {
      await tmpFh.close().catch(() => undefined);
      await unlink(tmpPath).catch(() => undefined);
      throw err;
    }
    await tmpFh.close();
    try {
      await rename(tmpPath, streamPath);
    } catch (err) {
      await unlink(tmpPath).catch(() => undefined);
      throw err;
    }
    return { generation, offset: 0, anchor: EMPTY_STREAM_ANCHOR, discard: false };
  });
}

export async function localConfigFileExists(): Promise<boolean> {
  try {
    await access(configPath());
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

function policyPath(epoch: string) {
  requireValid(/^[a-f0-9-]{36}$/.test(epoch));
  return join(localPolicyDir(), `${epoch}.json`);
}

export async function localPolicy(epoch: string) {
  const p = parsePolicy(JSON.parse(await boundedFile(policyPath(epoch))));
  return p;
}

export async function localCursorKey(epoch: string) {
  const { cursorKey } = JSON.parse(await boundedFile(policyPath(epoch)));
  if (typeof cursorKey !== 'string' || !/^[a-f0-9]{64}$/.test(cursorKey)) throw failure('episodes_generation_changed');
  return Buffer.from(cursorKey, 'hex');
}

export function checkPartition(e: EpisodeEnrollment | null, scope: Selection, reader?: string): asserts e is EpisodeEnrollment {
  if (!e || e.source_id !== scope.source_id || e.project !== scope.project ||
      (reader !== undefined && (e.mode === 'revoked' || !reader || !e.state.readers.includes(reader)))) {
    throw failure('episodes_unavailable');
  }
}

function initialState(p: EpisodePolicy, when: string, manifest?: string, personalDefault?: boolean): EpisodeState {
  return {
    enrolled: when, readers: manifest ? [] : p.readers, retention: p.retention_days ?? 30, retained_events: p.retained_events ?? DEFAULT_RETAINED_EVENTS,
    daily: { day: when.slice(0, 10), events: 0, bytes: 0 }, next: 0, manifest,
    ...(personalDefault ? { personal_default: true } : {}),
    inputs: Object.fromEntries(p.inputs.map(input => [input.id, {
      stamp: 0, cursor: manifest ? {} : { fence: true }, attempts: 0, due: 0, gaps: {},
    }])),
  };
}

export async function enableEpisodes(engine: BrainEngine, policy: EpisodePolicy, opts?: { personalDefault?: boolean }) {
  await requireOwner(engine);
  const p = parsePolicy(policy);
  const enrolled = initialState(p, new Date().toISOString(), undefined, opts?.personalDefault);
  const { portableSlice } = await import('./portable.ts');
  for (const input of p.inputs) {
    if (input.origin === 'capy' || input.origin === 'agentrun') {
      const { workerFence } = await import('./worker-common.ts');
      enrolled.inputs[input.id].cursor = workerFence(input);
    }
    if (input.origin !== 'portable' && input.origin !== 'junit') continue;
    const fence = await portableSlice({
      scope: scopeOf(p), input, cursor: { fence: true }, live: true, dictionary: p.dictionary,
      maxEvents: 100, maxBytes: 1048576, since: enrolled.enrolled, until: enrolled.enrolled, deadline: Date.now() + 2000,
    });
    enrolled.inputs[input.id].cursor = fence.cursor;
  }
  const epoch = randomUUID();
  const hash = digest(JSON.stringify(p));
  const prior = await episodeTransaction(engine, store => store.enrollment(p.source_id));
  if (prior) {
    if (opts?.personalDefault) throw failure('episodes_generation_changed');
    checkPartition(prior, p);
    if (prior.policy_hash !== hash || prior.mode === 'revoked' || prior.state.manifest ||
        digest(JSON.stringify(await localPolicy(prior.epoch))) !== hash) throw failure('episodes_generation_changed');
  }
  await mkdir(localPolicyDir(), { recursive: true, mode: 0o700 });
  await writeFile(policyPath(epoch), JSON.stringify({ ...p, cursorKey: randomBytes(32).toString('hex') }), { flag: 'wx', mode: 0o600 });
  let used = false;
  try {
    return await episodeWriter(engine, async store => {
      const incarnation = await store.source(p.source_id);
      const existing = await store.enrollment(p.source_id, 'write');
      if (existing?.epoch !== prior?.epoch) throw failure('episodes_generation_changed');
      if (existing) {
        if (opts?.personalDefault) throw failure('episodes_generation_changed');
        checkPartition(existing, p);
        if (existing.policy_hash !== hash || existing.mode === 'revoked' || existing.state.manifest) throw failure('episodes_generation_changed');
        if (existing.mode === 'disabled') {
          existing.state.enrolled = enrolled.enrolled;
          existing.state.inputs = enrolled.inputs;
          existing.state.next = 0;
        }
        if (!opts?.personalDefault) {
          delete existing.state.personal_default;
        }
        existing.mode = 'enabled';
        existing.removal_epoch++;
        await store.save(existing);
        return { epoch: existing.epoch, mode: existing.mode };
      }
      await store.enroll(p, incarnation, epoch, hash, enrolled);
      used = true;
      return { epoch, mode: 'enabled' };
    });
  } finally {
    if (!used) await unlink(policyPath(epoch)).catch(() => undefined);
  }
}

/**
 * Gives an enrollment whose policy file is on another host (a restored or moved brain) a policy file on this one, and
 * fences its inputs at the end of the files this host has. The recorded history stays. The row is saved first: a stop
 * before the file lands leaves the file missing, and the next run starts over.
 */
export async function rebindLocalPolicy(engine: BrainEngine, policy: EpisodePolicy, epoch: string): Promise<void> {
  await requireOwner(engine);
  const p = parsePolicy(policy);
  const { portableSlice } = await import('./portable.ts');
  const cursors: Record<string, EpisodeRead['cursor']> = {};
  for (const input of p.inputs) {
    const fence = await portableSlice({
      scope: scopeOf(p), input, cursor: { fence: true }, live: true, dictionary: p.dictionary,
      maxEvents: 100, maxBytes: 1048576, since: '', until: '', deadline: Date.now() + 2000,
    });
    cursors[input.id] = fence.cursor;
  }
  await episodeWriter(engine, async store => {
    const e = await store.enrollment(p.source_id, 'write');
    if (!e || e.epoch !== epoch || e.mode !== 'enabled' || e.state.personal_default !== true) throw failure('episodes_generation_changed');
    e.state.inputs = Object.fromEntries(p.inputs.map(input => [input.id, {
      ...(e.state.inputs[input.id] ?? { stamp: 0, gaps: {} }), cursor: cursors[input.id]!, attempts: 0, due: 0,
    }]));
    e.state.next = 0;
    await store.save(e, { policyHash: digest(JSON.stringify(p)) });
  });
  await mkdir(localPolicyDir(), { recursive: true, mode: 0o700 });
  const tmpPath = `${policyPath(epoch)}.tmp.${randomUUID()}`;
  await writeFile(tmpPath, JSON.stringify({ ...p, cursorKey: randomBytes(32).toString('hex') }), { flag: 'wx', mode: 0o600 });
  await rename(tmpPath, policyPath(epoch));
}

export async function reconcilePersonalDefaultPolicyRetention(
  engine: BrainEngine,
  scope: Selection,
  retentionDays: number,
  retainedEvents: number,
): Promise<boolean> {
  requireValid(/^[a-z0-9][a-z0-9-]{0,31}$/.test(scope.source_id) && token(scope.project));
  await requireOwner(engine);
  const lockPath = join(localPolicyDir(), `reconcile-${scope.source_id}--${scope.project}.lock`);
  const lock = await acquireNativeLock(lockPath, { timeoutMs: 5000 });
  if (!lock) throw failure('episodes_busy');
  let pendingSwap: { tmpPath: string; filePath: string } | null = null;
  try {
    const changed = await episodeWriter(engine, async (store) => {
      const e = await store.enrollment(scope.source_id, 'write');
      if (
        !e
        || e.mode !== 'enabled'
        || e.project !== scope.project
        || e.state.personal_default !== true
        || e.state.readers.length > 0
      ) {
        return false;
      }
      const prevRetention = e.state.retention;
      const prevRetained = e.state.retained_events ?? DEFAULT_RETAINED_EVENTS;
      const filePath = policyPath(e.epoch);
      const rawText = await boundedFile(filePath);
      const rawObj = JSON.parse(rawText) as Record<string, unknown>;
      const { cursorKey, ...policyFields } = rawObj;
      const currentPolicy = parsePolicy(policyFields);
      const currentFileHash = digest(JSON.stringify(currentPolicy));
      const committedPolicy = parsePolicy({
        ...policyFields,
        retention_days: prevRetention,
        retained_events: prevRetained,
      });
      const committedFileHash = digest(JSON.stringify(committedPolicy));
      const nextPolicy = parsePolicy({
        ...policyFields,
        retention_days: retentionDays,
        retained_events: retainedEvents,
      });
      const nextHash = digest(JSON.stringify(nextPolicy));
      const dbNeedsUpdate = prevRetention !== retentionDays || prevRetained !== retainedEvents || e.policy_hash !== nextHash;
      if (!dbNeedsUpdate && e.policy_hash === currentFileHash) {
        return false;
      }
      // Fail closed on tampered/foreign policy files: allow rewriting <epoch>.json
      // only when it matches the committed policy_hash (normal update) OR when
      // patching only retention_days/retained_events to the DB's committed values
      // reproduces e.policy_hash (crash recovery between DB COMMIT and rename,
      // including when retention config changed again before recovery ran).
      if (currentFileHash !== e.policy_hash && committedFileHash !== e.policy_hash) {
        throw failure('episodes_generation_changed');
      }
      const nextText = JSON.stringify({ ...nextPolicy, ...(cursorKey !== undefined ? { cursorKey } : {}) });
      const tmpPath = `${filePath}.tmp.${randomUUID()}`;
      const fh = await open(tmpPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      try {
        await fh.writeFile(nextText);
        await fh.sync();
      } finally {
        await fh.close();
      }
      pendingSwap = { tmpPath, filePath };
      if (dbNeedsUpdate) {
        e.state.retention = retentionDays;
        e.state.retained_events = retainedEvents;
        if (retentionDays < prevRetention) {
          await store.clampRetention(e, retentionDays);
          for (let i = 0; i < 1000; i++) {
            if (await store.prune(e) < 500) break;
          }
        }
        if (retainedEvents < prevRetained) {
          await store.trimToRetainedLimit(e, retainedEvents);
        }
        await store.save(e, { policyHash: nextHash });
      }
      return true;
    });
    if (changed && pendingSwap !== null) {
      const swap: { tmpPath: string; filePath: string } = pendingSwap;
      await rename(swap.tmpPath, swap.filePath);
      pendingSwap = null;
    }
    return changed;
  } finally {
    if (pendingSwap !== null) {
      const orphan: { tmpPath: string; filePath: string } = pendingSwap;
      await unlink(orphan.tmpPath).catch(() => undefined);
    }
    await lock.release();
  }
}

export async function stopEpisodes(engine: BrainEngine, scope: Selection, mode: 'disabled' | 'revoked') {
  await requireOwner(engine);
  const res = await episodeWriter(engine, async store => {
    const e = await store.enrollment(scope.source_id, 'write');
    checkPartition(e, scope);
    if (e.mode === 'revoked' && mode !== 'revoked') throw failure('episodes_unavailable');
    e.mode = mode;
    e.removal_epoch++;
    if (mode === 'revoked') e.state.readers = [];
    await store.save(e);
    if (e.state.personal_default === true) {
      await store.setConfig('episodes.personal_default.enabled', 'false');
    }
    return { epoch: e.epoch, mode, personalDefault: e.state.personal_default === true };
  });
  if (res.personalDefault) {
    await truncateLocalEpisodeStream(localPersonalDefaultStreamPath(scope.source_id, scope.project)).catch(() => undefined);
  }
  return { epoch: res.epoch, mode: res.mode };
}

export async function episodeStatus(engine: BrainEngine, scope: Selection, epoch?: string, receipt?: string) {
  await requireOwner(engine);
  return episodeTransaction(engine, async store => {
    const e = await store.enrollment(scope.source_id, 'purge-read');
    if (!e || (epoch && epoch !== e.epoch)) return { mode: e ? 'replaced' : 'absent', count: 0 };
    checkPartition(e, scope);
    const stats = await store.stats(e);
    const inputs = Object.entries(e.state.inputs).map(([id, p]) => ({
      id, attempts: p.attempts, due: p.due, watermark: p.stamp, gaps: p.gaps, last: p.last,
    }));
    return { mode: e.mode, revision: e.revision, epoch: e.epoch, ...stats, inputs,
      ...(epoch ? { generation: 'unchanged' } : {}),
      ...(receipt ? { reconciliation: inputs.some(i => i.last?.receipt === receipt) ? 'committed' : 'indeterminate' } : {}) };
  });
}

export async function purgeEpisodes(engine: BrainEngine, scope: Selection, tokenOrPreview: string) {
  const actor = await requireOwner(engine) ?? digest(localPolicyDir());
  const preview = tokenOrPreview === 'preview';
  const result = await (preview ? episodeTransaction : episodeWriter)(engine, async store => {
    const e = await store.enrollment(scope.source_id, preview ? 'purge-read' : 'purge');
    checkPartition(e, scope);
    const { count, bytes } = await store.stats(e);
    const now = Date.parse(e.clock);
    const expires = preview ? now + 300000 : Number(tokenOrPreview.split('.')[0]);
    const token = `${expires}.${digest(JSON.stringify([scopeOf(e), actor, e.epoch, e.revision, expires, count, bytes]))}`;
    if (preview) return { count, bytes, token, epoch: e.epoch, purged: false, personalDefault: false };
    if (token !== tokenOrPreview || !Number.isSafeInteger(expires) || expires < now || expires > now + 300000) throw failure('episodes_confirmation');
    const personalDefault = e.state.personal_default === true;
    await store.purge(e);
    if (personalDefault) {
      await store.setConfig('episodes.personal_default.enabled', 'false');
    }
    return { count, bytes, epoch: e.epoch, purged: true, personalDefault };
  });
  if (result.purged) {
    try { await unlink(policyPath(result.epoch)); }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw failure('episodes_cleanup'); }
    if (result.personalDefault) {
      try { await unlink(localPersonalDefaultStreamPath(scope.source_id, scope.project)); }
      catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw failure('episodes_cleanup'); }
    }
  }
  const { personalDefault: _pd, ...publicResult } = result;
  return publicResult;
}

export function normalizeRows(req: EpisodeRead, events: EpisodeEvent[], clock: string, gaps: Record<string, number>) {
  const result: EpisodeObservation[] = [];
  for (const event of events) {
    const row = sanitizeEvent(event, req);
    if (row) result.push({ ...row, first_available_at: clock });
    else gaps.rejected = (gaps.rejected ?? 0) + 1;
  }
  return result;
}

export async function publish(store: EpisodeStore, e: EpisodeEnrollment, p: EpisodePolicy, rows: EpisodeObservation[]) {
  const day = e.clock.slice(0, 10);
  if (e.state.daily.day !== day) e.state.daily = { day, bytes: 0, events: 0 };
  const daily = e.state.daily;
  const result = await store.append(e, rows);
  const stats = await store.stats(e, e.revision + 1);
  daily.events += result.inserted;
  daily.bytes += result.bytes;
  const retainedCap = p.retained_events ?? e.state.retained_events ?? DEFAULT_RETAINED_EVENTS;
  if (stats.count > retainedCap) throw Object.assign(failure('episodes_limit'), { limitKind: 'retained_events' as const });
  if (daily.events > (p.daily_events ?? 10000) || daily.bytes > (p.daily_bytes ?? 33554432)
    || stats.bytes > (p.retained_bytes ?? 268435456)) throw Object.assign(failure('episodes_limit'), { limitKind: 'quota' as const });
  return { ...result, duplicate: rows.length - result.inserted, committed: stats.count, redacted: rows.filter(r => r.redacted).length };
}

export function fixtureRows(f: Fixture, offset: number) {
  const events = f.events.slice(offset, offset + 100);
  return events.map(event => {
    const input = f.policy.inputs.find(i => i.id === event.producer_stream);
    requireValid(input);
    const row = sanitizeEvent(event, {
      input, scope: scopeOf(f.policy), dictionary: f.policy.dictionary, cursor: {}, live: false,
      since: '', until: '', maxBytes: 1048576, maxEvents: 100, deadline: 0,
    });
    requireValid(row);
    return { ...row, first_available_at: f.available.get(event.event_id)! };
  });
}

export async function importFixture(engine: BrainEngine, fixture: Fixture, resume?: string) {
  await requireOwner(engine);
  const { policy: p, fingerprint } = fixture;
  const result = await episodeWriter(engine, async store => {
    const incarnation = await store.source(p.source_id);
    let e = await store.enrollment(p.source_id, 'write');
    if (!e && !resume) {
      const state = initialState(p, new Date().toISOString(), fingerprint);
      state.asOf = fixture.asOf;
      await store.enroll(p, incarnation, randomUUID(), fingerprint, state);
      e = await store.enrollment(p.source_id, 'write');
    }
    checkPartition(e, p);
    if (e.mode !== 'enabled' || e.state.manifest !== fingerprint) throw failure('episodes_generation_changed');
    const offset = e.state.next;
    const receipt = () => digest(JSON.stringify([e.epoch, fingerprint, e.state.next]));
    if (offset && !e.state.finished && resume !== receipt()) throw failure('episodes_generation_changed');
    const rows = fixtureRows(fixture, offset);
    const saved = await publish(store, e, p, rows);
    e.state.next += rows.length;
    e.state.finished = e.state.next === fixture.events.length;
    await store.save(e);
    return { ...saved, receipt: receipt(), more: !e.state.finished, epoch: e.epoch };
  }).catch(async error => {
    if (error?.code === 'episodes_limit') {
      const gapKey = error?.limitKind === 'retained_events' ? 'retained_events_limit' : 'episodes_limit';
      await episodeWriter(engine, async store => {
        const e = await store.enrollment(p.source_id, 'write');
        if (!e || e.mode !== 'enabled' || e.state.manifest !== fingerprint) return;
        const firstInput = e.state.inputs[p.inputs[0]!.id];
        if (!firstInput) return;
        firstInput.gaps[gapKey] = (firstInput.gaps[gapKey] ?? 0) + 1;
        await store.save(e);
      });
    }
    throw error;
  });
  return { ...result, searchable: (await episodeStatus(engine, p, result.epoch)).count };
}

export async function queryEpisodes(engine: BrainEngine, q: EpisodeQuery, reader?: string): Promise<Record<string, unknown>> {
  if (reader === undefined) await requireOwner(engine);
  const { projectEpisodes, toCompactEpisodeItem } = await import('./projection.ts');
  requireValid(token(q.source_id) && token(q.project));
  const format = q.format ?? (q.view === 'event' ? 'full' : 'compact');
  const eligibility = q.eligibility ?? 'all';
  requireValid(format === 'compact' || format === 'full');
  requireValid(eligibility === 'all' || eligibility === 'eligible');
  const { cursor, limit = 8, ...filters } = q;
  requireValid(Number.isInteger(limit) && limit >= 1 && limit <= 100);
  return episodeTransaction(engine, async store => {
    const e = await store.enrollment(q.source_id);
    checkPartition(e, q, reader);
    if (e.mode === 'revoked') throw failure('episodes_unavailable');
    const [rev, index] = cursor?.split('.') ?? [String(e.revision), '0'];
    const offset = Number(index);
    const version = Number(rev);
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(version) || offset < 0 || version < 0 || version > e.revision) throw failure('cursor_stale');
    const stats = await store.stats(e, version);
    const key = (n: number) => `${version}.${n}.${digest(JSON.stringify([e.epoch, e.removal_epoch, reader, Object.entries({ ...filters, format, eligibility }).sort(), version, n, stats]))}`;
    if (cursor && cursor !== key(offset)) throw failure('cursor_stale');
    const result = projectEpisodes(await store.read(e, version), { ...q, format, eligibility }, e.state.asOf ?? e.clock);
    const page = result.items.slice(offset, offset + limit);
    const items = format === 'compact'
      ? page.map(item => toCompactEpisodeItem(item, q.view === 'recurrence'))
      : page;
    const disputes = result.disputes.slice(0, limit);
    const retainedLimit = e.state.retained_events ?? DEFAULT_RETAINED_EVENTS;
    let retainedLimitHits = 0;
    let quotaLimitHits = 0;
    for (const prog of Object.values(e.state.inputs)) {
      const rl = prog.gaps?.retained_events_limit ?? 0;
      const ql = prog.gaps?.episodes_limit ?? 0;
      retainedLimitHits += rl;
      quotaLimitHits += ql;
      if (rl === 0 && ql === 0 && prog.last?.code === 'episodes_limit') quotaLimitHits += 1;
    }
    const mergedGaps: Record<string, number> = { ...result.gaps };
    if (retainedLimitHits > 0) mergedGaps.retained_events_limit = (mergedGaps.retained_events_limit ?? 0) + retainedLimitHits;
    if (quotaLimitHits > 0) mergedGaps.episodes_limit = (mergedGaps.episodes_limit ?? 0) + quotaLimitHits;
    const finalPartial = result.partial || retainedLimitHits > 0 || quotaLimitHits > 0;
    const next = offset + page.length;
    return { contract_version: 1, untrusted: true, format, eligibility, ...result, partial: finalPartial, gaps: mergedGaps, items, disputes, cursor: next < result.items.length ? key(next) : null, total: result.items.length,
      coverage: { version, observed: stats.count, expires_at: stats.expiry, synthetic_as_of: e.state.asOf ?? null, mode: e.mode,
        retained_events_limit: retainedLimit, retained_events_reached: stats.count >= retainedLimit || retainedLimitHits > 0, complete: !finalPartial } };
  });
}

export async function episodesDue(engine: BrainEngine, now: Date) {
  return (await import('./sync.ts')).episodesDue(engine, now);
}

export async function syncDueEpisodes(engine: BrainEngine, now: Date, deadline: number) {
  return (await import('./sync.ts')).syncDueEpisodes(engine, now, deadline);
}
