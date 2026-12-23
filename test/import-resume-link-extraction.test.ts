/**
 * A `gbrain import` killed after its file loop leaves committed pages with
 * links_extracted_at NULL. The rerun finds every file unchanged and must still
 * extract those pages' links; a following no-op import extracts nothing.
 *
 * Fails when: runImport returns early with no imported slugs and never extracts.
 */
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';
import { runImport } from '../src/commands/import.ts';

let engine: PGLiteEngine;
const dirs: string[] = [];
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);
afterAll(async () => {
  if (engine) await engine.disconnect();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
}, 60_000);
beforeEach(async () => { await resetPgliteState(engine); });

test('rerun after a post-loop kill extracts links of unchanged pages, then is a no-op', async () => {
  const notes = mkdtempSync(join(tmpdir(), 'gbrain-resume-notes-'));
  const home = mkdtempSync(join(tmpdir(), 'gbrain-resume-home-'));
  dirs.push(notes, home);
  mkdirSync(join(notes, 'companies'), { recursive: true });
  mkdirSync(join(notes, 'people'), { recursive: true });
  writeFileSync(join(notes, 'companies', 'acme-example.md'), '---\ntype: company\ntitle: Acme Example\n---\n# Acme Example\n\nA company.\n');
  writeFileSync(join(notes, 'people', 'alice-example.md'), '---\ntype: person\ntitle: Alice Example\n---\n# Alice Example\n\nWorks at [[companies/acme-example]].\n');

  await withEnv({ GBRAIN_HOME: home }, async () => {
    // Simulates the kill: pages committed, extraction never ran.
    await runImport(engine, [notes, '--no-embed', '--json'], { noExtract: true });
    const countLinks = async () => (await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM links'))[0].n;
    expect(await countLinks()).toBe(0);

    const rerun = await runImport(engine, [notes, '--no-embed', '--json']);
    expect(rerun.imported).toBe(0);
    expect(await countLinks()).toBeGreaterThan(0);
    const stale = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM pages WHERE links_extracted_at IS NULL');
    expect(stale[0].n).toBe(0);

    const again = await runImport(engine, [notes, '--no-embed', '--json']);
    expect(again.linksCreated ?? 0).toBe(0);
  });
}, 60_000);
