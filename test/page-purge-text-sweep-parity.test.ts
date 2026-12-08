/**
 * MF-2 parity: the page purge's segment-text statements on PGLite and Postgres against the Rust store's members.
 *
 * 1. Protects: the claim sweep (`sweepPageTextsForClaims`) and the purged page's text delete (`deletePageSegmentTexts`)
 *    return the same chunks (`last`, `deleted`), delete the same texts and leave the same stored bytes as the statements
 *    in src/core/engine-sql/page-purge-sweep.ts, on a source that holds published pages, an open upload's recorded texts and
 *    loose texts. (A closed upload a queued write request still holds is not in this file; the Rust side covers it in
 *    rust/crates/gbrain-store/src/page_body/purge_sweep.rs: `a_closed_staging_a_queued_request_holds_keeps_its_text_from_the_sweep_and_the_delete`
 *    and `a_retention_purge_keeps_a_text_a_queued_request_still_holds`.)
 * 2. Fails when: the Rust store deletes a text a page's manifest row or a live upload still names (the data loss the
 *    keyed lookups must not cause), keeps one the SQL deletes, or cuts a chunk at another place.
 * 3. Existing coverage: rust/crates/gbrain-store/tests/page_purge_sweep.rs and page_body/purge_sweep.rs check the Rust
 *    side against a model of the SQL; no case ran the SQL itself beside the Rust members (the BrainEngine members that
 *    call them land later).
 * 4. Seam: none. Real engines. The statements are page-purge-sweep.ts's own text (pinned below, so a change there fails this
 *    file until it is copied again); the fixture uses typed members only.
 *
 * Engines: PGLite always; Postgres too when DATABASE_URL is set (listed in test/postgres-unit-arms.txt); the Rust store
 * with GBRAIN_TEST_RUST_ARM=1 (a lane in .github/workflows/rust-addon-required.yml).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import type { BrainEngine } from '../src/core/engine.ts';
import { stagingNeedsTextSql } from '../src/core/page-body/schema.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { SegmentTextInput } from '../src/core/page-body/types.ts';
import { hexOf, pageMeta, publishSegmentedPage, segmentText, sha256, stagingInput } from './helpers/page-body-fixtures.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { createSource } from './engine-parity/harness.ts';
import { openRustBrain, removeBrainDir, rustArmRequested } from './engine-parity/rust-arm.ts';

// ---------------------------------------------------------------- page-purge-sweep.ts's statements

/** src/core/engine-sql/page-purge-sweep.ts, the purged page's text delete (`$1` source, `$2` the page's shas). */
const DELETE_PAGE_TEXTS = `DELETE FROM page_segment_texts t WHERE t.source_id=$1 AND t.sha256=ANY(SELECT decode(h,'hex') FROM unnest($2::text[]) AS h)
    AND NOT EXISTS (SELECT 1 FROM page_body_manifest m WHERE m.source_id=t.source_id AND m.sha256=t.sha256) AND NOT ${stagingNeedsTextSql('t')} RETURNING 1`;

/** src/core/engine-sql/page-purge-sweep.ts (#9743), one claim-sweep statement (`$1` source, `$2` cursor, `$3` forms, `$4` bytes). */
const CLAIM_SWEEP = `WITH chunk AS MATERIALIZED (
          SELECT u.sha256 FROM (SELECT t.sha256, sum(t.byte_len) OVER (ORDER BY t.sha256) - t.byte_len AS before
            FROM (SELECT t.sha256, t.byte_len FROM page_segment_texts t WHERE t.source_id=$1 AND t.sha256 > decode($2,'hex')
              AND NOT EXISTS (SELECT 1 FROM page_body_manifest m WHERE m.source_id=t.source_id AND m.sha256=t.sha256) ORDER BY t.sha256 LIMIT 4096) t) u
          WHERE u.before < $4),
        lowered AS MATERIALIZED (SELECT t.sha256, lower(convert_from(t.body,'UTF8')) AS body FROM page_segment_texts t
          WHERE t.source_id=$1 AND t.sha256 IN (SELECT sha256 FROM chunk)),
        gone AS (DELETE FROM page_segment_texts d WHERE d.source_id=$1
            AND d.sha256 IN (SELECT l.sha256 FROM lowered l WHERE EXISTS (SELECT 1 FROM unnest($3::text[]) AS n WHERE strpos(l.body,n)>0))
            AND NOT EXISTS (SELECT 1 FROM page_body_manifest m WHERE m.source_id=d.source_id AND m.sha256=d.sha256) AND NOT ${stagingNeedsTextSql('d')}
          RETURNING d.sha256)
        SELECT (SELECT encode(sha256,'hex') FROM chunk ORDER BY sha256 DESC LIMIT 1) AS last, ARRAY(SELECT encode(sha256,'hex') FROM gone) AS deleted`;

