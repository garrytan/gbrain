/**
 * Engine parity: the served checkpoint, repair-cursor, purge-failure and fence-census writers keep a JSON object that
 * holds serde_json's reserved RawValue name as a key.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  1. Contract: writeOpCheckpointRecords, writeRepairCursor, recordPurgeFailureRecord, writeFenceScanRecord and
 *     upsertFenceCandidatePart store the record they are given as PGLite and Postgres store it: the call succeeds,
 *     the served read returns the record unchanged, and a reopen reads the same; a repeated purge failure merges its
 *     counters into the stored record; a second candidate part keeps the first.
 *  2. Regression: a Rust decoder that reads the incoming record, or the stored record the next write merges into,
 *     through serde_json's generic Value visitor. An object whose first key is `$serde_json::private::RawValue` is
 *     then re-parsed (`"0"` silently becomes the number 0) or refused (`"not JSON"` and an object value: invalid_argument).
 *  3. Why existing coverage misses it: op-checkpoint, retention-purge-direct and doctor-fence-census write plain
 *     records; none puts the reserved name anywhere in a record.
 *  4. Seam: none. Real engines; each record is read back through its served read member.
 *
 * Red tests only: the fix waits for a ruling. Each case is meant to be red on the Rust arm and green on PGLite and
 * Postgres. A failure message lists every variant that diverged ("zero" is the silent rewrite, "notjson" and
 * "object" the refusals). writeRepairCursor is a Part 7b member (gbrain#11510): it is exercised here only through
 * engine.writeRepairCursor and engine.readRepairCursor.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { CandidateRecord, FileFinding, PageFinding, ScanRecord } from '../../src/core/fence-repair/census-store.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { judge, type Item, PLACEMENTS, type Placement, runItems, VALUES, withReopenStore } from './part8-writers-prereq-fixtures.ts';
import { parityArms } from './harness.ts';

const { parityTest } = parityArms(testBackends());

/** Run `items` through a file-backed reopen, check every probe against `wanted`, and return the observations for the cross-arm comparison. */
async function check(engine: BrainEngine, items: readonly Item[], wanted: Map<string, unknown>, unique: readonly string[] = []) {
  const probes = await runItems(engine, items);
  expect(judge(probes, (label) => wanted.get(label))).toEqual([]);
  // A per-brain id (the source incarnation) is masked so the arms can be compared.
  return unique.length === 0 ? probes : JSON.parse(unique.reduce((text, id) => text.replaceAll(id, '<id>'), JSON.stringify(probes))) as typeof probes;
}

for (const p of PLACEMENTS) {
  parityTest(`writeOpCheckpointRecords keeps a reserved key (${p.name}) in the record, and after a reopen`, { methods: ['writeOpCheckpointRecords', 'readOpCheckpointDoc', 'readOpCheckpointRecord', 'reconnect', 'connect', 'disconnect'], timeout: 120000 },
    async (_engine, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
      const wanted = new Map<string, unknown>();
      const items: Item[] = VALUES.map(([label, value]) => {
        const record = p.make(value);
        wanted.set(label, record);
        return { label, write: () => engine.writeOpCheckpointRecords('p8wb-ops', [{ fingerprint: `fp-${label}`, record }]), read: () => engine.readOpCheckpointDoc('p8wb-ops', `fp-${label}`) };
      });
      // The keyed read returns the stored `[record]` array the doc read takes its first element from.
      const keyed = VALUES.map(([label]): Item => ({ label: `${label} (keyed read)`, write: async () => undefined,
        read: async () => ((await engine.readOpCheckpointRecord('p8wb-ops', `fp-${label}`))?.completed_keys as unknown[] | undefined)?.[0] }));
      for (const [label] of VALUES) wanted.set(`${label} (keyed read)`, wanted.get(label));
      return check(engine, [...items, ...keyed], wanted);
    }));

  parityTest(`writeRepairCursor keeps a reserved key (${p.name}) in the cursor record, and after a reopen`, {
    methods: ['writeRepairCursor', 'readRepairCursor', 'readOpCheckpointDoc', 'reconnect', 'connect', 'disconnect'], timeout: 120000,
  }, async (_engine, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
    const wanted = new Map<string, unknown>();
    const items: Item[] = [];
    for (const [label, value] of VALUES) {
      const record = p.make(value);
      wanted.set(label, [record]);
      wanted.set(`${label} (checkpoint doc)`, record);
      items.push({ label, write: () => engine.writeRepairCursor(`fp-${label}`, record), read: () => engine.readRepairCursor(`fp-${label}`) });
      items.push({ label: `${label} (checkpoint doc)`, write: async () => undefined, read: () => engine.readOpCheckpointDoc('repair', `fp-${label}`) });
    }
    return check(engine, items, wanted);
  }));

  parityTest(`recordPurgeFailureRecord keeps a reserved key (${p.name}) in the first record and in the repeat merge, and after a reopen`, {
    methods: ['recordPurgeFailureRecord', 'readOpCheckpointDoc', 'reconnect', 'connect', 'disconnect'], timeout: 120000,
  }, async (_engine, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
    const wanted = new Map<string, unknown>();
    const items: Item[] = [];
    for (const [label, value] of VALUES) {
      const key = JSON.stringify(['default', `notes/p8wb-${label}`, '1']);
      const doc = { ...p.make(value), source_id: 'default', slug: `notes/p8wb-${label}`, deleted_us: '1', failures: 1, code: 'c1', reason: 'r1', failed_at: 'T1', version: 'v1' };
      const row = (n: number) => ({ op: 'purge-deleted-park', key, first: JSON.stringify([doc]), code: `c${n}`, reason: `r${n}`, failedAt: `T${n}`, version: `v${n}` });
      wanted.set(label, doc);
      wanted.set(`${label} (repeat)`, { ...doc, failures: 2, code: 'c2', reason: 'r2', failed_at: 'T2', version: 'v2' });
      items.push({ label, write: () => engine.recordPurgeFailureRecord(row(1)), again: () => engine.recordPurgeFailureRecord(row(2)), read: () => engine.readOpCheckpointDoc('purge-deleted-park', key) });
    }
    return check(engine, items, wanted);
  }));
}

