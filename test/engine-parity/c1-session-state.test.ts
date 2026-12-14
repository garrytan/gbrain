/**
 * C1 census (context/session-state.ts): the seven session_context_state statements context_pack, delta and the
 * checkpoint manifest ran through `engine.executeRaw` are typed members (SQL in engine-sql/session-state.ts, ported from
 * rust-engine/main), so a Rust brain answers them from its store instead of refusing the raw statements. The behaviour
 * cases are test/engine-parity/session-state.test.ts and session-state-cap.test.ts (ported from rust-engine/main); this
 * file pins what the port carries on this branch.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the six statements keep the caller's bytes; the row cap adds only `, session_id COLLATE "C"` to its
 *    window order (so every arm breaks an updated_at tie by session_id bytes, as the Rust store does); the caller sends
 *    no raw SQL, clamps both GC numbers to a whole number >= 1, and lets only a capability refusal out of its GC catch;
 *    the Rust members are typed, one store call each, and pass the jsonb payloads through wellFormedJson.
 *  - Regression: the caller's executeRaw statements are refused by a Rust brain (raw_sql), so context_pack, delta and
 *    the checkpoint manifest kept no session state there. There were no BrainEngine members, so this file fails before
 *    they exist.
 *  - Why existing coverage misses it: test/session-state-gc.test.ts, test/ambient-recall.test.ts and
 *    test/checkpoint-manifest.test.ts run on PGLite only.
 *  - Seam: statement text by sha256; the Rust members on a stub brain; the named limits on every arm's real engine.
 *
 * Strict: the file's Rust tally pin fails when any parity case of the two ported files ends on a typed refusal.
 */
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as sql from '../../src/core/engine-sql/session-state.ts';
import type { SessionStateWrite } from '../../src/core/engine-sql/session-state.ts';
import { gcSessionContextState } from '../../src/core/context/session-state.ts';
import { READ_MEMBERS, WRITE_MEMBERS } from '../../src/core/rust-engine/member-access.ts';
import * as sessionMembers from '../../src/core/rust-engine/store-members/session-state.ts';
import { STORE_MEMBERS } from '../../src/core/rust-engine/store-members/index.ts';
import { UNMAPPED_WRITE_MEMBERS, memberKind } from '../../src/shadow/write-map.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';

const FILE = 'test/engine-parity/c1-session-state.test.ts';
const { parityTest, arms, resetArm } = parityArms(testBackends());

const READS = ['readSessionCursor', 'readDeltaSessionRow', 'readCheckpointManifestRow'] as const;
const WRITES = ['upsertSessionState', 'writeCheckpointManifest', 'ageOutSessionState', 'capSessionStatePerClient'] as const;

const KEEP: SessionStateWrite = {
  standingEntities: [], surfacedSlugs: [], lastWakeAt: null, replaceStanding: false, replaceCursorSlug: false,
  factsCursorAt: null, factsCursorId: null, degradedWakes: 'keep',
};

// ------------------------------------------------------------------------------------------------- statements

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/** sha256 of each statement. The first six are byte for byte the SQL context/session-state.ts ran through executeRaw. */
const STATEMENT_SHA: Record<string, string> = {
  SESSION_CURSOR_SQL: '485ddb08d58de1db1fc4983da6e259f2e2977ca9f62507a8d6936940cef8d21a',
  DELTA_SESSION_SQL: '5b2c7f64816456093d2498808ae288630139104ea6ecd714eb0f2d7e84d868f0',
  UPSERT_SESSION_STATE_SQL: '795559882eed766c2773f24d6711e6aa9c54b6d3f39dd4916959d4e622449306',
  CHECKPOINT_MANIFEST_SQL: '19539492d3e5ab4f7cbf0281a29b62317cc0fd3391902344915de56df21e3f0d',
  WRITE_CHECKPOINT_MANIFEST_SQL: 'a3d3e02615ad49c22b92966ff0e1927a2183f610f276fd4335657e32674dad68',
  AGE_OUT_SESSION_STATE_SQL: 'b9b3fbd985785bd1e8a627ce821fba25ad41f978bb9614ba92953a91a2c64b5f',
  CAP_SESSION_STATE_SQL: '70bcbbc29245f43ddba1f2acace9482e27baecb6bdecd83b2baacf5f82645658',
};
/** The row cap the caller ran, without the tie-break rust-engine/main added. */
const CALLER_CAP_SQL_SHA = '8dbba5f05c6326ada3769cd2eafede690915a8740ac64766cce09d5cfdd0087c';

