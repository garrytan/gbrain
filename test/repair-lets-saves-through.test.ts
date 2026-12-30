/**
 * GBRA-2384: a repair or maintenance run queued up to 64 writes at once, and a page somebody saved meanwhile waited for
 * all of them. It queues one publication group (8) now; the save keeps its place in the order, and the run finishes behind it.
 * A real managed brain with Git, on PGLite and Postgres.
 */
import { afterAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runRepairCommand } from '../src/commands/repair.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { serializeMarkdown } from '../src/core/markdown.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { PAGE_BATCH_GROUP_MAX } from '../src/core/persistence/group-publish.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { maintenancePreflight, publishMaintenancePages } from '../src/core/persistence/prepared-maintenance.ts';
import { durableGitRepo } from './helpers/git-publication.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const PAGES = Array.from({ length: 20 }, (_, i) => `notes/p${String(i).padStart(2, '0')}`);
const put = (ctx: OperationContext, slug: string, content: string) => submitPageMutation({ ...ctx, writeWaitMs: 120_000 } as OperationContext, { operation: 'put_page', params: { slug, request_id: randomUUID(), content } });
const setup = ({ root }: { root: string }) => { writeFileSync(join(root, '.gitignore'), '\n'); durableGitRepo(root, ['.gitignore']); };

afterAll(() => { installFaultHook(undefined); });

/** Runs `bulk` and saves notes/new once its first writes are being prepared; they go on only when the save is queued. */
async function saveDuring(engine: BrainEngine, ctx: OperationContext, bulk: () => Promise<void>) {
  const [{ start }] = await engine.executeRaw<{ start: string }>('SELECT coalesce(max(sequence),0)::text AS start FROM persistence_requests') as [{ start: string }];
  let save: Promise<unknown> | undefined;
  installFaultHook(async point => {
    if (point !== 'consumer:preparing' || save) return;
    save = put(ctx, 'notes/new', '---\ntype: note\ntitle: new\n---\nSaved by a person.\n');
    save.catch(() => {});
    while (!(await engine.executeRaw("SELECT 1 FROM persistence_requests WHERE slug='notes/new'")).length) await Bun.sleep(10);
  });
  try { await bulk(); await save; } finally { installFaultHook(undefined); }
  const rows = await engine.executeRaw<{ slug: string; state: string }>('SELECT slug, state FROM persistence_requests WHERE sequence > $1::bigint ORDER BY sequence', [start]);
  expect(new Set(rows.map(row => row.state))).toEqual(new Set(['committed']));
  expect(rows).toHaveLength(PAGES.length + 1);
  const at = rows.findIndex(row => row.slug === 'notes/new');
  await settleManagedGitEffects(engine);
  return { ahead: at, behind: rows.length - at - 1 };
}

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  test(`[${backend}] a save during a repair waits for at most one publication group, and the repair finishes`, () => managedBrain(async ({ engine, ctx }) => {
    for (const slug of PAGES) await put(ctx, slug, serializeMarkdown({ access: 'private' }, `${slug} text.\n`, '', { type: 'note' as never, title: slug, tags: [] }));
    await settleManagedGitEffects(engine);
    const repair = async (...args: string[]) => {
      let out = '';
      const log = console.log;
      console.log = (...parts: unknown[]) => { out += parts.join(' '); };
      try { await withEnv({ CI: '1', GBRAIN_INTERACTIVE: '0' }, () => runRepairCommand(engine, ['private-labels', '--limit', '500', ...args, '--json'])); } finally { console.log = log; }
      return JSON.parse(out).results[0];
    };
    const { preview_hash } = await repair();
    const { ahead, behind } = await saveDuring(engine, ctx, async () => {
      expect(await repair('--apply', '--expect', preview_hash)).toMatchObject({ applied: PAGES.length, complete: true, failed: [] });
    });
    expect(ahead).toBeLessThanOrEqual(PAGE_BATCH_GROUP_MAX);
    expect(behind).toBe(PAGES.length - ahead);
  }, { databaseUrl, setup }), 180_000);

  test(`[${backend}] a save during a maintenance batch waits for at most one publication group`, () => managedBrain(async ({ engine, ctx }) => {
    const { ahead } = await saveDuring(engine, ctx, async () => {
      const authority = (await maintenancePreflight(engine, 'default'))!;
      const settled = await publishMaintenancePages(engine, authority, PAGES.map(slug => ({ slug, content: `---\ntype: note\ntitle: ${slug}\n---\nWritten by a dream.\n`, expectedRevision: null })));
      expect(settled.filter(entry => 'error' in entry)).toEqual([]);
    });
    expect(ahead).toBeLessThanOrEqual(PAGE_BATCH_GROUP_MAX);
  }, { databaseUrl, setup }), 180_000);
}
