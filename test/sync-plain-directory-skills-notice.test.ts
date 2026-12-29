/**
 * #8620 leaves reserved skill paths (`skills/` at any depth) out of a managed plain-directory sync. A note of the user's
 * own under such a folder must then be named, as `gbrain import <dir>` names it, instead of vanishing from the brain
 * while the sync counts it "unchanged".
 * Fails when: the sync or its dry run says nothing about the notes it leaves out, or counts them as unchanged.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { exportDatabaseContent } from '../src/core/shared-skills/migration-export.ts';
import { performSync } from '../src/commands/sync.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});
afterAll(async () => {
  await engine.disconnect();
});

async function captured<T>(work: () => Promise<T>): Promise<{ result: T; output: string }> {
  const lines: string[] = [];
  const keep = { log: console.log, error: console.error, warn: console.warn, out: process.stdout.write, err: process.stderr.write };
  const push = (...parts: unknown[]) => { lines.push(parts.map(String).join(' ')); };
  console.log = push; console.error = push; console.warn = push;
  process.stdout.write = ((chunk: unknown) => { lines.push(String(chunk)); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: unknown) => { lines.push(String(chunk)); return true; }) as typeof process.stderr.write;
  try {
    return { result: await work(), output: lines.join('\n').replaceAll('\\', '/') };
  } finally {
    console.log = keep.log; console.error = keep.error; console.warn = keep.warn;
    process.stdout.write = keep.out; process.stderr.write = keep.err;
  }
}

test('notes under a skills/ folder are named, not counted unchanged, and still never become pages', async () => {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-plain-skills-notice-'));
  try {
    await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      await engine.putPage('notes/example', { type: 'note', title: 'Example', compiled_truth: 'A saved observation.', timeline: '' }, { sourceId: 'default' });
      const ctx: OperationContext = { engine, config: { engine: 'pglite', mcp: { publish_skills: false } }, remote: false, dryRun: false, sourceId: 'default', logger: { info() {}, warn() {}, error() {} } };
      const root = join(home, 'content');
      expect((await exportDatabaseContent(ctx, { sourceId: 'default', root, confirmQuiesced: true, backup: 'operator_verified' })).status).toBe('complete');
      mkdirSync(join(root, 'career', 'skills'), { recursive: true });
      mkdirSync(join(root, 'Skills'), { recursive: true });
      writeFileSync(join(root, 'career', 'skills', 'negotiation.md'), '# Negotiation\n\nAnchor high.\n');
      writeFileSync(join(root, 'Skills', 'python.md'), '# Python\n\nLearning notes.\n');
      writeFileSync(join(root, 'notes', 'plain.md'), '# Plain\n\nAn ordinary note.\n');

      const dry = await captured(() => performSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, dryRun: true }));
      expect(dry.result).toMatchObject({ status: 'dry_run', added: 2 });
      expect(dry.output).toContain('skipped: reserved skill path');
      expect(dry.output).toContain('career/skills/negotiation.md');
      expect(dry.output).toMatch(/skills\/python\.md/i);

      const synced = await captured(() => performSync(engine, { sourceId: 'default', noPull: true, noEmbed: true }));
      expect(synced.result.status).toBe('synced');
      expect(synced.output).toContain('skipped: reserved skill path');
      expect(synced.output).toContain('career/skills/negotiation.md');
      expect(synced.output).toMatch(/skills\/python\.md/i);
      expect(synced.output).toContain('1 pages skipped (1 unchanged,');

      expect(await engine.getPage('notes/plain', { sourceId: 'default' })).not.toBeNull();
      expect(await engine.executeRaw("SELECT slug FROM pages WHERE source_id='default' AND (slug ILIKE 'skills/%' OR slug ILIKE '%/skills/%')")).toEqual([]);
    });
  } finally { rmSync(home, { recursive: true, force: true }); }
}, 180_000);
