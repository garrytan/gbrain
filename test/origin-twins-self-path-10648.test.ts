/**
 * #10648: a legacy page whose slug is a file's raw stem with its trailing hyphen (`notes/2026-01-02/example-`) and the
 * page sync derives for that file (`notes/2026-01-02/example`) both record `notes/2026-01-02/example-.md` with one body.
 * The twin's own slug path is that same file, so it is not another document's file: before the fix sync held the file
 * `origin_conflict` / `twin_slug_path_occupied` on every pass and the heal never merged it. Now the group is a verified
 * duplicate: the heal merges the raw-stem twin into the derived page (the file stays), and the next sync imports the file
 * with no hold left. Bodies that differ still hold for a person. PGLite here; Postgres through
 * test/e2e/origin-twins-self-path-10648-postgres.test.ts. Synthetic content only.
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { performSync } from '../src/commands/sync/perform.ts';
import { readGitSourceHolds } from '../src/core/persistence/sync-holds.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { decideOriginTwins, ORIGIN_TWIN_REASON, readOriginClaimants, slugPathOccupied } from '../src/core/persistence/origin-twins.ts';
import { addFolderRules } from '../src/commands/access-rules.ts';
import { scanOriginTwins } from '../src/core/repair/origin-twins.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';
import { dropOriginIndex } from './helpers/origin-index.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { testBackends } from './helpers/test-backends.ts';

const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const commit = (root: string, message: string) => { git(root, 'add', '-A'); git(root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', message); };
const note = (body: string) => `---\ntype: concept\ntitle: Example\n---\n\n${body}\n`;
const FILE = 'notes/2026-01-02/example-.md', DERIVED = 'notes/2026-01-02/example', RAW = 'notes/2026-01-02/example-';
const OPTS = { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true };
const setup = ({ root }: { root: string }) => {
  mkdirSync(join(root, 'notes/2026-01-02'), { recursive: true }); git(root, 'init', '-q');
  writeFileSync(join(root, FILE), note('A synthetic note.'));
  writeFileSync(join(root, 'notes/other.md'), note('Another note.'));
  commit(root, 'notes');
};
const originHolds = async (engine: BrainEngine) => ((await readGitSourceHolds(engine, { sourceIds: ['default'] }))[0]?.holds ?? []).filter(hold => hold.code === 'origin_conflict');
const row = async (engine: BrainEngine, slug: string) => (await engine.executeRaw<{ source_path: string | null; deleted_at: unknown; database_only_reason: string | null; compiled_truth: string }>(
  'SELECT source_path, deleted_at, database_only_reason, compiled_truth FROM pages WHERE source_id=$1 AND slug=$2', ['default', slug]))[0] ?? null;

/** The raw-stem page an older writer left beside the derived page, recording the same file (the origin index is pending on such a brain). */
async function rawStemTwin(engine: BrainEngine, same: boolean, frontmatter: Record<string, unknown> = {}, derivedReaders?: string[]): Promise<void> {
  await dropOriginIndex(engine);
  const [derived] = await engine.executeRaw<{ compiled_truth: string; timeline: string | null; trust_tier: string }>(
    'SELECT compiled_truth, timeline, trust_tier::text AS trust_tier FROM pages WHERE source_id=$1 AND slug=$2', ['default', DERIVED]);
  await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
    await tx.executeRaw("SELECT set_config('gbrain.write_trust_tier', $1, true)", [derived!.trust_tier]);
    await tx.putPage(RAW, { type: 'concept', title: 'Example', compiled_truth: same ? derived!.compiled_truth : 'A different body.', timeline: derived!.timeline ?? '', frontmatter,
      content_hash: crypto.randomUUID() }, { sourceId: 'default' });
    await tx.executeRaw('UPDATE pages SET source_path=$1 WHERE source_id=$2 AND slug=$3', [FILE, 'default', RAW]);
    if (derivedReaders) await tx.executeRaw(`UPDATE pages SET frontmatter = frontmatter || jsonb_build_object('readable_by', $1::jsonb) WHERE source_id='default' AND slug=$2`, [JSON.stringify(derivedReaders), DERIVED]);
  }, TEST_WRITE_ATTRIBUTION));
}

