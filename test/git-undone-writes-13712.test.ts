/**
 * #13712: on a git-canonical source Git wins also when the commit it wins with is an old one. Fails when a commit that takes an
 * agent's write back out (`git revert`, a reset) leaves the page with the undone text or locked for the next write, whether the
 * undo came before or after a sync saw the write, or when a page an older gbrain left that way needs more than one plain sync;
 * and when a write nobody undid is taken off a page. PGLite; Postgres too when DATABASE_URL is set. Synthetic content only.
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { operations } from '../src/core/operations.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { sha256 } from '../src/core/persistence/digest.ts';
import { classifySyncPath, type SyncPathState } from '../src/core/persistence/sync-classify.ts';
import { readShadowLevel } from '../src/core/persistence/sync-pass.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { previewReindex } from '../src/commands/sources-reindex.ts';
import { managedBrain, settleManagedGitEffects, type ManagedBrain } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';

const note = (body: string) => `---\ntype: concept\ntitle: Shed\n---\n\n${body}\n`;
const OLD = 'The shed is green.', AGENT = 'The shed is red.', NEXT = 'The shed is blue.';
const PAGE = 'notes/shed', FILE = `${PAGE}.md`;
const putPage = operations.find(op => op.name === 'put_page')!;

for (const backend of testBackends()) describe(`a write a commit undid (${backend})`, () => {
  const brain = (run: (at: ManagedBrain & ReturnType<typeof steps>) => Promise<void>, canonical = true) => managedBrain(async at => {
    const does = steps(at);
    expect(await does.sync()).toBe('first_sync');
    if (canonical) await at.engine.executeRaw(`UPDATE sources SET config = config || '{"canonical":"git"}'::jsonb WHERE id='default'`);
    await run({ ...at, ...does });
  }, { databaseUrl: backend === 'postgres' ? requirePostgresTestDatabase() : undefined, setup: ({ root }) => {
    const { git } = steps({ root } as ManagedBrain);
    mkdirSync(join(root, 'notes')); git('init', '-q', '-b', 'main'); git('config', 'user.name', 'Example'); git('config', 'user.email', 'example@example.invalid');
    writeFileSync(join(root, '.gitignore'), '\n');
    writeFileSync(join(root, FILE), note(OLD)); writeFileSync(join(root, 'notes/other.md'), note(OLD));
    git('add', '-A'); git('commit', '-qm', 'notes');
  } });

  function steps({ engine, ctx, root }: ManagedBrain) {
    const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const text = async (slug = PAGE) => (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.page.compiled_truth.trim();
    return { git, text,
      sync: async (full = false) => (await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true, full })).status as string,
      write: async (body: string, slug = PAGE) => {
        const { revision } = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
        const done = await (putPage.handler(ctx, { slug, content: note(body), request_id: randomUUID(), wait_ms: 30_000, expected_revision: revision }) as Promise<{ state: string }>)
          .then(({ state }) => state, (error: { code?: string }) => String(error.code));
        await settleManagedGitEffects(engine);
        return done;
      },
      /** The page follows the file in HEAD, a later sync has nothing to do, and the page takes the next write. */
      followsGit: async (sync: () => Promise<string>) => {
        expect(readFileSync(join(root, FILE), 'utf8')).toContain(OLD);
        const { overwrites, imports } = await previewReindex(engine, 'default');
        expect({ replaces: overwrites.length + imports, first: await sync(), text: await text() }).toEqual({ replaces: 1, first: 'synced', text: OLD });
        expect({ again: await sync(), write: await steps({ engine, ctx, root }).write(NEXT), text: await text() }).toMatchObject({ write: 'committed', text: NEXT });
        await sync();
        expect(await text()).toBe(NEXT);
      } };
  }

  for (const full of [false, true]) test(`reverted after a sync had seen it, the page follows Git and takes writes (${full ? '--full' : 'plain'})`, () => brain(async ({ git, sync, write, followsGit }) => {
    expect(await write(AGENT)).toBe('committed');
    await sync();
    git('revert', '--no-edit', 'HEAD');
    await followsGit(() => sync(full));
  }), 180_000);

  test('reverted before any sync saw it, the page follows Git and takes writes', () => brain(async ({ git, sync, write, followsGit }) => {
    expect(await write(AGENT)).toBe('committed');
    git('revert', '--no-edit', 'HEAD');
    await followsGit(sync);
  }), 180_000);

  test('taken out with a reset to the commit before it, the page follows Git and takes writes', () => brain(async ({ git, sync, write, followsGit }) => {
    expect(await write(AGENT)).toBe('committed');
    git('reset', '-q', '--hard', 'HEAD~1');
    await followsGit(sync);
  }), 180_000);

  test('a page an older gbrain left with the undone text follows Git on the first plain sync', () => brain(async ({ engine, git, sync, write, followsGit }) => {
    expect(await write(AGENT)).toBe('committed');
    await sync();
    git('revert', '--no-edit', 'HEAD');
    const head = git('rev-parse', 'HEAD'), before = { disk_blob_oid: git('rev-parse', `HEAD:${FILE}`), disk_sha256: sha256(note(OLD)), raw_sha256: sha256(note(OLD)) };
    await engine.executeRaw(`UPDATE op_checkpoints SET completed_keys = jsonb_set(completed_keys, '{0}', completed_keys->0 || $1::text::jsonb)
      WHERE op='sync-import-provenance' AND completed_keys->0->>'origin'=$2`, [JSON.stringify(before), FILE]);
    await engine.executeRaw(`UPDATE op_checkpoints SET completed_keys = jsonb_set(jsonb_set(completed_keys, '{0,obligations,converged,target}', to_jsonb($1::text)),
      '{0,obligations,converged,selection_fp}', '"older-version"') WHERE op='managed-sync-pass'`, [head]);
    await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.executeRaw(`UPDATE sources SET last_commit=$1 WHERE id='default'`, [head]), TEST_WRITE_ATTRIBUTION));
    await followsGit(sync);
  }), 180_000);

  test('only the undone write leaves: one before it on the same page, and one on another page, stay', () => brain(async ({ git, sync, write, text }) => {
    expect([await write(NEXT), await write(AGENT, 'notes/other')]).toEqual(['committed', 'committed']);
    await sync();
    expect(await write(AGENT)).toBe('committed');
    git('revert', '--no-edit', 'HEAD');
    await sync();
    expect([await text(), await text('notes/other')]).toEqual([NEXT, AGENT]);
  }), 180_000);

  test('a write the commit read does not hold yet stays', () => brain(async ({ engine, git, sync, write, text }) => {
    const before = git('rev-parse', 'HEAD');
    expect(await write(AGENT)).toBe('committed');
    const level = await readShadowLevel(engine, { sourceId: 'default', pass: { episodeFullId: null, at: before } });
    expect(level!.paths.find(entry => entry.path === FILE)!.result).toMatchObject({ cls: 'db_ahead', sub: 'pending', settled: true, action: 'none' });
    await sync(); await sync(true);
    expect(await text()).toBe(AGENT);
  }), 180_000);

  test('the record a sync adopts for a write names only the file that write left, on a source that is not strict too', () => brain(async ({ engine, root, git, sync, write }) => {
    expect(await write(AGENT)).toBe('committed');
    if (git('status', '--porcelain')) { git('add', '-A'); git('commit', '-qm', 'the write'); }
    await sync();
    const [row] = await engine.executeRaw<{ record: Record<string, unknown> }>(`SELECT completed_keys->0 AS record FROM op_checkpoints WHERE op='sync-import-provenance' AND completed_keys->0->>'origin'=$1`, [FILE]);
    const hash = sha256(readFileSync(join(root, FILE))), blob = git('rev-parse', `HEAD:${FILE}`);
    expect(row!.record).toMatchObject({ raw_sha256: hash, disk_sha256: hash, blob_oid: blob, disk_blob_oid: blob });
  }, false), 180_000);
});