test('the session statements keep their bytes (sha256); the row cap adds only the session_id tie-break', () => {
  const seen = Object.fromEntries(Object.keys(STATEMENT_SHA).map((name) => [name, sha((sql as unknown as Record<string, string>)[name]!)]));
  expect(seen).toEqual(STATEMENT_SHA);
  const parts = sql.CAP_SESSION_STATE_SQL.split(', session_id COLLATE "C"');
  expect(parts.length).toBe(2);
  expect(sha(parts.join(''))).toBe(CALLER_CAP_SQL_SHA);
});

test('context/session-state.ts sends no raw SQL, clamps both GC numbers, and lets only a capability refusal out of the GC', () => {
  const src = readFileSync('src/core/context/session-state.ts', 'utf8');
  expect(src).not.toMatch(/\.executeRaw\s*[<(]/);
  for (const name of [...READS, ...WRITES]) expect(src).toContain(`await engine.${name}(`);
  const gc = src.slice(src.indexOf('export async function gcSessionContextState('));
  expect(gc).toContain('await engine.ageOutSessionState(Math.max(1, Math.floor(olderThanDays)));');
  expect(gc).toContain('await engine.capSessionStatePerClient(Math.max(1, Math.floor(maxRowsPerClient)));');
  expect(gc.slice(0, gc.indexOf('\n}\n'))).toContain('rethrowCapabilityMissing(e);');
});

// ------------------------------------------------------------------------------------------------- the Rust members

test('the Rust members are typed reads and writes, each one store call; the jsonb payloads pass wellFormedJson', async () => {
  expect(READS.filter((m) => !READ_MEMBERS.has(m))).toEqual([]);
  expect(WRITES.filter((m) => !WRITE_MEMBERS.has(m))).toEqual([]);
  const store = STORE_MEMBERS as Record<string, unknown>;
  expect([...READS, ...WRITES].filter((m) => typeof store[m] !== 'function')).toEqual([]);
  // The writes stay unmapped on this branch (rust-engine/main maps ageOut and cap to session_context_state).
  expect(WRITES.filter((m) => !UNMAPPED_WRITE_MEMBERS.has(m) || memberKind(m) !== 'unmapped')).toEqual([]);

  const calls: Array<[string, unknown[]]> = [];
  const brain = new Proxy({}, { get: (_t, name) => async (...args: unknown[]) => { calls.push([String(name), args]); return name === 'upsertSessionState' ? 3 : null; } });
  const lone = 'people/\uD800-example';
  const fixed = 'people/\uFFFD-example';
  const count = await sessionMembers.upsertSessionState(brain as never, 'default', 'local', 's', { ...KEEP, standingEntities: [lone], surfacedSlugs: [lone] });
  await sessionMembers.writeCheckpointManifest(brain as never, 'default', 'local', 's', [{ slug: lone, [lone]: lone }]);
  await sessionMembers.readSessionCursor(brain as never, 'default', 'local', 's');
  await sessionMembers.ageOutSessionState(brain as never, 1.5);
  await sessionMembers.capSessionStatePerClient(brain as never, Number.NaN);
  expect(count).toBe(3);
  expect(calls).toEqual([
    ['upsertSessionState', ['default', 'local', 's', { ...KEEP, standingEntities: [fixed], surfacedSlugs: [fixed] }]],
    ['writeCheckpointManifest', ['default', 'local', 's', [{ slug: fixed, [fixed]: fixed }]]],
    ['readSessionCursor', ['default', 'local', 's']],
    // The members pass the number through: the caller clamps it (gcSessionContextState).
    ['ageOutSessionState', [1.5]],
    ['capSessionStatePerClient', [Number.NaN]],
  ]);
});

// ------------------------------------------------------------------------------------------------- named limits

/**
 * NAMED LIMIT (a GC number past the caller's clamp): gcSessionContextState passes Math.max(1, Math.floor(n)), so 1.5
 * and 0 reach the members as 1, but NaN stays NaN and Infinity stays Infinity. Called directly, the members answer per
 * arm: the SQL arms bind String(n) into `($1 || ' days')::interval` and `rn > $1`, the Rust store's whole() refuses any
 * value that is not a finite whole number (INVALID_ARGUMENT), writing nothing. Through the caller every refusal is
 * swallowed by the GC catch (fail-open), so no arm deletes a row. Pinned per arm so a change on either side shows here.
 */
describe('named limit: a GC number that is not a whole number >= 1', () => {
  test('each arm answers 1.5, 0, NaN and Infinity as pinned; through the caller none of them throws', async () => {
    const seen: Record<string, unknown> = {};
    for (const arm of arms()) {
      await resetArm(arm);
      const { engine, backend } = arm;
      const fill = async () => {
        for (const s of ['s1', 's2', 's3']) {
          await engine.upsertSessionState('default', 'c', s, KEEP);
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      };
      const left = async () => {
        const out: string[] = [];
        for (const s of ['s1', 's2', 's3']) if (await engine.readSessionCursor('default', 'c', s)) out.push(s);
        return out;
      };
      const settle = async (run: () => Promise<unknown>) => {
        await fill();
        const answer = await run().then(() => 'ok', () => 'refused');
        return { answer, left: await left() };
      };
      const out: Record<string, unknown> = {};
      for (const [label, n] of [['1.5', 1.5], ['0', 0], ['NaN', Number.NaN], ['Infinity', Number.POSITIVE_INFINITY]] as const) {
        out[`ageOut ${label}`] = await settle(() => engine.ageOutSessionState(n));
        out[`cap ${label}`] = await settle(() => engine.capSessionStatePerClient(n));
        out[`gc ${label}`] = await settle(() => gcSessionContextState(engine, n, n));
      }
      seen[backend] = out;
    }
    const all = ['s1', 's2', 's3'];
    const common = {
      'cap 1.5': { answer: 'refused', left: all }, 'gc 1.5': { answer: 'ok', left: ['s3'] },
      'ageOut 0': { answer: 'ok', left: [] }, 'cap 0': { answer: 'ok', left: [] }, 'gc 0': { answer: 'ok', left: ['s3'] },
      'ageOut NaN': { answer: 'refused', left: all }, 'cap NaN': { answer: 'refused', left: all }, 'gc NaN': { answer: 'ok', left: all },
      'ageOut Infinity': { answer: 'refused', left: all }, 'cap Infinity': { answer: 'refused', left: all }, 'gc Infinity': { answer: 'ok', left: all },
    };
    // The one difference: `'1.5 days'::interval` is 36 hours on the SQL arms; the Rust store refuses a fraction.
    const sql = { ...common, 'ageOut 1.5': { answer: 'ok', left: all } };
    expect(seen.pglite).toEqual(sql);
    if ('postgres' in seen) expect(seen.postgres).toEqual(sql);
    if (rustArmRequested()) expect(seen.rust).toEqual({ ...common, 'ageOut 1.5': { answer: 'refused', left: all } });
  }, 120_000);
});

/**
 * NAMED LIMIT (a day across a DST change): the SQL arms age out with `now() - ($1 || ' days')::interval`, a calendar-day
 * subtraction in the session TimeZone, so in a DST zone 7 days across the spring change are 167 hours. The Rust store
 * subtracts fixed 86,400-second days (session_state.rs age_out: days * 86_400_000_000 us), so 7 days are always 168
 * hours. A brain whose session TimeZone is UTC (the test databases, and the default of a fresh PGLite) sees no
 * difference. Pinned on the SQL arms with the statement's own expression at a fixed instant.
 */
test('named limit: on the SQL arms, 7 days across a DST change are 167 hours in a DST zone, 168 in UTC', async () => {
  const seen: Record<string, unknown> = {};
  for (const arm of arms()) {
    if (arm.backend === 'rust') continue;
    const hours = async (zone: string) => arm.engine.transaction(async (tx) => {
      await tx.executeRaw(`SET LOCAL TimeZone = '${zone}'`);
      const rows = await tx.executeRaw<{ h: string | number }>(
        `SELECT (extract(epoch from '2026-03-12 12:00:00-07'::timestamptz)
               - extract(epoch from ('2026-03-12 12:00:00-07'::timestamptz - ($1 || ' days')::interval))) / 3600 AS h`, ['7']);
      return Number(rows[0]!.h);
    });
    seen[arm.backend] = { utc: await hours('UTC'), la: await hours('America/Los_Angeles') };
  }
  expect(seen.pglite).toEqual({ utc: 168, la: 167 });
  if ('postgres' in seen) expect(seen.postgres).toEqual({ utc: 168, la: 167 });
});

// ------------------------------------------------------------------------------------------------- the caller on every arm

describe('engine parity: the session GC through the caller', () => {
  // 1.5 and 0 clamp to 1: the cap keeps the newest row of the lane, and a one-day age-out keeps rows written just now.
  parityTest('gcSessionContextState clamps 1.5 and 0 to 1', {
    methods: ['upsertSessionState', 'ageOutSessionState', 'capSessionStatePerClient', 'readSessionCursor'],
  }, async (engine) => {
    const out: Record<string, string[]> = {};
    for (const [label, n] of [['1.5', 1.5], ['0', 0]] as const) {
      for (const s of ['s1', 's2', 's3']) {
        await engine.upsertSessionState('default', label, s, KEEP);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      await gcSessionContextState(engine, n, n);
      const left: string[] = [];
      for (const s of ['s1', 's2', 's3']) if (await engine.readSessionCursor('default', label, s)) left.push(s);
      out[label] = left;
    }
    expect(out).toEqual({ '1.5': ['s3'], '0': ['s3'] });
    return out;
  });
});

test('the Rust arm compares every case of this file and refuses none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally(FILE);
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 1, refused: 0, diverged: 0 });
});
