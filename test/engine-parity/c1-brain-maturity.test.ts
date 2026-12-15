/**
 * C1 census (backup/coverage.ts brainMaturity): backup coverage's young-brain row (live pages, active facts and the
 * earliest source or page timestamp) is read through the typed member `readBrainMaturity` (SQL in engine-sql/health.ts,
 * ported from rust-engine/main) instead of raw SQL, so a Rust brain answers it from the store's native method instead
 * of refusing the raw statement.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on PGLite, Postgres and Rust the member counts live pages and active facts and dates the brain from its
 *    first source or page, with `since` a Date on every arm; computeBackupCoverage reports the arm's placement verdict
 *    with the maturity of the two database-only pages, not degraded.
 *  - Regression: brainMaturity sent its SELECT through engine.executeRaw, which a Rust brain refuses (raw_sql), so a
 *    Rust brain's backup coverage read degraded with no maturity and printed "[backup] could not read the brain's
 *    page+fact count". There was no BrainEngine member, so this file fails before the member exists.
 *  - Why existing coverage misses it: test/backup-*.test.ts drive the caller on stub engines or PGLite only, and
 *    test/e2e/backup-coverage-parity.test.ts compares PGLite with Postgres; nothing drove the caller on a Rust brain.
 *  - Seam: real engines through typed members and the real caller; GBRAIN_HOME points at an empty directory and backup
 *    git probes are off. The Rust member's date revival is checked on a stub brain; the statement is pinned by sha256.
 *
 * Strict: the file's Rust tally pin fails when any case ends on a typed refusal instead of comparing.
 */
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { computeBackupCoverage } from '../../src/core/backup/coverage.ts';
import { READ_MEMBERS } from '../../src/core/rust-engine/member-access.ts';
import * as statsMembers from '../../src/core/rust-engine/store-members/stats.ts';
import { STORE_MEMBERS } from '../../src/core/rust-engine/store-members/index.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';
import { parityArms, rustArmTally, type ParityBackend } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';

const FILE = 'test/engine-parity/c1-brain-maturity.test.ts';
const { parityTest } = parityArms(testBackends());

const NOTE = { type: 'note' as const, title: 'Note', compiled_truth: 'A note.', timeline: '' };

// ------------------------------------------------------------------------------------------------- statement and shape

/** The maturity statement, byte for byte the SELECT backup/coverage.ts brainMaturity ran through executeRaw. */
const MATURITY_SQL_SHA = 'b05bc5457dc748612e61415081f68ff5251d1a6bf34337d9606ab7ed246a779e';

