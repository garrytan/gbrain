import { lstat, opendir } from 'node:fs/promises';
import type { BrainEngine } from '../engine.ts';
import { HOST_BRAIN_ID } from '../brain-registry.ts';
import { isReadOnlyEngine } from '../read-only-state.ts';
import { episodeTransaction, episodeWriter, type EpisodeEnrollment } from '../engine-sql/episodes.ts';
import { portableSlice } from './portable.ts';
import {
  DEFAULT_RETAINED_EVENTS,
  checkPartition,
  compactLocalEpisodeStream,
  episodeStatus,
  localCursorKey,
  localPersonalDefaultStreamPath,
  localPolicy,
  localPolicyDir,
  normalizeRows,
  publish,
  reconcilePersonalDefaultPolicyRetention,
  requireOwner,
  truncateLocalEpisodeStream,
} from './service.ts';
import {
  PERSONAL_EPISODES_DICTIONARY,
  PERSONAL_EPISODES_STREAM_ID,
  ensurePersonalDefaultEpisodesEnrollment,
  needsPersonalDefaultEpisodesEnrollment,
  resolveLiveHookBrainId,
  resolvePersonalEpisodesEligibility,
  resolvePersonalEpisodesScopeConfig,
  type PersonalEpisodesEligibilityOpts,
} from './personal-default.ts';
import { defaultTerms, digest, failure, parsePolicy, scopeOf, requireValid, timestamp } from './validate.ts';
import type { EpisodeInput, EpisodePolicy, EpisodeRead, EpisodeSlice } from './types.ts';

function request(p: EpisodePolicy, input: EpisodeInput, since: string, cursor: EpisodeRead['cursor'], deadline: number, live = true, extraTerms: readonly string[] = []): EpisodeRead {
  return {
    input, scope: scopeOf(p), cursor, maxEvents: 100, maxBytes: 1048576,
    since, until: live ? '' : new Date().toISOString(), live, deadline,
    dictionary: [...new Set([...defaultTerms, ...extraTerms, ...p.dictionary])],
  };
}

async function readInput(req: EpisodeRead): Promise<EpisodeSlice> {
  try {
    switch (req.input.origin) {
      case 'openclaw-file':
      case 'openclaw-gateway': return await (await import('./openclaw.ts')).readOpenClaw(req);
      case 'agentrun':
      case 'capy': return await (await import('./workers.ts')).readWorker(req);
      case 'portable':
      case 'junit': return await portableSlice(req);
    }
  } catch {
    return { events: [], cursor: req.cursor, gaps: {}, bytes: 0, retry: 'failed', more: true };
  }
}

export async function previewEpisodes(p: EpisodePolicy) {
  const input = p.inputs[0];
  const now = new Date().toISOString();
  const req = request(p, input, '', {}, Date.now() + 12000, false);
  const slice = await readInput(req);
  const rows = normalizeRows(req, slice.events, now, slice.gaps);
  return { input: input.id, count: rows.length, redacted: rows.filter(r => r.redacted).length, gaps: slice.gaps,
    bytes: slice.bytes, more: slice.more || p.inputs.length > 1, code: slice.retry ? `episodes_${slice.retry}` : 'ok', effects: 'none' };
}

