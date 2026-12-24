/** One managed page whose stored timeline rows a test adds beside its text, on PGLite and (with DATABASE_URL) Postgres. */
import { afterAll, beforeAll } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { operationsByName, type OperationContext } from '../../src/core/operations.ts';
import { withCoordinatedWrite, withTrustPromotion } from '../../src/core/persistence/context.ts';
import { claimWorktree } from '../../src/core/persistence/ownership.ts';
import { submitPageMutation } from '../../src/core/persistence/page-mutations.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { performManagedSync } from '../../src/core/persistence/sync-run.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './persistence-postgres.ts';
import type { testBackends } from './test-backends.ts';
import { withEnv } from './with-env.ts';
import { TEST_WRITE_ATTRIBUTION } from './write-attribution.ts';

export const SLUG = 'projects/example';
export const text = (body: string, timeline?: string) => `---\ntype: note\ntitle: Example project\n---\n${body}\n${timeline === undefined ? '' : `\n## Timeline\n\n${timeline}\n`}`;

export interface TimelineBrain {
  /** `ownerSource` and `otherSource` are two more sources; the first is configured, the other is plain. */
  engine: BrainEngine; sourceId: string; ownerSource: string; otherSource: string; local: OperationContext; remote: OperationContext;
  put(content: string, extra?: Record<string, unknown>): Promise<Record<string, any>>;
  /** `put_page` as a connected client calls it, bound to the page's revision; a refusal comes back as its envelope. */
  remotePut(content: string, extra?: Record<string, unknown>): Promise<Record<string, any>>;
  edit(oldText: string, newText: string): Promise<Record<string, any>>;
  read(ctx: OperationContext): Promise<{ page: string; timeline: string[] }>;
  revision(): Promise<string>;
  file(): string;
  /** Commits `content` as the page's file and syncs it. */
  sync(content: string): Promise<unknown>;
  store(summary: string, opts?: { confirmed?: boolean }): Promise<number>;
  rows(): Promise<string[]>;
}

/** `slug` names the page. */
export function timelineBrains(backends: ReturnType<typeof testBackends>): (run: (brain: TimelineBrain) => Promise<void>, slug?: string) => () => Promise<void> {
  const engines: BrainEngine[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-timeline-rows-'));
  let closePostgres: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    if (backends.includes('pglite')) {
      const engine = new PGLiteEngine();
      await engine.connect({}); await engine.initSchema(); engines.push(engine);
    }
    if (backends.includes('postgres')) {
      const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
      engines.push(pg.engine); closePostgres = pg.close;
    }
  }, 240_000);
  afterAll(async () => {
    for (const engine of engines) { await disposePersistenceConsumer(engine); if (engine.kind === 'pglite') await engine.disconnect(); }
    await closePostgres?.();
    rmSync(dir, { recursive: true, force: true });
  });

  return (run, slug = SLUG) => async () => {
    for (const engine of engines) {
      const sourceId = `timeline-${randomUUID().slice(0, 8)}`;
      const root = join(dir, sourceId, 'brain'); mkdirSync(dirname(join(root, slug)), { recursive: true });
      const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...args], { stdio: 'pipe' });
      git('init', '-q'); writeFileSync(join(root, 'README.md'), 'Example\n'); git('add', '-A'); git('commit', '-qm', 'start');
      const local = { engine, sourceId, remote: false, config: { engine: engine.kind, embedding_disabled: true }, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext;
      const clientId = `client-${sourceId}`;
      const remote = { ...local, remote: true, transport: 'http', auth: { token: 't', clientId, principal: { kind: 'oauth_client', id: clientId }, scopes: ['read', 'write'], sourceId } } as unknown as OperationContext;
      const file = join(root, `${slug}.md`);
      const remoteCall = async (op: string, params: Record<string, unknown>) => JSON.parse((await dispatchToolCall(engine, op, params,
        { remote: true, transport: 'http', surface: 'full', sourceId, auth: remote.auth } as never) as { content: Array<{ text: string }> }).content[0]!.text) as Record<string, any>;
      const brain: TimelineBrain = {
        engine, sourceId, ownerSource: `owner-${sourceId}`, otherSource: `other-${sourceId}`, local, remote,
        put: (content, extra = {}) => submitPageMutation(local, { operation: 'put_page', params: { slug, content, request_id: randomUUID(), ...extra } }) as Promise<Record<string, any>>,
        remotePut: async (content, extra = {}) => remoteCall('put_page', { slug, content, expected_revision: await brain.revision(), request_id: randomUUID(), ...extra }),
        edit: async (old_text, new_text) => operationsByName.edit_page!.handler(local, { slug, expected_revision: await brain.revision(), edits: [{ old_text, new_text }], request_id: randomUUID() }) as Promise<Record<string, any>>,
        read: async ctx => {
          const call = async (op: string, params: Record<string, unknown>) => ctx.remote ? remoteCall(op, params) : operationsByName[op]!.handler(ctx, params);
          return { page: String((await call('get_page', { slug, include_content: true }) as { content: string }).content),
            timeline: (await call('get_timeline', { slug }) as Array<{ summary: string }>).map(row => row.summary).sort() };
        },
        revision: async () => (await engine.readPageSnapshot(slug, { sourceId }))!.revision,
        file: () => readFileSync(file, 'utf8'),
        sync: async content => { writeFileSync(file, content); git('add', '-A'); git('commit', '-qm', 'edit'); return performManagedSync(engine, { sourceId, noPull: true, noEmbed: true, noExtract: true }); },
        store: (summary, opts = {}) => engine.transaction(tx => withCoordinatedWrite(tx, [sourceId], async () => {
          const [row] = await tx.executeRaw<{ id: number }>(`INSERT INTO timeline_entries(page_id,date,source,summary,detail)
            SELECT id,'2026-07-01','legacy',$3,'' FROM pages WHERE source_id=$1 AND slug=$2 RETURNING id`, [sourceId, slug, summary]);
          if (opts.confirmed) await withTrustPromotion(tx, 'user_confirmed', () => tx.executeRaw(`UPDATE timeline_entries SET trust_tier='user_confirmed' WHERE id=$1`, [row!.id]));
          return Number(row!.id);
        }, TEST_WRITE_ATTRIBUTION)),
        rows: async () => (await engine.executeRaw<{ summary: string }>(`SELECT t.summary FROM timeline_entries t JOIN pages p ON p.id=t.page_id
          WHERE p.source_id=$1 AND p.slug=$2 ORDER BY t.summary`, [sourceId, slug])).map(row => row.summary),
      };
      try {
        await withEnv({ GBRAIN_HOME: join(dir, sourceId, 'home') }, async () => {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
          await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [sourceId, root]);
          await engine.executeRaw(`INSERT INTO sources(id,name,config) VALUES($1,$1,'{"owner_only":true}'::jsonb)`, [brain.ownerSource]);
          await engine.executeRaw('INSERT INTO sources(id,name) VALUES($1,$1)', [brain.otherSource]);
          await engine.executeRaw(`INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, scope, source_id) VALUES ($1, 'x', $1, 'read write', $2)`, [clientId, sourceId]);
          await claimWorktree(engine, sourceId, root);
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
          await run(brain);
        });
      } finally {
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await disposePersistenceConsumer(engine);
      }
    }
  };
}
