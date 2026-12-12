/**
 * run_doctor confines a source-bound caller's report to its source. A trusted local caller (the CLI, an in-process host)
 * carries its source in the context's sourceId, so a report taken with sourceId 'source-a' must not grade or name 'source-b'.
 * run_doctor read its scope through the reader helper, which returns no narrowing for every trusted local caller, so the local
 * report spanned every source again (stale 'source-b' and a stale count of 1).
 *
 * Controls: the brain-wide local report (no sourceId narrowing is requested with the all-sources sentinel) still names both
 * sources, and the `only` / `tier` path (already scoped) names only the caller's source.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { payloadOf } from './helpers/as-payload.ts';

const A = 'source-a';
const B = 'source-b';

for (const kind of testBackends()) {
  describe(`run_doctor trusted local source scope (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let home: string;
    let dirs: string[] = [];
    beforeAll(async () => {
      home = mkdtempSync(join(tmpdir(), 'gbrain-doctor-local-scope-'));
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema(); engine = lite; close = () => lite.disconnect(); }
      dirs = [mkdtempSync(join(tmpdir(), 'gbrain-scope-a-')), mkdtempSync(join(tmpdir(), 'gbrain-scope-b-'))];
      await engine.executeRaw(
        `INSERT INTO sources (id, name, local_path, last_sync_at) VALUES ($1, 'Source A', $3, now()), ($2, 'Source B', $4, now() - interval '100 hours')`,
        [A, B, dirs[0], dirs[1]]);
    }, 120_000);
    afterAll(async () => { await close?.(); for (const dir of [home, ...dirs]) rmSync(dir, { recursive: true, force: true }); });

    const run = async (sourceId: string, params: Record<string, unknown>) =>
      JSON.stringify(payloadOf(await withEnv({ GBRAIN_HOME: home, GBRAIN_AUDIT_DIR: undefined }, () =>
        dispatchToolCall(engine, 'run_doctor', { ...params }, { remote: false, sourceId }))));

    test('a trusted local report taken in one source names no other source', async () => {
      const seen = { inA: (await run(A, {})).includes(B), inAll: (await run('__all__', {})).includes(B) };
      expect(seen).toEqual({ inA: false, inAll: true });
    }, 120_000);

    test('a remote admin key granted one source gets the same confinement (the member row)', async () => {
      const auth = { token: '', clientId: 'doctor-scope-key', scopes: ['read', 'admin'], sourceId: A, allowedSources: [A], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 };
      const out = JSON.stringify(payloadOf(await withEnv({ GBRAIN_HOME: home, GBRAIN_AUDIT_DIR: undefined }, () =>
        dispatchToolCall(engine, 'run_doctor', {}, { remote: true, transport: 'http', auth: auth as never, sourceId: A }))));
      expect(out.includes(B)).toBe(false);
      expect(out.includes('sync_freshness')).toBe(true);
    }, 120_000);

    test('the only path confines a trusted local caller to its source the same way', async () => {
      const params = { only: ['sync_freshness'] };
      expect({ inA: (await run(A, params)).includes(B), inAll: (await run('__all__', params)).includes(B) }).toEqual({ inA: false, inAll: true });
    }, 120_000);
  });
}
