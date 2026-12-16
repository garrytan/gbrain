import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { runExport } from '../src/commands/export.ts';
import { runImport } from '../src/commands/import.ts';
import { withEnv } from './helpers/with-env.ts';

// put_page accepts these slugs and export writes their files, but import and sync skip the paths:
// root index.md / log.md / schema.md as scaffolding, node_modules / vendor / dist / build as generated trees.
describe('export then import', () => {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-export-roundtrip-'));
  const env = { GBRAIN_HOME: join(root, 'home') };
  let a: PGLiteEngine, b: PGLiteEngine;
  const slugs = ['index', 'log', 'schema', 'vendor/acme-example', 'build/release-checklist', 'dist/pricing', 'node_modules/notes', 'notes/index', 'notes/plain'];
  beforeAll(() => withEnv(env, async () => {
    a = new PGLiteEngine(); b = new PGLiteEngine();
    for (const e of [a, b]) { await e.connect({}); await e.initSchema(); }
    for (const slug of slugs) {
      const result = await dispatchToolCall(a, 'put_page', { slug, content: `---\ntitle: Page ${slug}\n---\n\nbody of ${slug}\n` }, { remote: false } as never);
      if (result.isError) throw new Error(`${slug}: ${JSON.stringify(result.content)}`);
    }
  }), 180_000);
  afterAll(async () => {
    await a.disconnect(); await b.disconnect();
    rmSync(root, { recursive: true, force: true });
  });

  test('every page that does not come back is named by the export report', () => withEnv(env, async () => {
    const dir = join(root, 'out');
    const report = await runExport(a, ['--dir', dir]);
    expect(report!.pages).toBe(slugs.length);
    await runImport(b, [dir, '--no-embed']);
    const back = new Set((await b.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE deleted_at IS NULL')).map(r => r.slug));
    const missing = slugs.filter(slug => !back.has(slug)).sort();
    const named = ((report as unknown as { unreadable?: { slug: string }[] }).unreadable ?? []).map(p => p.slug).sort();
    expect(named).toEqual(missing);
  }), 120_000);
});
