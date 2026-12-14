/**
 * C1 carry parity: the upstream observation a sync records (src/core/sync-upstream.ts recordUpstreamObservation, from
 * commands/sync/perform.ts:151) and the doctor `sync_freshness` verdict that reads it, on every arm (PGLite always;
 * Postgres with DATABASE_URL; Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a sync of a clone of a bare remote, fetched one commit ahead, records the upstream commit it saw, a
 *    fresh check time and one commit behind, and doctor says the source is one commit behind; after the clone
 *    fast-forwards, a second sync records zero behind and doctor finds the source up to date, not "upstream unknown".
 *    Direct calls: an unknown source and a source with no upstream record nothing; a later observation of the same
 *    upstream commit with an older check time keeps the newer time (#9933).
 *    doctor's status, message and details are the same literal on every arm, plus on Rust the named PACK_NOTE.
 *  - Regression: on Rust the observation read its source through `executeRaw` (sync-upstream.ts:75), which refused;
 *    the catch swallowed it, so `sources.upstream_*` stayed NULL and doctor said "upstream unknown (never checked)".
 *  - Rust end: the sync case checks the recorded observation and the doctor result on every arm, then ends on the
 *    typed refusals swallowed on the way (endOn, SYNC_REFUSALS): dedupe's listIdentityDecisions (item 0d6b) and
 *    doctor's adopted skill-pack and stopped-connector reads. The observation itself must not be among them.
 *  - Why existing coverage misses it: test/sync-upstream-empty-fetch-head-9933.test.ts runs on PGLite only, and the
 *    typed members writeSourceUpstreamObservation and getSource are compared elsewhere without this caller.
 *  - Seam: none. Real engines, a real bare remote, real fetches.
 *
 * Strict: every typed `engine_capability_missing` an engine call raises during a case is recorded, even one a caller
 * swallows, and fails the case unless it is exactly the named list.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { addSource } from '../../src/core/sources-ops.ts';
import { performSync } from '../../src/commands/sync.ts';
import { recordUpstreamObservation } from '../../src/core/sync-upstream.ts';
import { loadSyncFreshnessSources } from '../../src/core/source-health.ts';
import { checkSyncFreshness } from '../../src/commands/doctor/checks/extraction-sync.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const root = mkdtempSync(join(tmpdir(), 'gbrain-c1-upstream-'));
afterAll(() => { rmSync(root, { recursive: true, force: true }); });

const HOUR = 3_600_000;
const REMOTE_URL = 'https://example.invalid/notes.git';
const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...args],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** A bare remote with one commit, a clone of it, and a second commit pushed and fetched: the clone is one behind. */
function fetchedClone(name: string) {
  const dir = join(root, name);
  const remote = join(dir, 'remote.git');
  const seed = join(dir, 'seed');
  const work = join(dir, 'work');
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  execFileSync('git', ['init', '-q', '-b', 'main', seed]);
  writeFileSync(join(seed, 'alpha.md'), '---\ntitle: Alpha\n---\nAlpha note body about widgets.\n');
  git(seed, 'add', 'alpha.md');
  git(seed, 'commit', '-q', '-m', 'one');
  git(seed, 'push', '-q', remote, 'main');
  execFileSync('git', ['clone', '-q', remote, work]);
  writeFileSync(join(seed, 'beta.md'), '---\ntitle: Beta\n---\nBeta note body about sprockets.\n');
  git(seed, 'add', 'beta.md');
  git(seed, 'commit', '-q', '-m', 'two');
  git(seed, 'push', '-q', remote, 'main');
  git(work, 'fetch', '-q');
  // The source's config names this URL; the clone's origin must match it. The fetch above already recorded the upstream.
  git(work, 'remote', 'set-url', 'origin', REMOTE_URL);
  return { work, upstream: git(work, 'rev-parse', 'origin/main') };
}

/** A typed refusal a caller swallowed: the member, with the start of its statement for raw SQL, and the error. */
interface Refusal { at: string; error: unknown }

/** The engine, with every typed refusal recorded in `errors` (a caller may swallow it), transactions included. */
function strict(engine: BrainEngine, errors: Refusal[]): BrainEngine {
  const wrap = (target: BrainEngine): BrainEngine => new Proxy(target, {
    get(next, prop, receiver) {
      const value = Reflect.get(next, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return (...args: unknown[]) => {
        if ((prop === 'transaction' || prop === 'transactionDirect') && typeof args[0] === 'function') {
          const run = args[0] as (tx: BrainEngine) => unknown;
          args = [(tx: BrainEngine) => run(wrap(tx)), ...args.slice(1)];
        }
        const note = (error: unknown) => {
          if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') {
            errors.push({ at: typeof args[0] === 'string' ? `${prop}: ${args[0].replace(/\s+/g, ' ').trim().slice(0, 48)}` : prop, error });
          }
          throw error;
        };
        try {
          const result = (value as (...a: unknown[]) => unknown).apply(target, args);
          return result instanceof Promise ? result.catch(note) : result;
        } catch (error) { return note(error); }
      };
    },
  });
  return wrap(engine);
}

