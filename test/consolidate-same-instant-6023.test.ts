/**
 * #6023 residual: two typed claims with the same metric, unit and period at the
 * same effective instant. Confidence and row id cannot tell which statement
 * corrects the other, so consolidation used to promote the higher-confidence
 * one and give the other a zero-length validity interval: a real fact silently
 * marked superseded, with no exact undo. The consolidate step is gone;
 * `gbrain repair consolidate-ties` still lists and, after a preview, restores
 * facts an earlier release closed this way.
 *
 * Reproduction reported on issue #6023 (in-memory PGLite, synthetic fixture).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { resolveRepairScope, runRepair, type RepairHandler } from '../src/core/repair/core.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const AT = '2026-01-01T00:00:00Z';
const VECTOR = '[' + [1, ...Array(1535).fill(0)].join(',') + ']';
const DEPOSIT = { metric: 'deposit_amount', unit: 'USD', period: '2026-01-01' };
const ORIGINAL = 'The deposit amount was initially reported as $100,000.';
const CORRECTION = 'Correction: the deposit amount is $82,000, replacing the initially reported $100,000.';

async function seedTyped(engine: BrainEngine, slug: string, fact: string, confidence: number, value: number,
  at = AT, claim: { metric: string; unit: string; period: string } | null = DEPOSIT): Promise<number> {
  const [row] = await engine.executeRaw<{ id: number }>(
    `INSERT INTO facts(source_id,entity_slug,fact,kind,source,visibility,valid_from,confidence,embedding,embedded_at,embedding_model,
       embedded_text_hash,claim_metric,claim_unit,claim_period,claim_value)
     VALUES('default',$1,$2,'fact','synthetic fixture','world',$3::timestamptz,$4,$5::vector,$3::timestamptz,'openai:text-embedding-3-large',md5($2),
       $6,$7,$8,$9) RETURNING id`,
    [slug, fact, at, confidence, VECTOR, claim?.metric ?? null, claim?.unit ?? null, claim?.period ?? null, claim ? value : null]);
  return Number(row.id);
}

/** The issue's fixture: the original and its correction at one instant, plus an unrelated unembedded fact for the bucket minimum. */
async function seedIssueFixture(engine: BrainEngine, slug: string): Promise<number[]> {
  const original = await seedTyped(engine, slug, ORIGINAL, 1, 100000);
  const correction = await seedTyped(engine, slug, CORRECTION, 0.9, 82000);
  await engine.executeRaw(`INSERT INTO facts(source_id,entity_slug,fact,kind,source,visibility,valid_from)
    VALUES('default',$1,'A separate invoice has not been approved.','fact','synthetic fixture','world',$2::timestamptz)`, [slug, AT]);
  return [original, correction];
}

const factRows = (engine: BrainEngine) => engine.executeRaw<{ id: number; valid_until: string | null; consolidated_into: number | null }>(
  'SELECT id, valid_until::text AS valid_until, consolidated_into FROM facts ORDER BY id');

async function tiesHandler(): Promise<RepairHandler> {
  const path = '../src/core/repair/consolidate-ties.ts';
  return (await import(path)).consolidateTiesRepair as RepairHandler;
}

const ctxFor = (engine: BrainEngine): OperationContext => ({ engine, config: { engine: engine.kind, embedding_disabled: true } as never, sourceId: 'default',
  remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } });

async function seedClosedTie(engine: BrainEngine): Promise<number[]> {
  const [original, correction] = await seedIssueFixture(engine, 'companies/probe-example');
  const [page] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE slug='companies/probe-example'");
  const [take] = await engine.executeRaw<{ id: number }>(`INSERT INTO takes(page_id,row_num,claim,kind,holder,weight,since_date,source,active)
    VALUES($1,1,$2,'fact','self',0.95,'2026-01-01','synthetic fixture',true) RETURNING id`, [page.id, ORIGINAL]);
  // The pre-fix writeback: both facts consolidated into the take; the tie-broken one closed at its own instant.
  await engine.executeRaw('UPDATE facts SET consolidated_at=now(), consolidated_into=$1 WHERE id = ANY($2::bigint[])', [take.id, [original, correction]]);
  await engine.executeRaw('UPDATE facts SET valid_until=valid_from WHERE id=$1', [original]);
  return [original, correction];
}

beforeAll(() => configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: {} }));
afterAll(() => resetGateway());

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  describe(`#6023 same-instant typed claims (${backend})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    beforeAll(async () => { ({ engine, close } = await isolatedSharedSkillsEngine(databaseUrl)); }, 120_000);
    afterAll(async () => { await close(); });
    beforeEach(async () => {
      await engine.executeRaw('DELETE FROM facts');
      await engine.executeRaw('DELETE FROM takes');
      await engine.executeRaw("INSERT INTO pages(slug,type,title) VALUES('companies/probe-example','company','Probe Example') ON CONFLICT DO NOTHING");
    });

    test('repair consolidate-ties previews facts an earlier release closed at their own instant, restores exactly those on --apply, and refuses a stale preview', async () => {
      const [original, correction] = await seedClosedTie(engine);
      // A zero-length fact with no tied partner in a take is not this case and is never touched.
      const other = await seedTyped(engine, 'companies/probe-example', 'The headcount is 12.', 1, 12, AT, { metric: 'headcount', unit: 'people', period: '2026-01-01' });
      await engine.executeRaw('UPDATE facts SET valid_until=valid_from WHERE id=$1', [other]);
      const handler = await tiesHandler();
      const scope = await resolveRepairScope(engine);
      await expect(runRepair(ctxFor(engine), handler, scope, { apply: true, explicit: true })).rejects.toThrow(/preview/i);
      const before = await factRows(engine);
      const preview = await runRepair(ctxFor(engine), handler, scope, { apply: false, explicit: true });
      expect(preview.preview_hash).toMatch(/^[0-9a-f]{12,}$/);
      expect(preview.affected).toBe(1);
      expect(preview.listing!.map(l => l.item)).toEqual([`default:${original}`]);
      expect(preview.listing![0].detail).toContain(String(correction));
      expect(await factRows(engine)).toEqual(before);
      await expect(runRepair(ctxFor(engine), handler, scope, { apply: true, explicit: true, expect: 'f'.repeat(64) })).rejects.toThrow(/preview/i);
      const applied = await runRepair(ctxFor(engine), handler, scope, { apply: true, explicit: true, expect: preview.preview_hash });
      expect(applied.applied).toBe(1);
      const rows = await factRows(engine);
      expect(rows.find(r => Number(r.id) === original)!.valid_until).toBeNull();
      expect(rows.find(r => Number(r.id) === original)!.consolidated_into).not.toBeNull();
      expect(rows.find(r => Number(r.id) === other)!.valid_until).not.toBeNull();
      expect((await runRepair(ctxFor(engine), handler, scope, { apply: false, explicit: true })).affected).toBe(0);
    });

    test('a fact that changed since the preview is kept as changed_since_preview', async () => {
      const [original] = await seedClosedTie(engine);
      const handler = await tiesHandler();
      const scope = await resolveRepairScope(engine);
      const preview = await runRepair(ctxFor(engine), handler, scope, { apply: false, explicit: true });
      await engine.executeRaw('UPDATE facts SET expired_at=now() WHERE id=$1', [original]);
      const applied = await runRepair(ctxFor(engine), handler, scope, { apply: true, explicit: true, expect: preview.preview_hash });
      expect(applied.applied).toBe(0);
      expect(applied.outcomes).toMatchObject({ changed_since_preview: 1 });
    });
  });
}