describe('the strict verdict on a file that is not the page\'s last write', () => {
  const pending: SyncPathState = { mode: 'committed', tree: 'OLD', level: 'OLD', present: true, dirty: 'clean', diskOid: null, page: { live: true, revision: 'R2', originMatches: true },
    record: { blobOids: ['OLD'], revision: 'R1', parserSame: true }, attested: { hash: 'agent', arm1: false }, levelSha256: 'old', published: false, hold: null, marker: null, baseline: null,
    spelling: false, episodeUnsatisfied: false, keepDb: false, openWork: false, headHeld: true };
  const adopted = { ...pending, record: { blobOids: ['NEW', 'OLD'], revision: 'R2', parserSame: true } };
  const strict = (s: SyncPathState) => classifySyncPath(s, { strict: true });

  test('imports the commit, seen by a sync or not', () => {
    expect(strict(pending)).toMatchObject({ cls: 'import', action: 'import', settled: false, gitWins: 'db_ahead' });
    expect(strict(adopted)).toMatchObject({ cls: 'import', action: 'import', settled: false, gitWins: 'matched' });
  });

  test('leaves the page while the write may still be on its way, in a database-only folder, and where the bytes are unknown', () => {
    for (const state of [{ ...pending, headHeld: undefined }, { ...pending, openWork: true }, { ...pending, dbOnly: true }, { ...pending, dbOnly: 'unknown' as const }, { ...pending, levelSha256: null },
      { ...pending, attested: { hash: null, arm1: true } }]) expect(strict(state)).toMatchObject({ cls: 'db_ahead', settled: true, action: 'none' });
    expect(strict({ ...adopted, levelSha256: 'agent' })).toMatchObject({ cls: 'matched' });
  });

  test('a source that is not strict never imports it by itself', () => {
    for (const state of [pending, adopted]) expect(classifySyncPath(state).action).not.toBe('import');
  });
});