const squash = (s: string) => s.replace(/\s+/g, ' ');

test('the statements are page-purge-sweep.ts\'s own text', () => {
  // test-reads-source-ok[structural]: the Postgres arm runs these copies, so this pins them to the statements the typed sweep members run (src/core/engine-sql/page-purge-sweep.ts; the branch moved them out of page-purge.ts).
  const source = squash(readFileSync(new URL('../src/core/engine-sql/page-purge-sweep.ts', import.meta.url), 'utf8')
    .replaceAll('${trustedSql(stagingNeedsTextSql(\'t\'))}', stagingNeedsTextSql('t'))
    .replaceAll('${trustedSql(stagingNeedsTextSql(\'d\'))}', stagingNeedsTextSql('d'))
    // The members render the numbered parameters from `P` (`${trustedSql(P.p1)}`); the copies above write `$1`.
    .replace(/\$\{trustedSql\(P\.p(\d)\)\}/g, '$$$1'));
  // A plain boolean, so a failure names the statement instead of printing the whole file.
  expect(source.includes(squash(CLAIM_SWEEP))).toBe(true);
  expect(source.includes(squash(DELETE_PAGE_TEXTS))).toBe(true);
});

// ---------------------------------------------------------------- the two sides

interface Sweep { last: string | null; deleted: string[] }
interface Side {
  engine: BrainEngine;
  sweep(sourceId: string, cursor: string, forms: string[], chunkBytes: number): Promise<Sweep>;
  deleteTexts(sourceId: string, shas: string[]): Promise<number>;
}

function sqlSide(engine: BrainEngine): Side {
  return {
    engine,
    async sweep(sourceId, cursor, forms, chunkBytes) {
      const [row] = await engine.executeRaw<Sweep>(CLAIM_SWEEP, [sourceId, cursor, forms, chunkBytes]);
      return { last: row?.last ?? null, deleted: row?.deleted ?? [] };
    },
    async deleteTexts(sourceId, shas) {
      return (await engine.executeRaw(DELETE_PAGE_TEXTS, [sourceId, shas])).length;
    },
  };
}

interface SweepBrain {
  sweepPageTextsForClaims(sourceId: string, cursor: string, forms: string[], chunkBytes: number): Promise<Sweep>;
  deletePageSegmentTexts(sourceId: string, shas: string[]): Promise<number>;
}

function rustSide(engine: BrainEngine): Side {
  const brain = () => (engine as unknown as { openStore(member: string): { brain: SweepBrain } }).openStore('pagePurgeSweep').brain;
  return {
    engine,
    async sweep(sourceId, cursor, forms, chunkBytes) {
      const out = await brain().sweepPageTextsForClaims(sourceId, cursor, forms, chunkBytes);
      return { last: out.last ?? null, deleted: out.deleted };
    },
    deleteTexts: (sourceId, shas) => brain().deletePageSegmentTexts(sourceId, shas),
  };
}

// ---------------------------------------------------------------- the fixture

const SOURCE = 'sweep';
const text = (s: string): SegmentTextInput => segmentText(s);
/** Texts named by published pages' manifest rows, each holding a claim form. */
const PUBLISHED = [0, 1, 2].map(p => [0, 1, 2, 3].map(t => text(`page ${p} text ${t}: the claim lives here\n`)));
/** Texts an open upload recorded and no manifest row names yet. */
const OPEN_UPLOAD = [0, 1, 2].map(t => text(`open upload text ${t}: the claim lives here too\n`));
/** Texts no row and no live upload names: half hold a claim form, half do not. */
const LOOSE = Array.from({ length: 24 }, (_, i) => text(`loose ${String(i).padStart(2, '0')} ${i % 2 ? 'the claim' : 'nothing'} ${'x'.repeat(i)}\n`));
const ALL = [...PUBLISHED.flat(), ...OPEN_UPLOAD, ...LOOSE];
const hex = (t: SegmentTextInput) => hexOf(t.sha256);

async function build(side: Side): Promise<void> {
  const e = side.engine;
  for (const [p, texts] of PUBLISHED.entries()) await publishSegmentedPage(e, `notes/p${p}`, texts, { sourceId: SOURCE });
  const { id: pageId } = await e.createSegmentedPageShell('notes/open', pageMeta(), { sourceId: SOURCE });
  const staging = stagingInput({ slug: 'notes/open', pageId, sourceId: SOURCE, mode: 'create' });
  await e.transaction(async tx => {
    await tx.openBodyStaging(staging);
    await tx.stageSegmentTexts(SOURCE, OPEN_UPLOAD, { stagingId: staging.id });
  });
  await e.stageSegmentTexts(SOURCE, LOOSE);
}

