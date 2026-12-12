import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claimWorktree } from '../../src/core/persistence/ownership.ts';
import { submitPageMutation } from '../../src/core/persistence/page-mutations.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';

// #11469: run the foreground CLI, not runCycle directly. An unknown schema
// makes every page look owner-only if even one unrelated source is owner-only.
test('foreground dream consolidates readable pages but not private or missing inputs', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dream-scope-'));
  const root = join(home, 'brain');
  const sourceId = 'example';
  const eligible = ['blue', 'green', 'red', 'ochre', 'amber', 'indigo', 'violet'];
  const blocked = ['private-target', 'private-evidence', 'missing-evidence'];
  const pg = await isolatedPersistencePostgres(requirePostgresTestDatabase());
  const { engine } = pg;
  try {
    mkdirSync(root);
    await withEnv({ GBRAIN_HOME: home }, async () => {
      await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [sourceId, root]);
      await engine.executeRaw(`INSERT INTO sources(id,name,config) VALUES('vault','vault','{"owner_only":true}'::jsonb)`);
      await claimWorktree(engine, sourceId, root);
      const ctx = { engine, sourceId, remote: false as const, config: { engine: engine.kind, embedding_disabled: true },
        dryRun: false, logger: { info() {}, warn() {}, error() {} } };
      const [{ dims }] = await engine.executeRaw<{ dims: number }>(
        `SELECT atttypmod AS dims FROM pg_attribute WHERE attrelid='facts'::regclass AND attname='embedding'`);
      for (const name of [...eligible, ...blocked]) {
        for (const role of ['target', 'evidence']) {
          if (name === `missing-${role}`) continue;
          const visibility = name === `private-${role}` ? 'private' : 'world';
          await submitPageMutation(ctx, { operation: 'put_page', params: {
            slug: `projects/${name}-${role}`, request_id: randomUUID(),
            content: `---\ntitle: ${name} ${role}\ntype: project\nvisibility: ${visibility}\n---\nExample ${role}.`,
          } });
        }
        // Identical synthetic vectors; no embedding provider needed.
        await engine.executeRaw(`INSERT INTO facts(source_id,entity_slug,source_markdown_slug,source,fact,visibility,
            valid_from,embedding,embedding_model,embedded_text_hash,trust_tier,attributed_to)
          SELECT $1,$2,$3,'test',$4,'world',now()-i*interval '1 day',array_fill(1::real,ARRAY[$5::int])::halfvec,
            'fixture:synthetic',md5($4),'user_confirmed','user' FROM generate_series(2,4) i`,
          [sourceId, `projects/${name}-target`, `projects/${name}-evidence`, `The color is ${name}.`, dims]);
      }
      await disposePersistenceConsumer(engine);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    });

    const result = spawnSync(process.execPath, ['src/cli.ts', 'dream', '--source', sourceId, '--phase', 'consolidate', '--once', '--json'], {
      env: { ...process.env, GBRAIN_HOME: home, DATABASE_URL: pg.databaseUrl, GBRAIN_DATABASE_URL: pg.databaseUrl, GBRAIN_CLI_SOCKET: '0' },
      encoding: 'utf8', timeout: 60_000,
    });
    if (result.error) throw result.error;
    expect(result.status, result.stderr || result.stdout).toBe(0);
    const [phase] = JSON.parse(result.stdout).phases;
    expect(phase.phase).toBe('consolidate');
    expect(phase.details).toMatchObject({ takes_written: 7, facts_consolidated: 21, buckets_failed: 3 });
    for (const name of blocked) {
      expect(phase.details.bucket_failures).toContainEqual(expect.objectContaining({
        entity_slug: `projects/${name}-target`, code: 'page_not_found',
      }));
    }
    // Read back every take, including any unexpected take without matching facts.
    const rows = await engine.executeRaw(`SELECT p.source_id, p.slug, count(f.id)::int AS facts FROM takes t
      LEFT JOIN pages p ON p.id=t.page_id LEFT JOIN facts f ON f.consolidated_into=t.id AND f.consolidated_at IS NOT NULL
        AND f.entity_slug=p.slug AND f.source_id=p.source_id GROUP BY t.id,p.source_id,p.slug ORDER BY p.slug`);
    expect(rows).toEqual(eligible.sort().map(name => ({ source_id: sourceId, slug: `projects/${name}-target`, facts: 3 })));
  } finally {
    try { await disposePersistenceConsumer(engine); } finally {
      try { await pg.close(); } finally { rmSync(home, { recursive: true, force: true }); }
    }
  }
}, 120_000);
