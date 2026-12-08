/**
 * The unmanaged failback does not change when the managed failback is added (src/core/engine-swap/failback.ts,
 * docs/guides/engine-swap.md#failback).
 *
 * Authoring gate (docs/TESTING.md): (1) protects every user of an unmanaged brain: the failback plan (its JSON and its
 * CLI text), the failback record a run writes, and the CLI text of a run stay as they were before the managed failback
 * existed. (2) Fails when an unmanaged plan or record gains, loses or reorders a field, when the plan text changes by a
 * word, or when the managed failback's fields (`managed`, the managed plan lines) reach an unmanaged brain. (3)
 * test/engine-swap-failback.test.ts and test/engine-swap-failback-cli.test.ts check the behaviour; this file pins the
 * bytes. (4) Seam: the literals below were captured on the commit before the managed failback (8f6671e9ca) with the
 * time stamps, the plan hash, the home directory and the two long table lists masked; the lists are pinned by their
 * SHA-256, and a new table in the schema changes that hash on purpose.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { runEngineSwap } from '../src/commands/engine-swap.ts';
import { planFailback, runFailback } from '../src/core/engine-swap/failback.ts';
import { readSwapRecord } from '../src/core/engine-swap/record.ts';
import { openFailbackCliWorld, openFailbackWorld, openPglite, writeAfterSwap, type CliWorld, type FailbackWorld } from './helpers/failback-world.ts';
import { withEnv } from './helpers/with-env.ts';
import { sqlManagedExport } from './helpers/managed-failback-world.ts';

const sha = (v: unknown): string => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const mask = (v: unknown): unknown => JSON.parse(JSON.stringify(v).replace(/"\d{4}-\d\d-\d\dT[\d:.]+Z"/g, '"<t>"').replace(/"[0-9a-f]{16}"/g, '"<h>"'));

const TABLES_SHA = 'c1f697c1a7c049e578950f00bde124ebde93d2f49421a7716b2570ad0ffe5e23';
const FIELDS_SHA = '0bced5e0459bf18dbdafb54d9514cb1e23aa805933d6626292c00faa3721657d';
const LIMITS = [
  'The Rust store\'s shadow digests are written only by the seed and the follower; writes made after the swap do not update them, so failback never reads them.',
  'Files with no page are not listed by any Rust read call (listFiles is not served); their rows keep the state they had at the swap.',
  'No read call returns a fact\'s fence row, event type, dimension or attribution (facts.row_num, source_markdown_slug, event_type, dimension, value, value_hash, dim_status, attributed_to), so a fact added on Rust after the swap makes failback refuse by name.',
];
const PLAN_TEXT = [
  'Failback plan: rust -> pglite   plan <HASH>   (swap run 00000000-0000-4000-8000-00000000fc01)',
  'Pages: 1 changed, 0 added, 0 removed, 0 unchanged',
  'Facts: 0 added, 0 changed, 0 removed. Open loops: 0 added, 0 changed, 0 removed. Config keys: 0 added, 0 changed, 0 removed. Sources: 0 added, 0 changed, 0 removed.',
  'Accepted loss page_version_collapse: 1 (A page changed on Rust gets one new version on the old primary for all its Rust-side edits; the versions the Rust engine recorded are not copied.)',
  'Accepted loss new_row_ids: 0 (A page created on Rust after the swap gets a new row id on the old primary (facts, takes and files keep theirs).)',
  'Not carried by failback (no Rust read call returns it, or failback does not write it back), 190 table(s), kept as they were at the swap: <TABLES>',
  'Not carried fields (the pre-swap value is kept; a row made on Rust gets the column default): <FIELDS>',
  ...LIMITS.map(l => `Known limit: ${l}`),
  'Fingerprint rule (the probe\'s own rule, both directions): where the Postgres or PGLite engine\'s lower() or whitespace class differs from the Rust engine on some characters, the run stops only if a stored fact holds one; with no such character, any probe mismatch stops it. Stock Postgres differs on dozens of rare characters (for example U+0085, next line), so its probe always reports mismatches; a brain whose facts hold none of them is not affected.',
  'Writes go only to the fenced old primary, as the swap run; the Rust store is not changed and stays as a recovery point.',
  'Nothing was written.',
];
const RUN_ID = '00000000-0000-4000-8000-00000000fc01';

function cli(x: CliWorld, args: string[]): Promise<number> {
  const rust = Object.assign(Object.create(x.rust) as BrainEngine, { ownerRole: 'owner', ownerStats: () => ({ active: 0, queued: 0, connections: 0, inflightBytes: 0 }) });
  return withEnv({ GBRAIN_HOME: x.home }, () => runEngineSwap(['swap', ...args], {
    cliBrain: null, resolveBrain: () => 'host', env: {}, home: x.home, out: t => { x.out.push(t); }, err: () => undefined,
    writeError: e => { x.errors.push(e); return 1; },
    failback: { openPrimary: async () => x.primary, openRust: async () => rust, keepOpen: true, managedExport: sqlManagedExport,
      prober: async () => ({ effective_engine: 'pglite', database_path: join(x.home, 'old.pglite'), ok: true }), primaryInUse: async () => null },
  }));
}

describe('the unmanaged failback keeps its bytes', () => {
  describe('CLI plan, plan JSON, run text and record', () => {
    let x: CliWorld;
    beforeAll(async () => { x = await openFailbackCliWorld(RUN_ID); }, 120_000);
    afterAll(async () => { await x?.rust.disconnect().catch(() => undefined); await x?.primary.disconnect().catch(() => undefined); });

    test('--plan text, --plan --json, the run text and the record', async () => {
      expect(await cli(x, ['--to', 'pglite', '--plan'])).toBe(0);
      const text = x.out.join('\n');
      const hash = /plan ([0-9a-f]{16})/.exec(text)![1]!;
      const lists = /kept as they were at the swap: ([^\n]*)\nNot carried fields \(the pre-swap value is kept; a row made on Rust gets the column default\): ([^\n]*)\n/.exec(text)!;
      expect(sha(lists[1]!.split(', '))).toBe(TABLES_SHA);
      expect(sha(Object.fromEntries(lists[2]!.split(', ').reduce((m, f) => { const [t, c] = f.split('.'); (m.get(t!) ?? m.set(t!, []).get(t!)!).push(c!); return m; }, new Map<string, string[]>())))).toBe(FIELDS_SHA);
      expect(text.replace(hash, '<HASH>').replace(lists[1]!, '<TABLES>').replace(lists[2]!, '<FIELDS>').split('\n')).toEqual(PLAN_TEXT);

      x.out.length = 0;
      expect(await cli(x, ['--to', 'pglite', '--plan', '--json'])).toBe(0);
      const plan = JSON.parse(x.out.join('\n'));
      expect(Object.keys(plan)).toEqual(['run_id', 'target', 'plan_hash', 'pages', 'facts', 'open_loops', 'config', 'sources', 'losses', 'known_limits']);
      expect(Object.keys(plan.losses)).toEqual(['accepted', 'not_carried_tables', 'not_carried_fields']);
      expect(sha(plan.losses.not_carried_tables)).toBe(TABLES_SHA);
      expect(sha(plan.losses.not_carried_fields)).toBe(FIELDS_SHA);
      expect(plan.known_limits).toEqual(LIMITS);
      expect(plan.plan_hash).toBe(hash);

      x.out.length = 0;
      expect(await cli(x, ['--to', 'pglite', '--yes', '--expect', hash])).toBe(0);
      expect(x.out.join('\n').replace(hash, '<HASH>').replace(x.home, '<HOME>')).toBe(
        'Failback <HASH>: 1 page(s), 0 fact(s) copied back and verified.\nThe brain runs on the pglite engine again; the Rust store at <HOME>/.gbrain/shadow/pglite-abc/store is kept unchanged as a recovery point.');
      const record = readSwapRecord(join(x.home, '.gbrain', 'engine-swap', 'pglite-abc', 'run.json'))!;
      expect(JSON.stringify(mask({ ...record.failback, probe: { ...record.failback!.probe, database_path: '<p>' } }))).toBe(JSON.stringify({
        state: 'succeeded', plan_hash: '<h>', target: 'pglite', started_at: '<t>', updated_at: '<t>', error: null,
        copy: { pages: 1, facts: 0, open_loops: 0, config: 0, sources: 0, at: '<t>' },
        verify: { ok: true, mismatches: 0, fingerprint: 'pass', at: '<t>' },
        probe: { effective_engine: 'pglite', database_path: '<p>', ok: true, at: '<t>' },
      }));
    }, 120_000);
  });

  describe('core plan and record with pages, facts, a loop and a key changed on Rust', () => {
    let w: FailbackWorld;
    beforeAll(async () => {
      w = await openFailbackWorld({ name: 'PGLite', previous: { key: 'failback-pglite', engine: 'pglite', database_path: '/brains/old.pglite' }, open: openPglite });
    }, 120_000);
    afterAll(async () => { await w?.close(); });

    test('the plan and the record', async () => {
      await writeAfterSwap(w.rust);
      const plan = await withEnv({ GBRAIN_HOME: w.home }, () => planFailback(w.deps));
      const { not_carried_tables: tables, not_carried_fields: fields, ...losses } = plan.losses;
      expect([sha(tables), sha(fields)]).toEqual([TABLES_SHA, FIELDS_SHA]);
      expect(Object.keys(plan)).toEqual(['run_id', 'target', 'plan_hash', 'pages', 'facts', 'open_loops', 'config', 'sources', 'losses', 'known_limits']);
      expect(mask({ ...plan, losses })).toEqual({
        run_id: '00000000-0000-4000-8000-00000000fb01', target: 'pglite', plan_hash: '<h>',
        pages: { changed: 1, added: 1, removed: 1, unchanged: 1 }, facts: { add: 0, change: 1, remove: 0 }, open_loops: { add: 1, change: 0, remove: 0 },
        config: { add: 0, change: 1, remove: 0 }, sources: { add: 0, change: 0, remove: 0 },
        losses: { accepted: [
          { name: 'page_version_collapse', count: 1, detail: 'A page changed on Rust gets one new version on the old primary for all its Rust-side edits; the versions the Rust engine recorded are not copied.' },
          { name: 'new_row_ids', count: 1, detail: 'A page created on Rust after the swap gets a new row id on the old primary (facts, takes and files keep theirs).' },
        ] },
        known_limits: LIMITS,
      });
      const done = await withEnv({ GBRAIN_HOME: w.home }, () => runFailback(w.deps, plan.plan_hash));
      expect(Object.keys(done)).toEqual(['version', 'run_id', 'plan_hash', 'policy_hash', 'brain', 'rust_store', 'shadow_dir', 'state', 'started_at', 'updated_at', 'switch', 'error', 'failback']);
      expect(JSON.stringify(mask(done.failback))).toBe(JSON.stringify({
        state: 'succeeded', plan_hash: '<h>', target: 'pglite', started_at: '<t>', updated_at: '<t>', error: null,
        copy: { pages: 3, facts: 1, open_loops: 1, config: 1, sources: 0, at: '<t>' },
        verify: { ok: true, mismatches: 0, fingerprint: 'pass', at: '<t>' },
        probe: { effective_engine: 'pglite', database_path: '/brains/old.pglite', ok: true, at: '<t>' },
      }));
    }, 120_000);
  });
});