/** Refusals a sync case checked (the exact list) before it rethrew one; see guarded. */
const checked = new WeakSet<object>();

/** A sync case's body: a typed refusal that escapes before the case checked where the sync stopped fails as an ordinary failure. */
async function guarded<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing' && !checked.has(error as object)) {
      throw new Error(`a typed refusal escaped before the case checked where the sync stopped: ${(error as Error).message}`);
    }
    throw error;
  }
}

/** `result` when no caller swallowed a typed refusal, else the first of them; the refusals must be exactly `expected`. */
function endOn<T>(errors: Refusal[], expected: string[], result: T): T {
  if (errors.length === 0) return result;
  expect(errors.map(e => e.at)).toEqual(expected);
  checked.add(errors[0]!.error as object);
  throw errors[0]!.error;
}

/** Dedupe's identity-decision reads, which each sync that imported pages swallows on Rust (item 0d6b); two when nothing was imported. */
const DEDUPE = ['listIdentityDecisions', 'listIdentityDecisions', 'listIdentityDecisions', 'listIdentityDecisions'];
/**
 * doctor sync_freshness's stopped-connector read (persistence/connector-status.ts readConnectorLastError, raw SQL),
 * which the check swallows (extraction-sync.ts stoppedConnectorIssues(...).catch): on Rust a Google or GitHub
 * connector source is never reported STOPPED there. A git source like this one has no connector state either way.
 */
const CONNECTOR = 'executeRaw: SELECT incarnation::text,EXISTS (SELECT 1 FROM p';
/**
 * doctor sync_freshness's adopted skill-pack read (shared-skills/adopted-packs.ts adoptedSkillPackSourceIds, raw SQL):
 * on Rust it refuses, so the check judges every source as a git source and appends PACK_NOTE to its message and
 * details. A named limit: the typed member listAdoptedSkillPackSourceIds exists on every arm, but moving the reader
 * onto it changes doctor's stub-engine tests, so it is its own item.
 */
const PACK = "executeRaw: SELECT s.id FROM sources s WHERE s.id <> 'defaul";
const PACK_NOTE = "read-only skill-pack exemption unavailable (This brain's engine does not support executeRaw yet (it needs the raw_sql capability), so nothing ran.); those sources were judged as git sources";
const SYNC_REFUSALS = [...DEDUPE, PACK, CONNECTOR, ...DEDUPE, PACK, CONNECTOR];

/**
 * The stored observation, with the check time as an age bucket (fresh when under an hour old) and the commit as
 * 'upstream' when it is the clone's fetched upstream (each arm makes its own commits, so the hashes differ by arm).
 */
async function observation(engine: BrainEngine, id: string, upstream: string) {
  const [source] = await loadSyncFreshnessSources(engine, [id]);
  if (!source) return null;
  const at = source.upstream_checked_at ? new Date(source.upstream_checked_at).getTime() : null;
  const commit = source.upstream_commit === upstream ? 'upstream' : source.upstream_commit;
  return { commit, behind: source.upstream_behind, checked: at === null ? null : Date.now() - at < HOUR ? 'fresh' : 'old', at };
}

/** What a user reads from doctor sync_freshness for the source. */
async function freshness(engine: BrainEngine, id: string) {
  const check = await checkSyncFreshness(engine, { sourceIds: [id] });
  return { status: check.status, message: check.message, details: check.details };
}

async function sync(engine: BrainEngine, id: string) {
  const r = await performSync(engine, { sourceId: id, noPull: true, noEmbed: true, noExtract: true, concurrency: 1 });
  return { status: r.status, added: r.added, modified: r.modified };
}

