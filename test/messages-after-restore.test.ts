/** Chat apps after `gbrain backup restore`: the message file goes on with the restored brain. */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { BrainCollectorStore } from '../src/core/connectors/saving-brain.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { MessageQueue } from '../src/core/messages/queue.ts';
import { saveOptionsOf, saveWaiting } from '../src/core/messages/save.ts';
import { messagesBrain, messageSettings, messageSource, messageSourcesMade } from '../src/core/messages/source.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { options } from './helpers/connector-fixture.ts';
import { message, times } from './helpers/message-brain.ts';

let root: string;
beforeAll(() => { root = mkdtempSync(join(tmpdir(), 'gbrain-messages-restore-')); });
afterAll(() => { rmSync(root, { recursive: true, force: true }); });


async function cli(home: string, ...args: string[]): Promise<void> {
  const { DATABASE_URL: _d, GBRAIN_DATABASE_URL: _g, ...env } = process.env;
  const child = Bun.spawn([process.execPath, '--no-env-file', resolve(import.meta.dir, '../src/cli.ts'), ...args], { cwd: home, env: { ...env, GBRAIN_HOME: home }, stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  // 19: a purge names what may be left of the text elsewhere, and so does a restore after one.
  if (code !== 0 && code !== 19) throw new Error(`gbrain ${args.join(' ')} exited ${code}: ${err || out}`);
}
async function inBrain<T>(home: string, work: (engine: BrainEngine) => Promise<T>): Promise<T> {
  const engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite', database_path: join(home, '.gbrain', 'brain.pglite') });
  try { return await work(engine); } finally { await engine.disconnect(); }
}

test('what was saved after the backup goes onto its page again, without the days removed since, in the source it was in, which its owner shares again himself', async () => {
  const [home, into, archive] = [join(root, 'home'), join(root, 'restored'), join(root, 'brain.gbrain-backup')];
  mkdirSync(home);
  await cli(home, 'init', '--pglite', '--no-embedding');
  await inBrain(home, engine => engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1'));
  const queue = new MessageQueue('whatsapp', ':memory:');
  const save = (where: string, text: string, sentAt?: string) => inBrain(where, async engine => {
    const store = new BrainCollectorStore(engine, options);
    if (text) queue.receive([message({ text, ...(sentAt ? { sentAt } : {}) })]);
    for (let i = 0; i < 2; i++) {
      const source = await messageSource(store, queue, '15550009999', { name: await messagesBrain(engine), sources: messageSourcesMade(engine) }, await messageSettings(engine, 'whatsapp'));
      const { stopped } = await store.withAccount(source, async run => { await saveWaiting(queue, run, saveOptionsOf(source.settings)); });
      expect(stopped).toBeNull();
    }
    return engine.executeRaw<{ source_id: string; slug: string; text: string }>('SELECT source_id, slug, compiled_truth AS text FROM pages WHERE deleted_at IS NULL ORDER BY slug');
  });
  await save(home, 'before the backup');
  await inBrain(home, engine => engine.updateSourceConfig('whatsapp', { owner_only: false }));
  await cli(home, 'backup', 'create', '--output', archive, '--json');
  await save(home, 'after the backup');
  for (const [day, purge] of [['2026-12-22', []], ['2026-12-23', ['--purge']]] as const) {
    const { slug } = (await save(home, 'removed since', `${day}T10:00:00Z`)).find(page => page.slug.endsWith(day))!;
    const { revision } = (await inBrain(home, engine => engine.readPageSnapshot(slug, { sourceId: 'whatsapp' })))!;
    await cli(home, 'delete', slug, '--source-id', 'whatsapp', '--expected-revision', String(revision), ...purge);
  }
  await save(home, '');
  await cli(home, 'backup', 'restore', archive, '--into', into, '--json');

  const pages = await save(into, 'after the restore');
  expect(pages.map(page => page.source_id)).toEqual(['whatsapp']);
  expect(pages.map(page => page.text).join()).not.toContain('removed since');
  for (const text of ['before the backup', 'after the backup', 'after the restore']) expect(times(pages[0]!.text, text)).toBe(1);
  const [{ config }] = await inBrain(into, engine => engine.executeRaw<{ config: Record<string, unknown> }>("SELECT config FROM sources WHERE id = 'whatsapp'")) as [{ config: Record<string, unknown> }];
  expect(config).toMatchObject({ kind: 'collector', owner_only: true, syncEnabled: false });
  queue.close();
}, 240_000);