/** Every statement of a full sweep at `chunkBytes`, then the page-text delete over every text, then what is stored. */
async function play(side: Side, forms: string[], chunkBytes: number) {
  const statements: Sweep[] = [];
  for (let cursor: string | null = ''; cursor !== null;) {
    const swept = await side.sweep(SOURCE, cursor, forms, chunkBytes);
    statements.push({ last: swept.last, deleted: [...swept.deleted].sort() });
    cursor = swept.last;
  }
  const deletedByPageDelete = await side.deleteTexts(SOURCE, ALL.map(hex));
  const stored = await side.engine.readSegmentTexts(SOURCE, ALL.map(t => t.sha256));
  const bytes = [...stored.entries()].map(([sha, body]) => [sha, Buffer.from(body).toString('hex')]).sort();
  return { statements, deletedByPageDelete, bytes };
}

const CASES: Array<{ name: string; forms: string[]; chunkBytes: number }> = [
  { name: 'small chunks, one form', forms: ['the claim'], chunkBytes: 90 },
  { name: 'one chunk, two forms', forms: ['claim', 'nothing'], chunkBytes: 4 * 1024 * 1024 },
];

// ---------------------------------------------------------------- the engines

/** The file's one PGLite engine (made in `beforeAll`, see test/helpers/reset-pglite.ts); each case wipes it first. */
let pglite: PGLiteEngine;

const arms: Array<{ name: string; open(): Promise<{ side: Side; close(): Promise<void> }> }> = [
  {
    name: 'pglite',
    async open() {
      await resetPgliteState(pglite);
      await createSource(pglite, 'pglite', SOURCE);
      return { side: sqlSide(pglite), close: async () => undefined };
    },
  },
];
if (process.env.DATABASE_URL) {
  arms.push({
    name: 'postgres',
    async open() {
      const { engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
      await createSource(engine, 'postgres', SOURCE);
      return { side: sqlSide(engine), close };
    },
  });
}
if (rustArmRequested()) {
  arms.push({
    name: 'rust',
    async open() {
      const { engine, dir } = await openRustBrain();
      const brain = engine as unknown as BrainEngine;
      await createSource(brain, 'rust', SOURCE);
      return { side: rustSide(brain), close: async () => { await brain.disconnect(); removeBrainDir(dir); } };
    },
  });
}

describe('the page purge\'s segment-text statements on every engine', () => {
  const results = new Map<string, Awaited<ReturnType<typeof play>>[]>();
  const closers: Array<() => Promise<void>> = [];

  beforeAll(async () => {
    pglite = new PGLiteEngine();
    await pglite.connect({ engine: 'pglite' } as never);
    await pglite.initSchema();
    for (const arm of arms) {
      const out: Awaited<ReturnType<typeof play>>[] = [];
      for (const c of CASES) {
        const { side, close } = await arm.open();
        closers.push(close);
        await build(side);
        out.push(await play(side, c.forms, c.chunkBytes));
      }
      results.set(arm.name, out);
    }
  }, 300_000);
  afterAll(async () => {
    for (const close of closers) await close();
    await pglite.disconnect();
  });

  const compare = (name: string) => {
    for (const [i, c] of CASES.entries()) {
      test(`${c.name}: ${name} returns, deletes and keeps what PGLite does`, () => {
        expect(results.get(name)![i]).toEqual(results.get('pglite')![i]!);
      });
    }
  };

  for (const [i, c] of CASES.entries()) {
    test(`${c.name}: PGLite keeps every named text and deletes only loose ones`, () => {
      const pglite = results.get('pglite')![i]!;
      const named = new Set([...PUBLISHED.flat(), ...OPEN_UPLOAD].map(hex));
      const kept = new Set(pglite.bytes.map(([sha]) => sha));
      for (const sha of named) expect(kept.has(sha)).toBe(true);
      expect(pglite.statements.flatMap(s => s.deleted).every(sha => !named.has(sha))).toBe(true);
      expect(pglite.statements.flatMap(s => s.deleted).length).toBeGreaterThan(0);
      if (c.chunkBytes < 1000) expect(pglite.statements.length).toBeGreaterThan(2);
    });
  }
  describe.skipIf(!process.env.DATABASE_URL)('Postgres against PGLite', () => compare('postgres'));
  describe.skipIf(!rustArmRequested())('the Rust store against PGLite', () => compare('rust'));
});
