/**
 * #12500 over the 24 MiB single-string ceiling, where no write can take the whole-body path: a splice that moves where
 * the page's file splits at its timeline still lands, and the page keeps taking writes.
 *
 * Fails when: such a splice is refused, or the next write refuses with `source_changed` over a file nobody but gbrain
 * touched, or a real local edit of that file is written over. The same writes below the ceiling:
 * segmented-splice-round-trip.test.ts. PGLite; Postgres too when DATABASE_URL is set.
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { operationsByName } from '../../src/core/operations.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { PAGE_MAX_BYTES } from '../../src/core/page-size-policy.ts';
import { performManagedSync } from '../../src/core/persistence/sync-run.ts';
import { managedBrain } from '../helpers/managed-brain.ts';
import { pageBody } from '../helpers/segmented-write-sweep.ts';
import { requirePostgresTestDatabase, testBackends } from '../helpers/test-backends.ts';

const SLUG = 'notes/big-example', FILE = `${SLUG}.md`;
const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
const setup = ({ root }: { root: string }) => {
  mkdirSync(join(root, 'notes')); git(root, 'init', '-q');
  writeFileSync(join(root, FILE), pageBody(350_000, 'Big Example', 'note'));
  git(root, 'add', '-A'); git(root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'notes');
};
/** One write; a slow machine can need longer than the 30 s a reply may wait, so a pending request is asked again under its own id. */
const code = async (ctx: OperationContext, name: string, params: Record<string, unknown>) => {
  const request = { slug: SLUG, request_id: randomUUID(), wait_ms: 30_000, ...params };
  for (;;) {
    const answer = await operationsByName[name]!.handler(ctx, { ...request }).then(() => 'ok', error => (error as { code?: string }).code ?? String(error));
    if (answer !== 'write_pending') return answer;
  }
};

for (const kind of testBackends()) {
  const databaseUrl = kind === 'postgres' ? requirePostgresTestDatabase() : undefined;
  describe(`a splice into a page over the ceiling leaves it writable (${kind})`, () => {
    test('a rule before a History heading, then more writes', () => managedBrain(async ({ engine, ctx, root }) => {
      await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true });
      const [page] = await engine.executeRaw<{ storage: string; bytes: string }>('SELECT body_storage AS storage, body_bytes::text AS bytes FROM pages WHERE slug=$1', [SLUG]);
      expect({ storage: page?.storage, over: Number(page?.bytes) > PAGE_MAX_BYTES }).toEqual({ storage: 'segmented', over: true });
      expect(await code(ctx, 'append_page', { text: '\n---\n\n## History\n\n- **2024-01-01** | board — Founded\n' })).toBe('ok');
      expect(await code(ctx, 'add_tag', { tag: 'reviewed' })).toBe('ok');
      expect(await code(ctx, 'append_page', { text: 'More notes.' })).toBe('ok');
      const file = join(root, FILE), own = statSync(file).size;
      appendFileSync(file, 'By hand.\n');
      expect(await code(ctx, 'add_tag', { tag: 'second' })).toBe('source_changed');
      expect(statSync(file).size).toBe(own + 'By hand.\n'.length);
      truncateSync(file, own);
      expect(await code(ctx, 'add_tag', { tag: 'second' })).toBe('ok');
    }, { setup, databaseUrl }), 600_000);
  });
}
