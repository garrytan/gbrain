/**
 * GST-6663: readIdentitySiblings passes the existing per-statement JIT opt-out
 * (`{ jitOff: true }`) on its title-scan `executeRaw` call without altering
 * sibling grouping, privacy/quarantine filters, deadline wrapping, PGLite, or
 * fail-soft fallbacks (including Rust capability refusals).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { RustEngine } from '../src/core/rust-engine.ts';
import { factEntitySlugs, readIdentitySiblings } from '../src/core/mentions/siblings.ts';
import { deadlineBoundEngine, withStatementDeadline } from '../src/core/statement-deadline.ts';
import { mentionBrain, page, resetMentionBrain } from './helpers/mention-brain.ts';

interface RawCall {
  sql: string;
  params: unknown[] | undefined;
  opts: { signal?: AbortSignal; timeoutMs?: number; deadlineAt?: number; jitOff?: boolean; prepare?: boolean } | undefined;
}

describe('readIdentitySiblings per-statement jitOff contract', () => {
  test('passes { jitOff: true } on executeRaw for both excludePrivate=true and excludePrivate=false, and via factEntitySlugs', async () => {
    const calls: RawCall[] = [];
    const engine = {
      kind: 'postgres',
      getConfig: async () => null,
      executeRaw: async (sql: string, params?: unknown[], opts?: RawCall['opts']) => {
        calls.push({ sql, params, opts });
        if (sql.includes('SELECT title FROM pages')) return [{ title: 'Account sheet: Widget Co' }];
        if (sql.includes('lower(title)')) {
          return [
            { slug: 'accounts/widget-co', title: 'Account sheet: Widget Co', type: 'company', identity: null },
            { slug: 'crm/widget-co', title: 'CRM record: Widget Co', type: 'company', identity: null },
          ];
        }
        return [];
      },
    } as unknown as BrainEngine;

    const remoteRes = await readIdentitySiblings(engine, 'default', { slug: 'accounts/widget-co', title: 'Account sheet: Widget Co' }, { excludePrivate: true, pack: null });
    const localRes = await readIdentitySiblings(engine, 'default', { slug: 'accounts/widget-co', title: 'Account sheet: Widget Co' }, { excludePrivate: false, pack: null });
    const slugs = await factEntitySlugs(engine, 'default', 'accounts/widget-co', { excludePrivate: true });

    expect(remoteRes.pages.map(p => p.slug)).toEqual(['crm/widget-co']);
    expect(localRes.pages.map(p => p.slug)).toEqual(['crm/widget-co']);
    expect(slugs).toContain('crm/widget-co');

    const titleCalls = calls.filter(c => c.sql.includes('lower(title)'));
    expect(titleCalls).toHaveLength(3);
    for (const c of titleCalls) expect(c.opts).toEqual({ jitOff: true });
  });

  test('preserves { jitOff: true } through deadlineBoundEngine alongside timeoutMs and deadlineAt', async () => {
    const seen: Array<RawCall['opts']> = [];
    const rawEngine = {
      kind: 'postgres',
      getConfig: async () => null,
      executeRaw: async (sql: string, _params?: unknown[], opts?: RawCall['opts']) => {
        if (sql.includes('lower(title)')) seen.push(opts);
        return [
          { slug: 'accounts/widget-co', title: 'Account sheet: Widget Co', type: 'company', identity: null },
          { slug: 'crm/widget-co', title: 'CRM record: Widget Co', type: 'company', identity: null },
        ];
      },
    } as unknown as BrainEngine;

    const wrapped = deadlineBoundEngine(rawEngine);
    const scope = { startedAt: Date.now(), deadlineAt: Date.now() + 10_000, expired: false };
    const res = await withStatementDeadline(scope, () =>
      readIdentitySiblings(wrapped, 'default', { slug: 'accounts/widget-co', title: 'Account sheet: Widget Co' }, { excludePrivate: true, pack: null }));

    expect(res.pages.map(p => p.slug)).toEqual(['crm/widget-co']);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.jitOff).toBe(true);
    expect(seen[0]?.timeoutMs).toBeGreaterThan(0);
    expect(seen[0]?.deadlineAt).toBe(scope.deadlineAt);
    expect(seen[0]?.signal).toBeInstanceOf(AbortSignal);
  });

  test('fallback behavior: 2-arg mock engine works and Rust/capability/read refusals fail soft', async () => {
    const twoArgMock = {
      kind: 'pglite',
      getConfig: async () => null,
      executeRaw: async (_sql: string, _params?: unknown[]) => [
        { slug: 'accounts/widget-co', title: 'Account sheet: Widget Co', type: 'company', identity: null },
        { slug: 'crm/widget-co', title: 'CRM record: Widget Co', type: 'company', identity: null },
      ],
    } as unknown as BrainEngine;
    const ok = await readIdentitySiblings(twoArgMock, 'default', { slug: 'accounts/widget-co', title: 'Account sheet: Widget Co' }, { excludePrivate: true, pack: null });
    expect(ok.pages.map(p => p.slug)).toEqual(['crm/widget-co']);

    // Real RustEngine.prototype.executeRaw rejects engine_capability_missing (raw_sql) regardless of { jitOff: true };
    // readIdentitySiblings catches it fail-soft identically to before.
    const rustLike = Object.assign(Object.create(RustEngine.prototype), {
      kind: 'rust',
      getConfig: async () => null,
    }) as unknown as BrainEngine;
    await expect(rustLike.executeRaw('SELECT 1', [], { jitOff: true })).rejects.toMatchObject({ code: 'engine_capability_missing' });
    const refused = await readIdentitySiblings(rustLike, 'default', { slug: 'accounts/widget-co', title: 'Account sheet: Widget Co' }, { excludePrivate: true, pack: null });
    expect(refused).toEqual({ pages: [], capped: false });
  });
});

describe('readIdentitySiblings PGLite parity with jitOff option', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => { engine = await mentionBrain(); }, 120_000);
  afterAll(async () => { await engine.disconnect(); });
  beforeEach(async () => { await resetMentionBrain(engine); });

  test('PGLite ignores jitOff cleanly and keeps sibling grouping, privacy, and quarantine fences identical', async () => {
    await page(engine, 'accounts/solaris-example', 'company', 'Account sheet: Solaris Example', 'Account sheet body.');
    await page(engine, 'crm/solaris-example', 'company', 'CRM record: Solaris Example', 'CRM body.');
    await page(engine, 'private/solaris-example', 'company', 'Private memo: Solaris Example', 'Secret memo.', { frontmatter: { visibility: 'private' } });
    await page(engine, 'junk/solaris-example', 'company', 'Scraped page: Solaris Example', 'Junk body.', { frontmatter: { quarantine: { reason: 'captcha' } } });

    const remoteClean = await readIdentitySiblings(engine, 'default',
      { slug: 'accounts/solaris-example', title: 'Account sheet: Solaris Example' },
      { excludePrivate: true, excludeQuarantined: true });
    expect(remoteClean.pages.map(p => p.slug)).toEqual(['crm/solaris-example']);

    const remoteWithJunk = await readIdentitySiblings(engine, 'default',
      { slug: 'accounts/solaris-example', title: 'Account sheet: Solaris Example' },
      { excludePrivate: true, excludeQuarantined: false });
    expect(remoteWithJunk.pages.map(p => p.slug)).toEqual(['crm/solaris-example', 'junk/solaris-example']);

    const localNoJunk = await readIdentitySiblings(engine, 'default',
      { slug: 'accounts/solaris-example', title: 'Account sheet: Solaris Example' },
      { excludePrivate: false, excludeQuarantined: true });
    expect(localNoJunk.pages.map(p => p.slug)).toEqual(['crm/solaris-example', 'private/solaris-example']);

    const remoteSlugs = await factEntitySlugs(engine, 'default', 'accounts/solaris-example', { excludePrivate: true });
    expect(remoteSlugs).toContain('accounts/solaris-example');
    expect(remoteSlugs).toContain('crm/solaris-example');
    expect(remoteSlugs).not.toContain('private/solaris-example');
  });
});