export async function historicalSlice(engine: BrainEngine, p: EpisodePolicy, since: string, until: string, apply: boolean, resume?: string) {
  p = parsePolicy(p);
  requireValid(timestamp(since) && timestamp(until) && Date.parse(since) <= Date.parse(until));
  await requireOwner(engine);
  const fingerprint = digest(JSON.stringify([p, since, until]));
  const start = await episodeTransaction(engine, store => store.enrollment(p.source_id));
  if (apply) {
    checkPartition(start, p);
    if (start.policy_hash !== digest(JSON.stringify(p)) || start.mode !== 'enabled') throw failure('episodes_generation_changed');
  }
  const prior = start?.state.historical;
  const key = (page: number) => digest(JSON.stringify([start?.epoch, fingerprint, page]));
  if (apply && prior) {
    if (prior.done && prior.fingerprint === fingerprint) return { inserted: 0, more: false, code: 'ok' };
    if (!prior.done && (resume !== key(prior.page) || prior.fingerprint !== fingerprint)) throw failure('episodes_generation_changed');
  } else if (resume) throw failure('episodes_generation_changed');
  const page = apply && prior && !prior.done ? prior : { next: 0, cursor: {}, page: 0 };
  const req = { ...request(p, p.inputs[page.next], since, page.cursor, Date.now() + 12000, false), until };
  if (apply && start && req.input.origin === 'openclaw-gateway') req.cursorKey = await localCursorKey(start.epoch);
  const slice = await readInput(req);
  if (slice.events.length > req.maxEvents || slice.bytes > req.maxBytes || Buffer.byteLength(JSON.stringify(slice.cursor)) > 65536) {
    if (apply && start) await recordLimitGap(engine, start, req.input.id, 'quota');
    throw failure('episodes_limit');
  }
  if (slice.retry) throw failure(`episodes_${slice.retry}`);
  const inRange = slice.events.filter(row => {
    if (timestamp(row.occurred_at) && Date.parse(row.occurred_at) >= Date.parse(since) && Date.parse(row.occurred_at) <= Date.parse(until)) return true;
    slice.gaps.out_of_range = (slice.gaps.out_of_range ?? 0) + 1;
    return false;
  });
  const next = page.next + (slice.more ? 0 : 1);
  const more = next < p.inputs.length;
  if (!apply) {
    const rows = normalizeRows(req, inRange, new Date().toISOString(), slice.gaps);
    return { accepted: rows.length, redacted: rows.filter(r => r.redacted).length, gaps: slice.gaps, more, effects: 'none' };
  }
  const result = await episodeWriter(engine, async store => {
    const e = await store.enrollment(p.source_id, 'write');
    checkPartition(e, p);
    if (e.epoch !== start?.epoch || e.revision !== start.revision || e.mode !== 'enabled') throw failure('episodes_generation_changed');
    const rows = normalizeRows(req, inRange, e.clock, slice.gaps);
    const saved = await publish(store, e, p, rows);
    e.state.historical = { fingerprint, next, cursor: slice.more ? slice.cursor : {}, page: page.page + 1, done: !more };
    await store.save(e);
    return { ...saved, gaps: slice.gaps, more, receipt: key(page.page + 1), code: Object.keys(slice.gaps).length ? 'episodes_partial' : 'ok' };
  }).catch(async error => {
    if (error?.code === 'episodes_limit' && start) {
      await recordLimitGap(engine, start, req.input.id, error?.limitKind === 'retained_events' ? 'retained_events' : 'quota');
    }
    throw error;
  });
  return { ...result, searchable: (await episodeStatus(engine, p)).count };
}

function selectInput(e: EpisodeEnrollment, p: EpisodePolicy, now: number, force: boolean) {
  for (let i = 0; i < p.inputs.length; i++) {
    const index = (e.state.next + i) % p.inputs.length;
    const progress = e.state.inputs[p.inputs[index].id];
    if (force || (progress.due >= 0 && progress.due <= now)) return index;
  }
  return -1;
}

export async function loadEnrolledPolicy(engine: BrainEngine, sourceId: string, project: string, epoch?: string) {
  const e = await episodeTransaction(engine, async store => store.enrollment(sourceId));
  checkPartition(e, { source_id: sourceId, project });
  if (e.mode !== 'enabled' || e.state.manifest || (epoch && e.epoch !== epoch)) throw failure('episodes_disabled');
  const p = await localPolicy(e.epoch);
  if (e.policy_hash !== digest(JSON.stringify(p))) throw failure('episodes_generation_changed');
  return { e, p };
}

async function pruneIneligiblePersonalDefault(
  engine: BrainEngine,
  sourceId: string,
  project: string,
  epoch: string,
  truncateSpool: boolean,
): Promise<{ removed: number; more: boolean; truncated: boolean }> {
  let matched = false;
  let totalRemoved = 0;
  let more = false;
  let truncated = false;
  await episodeWriter(engine, async store => {
    const cur = await store.enrollment(sourceId, 'write');
    if (!cur || cur.epoch !== epoch || cur.state.personal_default !== true) return;
    matched = true;
    for (let batch = 0; batch < 10; batch++) {
      const removed = await store.prune(cur);
      totalRemoved += removed;
      if (removed < 500) break;
    }
    if (totalRemoved > 0) {
      await store.save(cur);
      more = await store.hasExpired(cur);
    }
  });
  if (matched && truncateSpool && await hasNonEmptyPersonalDefaultSpool(sourceId, project)) {
    let resetCursor: { generation: string; offset: number; anchor: string; discard: boolean } | null = null;
    try {
      resetCursor = await truncateLocalEpisodeStream(localPersonalDefaultStreamPath(sourceId, project));
    } catch { // silent-read-ok: best-effort stream truncate on ineligible partition; sync self-heals cursor if skipped
      resetCursor = null;
    }
    if (resetCursor) {
      truncated = true;
      await episodeWriter(engine, async store => {
        const cur = await store.enrollment(sourceId, 'write');
        if (!cur || cur.epoch !== epoch || cur.state.personal_default !== true) return;
        const prog = cur.state.inputs[PERSONAL_EPISODES_STREAM_ID];
        if (!prog) return;
        prog.cursor = resetCursor;
        prog.attempts = 0;
        if (prog.due < 0) prog.due = 0;
        await store.save(cur);
      // silent-read-ok: best-effort cursor reset after stream truncate; syncEpisodes self-heals on generation_changed
      }).catch(() => undefined);
    }
  }
  return { removed: totalRemoved, more, truncated };
}

