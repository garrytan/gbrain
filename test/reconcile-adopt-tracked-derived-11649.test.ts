/**
 * #11649: a legacy Git-tracked file under an undeclared derive-phase prefix (atoms/) held a null-origin page with no
 * exit: --adopt-slug-path refused it as database-only by design. A tracked file is adoptable; an untracked one is not.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { registerLocalWriter, withVerifiedLocalRegistration } from '../src/core/persistence/identity.ts';
import { runReconcilePreview } from '../src/core/persistence/reconcile.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { withEnv } from './helpers/with-env.ts';

const home = mkdtempSync(join(tmpdir(), 'gbrain-adopt-tracked-'));
let engine: PGLiteEngine;
beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }, 120_000);
afterAll(async () => {
  await withEnv({ GBRAIN_HOME: home }, async () => { await disposePersistenceConsumer(engine); await engine.disconnect(); });
  rmSync(home, { recursive: true, force: true });
});

const dbSide = '---\ntype: note\ntitle: Example\n---\nDatabase copy.\n';
const fileSide = '---\ntype: note\ntitle: Example\ntags: [x]\n---\nDatabase copy.\n';

async function fixture(tracked: boolean) {
  await disposePersistenceConsumer(engine);
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  const id = `tracked-${randomUUID().slice(0, 12)}`, root = join(home, id);
  mkdirSync(join(root, 'atoms'), { recursive: true });
  execFileSync('git', ['init', '-q', root]);
  await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,\'{}\')', [id, root]);
  await importFromContent(engine, 'atoms/example', dbSide, { sourceId: id, noEmbed: true });
  writeFileSync(join(root, 'atoms/example.md'), fileSide);
  if (tracked) {
    execFileSync('git', ['-C', root, 'add', 'atoms/example.md']);
    execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'x']);
  }
  await claimWorktree(engine, id, root);
  return { id, registration: await registerLocalWriter(engine, 'cli') };
}

test('--adopt-slug-path previews a null-origin derive-phase page against its Git-tracked file, not an untracked one', async () => {
  await withEnv({ GBRAIN_HOME: home, OPENAI_API_KEY: undefined, ANTHROPIC_API_KEY: undefined }, async () => {
    const tracked = await fixture(true);
    let outcome: unknown;
    await withVerifiedLocalRegistration(engine, tracked.registration, async () => {
      outcome = await runReconcilePreview(engine, { source_id: tracked.id, slug: 'atoms/example', adopt_slug_path: true }).catch((e: unknown) => e);
    });
    expect((outcome as { relative_path?: string }).relative_path).toBe('atoms/example.md');
    const loose = await fixture(false);
    await withVerifiedLocalRegistration(engine, loose.registration, async () => {
      outcome = await runReconcilePreview(engine, { source_id: loose.id, slug: 'atoms/example', adopt_slug_path: true }).catch((e: unknown) => e);
    });
    expect(outcome).toMatchObject({ code: 'source_changed' });
  });
}, 180_000);
