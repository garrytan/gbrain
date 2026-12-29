/**
 * GBRA-161 PR 2 (B-17): the consolidate phase, now gone, closed a chronological chain and recorded each member's
 * before-state. `gbrain repair generations --kind consolidation --mode restore` still reopens it. PGLite; Postgres when
 * DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import type { GenerationsSelection } from '../../src/core/generations/repair.ts';
import type { GenerationKey } from '../../src/core/generations/contract.ts';
import { CONSOLIDATION_KIND, consolidationAdapter, consolidationOwnerKey, factPreimages, type FactPreimage } from '../../src/core/generations/adapters/fact-rows.ts';
import { activateGeneration, itemSetHash, readLiveGeneration } from '../../src/core/generations/publish.ts';
import { resolveRepairScope, type RepairResult } from '../../src/core/repair/core.ts';
import { repairRunner } from '../../src/core/repair/registry.ts';
import { handleToolCall } from '../../src/mcp/server.ts';
import { managedPersistenceEnabled } from '../../src/core/persistence/ownership.ts';
import { _resetWriteThroughCacheForTest } from '../../src/core/write-through.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { isolatedSharedSkillsEngine } from '../helpers/shared-skills-engine.ts';
import { withEnv } from '../helpers/with-env.ts';
import { pathologicalArms } from './harness.ts';

const SLUG = 'companies/probe-example';
const VECTOR = '[' + [1, ...Array(1535).fill(0)].join(',') + ']';

/** `gbrain init` makes a brain with managed writes, so the restore has to work there too: each case runs on both kinds. */
let managed = false;
async function withBrain(databaseUrl: string | undefined, run: (engine: BrainEngine) => Promise<void>): Promise<void> {
  for (managed of [false, true]) await withFreshBrain(databaseUrl, run);
}

async function withFreshBrain(databaseUrl: string | undefined, run: (engine: BrainEngine) => Promise<void>): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-g2c-'));
  try {
    await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      _resetWriteThroughCacheForTest();
      const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
      try {
        expect(await managedPersistenceEnabled(engine)).toBe(false);
        await engine.executeRaw("INSERT INTO pages(slug,type,title) VALUES($1,'company','Probe Example') ON CONFLICT DO NOTHING", [SLUG]);
        await run(engine);
      } finally { await disposePersistenceConsumer(engine); await close(); }
    });
  } finally { rmSync(home, { recursive: true, force: true }); }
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
  if (managed) await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
  const scope = await resolveRepairScope(engine, 'default');
  const quiet = { info: () => {}, warn: () => {}, error: () => {} };
  return (await repairRunner(engine, { apply: expectHash !== undefined, noEmbed: true, logger: quiet })).run('generations', scope,
    { explicit: true, sourceFlag: 'default', generations: selection, ...(expectHash ? { expect: expectHash } : {}) });
}

/** The state the consolidate phase left: a baseline generation, then the closed chain with each member's before-state. */
async function closeChain(engine: BrainEngine, ids: number[]): Promise<void> {
  const [take] = await engine.executeRaw<{ id: number }>(`INSERT INTO takes(page_id,row_num,claim,kind,holder,weight,source,active)
    SELECT id,(SELECT count(*)::int+1 FROM takes),'Acme-example reports growth.','fact','self',0.9,'synthetic fixture',true FROM pages WHERE slug=$1 RETURNING id`, [SLUG]);
  const key: GenerationKey = { kind: CONSOLIDATION_KIND, sourceId: 'default', ownerKey: consolidationOwnerKey(SLUG, ids) };
  const identity = (row: FactPreimage) => consolidationAdapter.preimageIdentity!(row as unknown as Record<string, unknown>);
  const before = await factPreimages(engine, 'default', ids);
  await engine.transaction(async tx => {
    const baseline = before.map(row => ({ key: `fact:${row.id}`, identityHash: identity(row) }));
    const input = { pin: 'consolidation-input', size: ids.length };
    await activateGeneration(tx, key, null, { operationId: 'baseline', input, setHash: itemSetHash(baseline),
      completeness: { complete: true, writer: 'consolidate', baseline: true } }, baseline.map(item => ({ ...item, action: 'kept' as const })));
    await tx.executeRaw('UPDATE facts SET consolidated_at=now(), consolidated_into=$1 WHERE id=ANY($2::bigint[])', [take.id, ids]);
    await tx.executeRaw(`UPDATE facts f SET valid_until=(SELECT min(n.valid_from) FROM facts n WHERE n.id=ANY($1::bigint[]) AND n.valid_from>f.valid_from)
      WHERE f.id=ANY($1::bigint[])`, [ids]);
    const items = (await factPreimages(tx, 'default', ids)).map(row => ({ key: `fact:${row.id}`, identityHash: identity(row) }));
    await activateGeneration(tx, key, await readLiveGeneration(tx, key), { operationId: 'closed', input, setHash: itemSetHash(items),
      completeness: { complete: true, writer: 'consolidate' } }, items.map((item, i) => {
      const json = before[i] as unknown as Record<string, unknown>;
      return { ...item, action: 'published' as const, preimage: { json, bytes: JSON.stringify(json).length } };
    }));
  });
}