async function hasNonEmptyPersonalDefaultSpool(sourceId: string, project: string): Promise<boolean> {
  if (resolveLiveHookBrainId() !== HOST_BRAIN_ID) return false;
  try {
    const st = await lstat(localPersonalDefaultStreamPath(sourceId, project));
    return st.isFile() && st.size > 0;
  } catch { // silent-read-ok: missing or non-regular spool file means nothing to truncate
    return false;
  }
}

async function compactPersonalDefaultStreamAfterSync(
  engine: BrainEngine,
  sourceId: string,
  epoch: string,
  inputId: string,
  streamPath: string,
  consumedCursor: Record<string, unknown>,
  expectedDbCursor: Record<string, unknown>,
): Promise<void> {
  const offset = Number(consumedCursor.offset ?? 0);
  const gen = typeof consumedCursor.generation === 'string' ? consumedCursor.generation : '';
  const anc = typeof consumedCursor.anchor === 'string' ? consumedCursor.anchor : '';
  if (!Number.isSafeInteger(offset) || offset <= 0 || !gen || !anc) return;
  const compacted = await compactLocalEpisodeStream(streamPath, offset, gen, anc);
  if (!compacted) return;
  await episodeWriter(engine, async (store) => {
    const cur = await store.enrollment(sourceId, 'write');
    if (!cur || cur.epoch !== epoch || cur.state.personal_default !== true) return;
    const prog = cur.state.inputs[inputId];
    if (!prog) return;
    const expGen = expectedDbCursor.generation;
    const expOffset = expectedDbCursor.offset;
    if (expGen !== undefined && prog.cursor.generation !== expGen) return;
    if (expOffset !== undefined && prog.cursor.offset !== expOffset) return;
    prog.cursor = compacted;
    await store.save(cur);
  });
}