test('the maturity statement keeps its bytes (sha256), and backup coverage no longer sends raw SQL', () => {
  const healthSrc = readFileSync('src/core/engine-sql/health.ts', 'utf8');
  const m = healthSrc.match(/export async function readBrainMaturity[\s\S]*?executeRaw<BrainMaturityRow>\(\n\s*`([\s\S]*?)`/);
  expect(m).not.toBeNull();
  expect(createHash('sha256').update(m![1]!).digest('hex')).toBe(MATURITY_SQL_SHA);
  const callerSrc = readFileSync('src/core/backup/coverage.ts', 'utf8');
  const fn = callerSrc.slice(callerSrc.indexOf('async function brainMaturity('), callerSrc.indexOf('async function countLivePages('));
  expect(fn).toContain('await engine.readBrainMaturity()');
  expect(fn).not.toContain('executeRaw');
  expect(fn).toContain("[backup] could not read the brain's page+fact count");
});

test('the Rust member is a read served by one store call, and revives `since` as a Date', async () => {
  expect(READ_MEMBERS.has('readBrainMaturity')).toBe(true);
  expect(typeof (STORE_MEMBERS as Record<string, unknown>).readBrainMaturity).toBe('function');
  const calls: string[] = [];
  const brain = { readBrainMaturity: async () => { calls.push('readBrainMaturity'); return { pages: 3, facts: 1, since: '2026-01-02T03:04:05.678Z' }; } };
  const row = await statsMembers.readBrainMaturity(brain as never);
  expect(calls).toEqual(['readBrainMaturity']);
  expect(row!.since).toBeInstanceOf(Date);
  expect({ pages: row!.pages, facts: row!.facts, since: (row!.since as Date).toISOString() })
    .toEqual({ pages: 3, facts: 1, since: '2026-01-02T03:04:05.678Z' });
  const empty = await statsMembers.readBrainMaturity({ readBrainMaturity: async () => ({ pages: 0, facts: 0, since: null }) } as never);
  expect(empty).toEqual({ pages: 0, facts: 0, since: null });
});

// ------------------------------------------------------------------------------------------------- the member

describe('engine parity: readBrainMaturity', () => {
  parityTest(
    'readBrainMaturity counts live pages and active facts, and dates the brain from its first source or page',
    { methods: ['putPage', 'softDeletePage', 'insertFact', 'expireFact', 'listSourceRecords', 'getPage', 'readBrainMaturity'] },
    async (engine) => {
      const view = async () => {
        const row = await engine.readBrainMaturity();
        if (!row) return row;
        const since = row.since === null ? null : new Date(row.since).getTime();
        const created = [
          ...(await engine.listSourceRecords()).map((s) => new Date(s.created_at as Date | string).getTime()),
          ...(await Promise.all(['notes/m-a', 'notes/m-b'].map((slug) => engine.getPage(slug, { includeDeleted: true } as never))))
            .filter((p) => p !== null).map((p) => new Date(p!.created_at).getTime()),
        ];
        // Postgres and PGLite return milliseconds; the earliest timestamp, to the millisecond.
        return { pages: row.pages, facts: row.facts, sinceIsDate: row.since instanceof Date, sinceIsEarliest: since === Math.floor(Math.min(...created)) };
      };
      const empty = await view();
      await engine.putPage('notes/m-a', { type: 'note', title: 'A', compiled_truth: 'A.', timeline: '' });
      await engine.putPage('notes/m-b', { type: 'note', title: 'B', compiled_truth: 'B.', timeline: '' });
      const valid_from = new Date('2026-01-01T00:00:00Z');
      const kept = await engine.insertFact({ fact: 'Kept.', kind: 'fact', source: 'mcp:remember', entity_slug: null, valid_from } as never, { source_id: 'default' });
      const gone = await engine.insertFact({ fact: 'Gone.', kind: 'fact', source: 'mcp:remember', entity_slug: null, valid_from } as never, { source_id: 'default' });
      expect(kept.id).not.toBe(gone.id);
      await engine.expireFact(gone.id);
      await engine.softDeletePage('notes/m-b');
      const filled = await view();
      expect(filled).toEqual({ pages: 1, facts: 1, sinceIsDate: true, sinceIsEarliest: true });
      return { empty, filled };
    },
  );
});

// ------------------------------------------------------------------------------------------------- the caller

/** Run `fn` with GBRAIN_HOME on an empty directory of its own. */
async function inEmptyHome<T>(fn: () => Promise<T>): Promise<T> {
  const home = mkdtempSync(join(tmpdir(), 'c1-maturity-home-'));
  try { return await withEnv({ GBRAIN_HOME: home }, fn); } finally { rmSync(home, { recursive: true, force: true }); }
}

/** What each arm must report for a brain whose two pages live only in the database. */
interface CoverageSeen { degraded: boolean; pages_at_risk: number; db_content: string | null; maturity_items: number | null; maturity_since: boolean }
const COVERAGE: Record<ParityBackend, CoverageSeen> = {
  pglite: { degraded: false, pages_at_risk: 2, db_content: 'no_remote', maturity_items: 2, maturity_since: true },
  rust: { degraded: false, pages_at_risk: 2, db_content: 'no_remote', maturity_items: 2, maturity_since: true },
  postgres: { degraded: false, pages_at_risk: 0, db_content: 'info', maturity_items: null, maturity_since: false },
};

describe('engine parity: backup coverage reads the maturity through its caller', () => {
  parityTest('computeBackupCoverage counts the pages a database-only brain holds, with the arm\'s placement verdict',
    { methods: ['countBrainLivePages', 'readBrainMaturity'] },
    async (engine: BrainEngine, backend) => {
      await engine.putPage('notes/one', NOTE);
      await engine.putPage('notes/two', NOTE);
      const status = await inEmptyHome(() => computeBackupCoverage(engine, { localGitProbes: false }));
      const db = status.assets.find(a => a.kind === 'db_content');
      const observed: CoverageSeen = {
        degraded: status.degraded === true, pages_at_risk: status.totals.pages_at_risk, db_content: db?.state ?? null,
        maturity_items: status.maturity?.items ?? null, maturity_since: typeof status.maturity?.since === 'string',
      };
      expect({ arm: backend, observed }).toEqual({ arm: backend, observed: COVERAGE[backend] });
      // Postgres differs by design (see COVERAGE) and never asks for the maturity; the arms agree on what both reads hold.
      const maturity = await engine.readBrainMaturity();
      return { pages_counted: await engine.countBrainLivePages(), maturity_pages: Number(maturity?.pages), maturity_facts: Number(maturity?.facts) };
    });
});

test('the Rust arm compares every maturity case and refuses none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally(FILE);
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 2, refused: 0, diverged: 0 });
});
