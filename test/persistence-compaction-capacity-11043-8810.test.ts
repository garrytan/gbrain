/**
 * #11043 / #8810: persistence_requests compaction listing & capacity principal-days scan.
 *
 * - Compaction listing (`listCompactableReceipts`, `compactWriteReceiptsDetailed`, `housekeepReceipts`)
 *   orders by `(completed_at, sequence)` so Postgres uses `persistence_requests_compactable` and
 *   `persistence_effects_unfinished` instead of scanning `persistence_requests_sequence_key` + full `persistence_effects`.
 * - `readCapacityForecastInputs` scans the 7-day `persistence_requests_created` index once across all
 *   principals in a single wave instead of per-principal recursive walks.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import {
  CAPACITY_PRINCIPAL_DAYS_SQL,
  COMPACTABLE_RECEIPTS_SQL,
  listCompactableReceipts,
  readCapacityForecastInputs,
} from '../src/core/engine-sql/persistence-housekeeping.ts';
import { housekeepReceipts } from '../src/core/persistence/compaction-pass.ts';
import { readCapacityForecast } from '../src/core/persistence/capacity-forecast.ts';
import { compactWriteReceiptsDetailed } from '../src/core/persistence/journal.ts';
import { HOUSEKEEPING_FLOOR_DAYS, RECEIPT_TARGET_KEY } from '../src/core/persistence/limits.ts';
import { declarePersistenceProtocol } from '../src/core/persistence/protocol.ts';
import { editRequest, freshBrainFactory, requestFixture } from './helpers/persistence-request-fixture.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const databaseUrl = process.env.DATABASE_URL;

interface PlanNode {
  'Node Type'?: string;
  'Relation Name'?: string;
  Alias?: string;
  'Index Name'?: string;
  'Temp Written Blocks'?: number;
  'Actual Loops'?: number;
  'Subplan Name'?: string;
  Plans?: PlanNode[];
}

function walkPlan(node: PlanNode | undefined, out: PlanNode[] = []): PlanNode[] {
  if (!node) return out;
  out.push(node);
  for (const child of node.Plans ?? []) walkPlan(child, out);
  return out;
}

for (const kind of testBackends()) {
  describe(`#11043 & #8810 compaction and capacity scan (${kind})`, () => {
    let factory: Awaited<ReturnType<typeof freshBrainFactory>>;
    let scratch: string;

    beforeAll(async () => {
      scratch = mkdtempSync(join(tmpdir(), 'gbrain-11043-8810-'));
      factory = await freshBrainFactory(kind, databaseUrl);
    }, 120_000);

    afterAll(async () => {
      await factory?.dispose();
      if (scratch) rmSync(scratch, { recursive: true, force: true });
    });

    const check = (name: string, fn: (engine: BrainEngine) => Promise<void>) => test(name, async () => {
      const engine = await factory.fresh();
      await withEnv({ GBRAIN_HOME: scratch, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, () => fn(engine));
    }, 120_000);

    check('#11043 listCompactableReceipts orders by (completed_at, sequence) and skips unfinished effects', async engine => {
      const fixture = await requestFixture(engine);
      const r1 = await fixture.admit('notes/one');
      await fixture.publish(r1);
      const r2 = await fixture.admit('notes/two');
      await fixture.publish(r2);
      const r3 = await fixture.admit('notes/three');
      await fixture.publish(r3);
      const r4 = await fixture.admit('notes/four');
      await fixture.publish(r4);

      // Mark auto-created publication effects committed on r1..r4, then attach an explicit unfinished effect on r4.
      await engine.executeRaw("UPDATE persistence_effects SET state='committed' WHERE request_id=ANY($1::uuid[])", [[r1.id, r2.id, r3.id, r4.id]]);
      // Complete out of sequence order: r3 oldest (60d), r1 and r2 tied at 45d, r4 oldest (90d) with an unfinished effect.
      const tie = new Date(Date.now() - 45 * 86_400_000).toISOString();
      await editRequest(engine, r1.id, 'completed_at=$2::timestamptz', [tie]);
      await editRequest(engine, r2.id, 'completed_at=$2::timestamptz', [tie]);
      await editRequest(engine, r3.id, "completed_at=now()-interval '60 days'");
      await editRequest(engine, r4.id, "completed_at=now()-interval '90 days'");
      await engine.executeRaw(
        "INSERT INTO persistence_effects(request_id,kind,state,revision,data) VALUES($1::uuid,'git','queued',$2::uuid,'{}'::jsonb) ON CONFLICT(request_id,kind) DO UPDATE SET state='queued'",
        [r4.id, randomUUID()],
      );
      await engine.executeRaw(
        "INSERT INTO persistence_effects(request_id,kind,state,revision,data) VALUES($1::uuid,'git','committed',$2::uuid,'{}'::jsonb) ON CONFLICT(request_id,kind) DO UPDATE SET state='committed'",
        [r3.id, randomUUID()],
      );

      const listed = await listCompactableReceipts<{ id: string }>(engine as never, 30);
      expect(listed.map(r => r.id)).toEqual([r3.id, r1.id, r2.id]);
    });

    check('#11043 compactWriteReceiptsDetailed 100-row batch takes oldest completed_at before lower sequence', async engine => {
      await engine.setConfig('persistence.limits.principal_outstanding', '500');
      await engine.setConfig('persistence.limits.brain_outstanding', '500');
      const fixture = await requestFixture(engine);
      const ids: string[] = [];
      for (let i = 0; i < 105; i++) {
        const row = await fixture.admit(`batch/item-${i}`);
        ids.push(row.id);
      }
      await engine.transaction(async tx => {
        await declarePersistenceProtocol(tx);
        await tx.executeRaw(
          "UPDATE persistence_requests SET state='committed',completed_at=now()-interval '40 days',published_at=now()-interval '40 days' WHERE id=ANY($1::uuid[])",
          [ids.slice(0, 100)],
        );
        await tx.executeRaw(
          "UPDATE persistence_requests SET state='committed',completed_at=now()-interval '90 days',published_at=now()-interval '90 days' WHERE id=ANY($1::uuid[])",
          [ids.slice(100)],
        );
      });

      const res = await compactWriteReceiptsDetailed(engine, 30);
      expect(res.compacted).toBe(100);

      const remaining = await engine.executeRaw<{ id: string }>(
        'SELECT id::text AS id FROM persistence_requests WHERE NOT compacted ORDER BY sequence',
      );
      expect(remaining.length).toBe(5);
      // All 5 highest-sequence rows (completed 90 days ago) must be compacted first; 5 of the 40-day rows stay.
      const oldestFive = new Set(ids.slice(100));
      for (const row of remaining) expect(oldestFive.has(row.id)).toBe(false);
    });

    check('#11043 housekeepReceipts orders early compaction by (completed_at, sequence)', async engine => {
      await engine.setConfig('persistence.limits.principal_outstanding', '500');
      await engine.setConfig('persistence.limits.brain_outstanding', '500');
      const fixture = await requestFixture(engine);
      const ids: string[] = [];
      for (let i = 0; i < 105; i++) {
        const row = await fixture.admit(`early/item-${i}`);
        ids.push(row.id);
      }
      const olderThanFloor = HOUSEKEEPING_FLOOR_DAYS + 5;
      const oldestAge = HOUSEKEEPING_FLOOR_DAYS + 20;
      await engine.transaction(async tx => {
        await declarePersistenceProtocol(tx);
        await tx.executeRaw(
          `UPDATE persistence_requests
             SET state='committed',
                 intent=jsonb_build_object('kind','managed_file_import','path','notes/a.md'),
                 completed_at=now()-($2::double precision*interval '1 day'),
                 published_at=now()-($2::double precision*interval '1 day')
           WHERE id=ANY($1::uuid[])`,
          [ids.slice(0, 100), olderThanFloor],
        );
        await tx.executeRaw(
          `UPDATE persistence_requests
             SET state='committed',
                 intent=jsonb_build_object('kind','managed_file_import','path','notes/a.md'),
                 completed_at=now()-($2::double precision*interval '1 day'),
                 published_at=now()-($2::double precision*interval '1 day')
           WHERE id=ANY($1::uuid[])`,
          [ids.slice(100), oldestAge],
        );
      });
      await engine.setConfig(RECEIPT_TARGET_KEY, '1');

      const res = await housekeepReceipts(engine);
      expect(res.compacted).toBe(100);

      const remaining = await engine.executeRaw<{ id: string }>(
        'SELECT id::text AS id FROM persistence_requests WHERE NOT compacted ORDER BY sequence',
      );
      expect(remaining.length).toBe(5);
      const oldestFive = new Set(ids.slice(100));
      for (const row of remaining) expect(oldestFive.has(row.id)).toBe(false);
    });

    check('#8810 readCapacityForecastInputs aggregates all principals in one wave with exact 7d/24h totals and effects', async engine => {
      const fixture = await requestFixture(engine);
      const oldReq = await fixture.admit('cap/old');
      const midReq = await fixture.admit('cap/mid');
      const recentReq = await fixture.admit('cap/recent');

      await editRequest(engine, oldReq.id, "created_at=now()-interval '10 days'");
      await editRequest(engine, midReq.id, "created_at=now()-interval '3 days'");
      await editRequest(engine, recentReq.id, "created_at=now()-interval '1 hour'");
      await engine.executeRaw(
        `INSERT INTO persistence_effects(request_id,kind,state,revision,data) VALUES($1::uuid,'git','committed',$2::uuid,'{"slug":"cap/recent"}'::jsonb)`,
        [recentReq.id, randomUUID()],
      );

      // Add countered oauth_client principals including U+F900 vs U+10000 (where UTF-8 / COLLATE "C" orders U+F900 before U+10000,
      // the reverse of JS UTF-16 code-unit comparison), plus an orphan principal without a counter.
      const secondPrincipalId = 'alice-example-client';
      const bmpPrincipalId = 'unicode-\uF900';
      const astralPrincipalId = 'unicode-\u{10000}';
      const orphanPrincipalId = 'orphan-no-counter';
      await engine.transaction(async tx => {
        await declarePersistenceProtocol(tx);
        for (const id of [secondPrincipalId, bmpPrincipalId, astralPrincipalId]) {
          await tx.executeRaw(
            "INSERT INTO persistence_counters(key,lifetime_ids,terminal_bytes) VALUES($1,1,4096) ON CONFLICT(key) DO NOTHING",
            [`principal:oauth_client:${id}`],
          );
        }
        await tx.executeRaw(
          `INSERT INTO persistence_requests(
             principal_kind,principal_id,request_id,operation,source_id,source_incarnation,slug,digest,
             intent,authority,intent_bytes,terminal_reservation,state,created_at,completed_at
           ) VALUES
             ('oauth_client',$1,$2::uuid,'put_page',$3,$4::uuid,'cap/oauth','d','{}'::jsonb,'{}'::jsonb,10,4096,'committed',now()-interval '2 hours',now()-interval '2 hours'),
             ('oauth_client',$5,$6::uuid,'put_page',$3,$4::uuid,'cap/orphan','d','{}'::jsonb,'{}'::jsonb,10,4096,'committed',now()-interval '2 hours',now()-interval '2 hours'),
             ('oauth_client',$7,$8::uuid,'put_page',$3,$4::uuid,'cap/astral','d','{}'::jsonb,'{}'::jsonb,10,4096,'committed',now()-interval '2 hours',now()-interval '2 hours'),
             ('oauth_client',$9,$10::uuid,'put_page',$3,$4::uuid,'cap/bmp','d','{}'::jsonb,'{}'::jsonb,10,4096,'committed',now()-interval '2 hours',now()-interval '2 hours')`,
          [
            secondPrincipalId, randomUUID(), fixture.sourceId, fixture.incarnation,
            orphanPrincipalId, randomUUID(),
            astralPrincipalId, randomUUID(),
            bmpPrincipalId, randomUUID(),
          ],
        );
        await tx.executeRaw(
          `INSERT INTO persistence_topology_changes(principal_id,request_id,digest,operation,source_id,state,terminal_bytes,created_at)
           VALUES
             ($1::uuid,$2::uuid,'d','source_add','source-a','committed',2048,now()-interval '2 hours'),
             ($1::uuid,$3::uuid,'d','source_add','source-a','committed',2048,now()-interval '10 days')`,
          [randomUUID(), randomUUID(), randomUUID()],
        );
      });

      const issued: string[] = [];
      const origExecute = engine.executeRaw.bind(engine);
      const tracked = Object.assign(Object.create(engine), {
        executeRaw: (sql: string, params?: unknown[]) => {
          issued.push(sql);
          return origExecute(sql, params);
        },
      }) as never;

      const inputs = await readCapacityForecastInputs(tracked, { light: true });
      // Exactly ONE query against persistence_requests for principal days (not one per principal).
      const principalDayQueries = issued.filter(s => s.includes('FROM persistence_requests') && s.includes('GROUP BY'));
      expect(principalDayQueries.length).toBe(1);

      // Must include both countered principals and exclude the orphan principal with no counter row.
      const scopes = new Set(inputs.days.map(d => d.scope));
      expect(scopes.has(`principal:oauth_client:${secondPrincipalId}`)).toBe(true);
      expect(scopes.has(`principal:oauth_client:${orphanPrincipalId}`)).toBe(false);

      const cliScope = inputs.counters.find(c => c.key.startsWith('principal:local_cli:'))!.key;
      const cliDays = inputs.days.filter(d => d.scope === cliScope);
      const totalCliIds = cliDays.reduce((s, d) => s + Number(d.ids), 0);
      const recentCliIds = cliDays.reduce((s, d) => s + Number(d.recent_ids), 0);
      expect(totalCliIds).toBe(2); // midReq + recentReq (oldReq excluded)
      expect(recentCliIds).toBe(1); // recentReq only

      const oauthDays = inputs.days.filter(d => d.scope === `principal:oauth_client:${secondPrincipalId}`);
      expect(oauthDays.length).toBe(1);
      expect(oauthDays[0]!.ids).toBe('1');
      expect(oauthDays[0]!.recent_ids).toBe('1');
      expect(oauthDays[0]!.gross).toBe('4096');

      // Topology change inside 7d counted; 10d-old one excluded.
      const topoDays = inputs.days.filter(d => d.scope.startsWith('principal:local_cli:') && d.scope !== cliScope);
      expect(topoDays.length).toBe(1);
      expect(topoDays[0]!.ids).toBe('1');
      expect(topoDays[0]!.gross).toBe('2048');

      // Principal rows appear before topology rows in PostgreSQL COLLATE "C" / UTF-8 byte order (matching counters),
      // so BMP U+F900 sorts before astral U+10000 (the reverse of JS UTF-16 `<`).
      const principalOnly = inputs.days.slice(0, inputs.days.length - topoDays.length);
      const bmpScope = `principal:oauth_client:${bmpPrincipalId}`;
      const astralScope = `principal:oauth_client:${astralPrincipalId}`;
      expect(astralScope < bmpScope).toBe(true);
      expect(principalOnly.map(d => d.scope)).toEqual([
        cliScope,
        ...(cliDays.length > 1 ? Array(cliDays.length - 1).fill(cliScope) : []),
        `principal:oauth_client:${secondPrincipalId}`,
        bmpScope,
        astralScope,
      ]);
    });

    if (kind === 'postgres') {
      check('#11043 & #8810 Postgres EXPLAIN proves indexed plans on large scrambled tables (no full-table scan or recursive walk)', async engine => {
        const fixture = await requestFixture(engine);
        const seedRow = await fixture.admit('plan-seed');
        await fixture.publish(seedRow);

        // Seed 20,000 old compacted rows + 10 old uncompacted eligible rows + 10 recent rows + 10,000 committed effects.
        await engine.transaction(async tx => {
          await declarePersistenceProtocol(tx);
          await tx.executeRaw(
            `INSERT INTO persistence_requests(
               principal_kind,principal_id,request_id,operation,source_id,source_incarnation,slug,digest,
               intent,authority,intent_bytes,terminal_reservation,state,compacted,created_at,completed_at
             )
             SELECT 'local_cli',$1,gen_random_uuid(),'put_page',$2,$3::uuid,'notes/'||g,'d',
                    '{}'::jsonb,'{}'::jsonb,64,4096,'committed',
                    CASE WHEN g <= 20000 THEN true ELSE false END,
                    CASE WHEN g <= 20010 THEN now()-interval '60 days'+(g*interval '1 second') ELSE now()-interval '1 hour'+(g*interval '1 second') END,
                    CASE WHEN g <= 20010 THEN now()-interval '60 days'+(g*interval '1 second') ELSE now()-interval '1 hour'+(g*interval '1 second') END
             FROM generate_series(1, 20020) g`,
            [seedRow.principal_id, fixture.sourceId, fixture.incarnation],
          );
          await tx.executeRaw(
            `INSERT INTO persistence_effects(request_id,kind,state,revision,data)
             SELECT id,'git','committed',gen_random_uuid(),'{"ok":true}'::jsonb
             FROM persistence_requests ORDER BY sequence LIMIT 10000`,
          );
        });
        await engine.executeRaw('ANALYZE persistence_requests');
        await engine.executeRaw('ANALYZE persistence_effects');

        // 1. Prove COMPACTABLE_RECEIPTS_SQL uses persistence_requests_compactable + persistence_effects_unfinished (no Seq Scan / sequence index).
        const compactPlanRows = await engine.executeRaw<{ 'QUERY PLAN': Array<{ Plan: PlanNode; 'Execution Time': number }> }>(
          `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${COMPACTABLE_RECEIPTS_SQL}`,
          [30],
        );
        const compactRoot = compactPlanRows[0]!['QUERY PLAN'][0]!;
        const compactNodes = walkPlan(compactRoot.Plan);
        const outerReqScans = compactNodes.filter(n => n['Relation Name'] === 'persistence_requests' && n.Alias === 'r');
        expect(outerReqScans.length).toBeGreaterThan(0);
        expect(outerReqScans.every(n => n['Index Name'] === 'persistence_requests_compactable')).toBe(true);
        expect(outerReqScans.some(n => n['Index Name'] === 'persistence_requests_sequence_key')).toBe(false);
        expect(compactNodes.some(n => n['Index Name'] === 'persistence_effects_unfinished')).toBe(true);
        expect(compactNodes.some(n => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'persistence_effects')).toBe(false);
        expect(compactNodes.some(n => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'persistence_requests')).toBe(false);

        // 2. Prove CAPACITY_PRINCIPAL_DAYS_SQL uses persistence_requests_created with no Recursive Union, no Seq Scan, and zero temp spill.
        const capParams = CAPACITY_PRINCIPAL_DAYS_SQL.includes('$1')
          ? ['local_cli', seedRow.principal_id, 7, 1000]
          : [];
        const capPlanRows = await engine.executeRaw<{ 'QUERY PLAN': Array<{ Plan: PlanNode; 'Execution Time': number }> }>(
          `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${CAPACITY_PRINCIPAL_DAYS_SQL}`,
          capParams,
        );
        const capRoot = capPlanRows[0]!['QUERY PLAN'][0]!;
        const capNodes = walkPlan(capRoot.Plan);
        expect(capNodes.some(n => n['Index Name'] === 'persistence_requests_created')).toBe(true);
        expect(capNodes.some(n => n['Node Type'] === 'Recursive Union')).toBe(false);
        expect(capNodes.some(n => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'persistence_requests')).toBe(false);
        expect(capNodes.every(n => (n['Temp Written Blocks'] ?? 0) === 0)).toBe(true);
        expect(capRoot['Execution Time']).toBeLessThan(50);

        // Sanity-check end-to-end readCapacityForecast completes cleanly on the 20k-row table.
        const forecast = await readCapacityForecast(engine, { light: true });
        expect(forecast.window_days).toBeGreaterThan(0);
      });

      check('#11380 Postgres EXPLAIN on large 7-day window proves zero LATERAL per-row probes on persistence_effects and zero temp spill', async engine => {
        const fixture = await requestFixture(engine);
        const seedRow = await fixture.admit('large-window-seed');
        await fixture.publish(seedRow);

        // Seed 10,000 old rows + 15,000 rows inside the 7-day window across two principals + ~30,000 effects.
        await engine.transaction(async tx => {
          await declarePersistenceProtocol(tx);
          await tx.executeRaw(
            `INSERT INTO persistence_requests(
               principal_kind,principal_id,request_id,operation,source_id,source_incarnation,slug,digest,
               intent,authority,outcome,intent_bytes,terminal_reservation,state,compacted,created_at,completed_at
             )
             SELECT 'local_cli',
                    CASE WHEN g % 4 = 0 THEN 'alice-example-cli' ELSE $1 END,
                    gen_random_uuid(),'put_page',$2,$3::uuid,'notes/'||g,'d',
                    CASE WHEN g <= 10000 THEN NULL ELSE jsonb_build_object('body',repeat('x',300)) END,
                    jsonb_build_object('version',1,'pad',repeat('a',200)),
                    jsonb_build_object('slug','notes/'||g,'pad',repeat('b',150)),
                    320,16384,'committed',g <= 10000,
                    CASE WHEN g <= 10000 THEN now()-interval '30 days'+(g*interval '10 seconds')
                         ELSE now()-interval '6 days 23 hours'+((g-10000)*interval '20 seconds') END,
                    CASE WHEN g <= 10000 THEN now()-interval '30 days'+(g*interval '10 seconds')
                         ELSE now()-interval '6 days 23 hours'+((g-10000)*interval '20 seconds') END
             FROM generate_series(1, 25000) g`,
            [seedRow.principal_id, fixture.sourceId, fixture.incarnation],
          );
          await tx.executeRaw(
            `INSERT INTO persistence_effects(request_id,kind,state,revision,data)
             SELECT r.id,k.kind,'committed',gen_random_uuid(),jsonb_build_object('slug',r.slug,'pad',repeat('e',120))
             FROM persistence_requests r
             CROSS JOIN (VALUES ('git'),('embed')) AS k(kind)
             WHERE r.sequence % 3 != 0 OR k.kind = 'git'`,
          );
        });
        await engine.executeRaw('ANALYZE persistence_requests');
        await engine.executeRaw('ANALYZE persistence_effects');

        expect(CAPACITY_PRINCIPAL_DAYS_SQL.toUpperCase()).not.toContain('LATERAL');

        const capRoot = await engine.transaction(async tx => {
          await tx.executeRaw("SET LOCAL work_mem = '4MB'");
          const rows = await tx.executeRaw<{ 'QUERY PLAN': Array<{ Plan: PlanNode; 'Execution Time': number }> }>(
            `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${CAPACITY_PRINCIPAL_DAYS_SQL}`,
          );
          return rows[0]!['QUERY PLAN'][0]!;
        });

        const capNodes = walkPlan(capRoot.Plan);
        expect(capNodes.some(n => n['Index Name'] === 'persistence_requests_created')).toBe(true);
        expect(capNodes.some(n => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'persistence_requests')).toBe(false);
        expect(capNodes.some(n => typeof n['Subplan Name'] === 'string' && n['Subplan Name'].startsWith('SubPlan'))).toBe(false);
        // Set-based join over persistence_effects: never a per-request probe loop (~15,000 loops).
        const effectScans = capNodes.filter(n => n['Relation Name'] === 'persistence_effects');
        expect(effectScans.length).toBeGreaterThan(0);
        expect(Math.max(...effectScans.map(n => n['Actual Loops'] ?? 1))).toBeLessThanOrEqual(4);
        expect(capNodes.every(n => (n['Temp Written Blocks'] ?? 0) === 0)).toBe(true);
      });
    }

    check('#11380 CAPACITY_PRINCIPAL_DAYS_SQL matches exact net/gross/recent semantics across compacted, multi-effect, zero-effect and clamped receipts', async engine => {
      expect(CAPACITY_PRINCIPAL_DAYS_SQL.toUpperCase()).not.toContain('LATERAL');
      const fixture = await requestFixture(engine);
      const seedRow = await fixture.admit('sem-seed');
      await fixture.publish(seedRow);
      // Clear seed so only the synthetic rows below contribute.
      await engine.transaction(async tx => {
        await declarePersistenceProtocol(tx);
        await tx.executeRaw('DELETE FROM persistence_effects');
        await tx.executeRaw('DELETE FROM persistence_requests');
      });

      const principalA = 'alice-example-a';
      const principalB = 'bob-example-b';
      const reqZeroEffect = randomUUID();
      const reqMultiEffect = randomUUID();
      const reqCompacted = randomUUID();
      const reqUnderReserved = randomUUID();
      const reqMidWindow = randomUUID();
      const reqOldOutside = randomUUID();
      const reqOtherPrincipal = randomUUID();

      await engine.transaction(async tx => {
        await declarePersistenceProtocol(tx);
        for (const id of [principalA, principalB]) {
          await tx.executeRaw(
            'INSERT INTO persistence_counters(key,lifetime_ids,terminal_bytes) VALUES($1,10,100000) ON CONFLICT(key) DO NOTHING',
            [`principal:oauth_client:${id}`],
          );
        }
        await tx.executeRaw(
          `INSERT INTO persistence_requests(
             id,principal_kind,principal_id,request_id,operation,source_id,source_incarnation,slug,digest,
             intent,authority,outcome,error_detail,client_request_id,intent_bytes,terminal_reservation,state,compacted,created_at,completed_at
           ) VALUES
             ($1::uuid,'oauth_client',$8,gen_random_uuid(),'put_page',$10,$11::uuid,'sem/zero','d','{"body":"big"}'::jsonb,'{"a":1}'::jsonb,'{"ok":true}'::jsonb,NULL,'cid-zero',100,16384,'committed',false,now()-interval '2 hours',now()-interval '2 hours'),
             ($2::uuid,'oauth_client',$8,gen_random_uuid(),'put_page',$10,$11::uuid,'sem/multi','d','{"body":"big"}'::jsonb,'{"a":2}'::jsonb,'{"ok":true}'::jsonb,'{"code":"x"}'::jsonb,'cid-multi',100,16384,'committed',false,now()-interval '3 hours',now()-interval '3 hours'),
             ($3::uuid,'oauth_client',$8,gen_random_uuid(),'put_page',$10,$11::uuid,'sem/compacted','d',NULL,'{"a":3}'::jsonb,NULL,NULL,NULL,0,8192,'committed',true,now()-interval '4 hours',now()-interval '4 hours'),
             ($4::uuid,'oauth_client',$8,gen_random_uuid(),'put_page',$10,$11::uuid,'sem/clamped','d','{}'::jsonb,jsonb_build_object('pad', repeat('z', 2000)),NULL,NULL,NULL,10,500,'committed',false,now()-interval '5 hours',now()-interval '5 hours'),
             ($5::uuid,'oauth_client',$8,gen_random_uuid(),'put_page',$10,$11::uuid,'sem/mid','d',NULL,'{"a":5}'::jsonb,'{"mid":1}'::jsonb,NULL,NULL,0,12000,'committed',true,now()-interval '3 days',now()-interval '3 days'),
             ($6::uuid,'oauth_client',$8,gen_random_uuid(),'put_page',$10,$11::uuid,'sem/old','d',NULL,'{"a":6}'::jsonb,NULL,NULL,NULL,0,16384,'committed',true,now()-interval '9 days',now()-interval '9 days'),
             ($7::uuid,'oauth_client',$9,gen_random_uuid(),'put_page',$10,$11::uuid,'sem/other','d','{}'::jsonb,'{"b":1}'::jsonb,NULL,NULL,'cid-b',10,16384,'committed',false,now()-interval '1 hour',now()-interval '1 hour')`,
          [reqZeroEffect, reqMultiEffect, reqCompacted, reqUnderReserved, reqMidWindow, reqOldOutside, reqOtherPrincipal, principalA, principalB, fixture.sourceId, fixture.incarnation],
        );
        // 3 effects on reqMultiEffect, 1 effect on reqCompacted, 1 effect on reqMidWindow, 1 effect on reqOldOutside (excluded).
        await tx.executeRaw(
          `INSERT INTO persistence_effects(request_id,kind,state,revision,data) VALUES
             ($1::uuid,'git','committed',gen_random_uuid(),'{"slug":"sem/multi"}'::jsonb),
             ($1::uuid,'embed','committed',gen_random_uuid(),'{"chunks":4}'::jsonb),
             ($1::uuid,'links','committed',gen_random_uuid(),'{"edges":2}'::jsonb),
             ($2::uuid,'git','committed',gen_random_uuid(),'{"slug":"sem/compacted"}'::jsonb),
             ($3::uuid,'git','committed',gen_random_uuid(),'{"slug":"sem/mid"}'::jsonb),
             ($4::uuid,'git','committed',gen_random_uuid(),'{"slug":"sem/old"}'::jsonb)`,
          [reqMultiEffect, reqCompacted, reqMidWindow, reqOldOutside],
        );
      });

      // Compare rewritten CAPACITY_PRINCIPAL_DAYS_SQL row-for-row against an independent reference calculation inside one tx (identical now()).
      const [actual, expected] = await engine.transaction(async tx => {
        const a = await tx.executeRaw<Record<string, string>>(`SELECT * FROM (${CAPACITY_PRINCIPAL_DAYS_SQL}) t ORDER BY scope, day`);
        const e = await tx.executeRaw<Record<string, string>>(`
          SELECT 'principal:'||w.principal_kind||':'||w.principal_id AS scope,
            to_char(w.created_at AT TIME ZONE 'UTC','YYYY-MM-DD') AS day,
            count(*)::text AS ids,
            COALESCE(SUM(w.terminal_reservation),0)::text AS gross,
            COALESCE(SUM(LEAST(w.terminal_reservation,
              octet_length(w.authority::text)+COALESCE(octet_length(w.outcome::text),0)
              +COALESCE(octet_length(w.error_detail::text),0)+COALESCE(octet_length(w.client_request_id),0)
              +COALESCE((SELECT SUM(octet_length(pe.data::text)+octet_length(pe.kind)+1024) FROM persistence_effects pe WHERE pe.request_id=w.id),0)+1024)),0)::text AS net,
            count(*) FILTER (WHERE w.created_at>now()-interval '1 day')::text AS recent_ids,
            COALESCE(SUM(w.terminal_reservation) FILTER (WHERE w.created_at>now()-interval '1 day'),0)::text AS recent_gross,
            COALESCE(SUM(LEAST(w.terminal_reservation,
              octet_length(w.authority::text)+COALESCE(octet_length(w.outcome::text),0)
              +COALESCE(octet_length(w.error_detail::text),0)+COALESCE(octet_length(w.client_request_id),0)
              +COALESCE((SELECT SUM(octet_length(pe.data::text)+octet_length(pe.kind)+1024) FROM persistence_effects pe WHERE pe.request_id=w.id),0)+1024))
              FILTER (WHERE w.created_at>now()-interval '1 day'),0)::text AS recent_net
          FROM persistence_requests w
          WHERE w.created_at>now()-interval '7 days'
          GROUP BY 1,2
          ORDER BY scope, day`);
        return [a, e] as const;
      });

      expect(actual).toEqual(expected);
      const sumField = (rows: Array<Record<string, string>>, scope: string, field: string) =>
        rows.filter(r => r.scope === scope).reduce((n, r) => n + Number(r[field]), 0);
      // Principal A: 5 rows inside 7d (old row excluded), 4 in last 24h; clamped row capped at 500 bytes.
      expect(sumField(actual, `principal:oauth_client:${principalA}`, 'ids')).toBe(5);
      expect(sumField(actual, `principal:oauth_client:${principalA}`, 'recent_ids')).toBe(4);
      expect(sumField(actual, `principal:oauth_client:${principalA}`, 'gross')).toBe(16384 + 16384 + 8192 + 500 + 12000);
      expect(sumField(actual, `principal:oauth_client:${principalB}`, 'ids')).toBe(1);
    });
  });
}
