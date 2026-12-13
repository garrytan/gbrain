/**
 * GST-6663: readIdentitySiblings runs its title-scan statement with Postgres
 * per-statement JIT off (`executeRaw(..., { jitOff: true })`) so correlated
 * private-page visibility subplans do not trigger ~700 ms LLVM compilation on
 * every resolved entity lookup.
 *
 * Plan assertions use a one-connection engine with `jit_above_cost = 0` so any
 * statement running with JIT enabled emits a `"JIT"` block (control proves the
 * assertion fails without `jitOff: true`).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { hasDatabase, setupDB, teardownDB } from './helpers.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';

import { factEntitySlugs, readIdentitySiblings } from '../../src/core/mentions/siblings.ts';

const url = process.env.DATABASE_URL!;
type Raw = { sql: string; params: unknown[]; opts?: { jitOff?: boolean; prepare?: boolean } };

async function oneConnection(settings: string[]): Promise<PostgresEngine> {
  const engine = new PostgresEngine();
  await engine.connect({ engine: 'postgres', database_url: url, poolSize: 1 });
  for (const setting of settings) await engine.executeRaw(setting);
  return engine;
}

async function explain(engine: PostgresEngine, raw: Raw, opts?: { jitOff?: boolean }): Promise<string> {
  const [row] = await engine.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${raw.sql}`, raw.params, opts);
  return JSON.stringify(row!['QUERY PLAN']);
}

async function captureSiblings(
  engine: PostgresEngine,
  opts: { excludePrivate: boolean; excludeQuarantined?: boolean },
): Promise<{ result: Awaited<ReturnType<typeof readIdentitySiblings>>; statements: Raw[] }> {
  const statements: Raw[] = [];
  const execute = engine.executeRaw.bind(engine);
  const spy = Object.assign(Object.create(engine), {
    executeRaw: (sql: string, params?: unknown[], callOpts?: Raw['opts']) => {
      if (/FROM pages/.test(sql) && /lower\(title\)/.test(sql)) {
        statements.push({ sql, params: params ?? [], opts: callOpts });
      }
      return execute(sql, params, callOpts);
    },
  }) as PostgresEngine;
  const result = await readIdentitySiblings(
    spy,
    'default',
    { slug: 'accounts/solaris-example', title: 'Account sheet: Solaris Example' },
    opts,
  );
  return { result, statements };
}

(hasDatabase() ? describe : describe.skip)('readIdentitySiblings per-statement JIT opt-out (Postgres)', () => {
  let engine: PostgresEngine;

  beforeAll(async () => {
    engine = await setupDB();
    await engine.putPage('accounts/solaris-example', { type: 'company', title: 'Account sheet: Solaris Example', compiled_truth: 'Account sheet body.', frontmatter: {} });
    await engine.putPage('crm/solaris-example', { type: 'company', title: 'CRM record: Solaris Example', compiled_truth: 'CRM record body.', frontmatter: {} });
    await engine.putPage('private/solaris-example', { type: 'company', title: 'Private memo: Solaris Example', compiled_truth: 'Secret board memo.', frontmatter: { visibility: 'private' } });
    await engine.putPage('junk/solaris-example', { type: 'company', title: 'Scraped page: Solaris Example', compiled_truth: 'Junk body.', frontmatter: { quarantine: { reason: 'captcha' } } });
  }, 120_000);

  afterAll(async () => { await teardownDB(); });

  test('runs with JIT off (no JIT block in EXPLAIN), keeps privacy/quarantine fences, and does not leak jit=off to subsequent calls', async () => {
    const reader = await oneConnection(['SET jit = on', 'SET jit_above_cost = 0']);
    try {
      const remote = await captureSiblings(reader, { excludePrivate: true, excludeQuarantined: true });
      expect(remote.result.pages.map(p => p.slug)).toEqual(['crm/solaris-example']);
      expect(remote.statements).toHaveLength(1);
      expect(remote.statements[0]!.opts).toEqual({ jitOff: true });

      // Applied setting proof: with captured opts ({ jitOff: true }), EXPLAIN shows no JIT block; without opts, JIT compiles.
      expect((await explain(reader, remote.statements[0]!, remote.statements[0]!.opts)).includes('"JIT"')).toBe(false);
      expect((await explain(reader, remote.statements[0]!)).includes('"JIT"')).toBe(true);

      // Privacy & quarantine parity
      const remoteWithJunk = await captureSiblings(reader, { excludePrivate: true, excludeQuarantined: false });
      expect(remoteWithJunk.result.pages.map(p => p.slug)).toEqual(['crm/solaris-example', 'junk/solaris-example']);
      const localNoJunk = await captureSiblings(reader, { excludePrivate: false, excludeQuarantined: true });
      expect(localNoJunk.result.pages.map(p => p.slug)).toEqual(['crm/solaris-example', 'private/solaris-example']);
      const slugs = await factEntitySlugs(reader, 'default', 'accounts/solaris-example', { excludePrivate: true });
      expect(slugs).toContain('crm/solaris-example');
      expect(slugs).not.toContain('private/solaris-example');

      // Zero leakage to subsequent calls on the same connection
      expect(await reader.executeRaw<{ jit: string }>(`SELECT current_setting('jit') AS jit`)).toEqual([{ jit: 'on' }]);
    } finally { await reader.disconnect(); }
  }, 60_000);

  test('when server jit is already off, runs as a plain read with identical sibling results', async () => {
    const reader = await oneConnection(['SET jit = off', 'SET jit_above_cost = 0']);
    try {
      const remote = await captureSiblings(reader, { excludePrivate: true, excludeQuarantined: true });
      expect(remote.result.pages.map(p => p.slug)).toEqual(['crm/solaris-example']);
      expect(remote.statements).toHaveLength(1);
      expect((await explain(reader, remote.statements[0]!, remote.statements[0]!.opts)).includes('"JIT"')).toBe(false);
      expect(await reader.executeRaw<{ jit: string }>(`SELECT current_setting('jit') AS jit`)).toEqual([{ jit: 'off' }]);
    } finally { await reader.disconnect(); }
  }, 60_000);

  test('inside a caller transaction, runs JIT off and restores the caller setting without leaking', async () => {
    const reader = await oneConnection(['SET jit = on', 'SET jit_above_cost = 0']);
    try {
      const outcome = await reader.transaction(async tx => {
        const captured = await captureSiblings(tx as PostgresEngine, { excludePrivate: true, excludeQuarantined: true });
        expect(captured.statements).toHaveLength(1);
        expect(captured.statements[0]!.opts).toEqual({ jitOff: true });
        expect((await explain(tx as PostgresEngine, captured.statements[0]!, captured.statements[0]!.opts)).includes('"JIT"')).toBe(false);
        const sibOn = captured.result;
        const afterOn = await tx.executeRaw<{ jit: string }>(`SELECT current_setting('jit') AS jit`);
        const innerCheck = await tx.executeRaw<{ jit: string }>(`SELECT current_setting('jit') AS jit`, [], { jitOff: true });
        const afterInner = await tx.executeRaw<{ jit: string }>(`SELECT current_setting('jit') AS jit`);

        await tx.executeRaw('SET LOCAL jit = off');
        const sibOff = await readIdentitySiblings(tx, 'default',
          { slug: 'accounts/solaris-example', title: 'Account sheet: Solaris Example' },
          { excludePrivate: true, excludeQuarantined: true });
        const afterOff = await tx.executeRaw<{ jit: string }>(`SELECT current_setting('jit') AS jit`);

        return {
          sibOn: sibOn.pages.map(p => p.slug),
          sibOff: sibOff.pages.map(p => p.slug),
          jits: [afterOn[0]!.jit, innerCheck[0]!.jit, afterInner[0]!.jit, afterOff[0]!.jit],
        };
      });
      expect(outcome.sibOn).toEqual(['crm/solaris-example']);
      expect(outcome.sibOff).toEqual(['crm/solaris-example']);
      expect(outcome.jits).toEqual(['on', 'off', 'on', 'off']);
      expect(await reader.executeRaw<{ jit: string }>(`SELECT current_setting('jit') AS jit`)).toEqual([{ jit: 'on' }]);
    } finally { await reader.disconnect(); }
  }, 60_000);
});