export async function syncEpisodes(
  engine: BrainEngine,
  sourceId: string,
  project: string,
  deadline = Date.now() + 12000,
  force = true,
  scheduledAt = Date.now(),
  eligibilityOpts: PersonalEpisodesEligibilityOpts = { remote: false },
) {
  await requireOwner(engine);
  let start: EpisodeEnrollment;
  let p: EpisodePolicy;
  try {
    ({ e: start, p } = await loadEnrolledPolicy(engine, sourceId, project));
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code !== 'episodes_generation_changed') throw err;
    const cur = await episodeTransaction(engine, async store => store.enrollment(sourceId));
    if (
      !cur
      || cur.mode !== 'enabled'
      || cur.project !== project
      || cur.state.personal_default !== true
      || cur.state.readers.length > 0
    ) {
      throw err;
    }
    const eligibility = await resolvePersonalEpisodesEligibility(engine, eligibilityOpts);
    if (!eligibility.eligible) {
      const confirmTruncate = eligibility.source === 'explicit_off' || eligibility.source === 'shared';
      await pruneIneligiblePersonalDefault(engine, sourceId, project, cur.epoch, confirmTruncate).catch(() => undefined);
      throw failure('episodes_disabled');
    }
    const scopeCfg = await resolvePersonalEpisodesScopeConfig(engine);
    if (!scopeCfg || scopeCfg.source_id !== sourceId || scopeCfg.project !== project) throw err;
    await reconcilePersonalDefaultPolicyRetention(
      engine,
      { source_id: sourceId, project },
      scopeCfg.retention_days,
      scopeCfg.retained_events,
    );
    ({ e: start, p } = await loadEnrolledPolicy(engine, sourceId, project));
  }
  if (start.state.personal_default === true) {
    const eligibility = await resolvePersonalEpisodesEligibility(engine, eligibilityOpts);
    if (!eligibility.eligible) {
      const confirmTruncate = eligibility.source === 'explicit_off' || eligibility.source === 'shared';
      await pruneIneligiblePersonalDefault(engine, sourceId, project, start.epoch, confirmTruncate).catch(() => undefined);
      throw failure('episodes_disabled');
    }
    const scopeCfg = await resolvePersonalEpisodesScopeConfig(engine);
    if (
      scopeCfg
      && scopeCfg.source_id === sourceId
      && scopeCfg.project === project
      && (
        start.state.retention !== scopeCfg.retention_days
        || (start.state.retained_events ?? DEFAULT_RETAINED_EVENTS) !== scopeCfg.retained_events
      )
    ) {
      await reconcilePersonalDefaultPolicyRetention(
        engine,
        { source_id: sourceId, project },
        scopeCfg.retention_days,
        scopeCfg.retained_events,
      );
      ({ e: start, p } = await loadEnrolledPolicy(engine, sourceId, project));
    }
  }
  const index = selectInput(start, p, scheduledAt, force);
  if (index === -1) return { more: false, code: 'not_due' };
  const input = p.inputs[index];
  const before = start.state.inputs[input.id];
  const req = request(p, input, start.state.enrolled, before.cursor, deadline, true, start.state.personal_default === true ? PERSONAL_EPISODES_DICTIONARY : []);
  if (input.origin === 'openclaw-gateway') req.cursorKey = await localCursorKey(start.epoch);
  const day = start.state.daily;
  const used = day.day === start.clock.slice(0, 10) ? day.events : 0;
  req.maxEvents = Math.min(req.maxEvents, (p.daily_events ?? 10000) - used);
  if (req.maxEvents <= 0) return pauseForLimit(engine, start, input, index);
  let slice = await readInput(req);
  if (
    slice.retry === 'generation_changed'
    && start.state.personal_default === true
    && input.id === PERSONAL_EPISODES_STREAM_ID
  ) {
    slice = await readInput({ ...req, cursor: {} });
  }
  if (slice.events.length > req.maxEvents || slice.bytes > req.maxBytes || Buffer.byteLength(JSON.stringify(slice.cursor)) > 65536) {
    throw failure('episodes_limit');
  }
  const result = await episodeWriter(engine, async store => {
    const e = await store.enrollment(sourceId, 'write');
    checkPartition(e, p);
    if (e.epoch !== start.epoch || e.mode !== 'enabled' || e.removal_epoch !== start.removal_epoch) throw failure('episodes_generation_changed');
    if (e.revision !== start.revision) throw failure('episodes_busy');
    const current = e.state.inputs[input.id];
    const now = Date.parse(e.clock);
    const gaps = slice.gaps;
    const rows = normalizeRows(req, slice.retry ? [] : slice.events, e.clock, gaps);
    const saved = await publish(store, e, p, rows);
    await store.prune(e);
    if (!slice.retry) {
      current.cursor = slice.cursor;
      current.stamp++;
      current.attempts = 0;
      current.due = now + (slice.more ? 1000 : 60000);
      for (const [key, count] of Object.entries(gaps)) current.gaps[key] = (current.gaps[key] ?? 0) + count;
    } else {
      current.attempts++;
      current.due = ['auth', 'generation_changed', 'invalid_input', 'audit_unavailable'].includes(slice.retry) || current.attempts > 5
        ? -1 : now + 60000 * 2 ** (current.attempts - 1);
    }
    e.state.next = (index + 1) % p.inputs.length;
    const times = rows.flatMap(row => row.occurred_at ? [Date.parse(row.occurred_at)] : []);
    const receipt = {
      ...saved, input: input.id, receipt: digest(`${e.epoch}:${e.revision}:${input.id}`), gaps, bytes_read: slice.bytes,
      accepted: rows.length, version: e.revision + 1, checkpoint: current.stamp,
      last_success: slice.retry ? current.last?.last_success ?? null : e.clock,
      oldest: times.length ? new Date(Math.min(...times)).toISOString() : null,
      lag_ms: times.length ? Math.max(0, now - Math.max(...times)) : null, read: slice.events.length,
      watermark: current.stamp, more: !!slice.more || selectInput(e, p, now, false) !== -1,
      code: slice.retry ? `episodes_${slice.retry}` : Object.keys(gaps).length ? 'episodes_partial' : 'ok',
      effects: saved.inserted ? 'committed' : 'none', retry_at: current.due < 0 ? null : current.due,
    };
    current.last = receipt;
    await store.save(e);
    return receipt;
  }).catch(async error => {
    if (error?.code !== 'episodes_limit') throw error;
    return pauseForLimit(engine, start, input, index, error?.limitKind === 'retained_events' ? 'retained_events' : 'quota');
  });
  if (
    start.state.personal_default === true
    && input.id === PERSONAL_EPISODES_STREAM_ID
    && input.path
    && !slice.retry
  ) {
    const expectedDbCursor = result.code === 'episodes_limit' ? before.cursor : slice.cursor;
    await compactPersonalDefaultStreamAfterSync(
      engine,
      sourceId,
      start.epoch,
      input.id,
      input.path,
      slice.cursor,
      expectedDbCursor,
    ).catch(() => undefined);
  }
  return { ...result, searchable: (await episodeStatus(engine, p, start.epoch)).count };
}