beforeAll(() => configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: {} }));
afterAll(() => resetGateway());

for (const { backend, databaseUrl } of pathologicalArms()) {
  describe(`GBRA-161 PR 2 consolidation generations (${backend})`, () => {

    test('repair generations restore reopens a chain an earlier version closed', async () => {
      await withBrain(databaseUrl, async engine => {
        const claim = (where: string) => `Acme-example reports steady recurring revenue growth in its ${where}.`;
        const ids = [await seed(engine, claim('board deck'), '2026-01-15T00:00:00Z'), await seed(engine, claim('investor letter'), '2026-04-12T00:00:00Z'), await seed(engine, claim('call notes'), '2026-07-08T00:00:00Z')];
        await closeChain(engine, ids);
        const closed = await facts(engine);
        expect(closed.map(row => [row.valid_until !== null, row.consolidated])).toEqual([[true, true], [true, true], [false, true]]);
        const selection: GenerationsSelection = { kind: 'consolidation', mode: 'restore', key: `entity:${SLUG}:cluster:${ids.join(',')}` };
        const preview = await repair(engine, selection);
        expect(preview.listing).toEqual([{ item: `default:${selection.key}`, class: 'restore', detail: `generation 2 back to 1: revive 3, retire 0; brings back: ${['board deck', 'investor letter', 'call notes'].map(where => `"${claim(where)}"`).join(', ')}; ends: nothing` }]);
        expect((await repair(engine, selection, preview.preview_hash)).outcomes).toEqual({ restored: 1 });
        expect(await facts(engine)).toEqual(ids.map(id => ({ id, valid_until: null, consolidated: false, into: null })));
      });
    }, 120_000);

    // #13216: the restore must never undo what the user did after the close.
    const claim = (where: string) => `Acme-example reports steady recurring revenue growth in its ${where}.`;
    const chain = async (engine: BrainEngine) => {
      const ids = [await seed(engine, claim('board deck'), '2026-01-15T00:00:00Z'), await seed(engine, claim('investor letter'), '2026-04-12T00:00:00Z'), await seed(engine, claim('call notes'), '2026-07-08T00:00:00Z')];
      await closeChain(engine, ids);
      return ids;
    };
    for (const [what, act] of [
      ['forgot', (engine, [closed]) => handleToolCall(engine, 'forget', { id: String(closed), reason: 'the user asked' })],
      ['corrected', (engine, ids) => handleToolCall(engine, 'remember', { fact: 'Acme-example reports falling revenue.', replaces: String(ids[2]), entity: SLUG, provenance: 'the user said so' })],
      ['purged', async (engine, [closed]) => {
        const dry = await handleToolCall(engine, 'purge_fact', { id: closed, dry_run: true }) as { confirm_token: string; expected_revision: string };
        await handleToolCall(engine, 'purge_fact', { id: closed, confirm: dry.confirm_token, expected_revision: dry.expected_revision, request_id: randomUUID() });
      }],
    ] as ReadonlyArray<readonly [string, (engine: BrainEngine, ids: number[]) => Promise<unknown>]>) for (const when of ['before', 'after'] as const) test(`restore leaves a fact the user ${what} ${when} the preview as it is`, async () => {
      await withBrain(databaseUrl, async engine => {
        const ids = await chain(engine);
        const all = () => engine.executeRaw('SELECT id::int AS id, fact, expired_at::text AS expired_at, valid_until::text AS valid_until, superseded_by::int AS superseded_by, consolidated_into::int AS "into" FROM facts ORDER BY id');
        const closed = await all();
        const selection: GenerationsSelection = { kind: 'consolidation', mode: 'restore', key: `entity:${SLUG}:cluster:${ids.join(',')}` };
        if (when === 'before') await act(engine, ids);
        const preview = await repair(engine, selection);
        if (when === 'after') await act(engine, ids);
        const after = await all();
        expect(after).not.toEqual(closed);
        expect((await repair(engine, selection, preview.preview_hash)).outcomes ?? {}).not.toHaveProperty('restored');
        expect(await all()).toEqual(after);
      });
    }, 120_000);

    // The fact itself stays, so only the withdrawal and purge ledgers tell that its claim was forgotten.
    for (const [what, why, act] of [
      ['made private', 'edited_since', (engine, [id]) => engine.executeRaw("UPDATE facts SET visibility = 'private' WHERE id = $1", [id])],
      ['on record as withdrawn', 'withdrawn', (engine, [id]) => engine.executeRaw(`INSERT INTO fact_withdrawals(source_id,visibility,subject,fact_hash)
        SELECT source_id, visibility, entity_slug, gbrain_fact_fingerprint(fact) FROM facts WHERE id = $1`, [id])],
      ['on record as purged', 'purged', (engine, [id]) => engine.executeRaw(`INSERT INTO fact_purges(source_id,visibility,subject,fact_hash)
        SELECT source_id, visibility, entity_slug, gbrain_fact_fingerprint(fact) FROM facts WHERE id = $1`, [id])],
    ] as ReadonlyArray<readonly [string, string, (engine: BrainEngine, ids: number[]) => Promise<unknown>]>) test(`a group with a fact ${what} since is listed as refused, and the group after it is restored`, async () => {
      await withBrain(databaseUrl, async engine => {
        const ids = await chain(engine), other: number[] = [];
        for (const n of [1, 2, 3]) other.push(await seed(engine, `Monthly revenue is ${n}.`, `2026-0${n}-15T00:00:00Z`, { metric: 'mrr', unit: 'USD', period: 'monthly', value: n }));
        await closeChain(engine, other);
        expect((await facts(engine)).filter(row => row.consolidated)).toHaveLength(6);
        await act(engine, ids);
        const before = await facts(engine);
        const selection: GenerationsSelection = { kind: 'consolidation', mode: 'restore', since: '2026-01-01T00:00:00.000Z' };
        const preview = await repair(engine, selection);
        expect(preview.listing!.filter(entry => entry.detail!.includes('refused')).map(entry => [entry.item, entry.detail!.split('refused: ')[1]!.split('; brings back')[0]])).toEqual([[`default:entity:${SLUG}:cluster:${ids.join(',')}`, `fact:${ids[0]}: ${why}`]]);
        expect((await repair(engine, selection, preview.preview_hash)).outcomes).toEqual({ refused: 1, restored: 1 });
        const now = await facts(engine);
        expect(now.filter(row => ids.includes(row.id))).toEqual(before.filter(row => ids.includes(row.id)));
        expect(now.filter(row => other.includes(row.id)).every(row => row.valid_until === null && !row.consolidated)).toBe(true);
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
        const id = await seed(engine, claim('board deck'), '2026-01-15T00:00:00Z');
        const [before] = await factPreimages(engine, 'default', [id]);
        await handleToolCall(engine, 'forget', { id: String(id), reason: 'the user asked' });
        await expect(consolidationAdapter.restoreItem(engine, { sourceId: 'default' } as never, `fact:${id}`, { ...before })).rejects.toThrow('changed; nothing restored');
        expect((await engine.executeRaw('SELECT 1 FROM facts WHERE id = $1 AND expired_at IS NOT NULL', [id])).length).toBe(1);
      });
    }, 120_000);
  });
}
