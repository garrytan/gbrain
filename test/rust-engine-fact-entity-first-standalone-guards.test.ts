/**
 * GST-5943 / #11283: source-bound candidates reach the existing typed readers before policy work.
 * Standalone81/83/85: no typed unslotted member exists. SQL arms exercise the retained raw unslotted caller;
 * native exercises its denied-only early return, NOT unsupported positive raw SQL. No native refusal counts as parity.
 * Real populated PGLite, opt-in en_US Postgres and source-matched native arms; no accepted refusal or tally changes.
 * The observing proxy delegates every call to the real engine. It observes arguments, not replacement answers.
 * Fact eligibility stays exactly master's pool policy: quarantine/rederive/private/visibility remain enforced;
 * archived sources remain readable when explicitly scoped (the facts policy has no archive exclusion).
 */
import { expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { laterRetractions, readSlotRows, readUnslottedTransitionRows, type FactCandidate, type FactPoolScope } from '../src/core/search/fact-relevance.ts';
import { createSource, archiveSource, type ParityBackend } from './engine-parity/harness.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { openRustBrain, removeBrainDir, rustArmRequested } from './engine-parity/rust-arm.ts';
import { testBackends } from './helpers/test-backends.ts';

const backends: ParityBackend[] = [...testBackends(), ...(rustArmRequested() ? ['rust' as const] : [])];
const ENTITY = 'people/alice-example';
const scope: FactPoolScope = { sourceIds: ['default'], worldOnly: true, excludePrivate: true };
const page = (frontmatter: Record<string, unknown> = {}) => ({ type: 'note' as const, title: 'Guard fixture', compiled_truth: 'body', frontmatter });
const pair = (source_id = 'default', entity_slug = ENTITY) => ({ source_id, entity_slug });
const slot = (source_id = 'default', entity_slug = ENTITY) => ({ ...pair(source_id, entity_slug), dimension: 'location' });
const text = (rows: Array<{ fact: string }>) => rows.map(r => r.fact);

async function onArm(backend: ParityBackend, run: (engine: BrainEngine) => Promise<void>): Promise<void> {
  if (backend === 'rust') {
    const opened = await openRustBrain();
    try { await run(opened.engine); }
    finally { try { await opened.engine.disconnect(); } finally { removeBrainDir(opened.dir); } }
  } else if (backend === 'postgres') {
    const opened = await isolatedPersistencePostgres(process.env.DATABASE_URL!, 'instance', 2, { collation: 'en_US' });
    try { await run(opened.engine); } finally { await opened.close(); }
  } else {
    const engine = new PGLiteEngine();
    try { await engine.connect({ engine: 'pglite' }); await engine.initSchema(); await run(engine); }
    finally { await engine.disconnect(); }
  }
}

async function fact(engine: BrainEngine, sourceId: string, slug: string, factText: string, extra: Partial<Parameters<BrainEngine['insertFacts']>[0][number]> = {}) {
  const result = await engine.insertFacts([{
    fact: factText, entity_slug: ENTITY, kind: 'fact', visibility: 'world',
    source: 'cli:extract-conversation-facts:guards', valid_from: new Date('2026-02-01T00:00:00Z'),
    source_markdown_slug: slug, row_num: factText.includes('moved') ? 2 : factText.includes('cancelled') ? 3 : 1, ...extra,
  }], { source_id: sourceId });
  expect(result.ids).toHaveLength(1);
  return result.ids[0]!;
}

for (const backend of backends) {
  test(`${backend}: source-isolated caller arguments before both existing typed readers`, async () => {
    await onArm(backend, async engine => {
      await createSource(engine, backend, 'other');
      const seeds: FactCandidate[] = [];
      for (const sourceId of ['default', 'other']) {
        const id = await fact(engine, sourceId, 'notes/slot', 'Alice launch is scheduled', { dimension: 'location', value: 'Portland' });
        await fact(engine, sourceId, 'notes/transition', 'Alice moved to Seattle');
        await fact(engine, sourceId, 'notes/cue', 'Alice launch was cancelled', { valid_from: new Date('2026-03-01T00:00:00Z') });
        const rows = await engine.listPooledFactRows({ ...scope, sourceIds: [sourceId] }, undefined, [id]);
        expect(rows).toHaveLength(1);
        seeds.push({ ...rows[0]!, id: Number(rows[0]!.id), entity: true,
          claim_metric: rows[0]!.claim_metric ?? null, claim_period: rows[0]!.claim_period ?? null });
      }
      const calls: Record<string, string[][]> = { listSlotRows: [], listCallOffCueFacts: [] };
      const rawQueries: string[] = [];
      const observed = new Proxy(engine, {
        get(target, prop) {
          if (prop === 'listSlotRows') return (...args: Parameters<BrainEngine['listSlotRows']>) => {
            calls.listSlotRows!.push(args[1].map(r => r.source_id)); return target.listSlotRows(...args);
          };
          if (prop === 'executeRaw') return (...args: Parameters<BrainEngine['executeRaw']>) => {
            rawQueries.push(args[0]); return target.executeRaw(...args);
          };
          if (prop === 'listCallOffCueFacts') return (...args: Parameters<BrainEngine['listCallOffCueFacts']>) => {
            calls.listCallOffCueFacts!.push(args[1].map(r => r.source_id)); return target.listCallOffCueFacts(...args);
          };
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const slots = await readSlotRows(observed, scope, [slot(), slot('other')]);
      expect(text(slots)).toEqual(['Alice launch is scheduled']);
      if (backend !== 'rust') {
        expect(text(await readUnslottedTransitionRows(observed, scope, [pair(), pair('other')]))).toEqual(['Alice moved to Seattle']);
        expect(rawQueries).toHaveLength(1);
        expect(rawQueries[0]).toContain('AS MATERIALIZED');
      }
      const retractions = await laterRetractions(observed, scope, seeds);
      expect(text(retractions.get(seeds[0]!.id) ?? [])).toEqual(['Alice launch was cancelled']);
      expect(retractions.has(seeds[1]!.id)).toBe(false);
      expect(await readSlotRows(observed, scope, [slot('other')])).toEqual([]);
      expect(await readUnslottedTransitionRows(observed, scope, [pair('other')])).toEqual([]);
      expect((await laterRetractions(observed, scope, [seeds[1]!])).size).toBe(0);
      console.log(`[fact guards] ${backend}: populated allowed+denied outputs verified; dispatch=${JSON.stringify(calls)}`);
      expect(calls).toEqual({ listSlotRows: [['default']], listCallOffCueFacts: [['default']] });
      expect(rawQueries).toHaveLength(backend === 'rust' ? 0 : 1);
      expect(slots.map(r => r.value)).toEqual(['Portland']);
    });
  }, 120000);

  test(`${backend}: both typed providers preserve quarantine, rederive, visibility, pair and archive policy`, async () => {
    await onArm(backend, async engine => {
      await createSource(engine, backend, 'other');
      const ids: Record<string, number> = {};
      for (const state of ['public', 'quarantine', 'private', 'marked']) {
        const slug = `notes/${state}`;
        await engine.putPage(slug, page(state === 'quarantine' ? { quarantine: { reason: 'guard' } } : state === 'private' ? { visibility: 'private' } : {}));
        ids[state] = await fact(engine, 'default', slug, `Alice ${state} slot`, { dimension: 'location', value: state });
        await fact(engine, 'default', `${slug}/transition`, `Alice moved to ${state}`, { source_markdown_slug: slug });
        await fact(engine, 'default', `${slug}/cue`, `Alice ${state} launch cancelled`, { source_markdown_slug: slug });
      }
      await fact(engine, 'default', 'notes/private-fact', 'Alice private-visibility slot', { dimension: 'location', value: 'private-fact', visibility: 'private' });
      await fact(engine, 'default', 'notes/private-transition', 'Alice moved to private-visibility', { visibility: 'private' });
      await fact(engine, 'default', 'notes/private-cue', 'Alice private-visibility launch cancelled', { visibility: 'private' });
      const markedId = await engine.readPageIdInSource('notes/marked', 'default');
      expect(markedId).not.toBeNull();
      await engine.markNeedsRederive('pages', [String(markedId)], 'default', null, 'input_purged', []);
      await fact(engine, 'default', 'notes/cross-pair', 'Decoy moved to cross-pair', { entity_slug: 'people/bob-example' });
      await fact(engine, 'other', 'notes/other', 'Other moved to elsewhere');
      expect(text(await engine.listSlotRows(scope, [slot(), slot('other')]))).toEqual(['Alice public slot']);
      if (backend !== 'rust') expect(text(await readUnslottedTransitionRows(engine, scope, [pair(), pair('other', 'people/bob-example')], { limit: 1 }))).toEqual(['Alice moved to public']);
      expect(text(await engine.listCallOffCueFacts(scope, [pair(), pair('other')]))).toEqual(['Alice public launch cancelled']);
      const local = { ...scope, worldOnly: false, excludePrivate: false };
      expect(text(await engine.listSlotRows(local, [slot()])).sort()).toEqual(['Alice private slot', 'Alice private-visibility slot', 'Alice public slot']);
      await fact(engine, 'other', 'notes/archive-slot', 'Other archived slot', { dimension: 'location', value: 'archive' });
      await fact(engine, 'other', 'notes/archive-cue', 'Other archived launch cancelled');
      await archiveSource(engine, backend, 'other');
      const archivedScope = { ...scope, sourceIds: ['other'] };
      expect(text(await engine.listSlotRows(archivedScope, [slot('other')]))).toEqual(['Other archived slot']);
      expect(text(await engine.listCallOffCueFacts(archivedScope, [pair('other')]))).toEqual(['Other archived launch cancelled']);
      if (backend !== 'rust') expect(text(await readUnslottedTransitionRows(engine, archivedScope, [pair('other')]))).toEqual(['Other moved to elsewhere']);
      console.log(`[fact guards] ${backend}: nonempty visible control; quarantine/private/rederive/visibility/paired source excluded; explicit archived source retained as master`);
    });
  }, 120000);
}