async function recordLimitGap(engine: BrainEngine, start: EpisodeEnrollment, inputId: string, limitKind: 'retained_events' | 'quota') {
  await episodeWriter(engine, async store => {
    const e = await store.enrollment(start.source_id, 'write');
    if (!e || e.epoch !== start.epoch || e.mode !== 'enabled' || e.revision !== start.revision) return;
    const current = e.state.inputs[inputId];
    if (!current) return;
    const gapKey = limitKind === 'retained_events' ? 'retained_events_limit' : 'episodes_limit';
    current.gaps[gapKey] = (current.gaps[gapKey] ?? 0) + 1;
    await store.save(e);
  });
}

async function pauseForLimit(engine: BrainEngine, start: EpisodeEnrollment, input: EpisodeInput, index: number, limitKind: 'retained_events' | 'quota' = 'quota') {
  return episodeWriter(engine, async store => {
    const e = await store.enrollment(start.source_id, 'write');
    checkPartition(e, start);
    if (e.epoch !== start.epoch || e.mode !== 'enabled' || e.revision !== start.revision) throw failure('episodes_busy');
    const current = e.state.inputs[input.id];
    const gapKey = limitKind === 'retained_events' ? 'retained_events_limit' : 'episodes_limit';
    current.gaps[gapKey] = (current.gaps[gapKey] ?? 0) + 1;
    current.due = Date.parse(e.clock.slice(0, 10) + 'T00:00:00Z') + 86400000;
    e.state.next = (index + 1) % Object.keys(e.state.inputs).length;
    const result = { input: input.id, receipt: digest(`${e.epoch}:${e.revision}:${input.id}`),
      retry_at: current.due, code: 'episodes_limit', limit_kind: limitKind, more: true, checkpoint: current.stamp, effects: 'none' };
    current.last = result;
    await store.save(e);
    return result;
  });
}

