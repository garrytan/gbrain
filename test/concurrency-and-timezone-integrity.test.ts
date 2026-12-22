/**
 * Behavioral acceptance tests for concurrency and timezone data integrity:
 *  - #12473: concurrent same-request_id replay race on logAction / policyReserve
 *            plus fail-closed idempotency_conflict on mismatched payloads.
 *  - #12465: registered effective_date backfill honoring brain.timezone and
 *            persisting full TIMESTAMPTZ instants across positive/negative DB
 *            session timezones with importFromContent / backfillEffectiveDate parity.
 *  - #11992: expireFactAtDate storing UTC midnight independent of positive or
 *            negative DB session timezone offsets while preserving first expiry.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { logAction, policyReserve, type LogActionInput } from '../src/core/ledger/store.ts';
import { applyPolicyChange } from '../src/core/policy/store.ts';
import type { PolicyRule } from '../src/core/policy/fence.ts';
import type { TerminalProbe } from '../src/core/policy/authority.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { backfillEffectiveDate } from '../src/core/backfill-effective-date.ts';
import { clearBackfillCheckpoint, runBackfill } from '../src/core/backfill-base.ts';
import { getBackfill } from '../src/core/backfill-registry.ts';
import { caught } from './helpers/agent-envelope.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const OWNER_PROBE: TerminalProbe = {
  env: {},
  stdinIsTTY: true,
  stderrIsTTY: true,
  readAnswer: async (prompt: string) => /Type ([0-9a-f]{8})/.exec(prompt)?.[1] ?? null,
};

function localCtx(engine: BrainEngine): OperationContext {
  return {
    engine,
    config: { engine: engine.kind },
    remote: false,
    dryRun: false,
    sourceId: 'default',
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  } as unknown as OperationContext;
}

const UTC_ISO_FMT = 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"';

async function readPageEffectiveDateUtc(
  engine: BrainEngine,
  slug: string,
): Promise<{ utc_iso: string | null; source: string | null }> {
  const [row] = await engine.executeRaw<{ utc_iso: string | null; source: string | null }>(
    `SELECT to_char(effective_date AT TIME ZONE 'UTC', '${UTC_ISO_FMT}') AS utc_iso,
            effective_date_source AS source
       FROM pages
      WHERE source_id = 'default' AND slug = $1 AND deleted_at IS NULL`,
    [slug],
  );
  if (!row) throw new Error(`Expected page row for slug ${slug}`);
  return row;
}

async function readFactValidUntilUtc(
  engine: BrainEngine,
  factId: number,
): Promise<{ utc_iso: string | null; expired: boolean }> {
  const [row] = await engine.executeRaw<{ utc_iso: string | null; expired: boolean }>(
    `SELECT to_char(valid_until AT TIME ZONE 'UTC', '${UTC_ISO_FMT}') AS utc_iso,
            (expired_at IS NOT NULL) AS expired
       FROM facts
      WHERE id = $1`,
    [factId],
  );
  if (!row) throw new Error(`Expected fact row for id ${factId}`);
  return row;
}

async function listActionPagesByRequestId(
  engine: BrainEngine,
  requestId: string,
): Promise<Array<{ slug: string; frontmatter: Record<string, unknown> }>> {
  return engine.executeRaw<{ slug: string; frontmatter: Record<string, unknown> }>(
    `SELECT slug, frontmatter
       FROM pages
      WHERE source_id = 'default'
        AND type = 'agent_action'
        AND deleted_at IS NULL
        AND frontmatter->>'request_id' = $1
      ORDER BY slug`,
    [requestId],
  );
}

for (const kind of testBackends()) {
  describe(`concurrency and timezone data integrity (${kind})`, () => {
    let engine: BrainEngine;
    let databaseUrl: string | null = null;
    let close: (() => Promise<void>) | null = null;

    beforeAll(async () => {
      if (kind === 'postgres') {
        const isolated = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        engine = isolated.engine;
        databaseUrl = isolated.databaseUrl;
        close = isolated.close;
      } else {
        engine = new PGLiteEngine();
        await engine.connect({});
        await engine.initSchema();
      }
    }, 60_000);

    afterAll(async () => {
      if (close) await close();
      else if (engine) await engine.disconnect();
    }, 60_000);

    /**
     * Run a callback on a single-connection session pinned to `zone` so SET TIME ZONE
     * applies deterministically to every statement (including reserved-connection batches),
     * restoring UTC on exit.
     */
    async function withSessionTimeZone<T>(
      zone: string,
      fn: (tzEngine: BrainEngine) => Promise<T>,
    ): Promise<T> {
      if (kind === 'postgres') {
        const single = new PostgresEngine();
        await single.connect({ database_url: databaseUrl!, poolSize: 1 });
        try {
          await single.executeRaw(`SET TIME ZONE '${zone}'`);
          const [check] = await single.executeRaw<{ tz: string }>(`SELECT current_setting('TimeZone') AS tz`);
          expect(check?.tz).toBe(zone);
          return await fn(single);
        } finally {
          await single.executeRaw(`SET TIME ZONE 'UTC'`).catch(() => {});
          await single.disconnect();
        }
      }
      await engine.executeRaw(`SET TIME ZONE '${zone}'`);
      const [check] = await engine.executeRaw<{ tz: string }>(`SELECT current_setting('TimeZone') AS tz`);
      expect(check?.tz).toBe(zone);
      try {
        return await fn(engine);
      } finally {
        await engine.executeRaw(`SET TIME ZONE 'UTC'`);
      }
    }

    describe('#12473: concurrent same-request_id replay race on action ledger', () => {
      test('overlapping identical logAction calls with differing wall ticks replay without idempotency_conflict or double logging', async () => {
        const ctx = localCtx(engine);
        const requestId = randomUUID();
        const input: LogActionInput = {
          verb: 'spend',
          summary: 'Ordered office stationery batch',
          spent: 25,
          currency: 'USD',
          estimated: true,
          counterparty: 'stationery-example',
          request_id: requestId,
        };
        const t1 = new Date('2026-06-01T12:00:00.000Z');
        const t2 = new Date('2026-06-01T12:00:00.050Z');

        const [first, second] = await Promise.all([
          logAction(ctx, input, t1),
          logAction(ctx, input, t2),
        ]);

        expect(first.action_id).toBe(second.action_id);
        expect([first.replayed, second.replayed].sort()).toEqual([false, true]);
        expect(first.status).toBe('done');
        expect(second.status).toBe('done');
        expect(first.claim_basis).toBe('estimated');
        expect(second.claim_basis).toBe('estimated');

        const persisted = await listActionPagesByRequestId(engine, requestId);
        expect(persisted).toHaveLength(1);
        expect(persisted[0]!.slug).toBe(first.action_id);
        expect((persisted[0]!.frontmatter.money as { spent: number }).spent).toBe(25);

        const followUp = await logAction(ctx, input, new Date('2026-06-01T12:00:05.000Z'));
        expect(followUp.action_id).toBe(first.action_id);
        expect(followUp.replayed).toBe(true);
        expect(await listActionPagesByRequestId(engine, requestId)).toHaveLength(1);
      });

      test('overlapping identical logAction calls settling a reservation with differing wall ticks replay cleanly', async () => {
        const ctx = localCtx(engine);
        const hold = await policyReserve(ctx, {
          verb: 'spend',
          amount: { amount: 18, currency: 'USD' },
          summary: 'Hold for concurrent settlement check',
          request_id: randomUUID(),
        });
        expect(hold.reservation).toBeTruthy();
        const holdSlug = hold.reservation!.action_id;

        const settleRequestId = randomUUID();
        const settleInput: LogActionInput = {
          verb: 'spend',
          action_id: holdSlug,
          status: 'done',
          spent: 18,
          currency: 'USD',
          estimated: true,
          request_id: settleRequestId,
        };
        const baseMs = Date.now() + 1_000;
        const t1 = new Date(baseMs);
        const t2 = new Date(baseMs + 50);

        const [first, second] = await Promise.all([
          logAction(ctx, settleInput, t1),
          logAction(ctx, settleInput, t2),
        ]);

        expect(first.action_id).toBe(holdSlug);
        expect(second.action_id).toBe(holdSlug);
        expect(first.status).toBe('done');
        expect(second.status).toBe('done');
        expect([first.replayed, second.replayed].sort()).toEqual([false, true]);
        const writer = first.replayed ? second : first;
        expect(writer.settled_hold).toBe(true);

        const page = await engine.getPage(holdSlug, { sourceId: 'default' });
        expect(page).not.toBeNull();
        expect((page!.frontmatter.action as { status: string }).status).toBe('done');
        expect((page!.frontmatter.money as { spent: number }).spent).toBe(18);
      });

      test('concurrent identical policyReserve calls with the same request_id and differing clocks replay cleanly without double-holding', async () => {
        const rules: PolicyRule[] = [
          {
            id: 'supplies-day',
            verb: 'spend',
            decision: 'allow',
            limit: { amount: 50, currency: 'USD' },
            window: 'day',
            merchant: 'supplies-example',
          },
          { id: 'spend', verb: 'spend', decision: 'ask' },
        ];
        await applyPolicyChange(engine, {
          scope: 'owner',
          rules,
          change: 'enable day budget for concurrent reserve replay verification',
          probe: OWNER_PROBE,
        });
        try {
          const ctx = localCtx(engine);
          const requestId = randomUUID();
          const input = {
            verb: 'spend' as const,
            amount: { amount: 40, currency: 'USD' },
            merchant: 'supplies-example',
            summary: 'Concurrent identical budget hold',
            request_id: requestId,
          };
          const baseMs = Date.now();
          const t1 = new Date(baseMs);
          const t2 = new Date(baseMs + 50);

          const [first, second] = await Promise.all([
            policyReserve(ctx, input, t1),
            policyReserve(ctx, input, t2),
          ]);

          expect(first.decision).toBe('allow');
          expect(second.decision).toBe('allow');
          expect(first.reservation?.action_id).toBeTruthy();
          expect(second.reservation?.action_id).toBe(first.reservation?.action_id);
          expect([Boolean(first.replayed), Boolean(second.replayed)].sort()).toEqual([false, true]);

          const persisted = await listActionPagesByRequestId(engine, requestId);
          expect(persisted).toHaveLength(1);
          expect(persisted[0]!.slug).toBe(first.reservation!.action_id);
        } finally {
          await applyPolicyChange(engine, {
            scope: 'owner',
            rules: [{ id: 'spend', verb: 'spend', decision: 'ask' }],
            change: 'restore default spend policy',
            probe: OWNER_PROBE,
          });
        }
      });

      test('reusing the same request_id with genuinely different payload or operation fails closed with idempotency_conflict', async () => {
        const ctx = localCtx(engine);

        // 1. Sequential logAction payload mismatch.
        const seqId = randomUUID();
        const created = await logAction(ctx, {
          verb: 'spend',
          summary: 'Original transit fare',
          spent: 10,
          currency: 'USD',
          estimated: true,
          request_id: seqId,
        });
        const seqErr = await caught(() =>
          logAction(ctx, {
            verb: 'spend',
            summary: 'Original transit fare',
            spent: 99,
            currency: 'USD',
            estimated: true,
            request_id: seqId,
          }),
        );
        expect((seqErr as { code?: string }).code).toBe('idempotency_conflict');
        const seqPages = await listActionPagesByRequestId(engine, seqId);
        expect(seqPages).toHaveLength(1);
        expect(seqPages[0]!.slug).toBe(created.action_id);
        expect((seqPages[0]!.frontmatter.money as { spent: number }).spent).toBe(10);

        // 2. Concurrent logAction calls carrying genuinely different payloads under the same request_id.
        const raceId = randomUUID();
        const t1 = new Date('2026-06-01T12:05:00.000Z');
        const t2 = new Date('2026-06-01T12:05:00.050Z');
        const settled = await Promise.allSettled([
          logAction(
            ctx,
            {
              verb: 'spend',
              summary: 'Payload alpha',
              spent: 12,
              currency: 'USD',
              estimated: true,
              request_id: raceId,
            },
            t1,
          ),
          logAction(
            ctx,
            {
              verb: 'spend',
              summary: 'Payload beta',
              spent: 88,
              currency: 'USD',
              estimated: true,
              request_id: raceId,
            },
            t2,
          ),
        ]);
        const fulfilled = settled.filter((r) => r.status === 'fulfilled');
        const rejected = settled.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
        expect(fulfilled).toHaveLength(1);
        expect(rejected).toHaveLength(1);
        expect((rejected[0]!.reason as { code?: string }).code).toBe('idempotency_conflict');
        expect(await listActionPagesByRequestId(engine, raceId)).toHaveLength(1);

        // 3. policyReserve payload mismatch and cross-operation reuse with logAction.
        const reserveId = randomUUID();
        const reserved = await policyReserve(ctx, {
          verb: 'spend',
          amount: { amount: 15, currency: 'USD' },
          summary: 'Original reservation',
          request_id: reserveId,
        });
        expect(reserved.reservation).toBeTruthy();

        const reserveMismatch = await caught(() =>
          policyReserve(ctx, {
            verb: 'spend',
            amount: { amount: 30, currency: 'USD' },
            summary: 'Original reservation',
            request_id: reserveId,
          }),
        );
        expect((reserveMismatch as { code?: string }).code).toBe('idempotency_conflict');

        const crossOpMismatch = await caught(() =>
          logAction(ctx, {
            verb: 'spend',
            action_id: reserved.reservation!.action_id,
            status: 'done',
            spent: 15,
            currency: 'USD',
            estimated: true,
            request_id: reserveId,
          }),
        );
        expect((crossOpMismatch as { code?: string }).code).toBe('idempotency_conflict');
      });
    });

    describe('#12465: effective_date registered backfill honors brain.timezone and full TIMESTAMPTZ instant', () => {
      const FIXTURES = [
        {
          key: 'dateOnly',
          dateLiteral: '2024-07-15',
          expectedNewYork: '2024-07-15T00:00:00.000Z',
          expectedUtc: '2024-07-15T00:00:00.000Z',
        },
        {
          key: 'naiveSummer',
          dateLiteral: '2024-07-15T10:00:00',
          expectedNewYork: '2024-07-15T14:00:00.000Z',
          expectedUtc: '2024-07-15T10:00:00.000Z',
        },
        {
          key: 'naiveWinter',
          dateLiteral: '2024-01-15T10:00:00',
          expectedNewYork: '2024-01-15T15:00:00.000Z',
          expectedUtc: '2024-01-15T10:00:00.000Z',
        },
        {
          key: 'explicitOffset',
          dateLiteral: '2024-07-15T10:00:00+02:00',
          expectedNewYork: '2024-07-15T08:00:00.000Z',
          expectedUtc: '2024-07-15T08:00:00.000Z',
        },
      ] as const;

      async function seedQuotedPages(
        targetEngine: BrainEngine,
        prefix: string,
      ): Promise<Array<{ slug: string; id: number; key: (typeof FIXTURES)[number]['key']; expectedNewYork: string; expectedUtc: string }>> {
        const seeded = [];
        for (const f of FIXTURES) {
          const slug = `notes/${prefix}-${f.key.toLowerCase()}`;
          const md = `---\ntype: note\ntitle: Backfill ${prefix} ${f.key}\ndate: "${f.dateLiteral}"\n---\nFixture content for ${f.key}.\n`;
          await importFromContent(targetEngine, slug, md, { noEmbed: true });
          const [row] = await targetEngine.executeRaw<{ id: number }>(
            `SELECT id FROM pages WHERE source_id = 'default' AND slug = $1 AND deleted_at IS NULL`,
            [slug],
          );
          seeded.push({
            slug,
            id: Number(row!.id),
            key: f.key,
            expectedNewYork: f.expectedNewYork,
            expectedUtc: f.expectedUtc,
          });
        }
        return seeded;
      }

      test('parity baseline: importFromContent and backfillEffectiveDate resolve brain.timezone and full UTC instants under non-UTC session timezones', async () => {
        await engine.setConfig('brain.timezone', 'America/New_York');
        try {
          await withSessionTimeZone('Etc/GMT-9', async (tzEngine) => {
            const seeded = await seedQuotedPages(tzEngine, 'parity-baseline');
            for (const item of seeded) {
              const afterImport = await readPageEffectiveDateUtc(tzEngine, item.slug);
              expect(afterImport.utc_iso).toBe(item.expectedNewYork);
              expect(afterImport.source).toBe('date');
            }

            const ids = seeded.map((s) => s.id);
            await tzEngine.executeRaw(
              `UPDATE pages SET effective_date = NULL, effective_date_source = NULL WHERE id = ANY($1::int[])`,
              [ids],
            );
            await backfillEffectiveDate(tzEngine, { fresh: true, onlyIds: new Set(ids) });
            for (const item of seeded) {
              const afterBackfill = await readPageEffectiveDateUtc(tzEngine, item.slug);
              expect(afterBackfill.utc_iso).toBe(item.expectedNewYork);
              expect(afterBackfill.source).toBe('date');
            }
          });
        } finally {
          await engine.unsetConfig('brain.timezone');
        }
      });

      for (const sessionZone of ['Etc/GMT-9', 'Asia/Tokyo', 'Etc/GMT+8', 'America/Los_Angeles'] as const) {
        test(`registered effective_date backfill under session timezone ${sessionZone} honors brain.timezone=America/New_York and preserves full UTC instants`, async () => {
          const reg = getBackfill('effective_date');
          expect(reg).toBeDefined();

          await engine.setConfig('brain.timezone', 'America/New_York');
          try {
            const tag = sessionZone.replace(/[^a-z0-9]/gi, '').toLowerCase();
            await withSessionTimeZone(sessionZone, async (tzEngine) => {
              const seeded = await seedQuotedPages(tzEngine, `reg-${tag}`);
              const ids = seeded.map((s) => s.id);

              await tzEngine.executeRaw(
                `UPDATE pages SET effective_date = NULL, effective_date_source = NULL WHERE id = ANY($1::int[])`,
                [ids],
              );
              await clearBackfillCheckpoint(tzEngine, 'effective_date');

              const res = await runBackfill(tzEngine, reg!.spec, { fresh: true });
              expect(res.errors).toBe(0);
              expect(res.updated).toBeGreaterThanOrEqual(seeded.length);

              const actual: Record<string, { utc_iso: string | null; source: string | null }> = {};
              const expected: Record<string, { utc_iso: string; source: string }> = {};
              for (const item of seeded) {
                actual[item.key] = await readPageEffectiveDateUtc(tzEngine, item.slug);
                expected[item.key] = { utc_iso: item.expectedNewYork, source: 'date' };
              }
              expect(actual).toEqual(expected);
            });
          } finally {
            await engine.unsetConfig('brain.timezone');
          }
        });
      }

      test('registered effective_date backfill with brain.timezone unset keeps date-only at UTC midnight and naive datetimes in UTC under Etc/GMT-9', async () => {
        const reg = getBackfill('effective_date');
        expect(reg).toBeDefined();
        await engine.unsetConfig('brain.timezone');

        await withSessionTimeZone('Etc/GMT-9', async (tzEngine) => {
          const seeded = await seedQuotedPages(tzEngine, 'reg-unset-tz');
          const ids = seeded.map((s) => s.id);

          await tzEngine.executeRaw(
            `UPDATE pages SET effective_date = NULL, effective_date_source = NULL WHERE id = ANY($1::int[])`,
            [ids],
          );
          await clearBackfillCheckpoint(tzEngine, 'effective_date');

          const res = await runBackfill(tzEngine, reg!.spec, { fresh: true });
          expect(res.errors).toBe(0);
          expect(res.updated).toBeGreaterThanOrEqual(seeded.length);

          const actual: Record<string, { utc_iso: string | null; source: string | null }> = {};
          const expected: Record<string, { utc_iso: string; source: string }> = {};
          for (const item of seeded) {
            actual[item.key] = await readPageEffectiveDateUtc(tzEngine, item.slug);
            expected[item.key] = { utc_iso: item.expectedUtc, source: 'date' };
          }
          expect(actual).toEqual(expected);
        });
      });
    });

    describe('#11992: expireFactAtDate UTC midnight invariance across session timezones', () => {
      test('UTC baseline: expireFactAtDate sets UTC midnight and ignores repeat expiry', async () => {
        await withSessionTimeZone('UTC', async (tzEngine) => {
          const entity = 'notes/fact-expiry-utc-baseline';
          const { id } = await tzEngine.insertFact(
            { fact: 'Baseline active fact', source: 'fixture', entity_slug: entity },
            { source_id: 'default' },
          );
          await tzEngine.expireFactAtDate(id, '2026-01-15');
          await tzEngine.expireFactAtDate(id, '2026-01-16');

          expect(await tzEngine.listFactsByEntity('default', entity)).toEqual([]);
          const sqlRow = await readFactValidUntilUtc(tzEngine, id);
          expect(sqlRow.expired).toBe(true);
          expect(sqlRow.utc_iso).toBe('2026-01-15T00:00:00.000Z');

          const [factRow] = await tzEngine.listFactsByEntity('default', entity, { activeOnly: false });
          expect(factRow!.valid_until!.toISOString()).toBe('2026-01-15T00:00:00.000Z');
          expect(factRow!.expired_at).toBeInstanceOf(Date);
        });
      });

      for (const sessionZone of ['Etc/GMT-9', 'Asia/Tokyo'] as const) {
        test(`positive session timezone offset (${sessionZone}, UTC+9): expireFactAtDate stores 2026-01-15T00:00:00.000Z and preserves first expiry`, async () => {
          await withSessionTimeZone(sessionZone, async (tzEngine) => {
            const tag = sessionZone.replace(/[^a-z0-9]/gi, '').toLowerCase();
            const entity = `notes/fact-expiry-pos-${tag}`;
            const { id } = await tzEngine.insertFact(
              { fact: `Fact expired under ${sessionZone}`, source: 'fixture', entity_slug: entity },
              { source_id: 'default' },
            );

            await tzEngine.expireFactAtDate(id, '2026-01-15');
            await tzEngine.expireFactAtDate(id, '2026-01-16');
            await tzEngine.expireFactAtDate(999_999, '2026-01-15');

            expect(await tzEngine.listFactsByEntity('default', entity)).toEqual([]);

            const sqlRow = await readFactValidUntilUtc(tzEngine, id);
            expect(sqlRow.expired).toBe(true);
            expect(sqlRow.utc_iso).toBe('2026-01-15T00:00:00.000Z');

            const [factRow] = await tzEngine.listFactsByEntity('default', entity, { activeOnly: false });
            expect(factRow!.valid_until!.toISOString()).toBe('2026-01-15T00:00:00.000Z');
            expect(factRow!.expired_at).toBeInstanceOf(Date);
          });
        });
      }

      for (const sessionZone of ['Etc/GMT+8', 'America/Los_Angeles'] as const) {
        test(`negative session timezone offset (${sessionZone}, UTC-8): expireFactAtDate stores 2026-01-15T00:00:00.000Z and preserves first expiry`, async () => {
          await withSessionTimeZone(sessionZone, async (tzEngine) => {
            const tag = sessionZone.replace(/[^a-z0-9]/gi, '').toLowerCase();
            const entity = `notes/fact-expiry-neg-${tag}`;
            const { id } = await tzEngine.insertFact(
              { fact: `Fact expired under ${sessionZone}`, source: 'fixture', entity_slug: entity },
              { source_id: 'default' },
            );

            await tzEngine.expireFactAtDate(id, '2026-01-15');
            await tzEngine.expireFactAtDate(id, '2026-01-16');

            expect(await tzEngine.listFactsByEntity('default', entity)).toEqual([]);

            const sqlRow = await readFactValidUntilUtc(tzEngine, id);
            expect(sqlRow.expired).toBe(true);
            expect(sqlRow.utc_iso).toBe('2026-01-15T00:00:00.000Z');

            const [factRow] = await tzEngine.listFactsByEntity('default', entity, { activeOnly: false });
            expect(factRow!.valid_until!.toISOString()).toBe('2026-01-15T00:00:00.000Z');
            expect(factRow!.expired_at).toBeInstanceOf(Date);
          });
        });
      }
    });
  });
}
