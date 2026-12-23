/**
 * #13834: a note Git checks out with Windows line endings is the note sync imported, so an agent can write to its page.
 * Fails when: such a write is refused as a local edit, the write or a second one loses text, Git is left with a change, or
 * a real edit of the file (its text, or only its line endings while Git doesn't convert them) is overwritten.
 * PGLite always; Postgres too when DATABASE_URL is set.
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performSync } from '../src/commands/sync.ts';
import { operations } from '../src/core/operations.ts';
import { runManagedSourceLifecycle } from '../src/core/persistence/source-lifecycle.ts';
import { release } from './helpers/git-coalescing-fixture.ts';
import { managedBrain, settleManagedGitEffects, type ManagedBrain } from './helpers/managed-brain.ts';

const backends = [undefined, ...(process.env.DATABASE_URL ? [process.env.DATABASE_URL] : [])];
const S = 'notes-example';
const NOTE = '---\ntitle: Garden plan\ntype: note\n---\n\nPlant the beans in May.\n\nWater them twice a week.\n';
const crlf = (text: string) => text.replaceAll('\n', '\r\n');
const WAYS = { 'eol=crlf': { attributes: '*.md text eol=crlf\n', autocrlf: 'false' }, 'core.autocrlf': { attributes: '', autocrlf: 'true' }, 'no conversion': { attributes: '', autocrlf: 'false' } };

interface Vault extends ManagedBrain { file: string; git(...args: string[]): string; add(summary: string): Promise<unknown> }
const vault = (url: string | undefined, way: keyof typeof WAYS, commits: boolean, run: (v: Vault) => Promise<void>) => managedBrain(async brain => {
  const dir = join(brain.root, '..', 'vault'), file = join(dir, 'garden.md');
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=Example', '-c', 'user.email=example@example.com', ...args], { encoding: 'utf8' });
  mkdirSync(dir);
  git('init', '-q');
  git('config', 'core.autocrlf', WAYS[way].autocrlf);
  // gbrain's own commits need an identity too, and a CI machine has none.
  git('config', 'user.name', 'Example');
  git('config', 'user.email', 'example@example.com');
  writeFileSync(join(dir, '.gitattributes'), WAYS[way].attributes);
  writeFileSync(file, way === 'no conversion' ? NOTE : crlf(NOTE));
  git('add', '.');
  git('commit', '-qm', 'notes');
  expect(git('show', 'HEAD:garden.md')).toBe(NOTE);
  expect(await runManagedSourceLifecycle(brain.engine, { operation: 'add', sourceId: S, path: dir })).toMatchObject({ state: 'committed' });
  if (commits) await brain.engine.executeRaw("UPDATE persistence_host_bindings SET git_durability='enabled'");
  await performSync(brain.engine, { sourceId: S, noPull: true, noEmbed: true });
  const add = (summary: string) => operations.find(op => op.name === 'add_timeline_entry')!.handler({ ...brain.ctx, remote: true, sourceId: S }, { slug: 'garden', date: '2026-05-04', summary });
  await run({ ...brain, file, git, add });
}, { databaseUrl: url });

describe.each(backends.map(url => [url ? 'postgres' : 'pglite', url] as const))('writing to a page whose file Git checked out with Windows line endings (%s)', (_name, url) => {
  for (const way of ['eol=crlf', 'core.autocrlf'] as const) for (const commits of [true, false]) {
    test(`${way}, ${commits ? 'gbrain commits' : 'the owner commits'}: writes go through and lose nothing`, () => vault(url, way, commits, async v => {
      const settle = async () => { if (commits) { await release(v.engine); await settleManagedGitEffects(v.engine, S); } };
      await v.add('Bought the beans');
      await v.add('Planted the beans');
      await settle();
      const held = () => readFileSync(v.file, 'utf8').replaceAll('\r\n', '\n');
      const check = (...summaries: string[]) => {
        for (const text of ['title: Garden plan', 'Plant the beans in May.\n\nWater them twice a week.', ...summaries]) expect(held()).toContain(text);
        if (commits) expect([v.git('show', 'HEAD:garden.md'), v.git('status', '--porcelain', '-uall')]).toEqual([held(), '']);
      };
      check('Bought the beans', 'Planted the beans');
      if (!commits) return;
      v.git('rm', '-q', '--cached', 'garden.md');
      v.git('reset', '-q', '--hard');
      expect(readFileSync(v.file, 'utf8')).toBe(crlf(held()));
      await performSync(v.engine, { sourceId: S, noPull: true, noEmbed: true });
      await v.add('Watered the beans');
      await settle();
      check('Bought the beans', 'Planted the beans', 'Watered the beans');
    }), 180_000);
  }

  for (const [name, way, edited] of [['its text', 'eol=crlf', crlf(NOTE.replace('twice', 'once'))], ['only its line endings, which Git does not convert', 'no conversion', crlf(NOTE)]] as const) {
    test(`a file somebody changed is still refused: ${name}`, () => vault(url, way, true, async v => {
      writeFileSync(v.file, edited);
      await expect(v.add('Bought the beans')).rejects.toMatchObject({ code: 'source_changed' });
      expect(readFileSync(v.file, 'utf8')).toBe(edited);
    }), 180_000);
  }
});
