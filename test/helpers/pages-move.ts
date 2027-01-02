/** Two sources with a Git repository each, and `gbrain pages move` between them, for the tests of that command. */
import { expect, spyOn } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { runPages } from '../../src/commands/pages.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../../src/core/cli-force-exit.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { operations, type OperationContext } from '../../src/core/operations.ts';
import { claimWorktree } from '../../src/core/persistence/ownership.ts';
import { performManagedSync } from '../../src/core/persistence/sync-run.ts';
import { durableGitRepo, git } from './git-publication.ts';
import { managedBrain, settleManagedGitEffects } from './managed-brain.ts';

export const op = (name: string) => operations.find(candidate => candidate.name === name)!;
export const page = (title: string, body: string, extra = '') => `---\ntype: note\ntitle: ${title}\n${extra}---\n\n${body}\n`;
export const PRIVATE = 'visibility: private\n';
export const SOURCES = ['default', 'private'] as const;

export interface Two { engine: BrainEngine; ctx: OperationContext; root: string; other: string; put(source: string, slug: string, content: string): Promise<Record<string, any>> }

/** A brain with two sources, each with its own Git repository: `default` and `private`. */
export function twoSources(databaseUrl: string | undefined, run: (brain: Two) => Promise<void>, config: { default?: object; private?: object; open?: () => Promise<{ engine: BrainEngine; close(): Promise<void> }> } = {}): Promise<void> {
  const repo = (root: string) => { writeFileSync(join(root, 'README.md'), 'notes\n'); durableGitRepo(root, ['README.md']); };
  return managedBrain(async ({ engine, ctx, root }) => {
    const other = join(dirname(root), 'other');
    await engine.updateSourceConfig('default', { ...config.default });
    await engine.updateSourceConfig('private', { private_to: 'owner', ...config.private });
    const put = (source: string, slug: string, content: string) => op('put_page').handler({ ...ctx, sourceId: source }, { slug, content, source_id: source, request_id: randomUUID(), wait_ms: 30_000 }) as Promise<Record<string, any>>;
    await run({ engine, ctx, root, other, put });
  }, { databaseUrl, open: config.open, setup: async ({ engine, root }) => {
    const other = join(dirname(root), 'other');
    mkdirSync(other);
    for (const dir of [root, other]) repo(dir);
    await engine.executeRaw("INSERT INTO sources(id, name, local_path, config) VALUES ('private', 'private', $1, '{}'::jsonb)", [other]);
    await claimWorktree(engine, 'private', other);
  } });
}

export async function cli(engine: BrainEngine, ...args: string[]): Promise<{ doc: any; verdict: number | null }> {
  const out: string[] = [];
  _resetCliExitVerdictForTests();
  const spy = spyOn(console, 'log').mockImplementation((...parts: unknown[]) => { out.push(parts.map(String).join(' ')); });
  try { await runPages(engine, ['move', ...args, '--json']); } finally { spy.mockRestore(); }
  const verdict = currentExitCode() || null;
  _resetCliExitVerdictForTests();
  process.exitCode = 0;
  return { doc: JSON.parse(out.join('\n')), verdict };
}

export async function move(engine: BrainEngine, slugs: string[], from: string, to: string, ...extra: string[]): Promise<any> {
  const preview = await cli(engine, ...slugs, '--from', from, '--to', to, ...extra);
  expect(preview.doc).toMatchObject({ status: 'preview', blocked: [] });
  const applied = await cli(engine, ...slugs, '--from', from, '--to', to, ...extra, '--apply', '--expect', preview.doc.hash);
  expect(applied).toMatchObject({ verdict: null, doc: { status: 'moved' } });
  for (const source of SOURCES) await settleManagedGitEffects(engine, source);
  return { preview: preview.doc, applied: applied.doc };
}

export const where = async (engine: BrainEngine, slug: string) => engine.executeRaw<{ id: number; source_id: string; source_path: string | null }>(
  'SELECT id, source_id, source_path FROM pages WHERE slug=$1 AND deleted_at IS NULL ORDER BY source_id', [slug]);
export const head = (root: string) => git(root, 'rev-parse', 'HEAD').trim();
export const atHead = (root: string, path: string) => { try { return git(root, 'show', `HEAD:${path}`); } catch { return null; } };
export const sync = async (engine: BrainEngine) => { for (const sourceId of SOURCES) await performManagedSync(engine, { sourceId, noPull: true, noEmbed: true, noExtract: true, full: true }); };
