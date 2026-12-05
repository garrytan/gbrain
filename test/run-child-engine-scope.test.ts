import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { WriteAuthority } from '../src/core/persistence/model.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { runChildJobEntry } from '../src/core/minions/run-child.ts';
import { authorizePageVisibility } from '../src/core/persistence/page-visibility.ts';
import { scopedSchemaVersion } from '../src/core/search/private-visibility.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

for (const backend of testBackends()) {
  describe(`runChildJobEntry engine scope (#10988) [${backend}]`, () => {
    let engine: BrainEngine;
    let teardown: () => Promise<void>;
    let dir: string;

    beforeAll(async () => {
      dir = mkdtempSync(join(tmpdir(), `gbrain-run-child-scope-${backend}-`));
      if (backend === 'postgres') {
        const pg = await isolatedPersistencePostgres(requirePostgresTestDatabase());
        engine = pg.engine;
        teardown = pg.close;
      } else {
        const pglite = new PGLiteEngine();
        await pglite.connect({ database_url: '' });
        await pglite.initSchema();
        engine = pglite;
        teardown = async () => { await pglite.disconnect(); };
      }
      // Register an owner-only source plus a public page, private page, and owner-only page.
      await engine.executeRaw(
        `INSERT INTO sources (id, name, config) VALUES ('owner-vault', 'owner-vault', '{"owner_only":true}'::jsonb) ON CONFLICT (id) DO NOTHING`,
      );
      await engine.putPage('notes/public-reflection', {
        type: 'note',
        title: 'Public Reflection',
        compiled_truth: 'Visible reflection body.',
        timeline: '',
        frontmatter: {},
      }, { sourceId: 'default' });
      await engine.putPage('notes/private-secret', {
        type: 'note',
        title: 'Private Secret',
        compiled_truth: 'Private body.',
        timeline: '',
        frontmatter: { visibility: 'private' },
      }, { sourceId: 'default' });
      await engine.putPage('notes/vault-item', {
        type: 'note',
        title: 'Vault Item',
        compiled_truth: 'Owner-only vault body.',
        timeline: '',
        frontmatter: {},
      }, { sourceId: 'owner-vault' });
    }, 120_000);

    afterAll(async () => {
      await teardown?.();
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    });

    test('handler runs inside engine scope: public visibility succeeds while owner-only and private pages stay refused', async () => {
      const queue = new MinionQueue(engine);
      await queue.add('probe', {});
      const job = await queue.claim(`tok-scope-${backend}`, 30_000, 'default', ['probe']);
      if (!job) throw new Error('claim failed in test setup');

      let seenVersion: number | undefined;
      let publicOk = false;
      let privateErr: string | undefined;
      let ownerOnlyErr: string | undefined;

      const principal = { kind: 'stdio', id: 'stdio' };
      const defaultAuthority = { remote: true, sourceId: 'default', excludePrivate: true, principal } as unknown as WriteAuthority;
      const vaultAuthority = { remote: true, sourceId: 'owner-vault', excludePrivate: true, principal } as unknown as WriteAuthority;

      const code = await runChildJobEntry(
        engine,
        { jobId: job.id, lockToken: `tok-scope-${backend}`, resultPath: join(dir, 'out.json'), parentPid: 0 },
        {
          resolveHandler: () => async () => {
            seenVersion = scopedSchemaVersion();
            await authorizePageVisibility(engine, defaultAuthority, 'notes/public-reflection');
            publicOk = true;
            try {
              await authorizePageVisibility(engine, defaultAuthority, 'notes/private-secret');
            } catch (e) {
              privateErr = (e as { code?: string }).code ?? String(e);
            }
            try {
              await authorizePageVisibility(engine, vaultAuthority, 'notes/vault-item');
            } catch (e) {
              ownerOnlyErr = (e as { code?: string }).code ?? String(e);
            }
            return { ok: true };
          },
        },
      );

      expect(code).toBe(0);
      expect(typeof seenVersion).toBe('number');
      expect(publicOk).toBe(true);
      expect(privateErr).toBe('page_not_found');
      expect(ownerOnlyErr).toBe('page_not_found');
    });
  });
}
