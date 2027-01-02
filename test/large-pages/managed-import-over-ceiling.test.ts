/**
 * A managed import of a Markdown file over the brain's page ceiling
 * (`pages.max_bytes`) names that ceiling, not the lower single-string limit.
 *
 * 1. Protects: the refusal message says `max <pages.max_bytes>`.
 * 2. Fails when: it says `max 25165824 bytes` (the single-string limit).
 * 3. PGLite.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { importManagedFile } from '../../src/core/persistence/import-mutations.ts';
import { claimWorktree } from '../../src/core/persistence/ownership.ts';
import { registerLocalWriter } from '../../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { withEnv } from '../helpers/with-env.ts';

const home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-import-over-ceiling-')));
let engine: BrainEngine;
const env = { GBRAIN_HOME: home, OPENAI_API_KEY: undefined, VOYAGE_API_KEY: undefined, ANTHROPIC_API_KEY: undefined };
const CEILING = 26214400;

beforeAll(async () => {
  engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema();
}, 120_000);

afterAll(async () => {
  await withEnv(env, async () => { await disposePersistenceConsumer(engine); await engine.disconnect(); });
  rmSync(home, { recursive: true, force: true });
});

test('a file over pages.max_bytes is refused naming pages.max_bytes', async () => withEnv(env, async () => {
  await engine.setConfig('pages.segmented_storage', 'on');
  await engine.setConfig('pages.max_bytes', String(CEILING));
  const sourceId = `ceiling-${randomUUID().slice(0, 8)}`;
  const root = join(home, sourceId);
  mkdirSync(join(root, 'notes'), { recursive: true });
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [sourceId, root]);
  await registerLocalWriter(engine, 'cli');
  await claimWorktree(engine, sourceId, root);
  await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
  const file = join(root, 'notes/big.md');
  const line = 'a synthetic line of prose.\n';
  writeFileSync(file, line.repeat(Math.ceil((CEILING + 1024 * 1024) / line.length)));
  let message = '';
  try { await importManagedFile(engine, file, 'notes/big.md', { sourceId, noEmbed: true }); } catch (e) { message = (e as Error).message; }
  expect(message).toContain(`max ${CEILING}`);
  expect(message).not.toContain('max 25165824');
}), 120_000);
