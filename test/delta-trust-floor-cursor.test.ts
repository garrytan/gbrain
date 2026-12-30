/**
 * delta under a trust floor. The pages arm reads one window of changed pages, oldest first, and hides those below the
 * caller's floor (`min_trust`, the connection's floor, or `trust.read_policy=filter`) in that read. When they were hidden after
 * it, a window hidden as a whole held the cursor, and everything newer was never delivered.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operations, type OperationContext } from '../src/core/operations.ts';
import type { GBrainConfig } from '../src/core/config.ts';
import type { Notice } from '../src/core/agent-output.ts';
import type { TrustTier } from '../src/core/trust/tier.ts';
import { upsertSessionContextState } from '../src/core/context/session-state.ts';
import { DELTA_PAGE_FETCH_LIMIT } from '../src/core/context/turn-context.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type R = Record<string, any>;
const delta = operations.find((o) => o.name === 'delta')!;
const HOUR = 3_600_000;
const start = Date.now() - 3 * HOUR;
const at = (ms: number) => new Date(start + ms).toISOString();
const NEWSLETTERS = DELTA_PAGE_FETCH_LIMIT + 10;

for (const kind of testBackends()) describe(kind, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let notices: Notice[] = [];

  function ctx(connectionFloor?: TrustTier): OperationContext {
    return {
      engine, config: {} as GBrainConfig, logger: { info() {}, warn() {}, error() {} }, dryRun: false, sourceId: 'default',
      remote: connectionFloor !== undefined,
      ...(connectionFloor ? { auth: { token: 't', clientId: 'reader-1', scopes: ['read'], sourceId: 'default', minTrust: connectionFloor } } : {}),
      emitNotice: (n: Notice) => { notices.push(n); },
    } as unknown as OperationContext;
  }

  async function page(slug: string, when: string, external: boolean): Promise<void> {
    await engine.putPage(slug, { type: 'note', title: slug.split('/')[1]!, compiled_truth: `body of ${slug}` });
    await engine.executeRaw(
      `UPDATE pages SET updated_at = $1::text::timestamptz${external ? `, trust_tier = 'external_untrusted'` : ''} WHERE slug = $2`, [when, slug]);
  }

  /** Call delta until it says nothing is left (or `cap` calls), collecting the slugs in the order they arrive. */
  async function drain(c: OperationContext, first: R, next: (r: R) => R, cap = 8): Promise<{ slugs: string[]; done: boolean }> {
    const slugs: string[] = [];
    let args = first;
    for (let i = 0; i < cap; i++) {
      const r = (await delta.handler(c, args)) as R;
      slugs.push(...r.pages.map((p: R) => p.slug));
      if (!r.has_more) return { slugs, done: true };
      args = next(r);
    }
    return { slugs, done: false };
  }

  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); close = () => engine.disconnect(); }
    // One mail sync brings more newsletters than a single delta window holds; the owner's own notes come after it.
    for (let i = 0; i < NEWSLETTERS; i++) await page(`mail/newsletter-${String(i).padStart(3, '0')}`, at(1_000 * (i + 1)), true);
    await page('notes/launch-checklist', at(HOUR), false);
    await page('notes/item-a', at(2 * HOUR + 1_000), false);
    await page('mail/offer-a', at(2 * HOUR + 2_000), true);
    await page('notes/item-b', at(2 * HOUR + 3_000), false);
    await page('mail/offer-b', at(2 * HOUR + 4_000), true);
    await page('notes/item-c', at(2 * HOUR + 5_000), false);
  }, 120_000);
  afterAll(async () => { await close?.(); });

  const OWN = ['notes/launch-checklist', 'notes/item-a', 'notes/item-b', 'notes/item-c'];

  describe('delta: pages below the trust floor do not hold the cursor', () => {
    test('a session under trust.read_policy=filter gets the notes that follow a large mail sync', async () => {
      await upsertSessionContextState(engine, 'default', null, 's1', { lastWakeAt: at(0), cursorSlug: '', factsCursor: { at: at(0), id: 0 } });
      await engine.setConfig('trust.read_policy', 'filter');
      try {
        const got = await drain(ctx(), { session_id: 's1' }, () => ({ session_id: 's1' }));
        expect(got).toEqual({ slugs: OWN, done: true });
      } finally {
        await engine.setConfig('trust.read_policy', 'label');
      }
    });

    test('a connection with a trust floor drains with next_cursor.cursor', async () => {
      const got = await drain(ctx('unknown'), { since: at(0) }, (r) => ({ cursor: r.next_cursor.cursor }));
      expect(got).toEqual({ slugs: OWN, done: true });
    });

    test('an older client that passes since + since_slug with min_trust drains too', async () => {
      const got = await drain(ctx(), { since: at(0), min_trust: 'unknown' },
        (r) => ({ since: r.next_cursor.since, since_slug: r.next_cursor.slug, min_trust: 'unknown' }));
      expect(got).toEqual({ slugs: OWN, done: true });
    });

    test('a page dropped by the budget next to hidden pages still arrives, once', async () => {
      const since = at(2 * HOUR);
      notices = [];
      await delta.handler(ctx(), { since, min_trust: 'unknown', budget_tokens: 1 });
      const oneItem = Number((notices.find((n) => n.code === 'delta_incomplete')?.fix as R).mcp.arguments.budget_tokens) + 3;
      const got = await drain(ctx(), { since, min_trust: 'unknown', budget_tokens: oneItem },
        (r) => ({ cursor: r.next_cursor.cursor, min_trust: 'unknown', budget_tokens: oneItem }));
      expect(got).toEqual({ slugs: ['notes/item-a', 'notes/item-b', 'notes/item-c'], done: true });
    });

    test('without a floor every changed page arrives', async () => {
      const got = await drain(ctx(), { since: at(0) }, (r) => ({ cursor: r.next_cursor.cursor }));
      expect(got.done).toBe(true);
      expect(got.slugs).toHaveLength(NEWSLETTERS + 6);
    });

    test('the cursor never names a hidden page', async () => {
      const r = (await delta.handler(ctx('unknown'), { since: at(0), budget_tokens: 1 })) as R;
      const first = (await delta.handler(ctx('unknown'), { since: at(0) })) as R;
      for (const answer of [r, first]) {
        expect(JSON.stringify(answer)).not.toContain('mail/');
        const inner = String(answer.next_cursor.cursor).split('.').map((part) => Buffer.from(part, 'base64url').toString());
        expect(inner.join(' ')).not.toContain('mail/');
      }
    });

    test('pages of a guest source, whose rows still carry their old tier, do not hold it either', async () => {
      await engine.executeRaw("INSERT INTO sources (id, name, config) VALUES ('guests', 'guests', '{}'::jsonb)");
      for (let i = 0; i < NEWSLETTERS; i++) {
        const slug = `visits/note-${String(i).padStart(3, '0')}`;
        await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'left by a visitor' }, { sourceId: 'guests' });
        await engine.executeRaw(`UPDATE pages SET updated_at = $1::text::timestamptz WHERE slug = $2`, [at(i + 1), slug]);
      }
      await engine.executeRaw("INSERT INTO guest_sources (source_id, writers) VALUES ('guests', ARRAY[]::text[])");
      const c = { ...ctx('unknown'), auth: { token: 't', clientId: 'reader-1', scopes: ['read'], sourceId: 'default', minTrust: 'unknown', allowedSources: ['default', 'guests'] } } as OperationContext;
      const got = await drain(c, { since: at(0) }, (r) => ({ cursor: r.next_cursor.cursor }));
      expect(got).toEqual({ slugs: OWN, done: true });
    });
  });
});