/** A scan record whose census and pages states carry the placement, so each placement sits at the record root or nested in it. */
function scanRecord(p: Placement, value: unknown, source: { id: string; incarnation: string }): ScanRecord {
  return { ...p.make(value), version: 1, source_id: source.id, incarnation: source.incarnation, rules: '1.1', pages: { done: true }, files: null,
    census: { complete: true, fresh_at: null, checked_at: '2026-11-19T00:00:00.000Z' } } as unknown as ScanRecord;
}
const pageFinding = (extra: Record<string, unknown>, id: number) => ({ ...extra, tier: 'deterministic', reasons: ['missing_close'],
  location: { fence: 'facts', section: 'compiled_truth', rows: [1], columns: [], line: null }, sha256: 'a'.repeat(64), page_id: id,
  updated_at: '2026-11-19T00:00:00.000Z', content_hash: null, source_path: null }) as unknown as PageFinding;
const fileFinding = (extra: Record<string, unknown>, path: string) => ({ ...extra, tier: 'resolver', reasons: ['bad_row'],
  location: { fence: 'takes', section: 'timeline', rows: [], columns: [], line: 3 }, sha256: 'b'.repeat(64), path, mtime_ms: 1000 }) as unknown as FileFinding;

for (const p of PLACEMENTS) {
  parityTest(`writeFenceScanRecord keeps a reserved key (${p.name}) in the scan record, and after a reopen`, {
    methods: ['listFenceCensusSources', 'writeFenceScanRecord', 'readFenceScanRecord', 'reconnect', 'connect', 'disconnect'], timeout: 120000,
  }, async (_engine, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
    const [source] = await engine.listFenceCensusSources(null);
    const wanted = new Map<string, unknown>();
    const items: Item[] = VALUES.map(([label, value]) => {
      const record = scanRecord(p, value, source!);
      wanted.set(label, record);
      return { label, write: () => engine.writeFenceScanRecord('fence-scan', `fp-${label}`, record), read: () => engine.readFenceScanRecord('fence-scan', `fp-${label}`) };
    });
    return check(engine, items, wanted, [source!.incarnation]);
  }));

  parityTest(`upsertFenceCandidatePart keeps a reserved key (${p.name}) in the finding, beside a second part, and after a reopen`, {
    methods: ['listFenceCensusSources', 'upsertFenceCandidatePart', 'listFenceCandidateRecords', 'reconnect', 'connect', 'disconnect'], timeout: 120000,
  }, async (_engine, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
    const [source] = await engine.listFenceCensusSources(null);
    const op = 'fence-candidate';
    const ids = (key: string) => ({ sourceId: source!.id, incarnation: source!.incarnation, key });
    const fp = (key: string) => `${source!.id}:${source!.incarnation}:${key}`;
    const wanted = new Map<string, unknown>();
    const items: Item[] = [];
    for (const [label, value] of VALUES) {
      const base = { version: 1, source_id: source!.id, incarnation: source!.incarnation };
      // The reserved finding is written first and a plain part second, then the other way round: the second write
      // merges into the stored record, which holds the reserved key.
      const pageKey = `${label}-page.md`;
      const fileKey = `${label}-file.md`;
      const page = pageFinding(p.make(value), 7);
      const file = fileFinding(p.make(value), fileKey);
      wanted.set(pageKey, { ...base, key: pageKey, page, file: fileFinding({}, pageKey) });
      wanted.set(fileKey, { ...base, key: fileKey, page: pageFinding({}, 8), file });
      const readOne = (key: string) => async () => (await engine.listFenceCandidateRecords(op)).find((r: CandidateRecord) => r.key === key);
      items.push({ label: pageKey, read: readOne(pageKey), write: async () => {
        await engine.upsertFenceCandidatePart(op, fp(pageKey), ids(pageKey), 'page', page);
        await engine.upsertFenceCandidatePart(op, fp(pageKey), ids(pageKey), 'file', fileFinding({}, pageKey));
      } });
      items.push({ label: fileKey, read: readOne(fileKey), write: async () => {
        await engine.upsertFenceCandidatePart(op, fp(fileKey), ids(fileKey), 'file', file);
        await engine.upsertFenceCandidatePart(op, fp(fileKey), ids(fileKey), 'page', pageFinding({}, 8));
      } });
    }
    return check(engine, items, wanted, [source!.incarnation]);
  }));
}