async function due(
  engine: BrainEngine,
  now: Date,
  pruneIneligible = false,
): Promise<{ policy?: EpisodePolicy; othersDue: boolean; needsPrune: boolean; prunedCount: number; morePrune: boolean }> {
  let dir;
  try { dir = await opendir(localPolicyDir()); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { othersDue: false, needsPrune: false, prunedCount: 0, morePrune: false };
    throw failure('episodes_owner_required');
  }
  let seen = 0;
  let dueCount = 0;
  let best: { policy: EpisodePolicy; due: number; personalDefault: boolean; epoch: string } | undefined;
  let needsPrune = false;
  let prunedCount = 0;
  let morePrune = false;
  let ownerCanPrune: boolean | undefined;
  const canPruneHere = async (): Promise<boolean> => {
    if (ownerCanPrune !== undefined) return ownerCanPrune;
    if (isReadOnlyEngine(engine)) {
      ownerCanPrune = false;
      return false;
    }
    try {
      await requireOwner(engine);
      ownerCanPrune = true;
    } catch { // silent-read-ok: non-owner engine cannot prune; avoid repeated idle wakeups
      ownerCanPrune = false;
    }
    return ownerCanPrune;
  };
  const nowMs = now.getTime();
  for await (const entry of dir) {
    if (++seen > 64) throw failure('episodes_limit');
    if (!entry.isFile() || !/^[a-f0-9-]{36}\.json$/.test(entry.name)) continue;
    const epoch = entry.name.slice(0, -5);
    let p: EpisodePolicy;
    try {
      p = await localPolicy(epoch);
    } catch {
      continue;
    }
    const e = await episodeTransaction(engine, async store => store.enrollment(p.source_id));
    if (!e || e.epoch !== epoch || e.policy_hash !== digest(JSON.stringify(p))) continue;
    const personalDefault = e.state.personal_default === true;
    if (e.mode !== 'enabled') {
      if (personalDefault && (e.mode === 'disabled' || e.mode === 'revoked')) {
        if (pruneIneligible) {
          if (await canPruneHere()) {
            const res = await pruneIneligiblePersonalDefault(engine, p.source_id, p.project, e.epoch, true)
              // silent-read-ok: best-effort expiry prune on disabled/revoked personal-default partition
              .catch(() => ({ removed: 0, more: false, truncated: false }));
            prunedCount += res.removed + (res.truncated ? 1 : 0);
            if (res.more) morePrune = true;
          }
        } else if (!needsPrune && await canPruneHere()) {
          try {
            needsPrune = await hasNonEmptyPersonalDefaultSpool(p.source_id, p.project)
              || await episodeTransaction(engine, async store => store.hasExpired(e));
          } catch { // silent-read-ok: read-only expiry probe fails closed to false
            needsPrune = false;
          }
        }
      }
      continue;
    }
    if (personalDefault) {
      const eligibility = await resolvePersonalEpisodesEligibility(engine, { remote: false });
      if (!eligibility.eligible) {
        const confirmTruncate = eligibility.source === 'explicit_off' || eligibility.source === 'shared';
        if (pruneIneligible) {
          if (await canPruneHere()) {
            const res = await pruneIneligiblePersonalDefault(engine, p.source_id, p.project, e.epoch, confirmTruncate)
              // silent-read-ok: best-effort expiry prune on ineligible personal-default partition
              .catch(() => ({ removed: 0, more: false, truncated: false }));
            prunedCount += res.removed + (res.truncated ? 1 : 0);
            if (res.more) morePrune = true;
          }
        } else if (!needsPrune && await canPruneHere()) {
          try {
            needsPrune = (confirmTruncate && await hasNonEmptyPersonalDefaultSpool(p.source_id, p.project))
              || await episodeTransaction(engine, async store => store.hasExpired(e));
          } catch { // silent-read-ok: read-only expiry probe fails closed to false
            needsPrune = false;
          }
        }
        continue;
      }
    }
    if (selectInput(e, p, nowMs, false) < 0) continue;
    const enrolledMs = personalDefault ? Date.parse(e.state.enrolled) : Number.NaN;
    const initialPersonalDue = Number.isFinite(enrolledMs) ? Math.min(enrolledMs, nowMs) : nowMs;
    let minDue = Infinity;
    for (const input of p.inputs) {
      const progress = e.state.inputs[input.id];
      if (!progress || progress.due < 0 || progress.due > nowMs) continue;
      const inputDue = personalDefault && progress.due === 0 ? initialPersonalDue : progress.due;
      if (inputDue < minDue) minDue = inputDue;
    }
    dueCount++;
    if (
      !best
      || minDue < best.due
      || (minDue === best.due && !personalDefault && best.personalDefault)
      || (minDue === best.due && personalDefault === best.personalDefault && epoch < best.epoch)
    ) {
      best = { policy: p, due: minDue, personalDefault, epoch };
    }
  }
  return { policy: best?.policy, othersDue: dueCount > 1, needsPrune, prunedCount, morePrune };
}

export async function episodesDue(engine: BrainEngine, now: Date) {
  const result = await due(engine, now, false);
  if (result.policy || result.needsPrune) return true;
  return needsPersonalDefaultEpisodesEnrollment(engine, { remote: false }).catch(() => false);
}

export async function syncDueEpisodes(engine: BrainEngine, now: Date, deadline: number) {
  let enrollError: unknown;
  try {
    await ensurePersonalDefaultEpisodesEnrollment(engine, { remote: false });
  } catch (err) {
    enrollError = err;
  }
  const { policy: p, othersDue, prunedCount, morePrune } = await due(engine, now, true);
  if (!p) {
    if (enrollError !== undefined) throw enrollError;
    if (prunedCount > 0) return { more: morePrune, code: 'ok' };
    return { more: false, code: 'not_due' };
  }
  const res = await syncEpisodes(engine, p.source_id, p.project, deadline, false, now.getTime(), { remote: false });
  return (othersDue || morePrune) && !res.more ? { ...res, more: true } : res;
}
