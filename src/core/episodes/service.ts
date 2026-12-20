import { randomBytes, randomUUID } from 'node:crypto';
import { access, constants, mkdir, open, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { configDir, configPath } from '../config.ts';
import type { BrainEngine } from '../engine.ts';
import { episodeOwner, episodeTransaction, episodeWriter, type EpisodeEnrollment, type EpisodeState, type EpisodeStore } from '../engine-sql/episodes.ts';
import { boundedFile, type Fixture } from './portable.ts';
import type { EpisodeEvent, EpisodeObservation, EpisodePolicy, EpisodeQuery, EpisodeRead, EpisodeScope } from './types.ts';
import { digest, failure, parsePolicy, requireValid, sanitizeEvent, scopeOf, token } from './validate.ts';

type Selection = Pick<EpisodeScope, 'source_id' | 'project'>;

export const DEFAULT_RETAINED_EVENTS = 50000;
export const MAX_RETAINED_EVENTS = 250000;

export const requireOwner = episodeOwner;

export function localPolicyDir() {
  return join(configDir(), 'episode-inputs');
}

export function localPersonalDefaultStreamPath(sourceId: string, project: string): string {
  requireValid(/^[a-z0-9][a-z0-9-]{0,31}$/.test(sourceId) && token(project));
  return join(localPolicyDir(), `personal-default-${sourceId}--${project}.jsonl`);
}

export async function ensureLocalEpisodeStreamFile(streamPath: string): Promise<void> {
  await mkdir(localPolicyDir(), { recursive: true, mode: 0o700 });
  const fh = await open(streamPath, constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    if (!(await fh.stat()).isFile()) throw failure('episodes_invalid');
  } finally {
    await fh.close();
  }
}

export async function appendLocalEpisodeStreamLines(streamPath: string, payload: string): Promise<void> {
  const fh = await open(streamPath, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await fh.stat()).isFile()) throw failure('episodes_invalid');
    await fh.writeFile(payload);
    await fh.sync();
  } finally {
    await fh.close();
  }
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

export async function stopEpisodes(engine: BrainEngine, scope: Selection, mode: 'disabled' | 'revoked') {
  await requireOwner(engine);
  return episodeWriter(engine, async store => {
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
    return { epoch: e.epoch, mode };
  });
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