describe('c1 carry: the upstream observation of a sync', () => {
  parityTest('a sync records the upstream it fetched and doctor reads it as behind, then fresh', { methods: ['readSourceIdAndPath', 'insertPathSource', 'updateSourceConfig', 'getSource', 'writeSourceUpstreamObservation', 'readDoctorSources'], timeout: 120000 }, async (raw, backend) => guarded(async () => {
    const errors: Refusal[] = [];
    const engine = strict(raw, errors);
    const { work, upstream } = fetchedClone(`sync-${backend}`);
    await addSource(engine, { id: 'notes', localPath: work, federated: true });
    await engine.updateSourceConfig('notes', { remote_url: REMOTE_URL });
    const first = await sync(engine, 'notes');
    const behind = { observed: await observation(engine, 'notes', upstream), doctor: await freshness(engine, 'notes') };
    git(work, 'merge', '-q', '--ff-only', 'origin/main');
    const second = await sync(engine, 'notes');
    const caughtUp = { observed: await observation(engine, 'notes', upstream), doctor: await freshness(engine, 'notes') };
    const view = (s: typeof behind) => ({ ...s, observed: s.observed && { ...s.observed, at: undefined } });
    const result = { first, second, behind: view(behind), caughtUp: view(caughtUp) };
    expect(result.behind.observed).toEqual({ commit: 'upstream', behind: 1, checked: 'fresh', at: undefined });
    expect(result.caughtUp.observed).toEqual({ commit: 'upstream', behind: 0, checked: 'fresh', at: undefined });
    // doctor sync_freshness, whole: the same verdict, text and details on every arm, except the named Rust note (PACK_NOTE).
    const note = backend === 'rust' ? { message: `. ${PACK_NOTE}`, details: { read_only_pack_note: PACK_NOTE } } : { message: '', details: {} };
    expect(result.behind.doctor).toEqual({ status: 'warn',
      message: "Source 'notes' upstream 1 commit(s) ahead of the synced commit; local projection is not proof of freshness. Fix: gbrain sync --source notes (docs/guides/write-refusals.md#managed_pull_skipped). Run `gbrain sync --source <id>` to refresh" + note.message,
      details: { unchanged_count: 0, synced_recently_count: 1, stale_count: 0, ...note.details, upstream_behind_count: 1 } });
    expect(result.caughtUp.doctor).toEqual({ status: 'ok', message: 'All 1 federated source(s) synced recently' + (backend === 'rust' ? `. ${PACK_NOTE}` : ''),
      details: { unchanged_count: 0, synced_recently_count: 1, stale_count: 0, ...note.details } });
    return endOn(errors, SYNC_REFUSALS, result);
  }));

  parityTest('a direct observation skips an unknown source and a checkout without upstream, and never moves the check time back', { methods: ['readSourceIdAndPath', 'insertPathSource', 'getSource', 'writeSourceUpstreamObservation', 'readDoctorSources'], timeout: 60000 }, async (raw, backend) => {
    const errors: Refusal[] = [];
    const engine = strict(raw, errors);
    const { work, upstream } = fetchedClone(`direct-${backend}`);
    const lone = join(root, `lone-${backend}`);
    execFileSync('git', ['init', '-q', '-b', 'main', lone]);
    writeFileSync(join(lone, 'a.md'), 'a\n');
    git(lone, 'add', 'a.md');
    git(lone, 'commit', '-q', '-m', 'one');
    await addSource(engine, { id: 'tracked', localPath: work, federated: true });
    await addSource(engine, { id: 'lone', localPath: lone, federated: true });
    await recordUpstreamObservation(engine, 'elsewhere');
    await recordUpstreamObservation(engine, 'lone');
    // A checkout with no upstream records nothing.
    expect(await observation(engine, 'lone', upstream)).toEqual({ commit: null, behind: null, checked: null, at: null });
    // No synced commit yet: behind is null. A repo path argument wins over the stored path.
    await recordUpstreamObservation(engine, 'lone', work);
    const fetchHead = join(work, '.git', 'FETCH_HEAD');
    const reflog = join(work, '.git', 'logs', 'refs', 'remotes', 'origin', 'main');
    await recordUpstreamObservation(engine, 'tracked');
    const recorded = await observation(engine, 'tracked', upstream);
    const older = new Date(Date.now() - 48 * HOUR);
    utimesSync(fetchHead, older, older);
    utimesSync(reflog, older, older);
    await recordUpstreamObservation(engine, 'tracked');
    const kept = await observation(engine, 'tracked', upstream);
    const result = {
      lone: await observation(engine, 'lone', upstream),
      recorded: recorded && { ...recorded, at: undefined },
      keptNewer: kept?.at === recorded?.at,
    };
    expect(result).toEqual({
      lone: { commit: 'upstream', behind: null, checked: 'fresh', at: result.lone?.at ?? null },
      recorded: { commit: 'upstream', behind: null, checked: 'fresh', at: undefined },
      keptNewer: true,
    });
    expect(errors.map(e => e.at)).toEqual([]);
    return { ...result, lone: result.lone && { ...result.lone, at: undefined } };
  });
});

// Carry alone: the direct case is compared. The sync case checks on Rust that both syncs recorded the upstream they
// saw and that doctor reads it as on PGLite, then ends on the refusals in SYNC_REFUSALS (dedupe, item 0d6b; doctor's skill-pack and connector reads).
// An observation that starts refusing on Rust again, or a sync that runs clean, changes this pin.
test('the Rust arm compares the direct case and stops the sync case where its comment names', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-carry-upstream-observation.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 1, refused: 1, diverged: 0 });
});
