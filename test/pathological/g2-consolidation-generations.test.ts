/**
 * GBRA-161 PR 2 (B-17, #6023): the dream consolidate phase publishes through the generation primitive. A cluster whose
 * typed claims tie at one instant is held (`generation_held`, reason `tie`) with nothing written; a strict
 * chronological chain records each member's before-state, and `gbrain repair generations --kind consolidation --mode
 * restore` reopens it. PGLite; Postgres when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { runPhaseConsolidate } from '../../src/core/cycle/phases/consolidate.ts';
import { consolidationAdapter, factPreimages } from '../../src/core/generations/adapters/fact-rows.ts';
import type { GenerationsSelection } from '../../src/core/generations/repair.ts';
import { generationHeldCheck } from '../../src/commands/doctor/checks/generations.ts';
import { resolveRepairScope, type RepairResult } from '../../src/core/repair/core.ts';
import { repairRunner } from '../../src/core/repair/registry.ts';
import { handleToolCall } from '../../src/mcp/server.ts';
import { operationsByName } from '../../src/core/operations.ts';
import { managedPersistenceEnabled } from '../../src/core/persistence/ownership.ts';
import { _resetWriteThroughCacheForTest } from '../../src/core/write-through.ts';
import { isolatedSharedSkillsEngine } from '../helpers/shared-skills-engine.ts';
import { withEnv } from '../helpers/with-env.ts';
import { managedBrain, pathologicalArms } from './harness.ts';

const SLUG = 'companies/probe-example';
const VECTOR = '[' + [1, ...Array(1535).fill(0)].join(',') + ']';

async function withBrain(databaseUrl: string | undefined, run: (engine: BrainEngine) => Promise<void>): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-g2c-'));
  try {
    await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      _resetWriteThroughCacheForTest();
      const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
      try {
        expect(await managedPersistenceEnabled(engine)).toBe(false);
        await engine.executeRaw("INSERT INTO pages(slug,type,title) VALUES($1,'company','Probe Example') ON CONFLICT DO NOTHING", [SLUG]);
        await run(engine);
      } finally { await close(); }
    });
  } finally { rmSync(home, { recursive: true, force: true }); }
}

async function withManagedBrain(databaseUrl: string | undefined, run: (engine: BrainEngine) => Promise<void>): Promise<void> {
  await managedBrain(async ({ engine, ctx }) => {
    expect(await managedPersistenceEnabled(engine)).toBe(true);
    await operationsByName.put_page.handler(ctx, { slug: SLUG, content: '---\ntype: company\ntitle: Probe Example\n---\n\nA company.' });
    await run(engine);
  }, { databaseUrl });
}

async function seed(engine: BrainEngine, fact: string, at: string, claim?: { metric: string; unit: string; period: string; value: number }): Promise<number> {
  const [row] = await engine.executeRaw<{ id: number }>(
    `INSERT INTO facts(source_id,entity_slug,fact,kind,source,visibility,valid_from,confidence,embedding,embedded_at,embedding_model,embedded_text_hash,
       claim_metric,claim_unit,claim_period,claim_value)
     VALUES('default',$1,$2,'fact','synthetic fixture','world',$3::timestamptz,0.9,$4::vector,$3::timestamptz,'openai:text-embedding-3-large',md5($2),$5,$6,$7,$8)
     RETURNING id`, [SLUG, fact, at, VECTOR, claim?.metric ?? null, claim?.unit ?? null, claim?.period ?? null, claim?.value ?? null]);
  return Number(row.id);
}

const facts = (engine: BrainEngine) => engine.executeRaw<{ id: number; valid_until: string | null; consolidated: boolean; into: number | null }>(
  'SELECT id::int AS id, valid_until::text AS valid_until, consolidated_at IS NOT NULL AS consolidated, consolidated_into::int AS "into" FROM facts ORDER BY id');

async function repair(engine: BrainEngine, selection: GenerationsSelection, expectHash?: string): Promise<RepairResult> {
  const scope = await resolveRepairScope(engine, 'default');
  const quiet = { info: () => {}, warn: () => {}, error: () => {} };
  return (await repairRunner(engine, { apply: expectHash !== undefined, noEmbed: true, logger: quiet })).run('generations', scope,
    { explicit: true, sourceFlag: 'default', generations: selection, ...(expectHash ? { expect: expectHash } : {}) });
}

beforeAll(() => configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: {} }));
afterAll(() => resetGateway());

for (const { backend, databaseUrl } of pathologicalArms()) {
  describe(`GBRA-161 PR 2 consolidation generations (${backend})`, () => {
    test('#6023: a same-instant tie is held as generation_held tie with nothing written', async () => {
      await withBrain(databaseUrl, async engine => {
        const claim = { metric: 'deposit_amount', unit: 'USD', period: '2026-01-01' };
        const a = await seed(engine, 'The deposit amount was initially reported as $100,000.', '2026-01-01T00:00:00Z', { ...claim, value: 100000 });
        const b = await seed(engine, 'Correction: the deposit amount is $82,000.', '2026-01-01T00:00:00Z', { ...claim, value: 82000 });
        await engine.executeRaw(`INSERT INTO facts(source_id,entity_slug,fact,kind,source,visibility,valid_from)
          VALUES('default',$1,'A separate invoice has not been approved.','fact','synthetic fixture','world','2026-01-01T00:00:00Z')`, [SLUG]);
        await runPhaseConsolidate(engine, {});
        expect((await facts(engine)).slice(0, 2)).toEqual([{ id: a, valid_until: null, consolidated: false, into: null }, { id: b, valid_until: null, consolidated: false, into: null }]);
        const held = await engine.executeRaw<{ owner_key: string; held_reason: string }>(
          "SELECT owner_key, held_reason FROM derived_generations WHERE kind='consolidation' AND state='held'");
        expect(held).toEqual([{ owner_key: `entity:${SLUG}:cluster:${a},${b}`, held_reason: 'tie' }]);
        expect((await generationHeldCheck(engine, ['default'])).status).toBe('warn');
        await runPhaseConsolidate(engine, {});
        expect(await engine.executeRaw("SELECT 1 FROM derived_generations WHERE kind='consolidation'")).toHaveLength(1);
      });
    }, 120_000);

    // #13216: on a managed brain the preview listed the chain and the apply then refused it.
    for (const [kind, brain] of [['an unmanaged', withBrain], ['a managed', withManagedBrain]] as const) test(`a strict chain records each member before-state and repair generations restore reopens it on ${kind} brain`, async () => {
      await brain(databaseUrl, async engine => {
        await engine.setConfig('facts.dedup_veto', 'off'); // these claims differ in words, which by default keeps them apart (#13216)
        const claim = (where: string) => `Acme-example reports steady recurring revenue growth in its ${where}.`;
        const managed = await managedPersistenceEnabled(engine);
        // Only the raw fixture rows bypass the managed writer; the phase and the repair run on the brain as it was opened.
        if (managed) await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
        const ids = [await seed(engine, claim('board deck'), '2026-01-15T00:00:00Z'), await seed(engine, claim('investor letter'), '2026-04-12T00:00:00Z'), await seed(engine, claim('call notes'), '2026-07-08T00:00:00Z')];
        if (managed) await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
        const result = await runPhaseConsolidate(engine, {});
        expect(result.details.facts_consolidated).toBe(3);
        const closed = await facts(engine);
        expect(closed.map(row => [row.valid_until !== null, row.consolidated])).toEqual([[true, true], [true, true], [false, true]]);
        const selection: GenerationsSelection = { kind: 'consolidation', mode: 'restore', key: `entity:${SLUG}:cluster:${ids.join(',')}` };
        const preview = await repair(engine, selection);
        expect(preview.listing).toEqual([{ item: `default:${selection.key}`, class: 'restore', detail: 'generation 2 back to 1: revive 3, retire 0' }]);
        expect((await repair(engine, selection, preview.preview_hash)).outcomes).toEqual({ restored: 1 });
        expect(await facts(engine)).toEqual(ids.map(id => ({ id, valid_until: null, consolidated: false, into: null })));
        await runPhaseConsolidate(engine, {});
        expect(await facts(engine)).toEqual(ids.map(id => ({ id, valid_until: null, consolidated: false, into: null })));
      });
    }, 120_000);

    // #13216: the upgrade notice sends people to this restore, so it must never undo what the user did since.
    const claim = (where: string) => `Acme-example reports steady recurring revenue growth in its ${where}.`;
    for (const [kind, brain] of [['an unmanaged', withBrain], ['a managed', withManagedBrain]] as const) for (const [what, act] of [
      ['forgot', (engine, [closed]) => handleToolCall(engine, 'forget', { id: String(closed), reason: 'the user asked' })],
      ['corrected', (engine, ids) => handleToolCall(engine, 'remember', { fact: 'Acme-example reports falling revenue.', replaces: String(ids[2]), entity: SLUG, provenance: 'the user said so' })],
      ['purged', async (engine, [closed]) => {
        const dry = await handleToolCall(engine, 'purge_fact', { id: closed, dry_run: true }) as { confirm_token: string; expected_revision: string };
        await handleToolCall(engine, 'purge_fact', { id: closed, confirm: dry.confirm_token, expected_revision: dry.expected_revision, request_id: randomUUID() });
      }],
    ] as ReadonlyArray<readonly [string, (engine: BrainEngine, ids: number[]) => Promise<unknown>]>) for (const when of ['before', 'after'] as const) test(`restore on ${kind} brain leaves a fact the user ${what} ${when} the preview as it is`, async () => {
      await brain(databaseUrl, async engine => {
        await engine.setConfig('facts.dedup_veto', 'off');
        const managed = await managedPersistenceEnabled(engine);
        if (managed) await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
        const ids = [await seed(engine, claim('board deck'), '2026-01-15T00:00:00Z'), await seed(engine, claim('investor letter'), '2026-04-12T00:00:00Z'), await seed(engine, claim('call notes'), '2026-07-08T00:00:00Z')];
        if (managed) await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
        await runPhaseConsolidate(engine, {});
        const all = () => engine.executeRaw('SELECT id::int AS id, fact, expired_at::text AS expired_at, valid_until::text AS valid_until, superseded_by::int AS superseded_by, consolidated_into::int AS "into" FROM facts ORDER BY id');
        const merged = await all();
        const selection: GenerationsSelection = { kind: 'consolidation', mode: 'restore', key: `entity:${SLUG}:cluster:${ids.join(',')}` };
        if (when === 'before') await act(engine, ids);
        const preview = await repair(engine, selection);
        if (when === 'after') await act(engine, ids);
        const after = await all();
        expect(after).not.toEqual(merged);
        expect((await repair(engine, selection, preview.preview_hash)).outcomes ?? {}).not.toHaveProperty('restored');
        expect(await all()).toEqual(after);
      });
    }, 120_000);

    // The fact itself stays, so only the withdrawal and purge ledgers tell that its claim was forgotten.
    for (const [kind, brain] of [['an unmanaged', withBrain], ['a managed', withManagedBrain]] as const) for (const [what, why, act] of [
      ['made private', 'edited_since', (engine, [id]) => engine.executeRaw("UPDATE facts SET visibility = 'private' WHERE id = $1", [id])],
      ['on record as withdrawn', 'withdrawn', (engine, [id]) => engine.executeRaw(`INSERT INTO fact_withdrawals(source_id,visibility,subject,fact_hash)
        SELECT source_id, visibility, entity_slug, gbrain_fact_fingerprint(fact) FROM facts WHERE id = $1`, [id])],
      ['purged with another page', 'purged', async (engine, [id]) => {
        await engine.putPage('notes/second-example', { type: 'note', title: 'Second Example', compiled_truth: 'Notes.', timeline: '', frontmatter: {} });
        const copy = await seed(engine, claim('board deck'), '2026-01-15T00:00:00Z');
        await engine.executeRaw("UPDATE facts SET source_markdown_slug = 'notes/second-example' WHERE id = $1", [copy]);
        return async () => {
          await handleToolCall(engine, 'delete_page', { slug: 'notes/second-example', purge: true, force: true });
          expect(await engine.executeRaw('SELECT id::int AS id FROM facts WHERE id = ANY($1::bigint[])', [[id, copy]])).toEqual([{ id }]);
        };
      }],
    ] as ReadonlyArray<readonly [string, string, (engine: BrainEngine, ids: number[]) => Promise<unknown>]>) test(`on ${kind} brain a group with a fact ${what} since is listed as refused, and the group after it is restored`, async () => {
      await brain(databaseUrl, async engine => {
        await engine.setConfig('facts.dedup_veto', 'off');
        const managed = await managedPersistenceEnabled(engine);
        const raw = async (run: () => Promise<unknown>) => {
          if (managed) await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
          await run();
          if (managed) await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
        };
        const sales = [1, 2, 3].map(n => ({ at: `2026-0${n}-15T00:00:00Z`, claim: { metric: 'mrr', unit: 'USD', period: 'monthly', value: n } }));
        const ids: number[] = [], other: number[] = [];
        await raw(async () => {
          for (const [i, where] of ['board deck', 'investor letter', 'call notes'].entries()) ids.push(await seed(engine, claim(where), `2026-0${i + 1}-15T00:00:00Z`));
          for (const row of sales) other.push(await seed(engine, `Monthly revenue is ${row.claim.value}.`, row.at, row.claim));
        });
        await runPhaseConsolidate(engine, {});
        expect((await facts(engine)).filter(row => row.consolidated)).toHaveLength(6);
        let then: unknown;
        await raw(async () => { then = await act(engine, ids); });
        if (typeof then === 'function') await then();
        const before = await facts(engine);
        const selection: GenerationsSelection = { kind: 'consolidation', mode: 'restore', since: '2026-01-01T00:00:00.000Z' };
        const preview = await repair(engine, selection);
        expect(preview.listing!.filter(entry => entry.detail!.includes('refused')).map(entry => [entry.item, entry.detail!.split('refused: ')[1]])).toEqual([[`default:entity:${SLUG}:cluster:${ids.join(',')}`, `fact:${ids[0]}: ${why}`]]);
        expect((await repair(engine, selection, preview.preview_hash)).outcomes).toEqual({ refused: 1, restored: 1 });
        const now = await facts(engine);
        expect(now.filter(row => ids.includes(row.id))).toEqual(before.filter(row => ids.includes(row.id)));
        expect(now.filter(row => other.includes(row.id)).every(row => row.valid_until === null && !row.consolidated)).toBe(true);
      });
    }, 120_000);

    for (const [kind, brain] of [['an unmanaged', withBrain], ['a managed', withManagedBrain]] as const) test(`consolidate on ${kind} brain ends no fact whose recorded value changed after it formed the group`, async () => {
      await brain(databaseUrl, async engine => {
        const managed = await managedPersistenceEnabled(engine);
        const raw = async (run: () => Promise<unknown>) => {
          if (managed) await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
          await run();
          if (managed) await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
        };
        const ids: number[] = [];
        await raw(async () => {
          for (const month of [1, 2, 3]) ids.push(await seed(engine, 'Acme-example quoted the price.', `2026-0${month}-15T00:00:00Z`));
          await engine.executeRaw('UPDATE facts SET claim_value = 5');
        });
        const real = engine.executeRaw;
        let edits = 0;
        engine.executeRaw = (async function (this: BrainEngine, sql: string, params?: unknown[]) {
          const rows = await real.call(this, sql, params);
          if (edits === 0 && sql.startsWith('SELECT id, claim_value, claim_metric')) { edits++; await raw(() => real.call(engine, 'UPDATE facts SET claim_value = 7 WHERE id = $1', [ids[2]])); }
          return rows;
        }) as typeof engine.executeRaw;
        try { expect((await runPhaseConsolidate(engine, {})).details).toMatchObject({ facts_consolidated: 0, takes_written: 0 }); }
        finally { engine.executeRaw = real; }
        expect(edits).toBe(1);
        expect(await facts(engine)).toEqual(ids.map(id => ({ id, valid_until: null, consolidated: false, into: null })));
        // The next run groups the facts as they are now.
        expect((await runPhaseConsolidate(engine, {})).details).toMatchObject({ facts_consolidated: 2 });
        expect((await facts(engine)).at(-1)).toEqual({ id: ids[2]!, valid_until: null, consolidated: false, into: null });
      });
    }, 120_000);

    test('a purge that lands while a restore runs wins', async () => {
      await withBrain(databaseUrl, async engine => {
        const id = await seed(engine, claim('board deck'), '2026-01-15T00:00:00Z');
        const [before] = await factPreimages(engine, 'default', [id]);
        await engine.executeRaw(`UPDATE facts SET valid_until = '2026-04-12T00:00:00Z' WHERE id = $1`, [id]);
        await engine.executeRaw(`INSERT INTO fact_purges(source_id,visibility,subject,fact_hash,actor,reason) SELECT source_id, visibility, entity_slug, gbrain_fact_fingerprint(fact), 'test', 'page purge' FROM facts WHERE id = $1`, [id]);
        await expect(consolidationAdapter.restoreItem(engine, { sourceId: 'default' } as never, `fact:${id}`, { ...before })).rejects.toThrow('purged_content');
        expect((await facts(engine))[0]!.valid_until).not.toBeNull();
      });
    }, 120_000);

    test('a forget that lands while a restore runs wins', async () => {
      await withBrain(databaseUrl, async engine => {
        const ids = [await seed(engine, claim('board deck'), '2026-01-15T00:00:00Z')];
        const [before] = await factPreimages(engine, 'default', ids);
        await handleToolCall(engine, 'forget', { id: String(ids[0]), reason: 'the user asked' });
        await expect(consolidationAdapter.restoreItem(engine, { sourceId: 'default' } as never, `fact:${ids[0]}`, { ...before })).rejects.toThrow('changed; nothing restored');
        expect((await engine.executeRaw('SELECT 1 FROM facts WHERE id = $1 AND expired_at IS NOT NULL', [ids[0]])).length).toBe(1);
      });
    }, 120_000);
  });
}