describe('#10648 slugPathOccupied: the held file itself is not another document at a twin\'s slug path', () => {
  test('a twin slug path that is the origin file is free; another file there is occupied; no file is free', () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-10648-'));
    try {
      mkdirSync(join(root, 'notes/2026-01-02'), { recursive: true });
      writeFileSync(join(root, FILE), note('A synthetic note.'));
      writeFileSync(join(root, 'notes/2026-01-02/example-copy.md'), note('Another document.'));
      const occupied = slugPathOccupied({ root, gitRoot: root, slugMode: 'git-root' });
      expect(occupied(RAW, FILE)).toBe(false);
      expect(occupied('notes/2026-01-02/example-copy', FILE)).toBe(true);
      expect(occupied('notes/2026-01-02/missing', FILE)).toBe(false);
      linkSync(join(root, FILE), join(root, 'notes/2026-01-02/example-link.md'));
      expect(occupied('notes/2026-01-02/example-link', FILE)).toBe(true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? process.env.DATABASE_URL : undefined;
  const brain = (run: Parameters<typeof managedBrain>[0]) => managedBrain(run, { ...(databaseUrl ? { databaseUrl } : {}), setup });

  describe(`#10648 raw-stem twin whose slug path is the held file (${backend})`, () => {
    test('same body: sync heals the group into the derived page, the file stays, and no hold or repair group is left', () => brain(async ({ engine, root }) => {
      expect((await performManagedSync(engine, OPTS)).status).toBe('first_sync');
      await rawStemTwin(engine, true);
      writeFileSync(join(root, 'notes/other.md'), note('Another note, edited.'));
      commit(root, 'edit other');
      const healed = await performSync(engine, OPTS as Parameters<typeof performSync>[1]);
      expect(healed.origin_twins_resolved?.left_by_reason).toEqual({});
      expect(healed.origin_twins_resolved?.twins_merged).toBe(1);
      expect(await row(engine, RAW)).toMatchObject({ source_path: null, database_only_reason: ORIGIN_TWIN_REASON });
      expect((await row(engine, RAW))!.deleted_at).not.toBeNull();
      await performSync(engine, OPTS as Parameters<typeof performSync>[1]);
      expect(await originHolds(engine)).toEqual([]);
      expect(await row(engine, DERIVED)).toMatchObject({ source_path: FILE, deleted_at: null });
      expect((await row(engine, DERIVED))!.compiled_truth).toContain('A synthetic note.');
      expect(existsSync(join(root, FILE))).toBe(true);
      expect((await scanOriginTwins(engine, 'default')).groups).toEqual([]);
    }), 180_000);

    test('different bodies: the file stays held for a person and neither page is merged', () => brain(async ({ engine, root }) => {
      expect((await performManagedSync(engine, OPTS)).status).toBe('first_sync');
      await rawStemTwin(engine, false);
      writeFileSync(join(root, 'notes/other.md'), note('Another note, edited.'));
      commit(root, 'edit other');
      await performSync(engine, OPTS as Parameters<typeof performSync>[1]);
      expect((await originHolds(engine)).map(hold => [hold.path, hold.meta.reason])).toEqual([[FILE, 'content_differs']]);
      expect(await row(engine, RAW)).toMatchObject({ source_path: FILE, deleted_at: null });
      expect((await row(engine, RAW))!.compiled_truth).toContain('A different body.');
      expect((await scanOriginTwins(engine, 'default')).groups.map(group => group.reason)).toEqual(['content_differs']);
    }), 180_000);

    test('a twin with its own reader list holds the file (visibility_differs) instead of merging its timeline under wider readers', () => brain(async ({ engine, root }) => {
      expect((await performManagedSync(engine, OPTS)).status).toBe('first_sync');
      await rawStemTwin(engine, true, { readable_by: ['alice-example'] });
      writeFileSync(join(root, 'notes/other.md'), note('Another note, edited.'));
      commit(root, 'edit other');
      await performSync(engine, OPTS as Parameters<typeof performSync>[1]);
      expect((await originHolds(engine)).map(hold => [hold.path, hold.meta.reason])).toEqual([[FILE, 'visibility_differs']]);
      expect(await row(engine, RAW)).toMatchObject({ source_path: FILE, deleted_at: null });
    }), 180_000);

    test('twins under different folder rules hold the group (visibility_differs), though both are restricted', () => brain(async ({ engine, root }) => {
      expect((await performManagedSync(engine, OPTS)).status).toBe('first_sync');
      git(root, 'config', 'user.name', 'Example');
      git(root, 'config', 'user.email', 'example@example.invalid');
      const page = { type: 'concept' as const, title: 'Example', compiled_truth: 'A synthetic note.', timeline: '', frontmatter: {} };
      await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
        for (const slug of ['open/example', 'kept/example']) await tx.putPage(slug, { ...page, content_hash: crypto.randomUUID() }, { sourceId: 'default' });
      }, TEST_WRITE_ATTRIBUTION));
      const ids = (await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE source_id=$1 AND slug = ANY($2::text[])', ['default', ['open/example', 'kept/example']])).map(r => Number(r.id));
      const decide = async () => decideOriginTwins({ sourcePath: 'open/example.md', claimants: await readOriginClaimants(engine, 'default', ids), fileId: null });
      expect(await decide()).toMatchObject({ verdict: 'resolve' });
      await addFolderRules(engine, 'default', [
        { id: 'open-notes', prefix: 'open/', readable_by: ['alice-example'] },
        { id: 'kept-notes', prefix: 'kept/', readable_by: ['bob-example'] },
      ], { apply: true, json: true });
      expect(await decide()).toMatchObject({ verdict: 'hold', reason: 'visibility_differs' });
    }), 180_000);

    test('a private twin sharing the canonical page\'s readers holds the group (visibility_differs)', () => brain(async ({ engine }) => {
      expect((await performManagedSync(engine, OPTS)).status).toBe('first_sync');
      const page = { type: 'concept' as const, title: 'Example', compiled_truth: 'A synthetic note.', timeline: '' };
      await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
        await tx.putPage('open/example', { ...page, frontmatter: { readable_by: ['alice-example'] }, content_hash: crypto.randomUUID() }, { sourceId: 'default' });
        await tx.putPage('kept/example', { ...page, frontmatter: { readable_by: ['alice-example'], visibility: 'private' }, content_hash: crypto.randomUUID() }, { sourceId: 'default' });
      }, TEST_WRITE_ATTRIBUTION));
      const ids = (await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE source_id=$1 AND slug = ANY($2::text[])', ['default', ['open/example', 'kept/example']])).map(r => Number(r.id));
      expect(decideOriginTwins({ sourcePath: 'open/example.md', claimants: await readOriginClaimants(engine, 'default', ids), fileId: null })).toMatchObject({ verdict: 'hold', reason: 'visibility_differs' });
    }), 180_000);

    test('twins restricted to the same readers still hold the group: only unrestricted twins heal', () => brain(async ({ engine }) => {
      expect((await performManagedSync(engine, OPTS)).status).toBe('first_sync');
      const page = { type: 'concept' as const, title: 'Example', compiled_truth: 'A synthetic note.', timeline: '', frontmatter: { readable_by: ['alice-example'] } };
      await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
        for (const slug of ['open/example', 'kept/example']) await tx.putPage(slug, { ...page, content_hash: crypto.randomUUID() }, { sourceId: 'default' });
      }, TEST_WRITE_ATTRIBUTION));
      const ids = (await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE source_id=$1 AND slug = ANY($2::text[])', ['default', ['open/example', 'kept/example']])).map(r => Number(r.id));
      expect(decideOriginTwins({ sourcePath: 'open/example.md', claimants: await readOriginClaimants(engine, 'default', ids), fileId: null })).toMatchObject({ verdict: 'hold', reason: 'visibility_differs' });
    }), 180_000);

    test('a twin derived from a restricted page holds the group, though both name the same readers (visibility_differs)', () => brain(async ({ engine }) => {
      expect((await performManagedSync(engine, OPTS)).status).toBe('first_sync');
      const page = { type: 'concept' as const, title: 'Example', compiled_truth: 'A synthetic note.', timeline: '' };
      await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
        await tx.putPage('secret/source', { ...page, frontmatter: { readable_by: ['alice-example'] }, compiled_truth: 'A restricted note.', content_hash: crypto.randomUUID() }, { sourceId: 'default' });
        await tx.putPage('open/example', { ...page, frontmatter: { readable_by: ['alice-example'] }, content_hash: crypto.randomUUID() }, { sourceId: 'default' });
        await tx.putPage('kept/example', { ...page, frontmatter: { readable_by: ['alice-example'], derived_from: ['secret/source'] }, content_hash: crypto.randomUUID() }, { sourceId: 'default' });
      }, TEST_WRITE_ATTRIBUTION));
      const ids = (await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE source_id=$1 AND slug = ANY($2::text[])', ['default', ['open/example', 'kept/example']])).map(r => Number(r.id));
      expect(decideOriginTwins({ sourcePath: 'open/example.md', claimants: await readOriginClaimants(engine, 'default', ids), fileId: null })).toMatchObject({ verdict: 'hold', reason: 'visibility_differs' });
    }), 180_000);

    test('twins whose reader lists differ hold the file, though both are restricted', () => brain(async ({ engine, root }) => {
      expect((await performManagedSync(engine, OPTS)).status).toBe('first_sync');
      await rawStemTwin(engine, true, { readable_by: ['carol-example'] }, ['alice-example', 'bob-example']);
      writeFileSync(join(root, 'notes/other.md'), note('Another note, edited.'));
      commit(root, 'edit other');
      await performSync(engine, OPTS as Parameters<typeof performSync>[1]);
      expect((await originHolds(engine)).map(hold => [hold.path, hold.meta.reason])).toEqual([[FILE, 'visibility_differs']]);
      expect(await row(engine, RAW)).toMatchObject({ source_path: FILE, deleted_at: null });
    }), 180_000);
  });
}
