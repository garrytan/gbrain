/**
 * #13265: on a brain without a managed writer, `repair generations --kind synthesis --mode release-held` releases a held
 * transcript synthesis again, and a release (synthesis or atoms, managed or not) never retires or overwrites a page
 * someone edited since gbrain recorded it: the page stays live, the outcome names it, and everything else is released.
 * PGLite always, Postgres when DATABASE_URL is set.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { generationHeldCheck } from '../src/commands/doctor/checks/generations.ts';
import { performSync } from '../src/commands/sync.ts';
import { stampDreamProvenance } from '../src/core/cycle/dream-provenance.ts';
import { derivedWriteSeams, reverseWriteDreamRefs } from '../src/core/cycle/derived-write-through.ts';
import { activateSynthesisGenerations } from '../src/core/cycle/synthesize-generations.ts';
import { renderPageToMarkdown } from '../src/core/cycle/synthesize.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { atomGenerationAdapter, readAtomInput } from '../src/core/generations/adapters/atoms.ts';
import { markdownItem } from '../src/core/generations/adapters/page.ts';
import type { GenerationAdapter } from '../src/core/generations/contract.ts';
import { generationKeyLock, publishGeneration } from '../src/core/generations/publish.ts';
import { loadApprovedSet } from '../src/core/persistence/preview-approval.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { serializeMarkdown } from '../src/core/markdown.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { managedAtomSession, publishManagedAtomGeneration, readAtomOrigin } from '../src/core/persistence/atom-maintenance.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { resolveRepairScope, type RepairResult } from '../src/core/repair/core.ts';
import { repairRunner } from '../src/core/repair/registry.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { accessOf, limitAccess } from './helpers/file-access.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { testBackends } from './helpers/test-backends.ts';
import { waitFor } from './helpers/wait-for.ts';
import { withEnv } from './helpers/with-env.ts';

const S = 'default';
const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const NOTE = 'Owner note: the vendor contract ends in March.';

const TRANSCRIPT = '/sessions/storage-planning.md';
const FOLDER = 'wiki/personal/reflections';
const CLAIMS = ['The storage plan moved to object storage.', 'The team charges for durability.', 'Backups run every night at two.', 'The archive is kept for seven years.'];
const OLD = CLAIMS.map((_, i) => `${FOLDER}/storage-plan-part-${i + 1}-aaaaaa`);
const NEW = `${FOLDER}/storage-plan-bbbbbb`;
const dreamFrontmatter = { dream_generated: true, raw_source: TRANSCRIPT };

async function release(engine: BrainEngine, kind: 'synthesis' | 'atom', expectHash?: string): Promise<RepairResult> {
  const runner = await repairRunner(engine, { apply: expectHash !== undefined, noEmbed: true, logger: quiet });
  return runner.run('generations', await resolveRepairScope(engine, S), { explicit: true, sourceFlag: S,
    generations: { kind, mode: 'release-held', held: true }, ...(expectHash ? { expect: expectHash } : {}) });
}

async function unmanaged(databaseUrl: string | undefined, run: (engine: BrainEngine, home: string) => Promise<void>): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-release-held-'));
  try {
    await withEnv({ GBRAIN_HOME: join(home, 'gbrain'), DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
      try {
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await run(engine, home);
      } finally { await close(); }
    });
  } finally { rmSync(home, { recursive: true, force: true }); }
}

const pageState = async (engine: BrainEngine, prefix: string): Promise<Record<string, string>> => Object.fromEntries(
  (await engine.executeRaw<{ slug: string; deleted: boolean; body: string }>(
    `SELECT slug, deleted_at IS NOT NULL AS deleted, compiled_truth AS body FROM pages WHERE slug LIKE $1 ORDER BY slug`, [`${prefix}/%`]))
    .map(row => [row.slug, `${row.deleted ? 'retired' : 'live'}${row.body.includes(NOTE) ? ' with the note' : ''}`]));

const putDream = (engine: BrainEngine, slug: string, body: string) => engine.putPage(slug,
  { type: 'note', title: 'Storage plan', compiled_truth: body, timeline: '', frontmatter: dreamFrontmatter }, { sourceId: S });

/** Four recorded pages of one transcript, and a held result that replaces them with one. `root`: the pages are files of that Git checkout,
 * synced into the database, or with `dream` saved in the database and written to files the way the dream cycle does it. */
async function heldSynthesis(engine: BrainEngine, opts: { root?: string; dream?: boolean; git?: boolean; fileOf?: (slug: string) => string; beforeHold?: () => Promise<unknown> } = {}): Promise<{ sync(): Promise<unknown>; again(): Promise<unknown> }> {
  const { root, fileOf = (slug: string) => `${slug}.md` } = opts;
  const sync = () => performSync(engine, { repoPath: root!, sourceId: S, noPull: true, noEmbed: true, full: true });
  if (root) {
    mkdirSync(root);
    if (opts.git !== false) {
      execFileSync('git', ['-C', root, 'init', '-q', '-b', 'main']);
      execFileSync('git', ['-C', root, 'config', 'user.name', 'Test']);
      execFileSync('git', ['-C', root, 'config', 'user.email', 'test@example.com']);
    }
    await engine.executeRaw('UPDATE sources SET local_path=$1 WHERE id=$2', [root, S]);
    await engine.setConfig('sync.repo_path', root);
    await engine.setConfig('sync.write_through', 'true');
  }
  const write = async (pages: Array<[slug: string, body: string]>) => {
    if (!root) { for (const [slug, body] of pages) await putDream(engine, slug, body); return; }
    if (opts.dream) {
      const refs = pages.map(([slug]) => ({ slug, source_id: S, raw_source: TRANSCRIPT }));
      for (const [slug, body] of pages) await engine.putPage(slug, { type: 'note', title: 'Storage plan: "part"', compiled_truth: `${body}\n`, timeline: '- **2026-12-01** | Planned it.', frontmatter: { visibility: 'private' } }, { sourceId: S });
      for (const [slug] of pages) await engine.addTag(slug, 'storage', { sourceId: S });
      await stampDreamProvenance(engine, refs, '2026-12-01');
      expect(await reverseWriteDreamRefs(engine, root, refs, { phase: 'synthesize', nativeSourceId: S, render: renderPageToMarkdown })).toBe(pages.length);
      return;
    }
    for (const [slug, body] of pages) {
      const file = join(root, fileOf(slug));
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, serializeMarkdown(dreamFrontmatter, body, '', { type: 'note', title: 'Storage plan', tags: [] }));
    }
    execFileSync('git', ['-C', root, 'add', '.']);
    execFileSync('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'pages']);
    await sync();
  };
  const activate = (slugs: string[], contentHash: string, content: string) => activateSynthesisGenerations(engine, { sourceId: S, maintenance: null, brainDir: root ?? null,
    transcripts: [{ filePath: TRANSCRIPT, contentHash, content, basename: 'storage-planning' }], refs: slugs.map(slug => ({ slug, source_id: S, raw_source: TRANSCRIPT })),
    outcomes: [{ jobId: 1, status: 'completed' }], jobRawSource: new Map([[1, TRANSCRIPT]]), deferred: new Set(), publicationIncomplete: false, corpusDir: null, meetingDir: null });
  await write(OLD.map((slug, i) => [slug, CLAIMS[i]!]));
  await activate(OLD, 'h1', 'First version.');
  await opts.beforeHold?.();
  await write([[NEW, CLAIMS.join('\n\n')]]);
  const again = () => activate([NEW], 'h2', 'Second, longer version of the session with one more turn.');
  expect((await again()).held).toEqual([expect.objectContaining({ reason: 'shrunk' })]);
  return { sync, again };
}

const editFirst = (engine: BrainEngine) => putDream(engine, OLD[0]!, `${CLAIMS[0]}\n\n${NOTE}`);
const released = (detail: Record<string, unknown>) => [expect.objectContaining({ outcome: 'released', detail: expect.objectContaining(detail) })];
const synthesisAfter = (first: string) => ({ [NEW]: 'live', [OLD[0]!]: first, [OLD[1]!]: 'retired', [OLD[2]!]: 'retired', [OLD[3]!]: 'retired' });

const atomsMerged = 'One merged claim.';
const atomItem = (slug: string, body: string) => ({ slug, content: serializeMarkdown({ source_slug: 'notes/origin', extracted_by: 'extract_atoms' }, body, '', { type: 'atom', title: `Atom ${slug.at(-1)}`, tags: [] }) });
const ATOMS = [1, 2, 3, 4, 5, 6].map(n => `atoms/claim-${n}`);
const atomKey = { kind: 'atom', sourceId: S, ownerKey: 'source_slug:notes/origin' };
const MERGED = 'atoms/merged-9';
const firstAtoms = ATOMS.map((slug, i) => atomItem(slug, `Claim number ${i + 1}.`));

interface AtomBrain {
  engine: BrainEngine;
  publish(atoms: Array<{ slug: string; content: string }>): Promise<{ state: string }>;
  put(slug: string, content: string): Promise<unknown>;
}

/** A brain with an origin page, run with and without a managed writer. */
async function atomBrain(managed: boolean, databaseUrl: string | undefined, run: (brain: AtomBrain) => Promise<void>): Promise<void> {
  const origin = serializeMarkdown({ visibility: 'world' }, 'Origin body for the atoms. '.repeat(5), '', { type: 'note', title: 'Origin', tags: [] });
  if (!managed) {
    return unmanaged(databaseUrl, async engine => {
      const put = (slug: string, content: string) => importFromContent(engine, slug, content, { sourceId: S, noEmbed: true });
      await put('notes/origin', origin);
      await run({ engine, put, publish: async atoms => publishGeneration(engine, atomGenerationAdapter as GenerationAdapter<unknown>,
        { key: atomKey, items: atoms.map(atom => markdownItem(atom.slug, atom.content)), input: (await readAtomInput(engine, atomKey))! }) });
    });
  }
  return managedBrain(async ({ engine, ctx }) => {
    const put = async (slug: string, content: string) => {
      const revision = (await engine.readPageSnapshot(slug, { sourceId: S }))?.revision;
      return submitPageMutation(ctx, { operation: 'put_page', params: { slug, source_id: S, request_id: randomUUID(), content, ...(revision ? { expected_revision: revision } : {}) } });
    };
    await put('notes/origin', origin);
    const session = (await managedAtomSession(engine, S))!;
    await run({ engine, put, publish: async atoms => {
      const page = (await engine.getPage('notes/origin', { sourceId: S }))!;
      const from = await readAtomOrigin(engine, session, { kind: 'page', slug: page.slug, content: page.compiled_truth, contentHash: page.content_hash! });
      return publishManagedAtomGeneration(engine, session, from, atoms.map(atom => ({ ...atom, links: [] })), { key: atomKey, content: page.compiled_truth });
    } });
  }, { databaseUrl });
}

/** Six recorded atoms and a held result of `atoms`. */
async function heldAtoms({ publish }: AtomBrain, atoms = [atomItem(MERGED, atomsMerged)]): Promise<void> {
  expect(['published', 'admitted']).toContain((await publish(firstAtoms)).state);
  expect((await publish(atoms)).state).toBe('held');
}

const editAtom = async ({ engine, put }: AtomBrain, slug: string, change: { body?: string; frontmatter?: Record<string, unknown> }) => {
  const page = (await engine.getPage(slug, { sourceId: S }))!;
  await put(slug, serializeMarkdown({ ...page.frontmatter, ...change.frontmatter }, change.body ?? page.compiled_truth, '', { type: page.type, title: page.title, tags: [] }));
};
const noteOn = (brain: AtomBrain, slug: string) => editAtom(brain, slug, { body: `${firstAtoms[ATOMS.indexOf(slug)] ? `Claim number ${ATOMS.indexOf(slug) + 1}.` : atomsMerged}\n\n${NOTE}` });
const atomsAfter = (live: Record<string, string>) => ({ ...Object.fromEntries(ATOMS.map(slug => [slug, 'retired'])), ...live });
const changedSince = (reason: string) => [expect.objectContaining({ outcome: 'changed_since_preview', reason: expect.stringContaining(reason) })];
const isHeld = async (engine: BrainEngine) => (await engine.executeRaw("SELECT 1 FROM derived_generations WHERE state='held'")).length === 1;

/** The files a release moved: each in a folder of its own, so no two can meet. */
const movedFiles = (folder: string) => readdirSync(folder).flatMap(name => readdirSync(join(folder, name)).map(file => join(folder, name, file)));

afterEach(() => { installFaultHook(undefined); derivedWriteSeams.beforeRelease = undefined; });

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? process.env.DATABASE_URL! : undefined;

  describe(`#13265 release-held keeps edited pages (${backend})`, () => {
    test('a held transcript synthesis is releasable, and its release retires the pages it covers', () => unmanaged(databaseUrl, async engine => {
      await heldSynthesis(engine);
      const check = await generationHeldCheck(engine, [S]);
      expect(check.details?.releasable).toBe(1);
      expect(check.fix?.argv).toEqual(expect.arrayContaining(['release-held', 'synthesis']));
      const preview = await release(engine, 'synthesis');
      expect(preview.listing).toEqual([expect.objectContaining({ class: 'release-held' })]);
      const applied = await release(engine, 'synthesis', preview.preview_hash!);
      expect(applied.outcome_items).toEqual(released({ retired: 4 }));
      expect(applied.outcome_items![0]!.detail).not.toHaveProperty('kept_edited');
      expect(await pageState(engine, FOLDER)).toEqual(synthesisAfter('retired'));
    }), 180_000);

    test('a synthesis page edited after the preview stays live and is named', () => unmanaged(databaseUrl, async engine => {
      await heldSynthesis(engine);
      const preview = await release(engine, 'synthesis');
      await editFirst(engine);
      const applied = await release(engine, 'synthesis', preview.preview_hash!);
      expect(applied.outcome_items).toEqual(released({ retired: 3, kept_edited: [OLD[0]] }));
      expect(await pageState(engine, FOLDER)).toEqual(synthesisAfter('live with the note'));
    }), 180_000);

    test('a synthesis page shortened before the hold, to text the new page covers, stays live and is named', () => unmanaged(databaseUrl, async engine => {
      await heldSynthesis(engine, { beforeHold: () => putDream(engine, OLD[0]!, CLAIMS[1]!) });
      const preview = await release(engine, 'synthesis');
      const applied = await release(engine, 'synthesis', preview.preview_hash!);
      expect(applied.outcome_items).toEqual(released({ retired: 3, kept_edited: [OLD[0]] }));
      expect(await pageState(engine, FOLDER)).toEqual(synthesisAfter('live'));
      expect((await engine.getPage(OLD[0]!, { sourceId: S }))!.compiled_truth).toBe(CLAIMS[1]!);
    }), 180_000);

    test('a synthesis page edited before the hold, to text the new page does not cover, stays live, is named and is not recorded as the producer\'s', () => unmanaged(databaseUrl, async engine => {
      const recorded = () => engine.executeRaw<{ identity_hash: string }>(`SELECT i.identity_hash FROM derived_generation_items i JOIN derived_generations g ON g.id = i.generation_id WHERE g.state='live' AND i.item_key=$1`, [OLD[0]]);
      let before: Array<{ identity_hash: string }> = [];
      await heldSynthesis(engine, { beforeHold: async () => { before = await recorded(); await engine.setConfig('generations.shrink_floor', '1'); await putDream(engine, OLD[0]!, NOTE); } });
      expect(before).toHaveLength(1);
      expect((await release(engine, 'synthesis', (await release(engine, 'synthesis')).preview_hash!)).outcome_items).toEqual(released({ retired: 3, kept_edited: [OLD[0]] }));
      expect(await pageState(engine, FOLDER)).toEqual(synthesisAfter('live with the note'));
      expect(await recorded()).toEqual(before);
    }), 180_000);

    for (const change of ['edited', 'deleted'] as const) {
      test(`nothing is retired when the new page was ${change} since the hold`, () => unmanaged(databaseUrl, async engine => {
        await heldSynthesis(engine);
        const preview = await release(engine, 'synthesis');
        if (change === 'edited') await putDream(engine, NEW, `${CLAIMS[0]}\n\n${NOTE}`);
        else await engine.softDeletePages([NEW], { sourceId: S });
        const applied = await release(engine, 'synthesis', preview.preview_hash!);
        expect(applied.outcome_items).toEqual([expect.objectContaining({ outcome: 'changed_since_preview', reason: expect.stringContaining(NEW) })]);
        expect(await pageState(engine, FOLDER)).toEqual({ ...Object.fromEntries(OLD.map(slug => [slug, 'live'])), [NEW]: change === 'edited' ? 'live with the note' : 'retired' });
      }), 180_000);
    }

    test('the retired pages\' files go too and a full sync brings none back; an unsynced edit in a file survives', () => unmanaged(databaseUrl, async (engine, home) => {
      const root = join(home, 'brain');
      const { sync } = await heldSynthesis(engine, { root });
      const file = (slug: string) => join(root, `${slug}.md`);
      writeFileSync(file(OLD[0]!), `${readFileSync(file(OLD[0]!), 'utf8').trimEnd()}\n\n${NOTE}\n`);
      const preview = await release(engine, 'synthesis');
      const applied = await release(engine, 'synthesis', preview.preview_hash!);
      expect(applied.outcome_items).toEqual(released({ retired: 4, file_holds: [expect.stringContaining(OLD[0]!)] }));
      expect([NEW, ...OLD].map(slug => existsSync(file(slug)))).toEqual([true, true, false, false, false]);
      expect(readFileSync(file(OLD[0]!), 'utf8')).toContain(NOTE);
      await sync();
      expect(await pageState(engine, FOLDER)).toEqual(synthesisAfter('live with the note'));
    }), 180_000);

    for (const git of [true, false]) test(`the files the dream cycle wrote itself ${git ? 'go too' : 'stay and are named outside Git'}`, () => unmanaged(databaseUrl, async (engine, home) => {
      const root = join(home, 'brain');
      const { sync } = await heldSynthesis(engine, { root, dream: true, git });
      const applied = await release(engine, 'synthesis', (await release(engine, 'synthesis')).preview_hash!);
      if (!git) {
        expect(applied.outcome_items).toEqual(released({ retired: 4, file_holds: OLD.map(slug => expect.stringContaining(`${slug}.md stays: it is not in a Git checkout`)) }));
        expect([NEW, ...OLD].map(slug => existsSync(join(root, `${slug}.md`)))).toEqual([true, true, true, true, true]);
        return;
      }
      const folder = join(root, '.git/gbrain-released');
      expect(applied.outcome_items).toEqual(released({ retired: 4, files_moved_to: [folder] }));
      expect(applied.outcome_items![0]!.detail).not.toHaveProperty('file_holds');
      expect([NEW, ...OLD].map(slug => existsSync(join(root, `${slug}.md`)))).toEqual([true, false, false, false, false]);
      expect(movedFiles(folder)).toHaveLength(4);
      expect(execFileSync('git', ['-C', root, 'status', '--porcelain'], { encoding: 'utf8' })).toBe('');
      await sync();
      expect(await pageState(engine, FOLDER)).toEqual(synthesisAfter('retired'));
    }), 180_000);

    test('a file whose only edit is a removed field stays', () => unmanaged(databaseUrl, async (engine, home) => {
      const root = join(home, 'brain');
      await heldSynthesis(engine, { root });
      const file = join(root, `${OLD[0]}.md`);
      const edited = readFileSync(file, 'utf8').replace(/^dream_generated:.*\n/m, '');
      writeFileSync(file, edited);
      const applied = await release(engine, 'synthesis', (await release(engine, 'synthesis')).preview_hash!);
      expect(applied.outcome_items).toEqual(released({ retired: 4, file_holds: [expect.stringContaining(OLD[0]!)] }));
      expect(readFileSync(file, 'utf8')).toBe(edited);
    }), 180_000);

    test('a file with an uncommitted comment that gbrain does not store stays', () => unmanaged(databaseUrl, async (engine, home) => {
      const root = join(home, 'brain');
      await heldSynthesis(engine, { root });
      const file = join(root, `${OLD[0]}.md`);
      const edited = readFileSync(file, 'utf8').replace(/^---\n/, `---\n# ${NOTE}\n`);
      writeFileSync(file, edited);
      const applied = await release(engine, 'synthesis', (await release(engine, 'synthesis')).preview_hash!);
      expect(applied.outcome_items).toEqual(released({ retired: 4, file_holds: [expect.stringContaining(OLD[0]!)] }));
      expect(readFileSync(file, 'utf8')).toBe(edited);
    }), 180_000);

    test('a file an editor saves at the moment it is removed stays, with that save', () => unmanaged(databaseUrl, async (engine, home) => {
      const root = join(home, 'brain');
      const { sync } = await heldSynthesis(engine, { root });
      const file = join(root, `${OLD[0]}.md`);
      const saved = serializeMarkdown(dreamFrontmatter, NOTE, '', { type: 'note', title: 'Storage plan', tags: [] });
      const preview = await release(engine, 'synthesis');
      let access = '';
      derivedWriteSeams.beforeRelease = path => { if (path === file) { writeFileSync(`${file}.tmp`, saved); renameSync(`${file}.tmp`, file); access = limitAccess(file); } };
      const applied = await release(engine, 'synthesis', preview.preview_hash!);
      expect(applied.outcome_items).toEqual(released({ retired: 4, file_holds: [expect.stringContaining(OLD[0]!)] }));
      expect([readFileSync(file, 'utf8'), accessOf(file)]).toEqual([saved, access]);
      expect(execFileSync('git', ['-C', root, 'log', '-p', '--all', '--format=%s'], { encoding: 'utf8' })).not.toContain(NOTE);
      await sync();
      expect((await pageState(engine, FOLDER))[OLD[0]!]).toBe('live with the note');
    }), 180_000);

    test('a file saved again while Git commits its removal stays, and that save is not committed', () => unmanaged(databaseUrl, async (engine, home) => {
      const root = join(home, 'brain'), bin = join(home, 'bin'), file = join(root, `${OLD[0]}.md`);
      await heldSynthesis(engine, { root });
      const hash = (await release(engine, 'synthesis')).preview_hash!;
      const saved = serializeMarkdown(dreamFrontmatter, NOTE, '', { type: 'note', title: 'Storage plan', tags: [] });
      writeFileSync(join(home, 'saved'), saved);
      mkdirSync(bin);
      writeFileSync(join(bin, 'git'), `#!/bin/sh
export PATH="\${PATH#*:}"
case " $* " in *" commit "*) [ -e '${home}/done' ] || { touch '${home}/done'; cp '${home}/saved' '${file}'; };; esac
exec git "$@"
`, { mode: 0o755 });
      const applied = await withEnv({ PATH: `${bin}:${process.env.PATH}` }, () => release(engine, 'synthesis', hash));
      expect(existsSync(join(home, 'done'))).toBe(true);
      expect(applied.outcome_items).toEqual(released({ retired: 4, file_holds: [expect.stringContaining(OLD[0]!)] }));
      expect(readFileSync(file, 'utf8')).toBe(saved);
      expect(execFileSync('git', ['-C', root, 'log', '-p', '--all', '--format=%s'], { encoding: 'utf8' })).not.toContain(NOTE);
    }), 180_000);

    test('what an editor writes into a file it still has open is not lost', () => unmanaged(databaseUrl, async (engine, home) => {
      const root = join(home, 'brain');
      await heldSynthesis(engine, { root });
      const folder = join(root, '.git/gbrain-released');
      const open = openSync(join(root, `${OLD[0]}.md`), 'a');
      try {
        expect((await release(engine, 'synthesis', (await release(engine, 'synthesis')).preview_hash!)).outcome_items).toEqual(released({ retired: 4, files_moved_to: [folder] }));
        writeSync(open, NOTE);
      } finally { closeSync(open); }
      expect(movedFiles(folder).filter(file => readFileSync(file, 'utf8').includes(NOTE))).toHaveLength(1);
    }), 180_000);

    test('a file with an edit that is only staged stays, and so does the staged edit', () => unmanaged(databaseUrl, async (engine, home) => {
      const root = join(home, 'brain');
      await heldSynthesis(engine, { root });
      const file = join(root, `${OLD[0]}.md`), before = readFileSync(file, 'utf8');
      writeFileSync(file, `${before}\n${NOTE}\n`);
      execFileSync('git', ['-C', root, 'add', file]);
      writeFileSync(file, before);
      const applied = await release(engine, 'synthesis', (await release(engine, 'synthesis')).preview_hash!);
      expect(applied.outcome_items).toEqual(released({ retired: 4, file_holds: [expect.stringContaining(OLD[0]!)] }));
      expect(readFileSync(file, 'utf8')).toBe(before);
      expect(execFileSync('git', ['-C', root, 'show', `:${OLD[0]}.md`], { encoding: 'utf8' })).toContain(NOTE);
    }), 180_000);

    test('an edit staged while Git refuses to commit the removal stays staged', () => unmanaged(databaseUrl, async (engine, home) => {
      const root = join(home, 'brain');
      await heldSynthesis(engine, { root });
      const file = join(root, `${OLD[0]}.md`), before = readFileSync(file, 'utf8');
      writeFileSync(join(root, '.git/hooks/pre-commit'), `#!/bin/sh\nunset GIT_INDEX_FILE\ncd '${root}'\n[ -e .git/keep ] && exit 1\ncp '${file}' .git/keep\nprintf '%s\\n' '${NOTE}' >> '${file}'\ngit add '${file}'\ncp .git/keep '${file}'\nexit 1\n`, { mode: 0o755 });
      const applied = await release(engine, 'synthesis', (await release(engine, 'synthesis')).preview_hash!);
      expect(applied.outcome_items).toEqual(released({ retired: 4, file_holds: OLD.map(slug => expect.stringContaining(slug)) }));
      expect(readFileSync(file, 'utf8')).toBe(before);
      expect(execFileSync('git', ['-C', root, 'show', `:${OLD[0]}.md`], { encoding: 'utf8' })).toContain(NOTE);
    }), 180_000);

    test('an edit staged while a refused removal is put back is not lost', () => unmanaged(databaseUrl, async (engine, home) => {
      const root = join(home, 'brain'), bin = join(home, 'bin');
      await heldSynthesis(engine, { root });
      const file = join(root, `${OLD[0]}.md`);
      const hash = (await release(engine, 'synthesis')).preview_hash!;
      writeFileSync(join(root, '.git/hooks/pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      mkdirSync(bin);
      writeFileSync(join(bin, 'git'), `#!/bin/sh
export PATH="\${PATH#*:}"
case " $* " in *" --index-info "*)
  if [ ! -e '${home}/staged' ]; then
    touch '${home}/staged'
    cp '${file}' '${home}/keep'
    printf '%s\\n' '${NOTE}' >> '${file}'
    (unset GIT_INDEX_FILE; git -C '${root}' add '${file}') && cp '${home}/keep' '${file}'
  fi;;
esac
exec git "$@"
`, { mode: 0o755 });
      await withEnv({ PATH: `${bin}:${process.env.PATH}` }, () => release(engine, 'synthesis', hash));
      expect(existsSync(join(home, 'staged'))).toBe(true);
      const indexed = execFileSync('git', ['-C', root, 'show', `:${OLD[0]}.md`], { encoding: 'utf8' });
      expect(`${indexed}${readFileSync(file, 'utf8')}`).toContain(NOTE);
      expect(readdirSync(join(root, '.git')).filter(name => /^index\./.test(name))).toEqual([]);
      for (const slug of OLD) expect(existsSync(join(root, `${slug}.md`))).toBe(true);
      expect(execFileSync('git', ['-C', root, 'diff', '--cached', '--name-only', '--diff-filter=D'], { encoding: 'utf8' })).toBe('');
    }), 180_000);

    test('a partial release names the edited atoms too', () => atomBrain(false, databaseUrl, async brain => {
      await heldAtoms(brain);
      await brain.engine.executeRaw(`UPDATE derived_generations SET held_context = held_context || '{"partial": true}'::jsonb WHERE state='held'`);
      await noteOn(brain, ATOMS[0]!);
      await brain.put('atoms/mine', atomItem('atoms/mine', NOTE).content);
      expect((await release(brain.engine, 'atom', (await release(brain.engine, 'atom')).preview_hash!)).outcome_items)
        .toEqual(released({ retired: 0, kept_edited: [ATOMS[0], 'atoms/mine'] }));
    }), 180_000);

    test('an approval of a release is not found under the name an older gbrain reads', () => unmanaged(databaseUrl, async engine => {
      await heldSynthesis(engine);
      const { preview_hash } = await release(engine, 'synthesis');
      const load = (command: 'generations' | 'generations-release') => loadApprovedSet(engine, { command, hash: preview_hash!, previewCommand: 'gbrain repair generations' });
      expect((await load('generations-release')).items).toHaveLength(1);
      await expect(load('generations')).rejects.toMatchObject({ code: 'preview_changed' });
    }), 180_000);

    for (const change of ['edited', 'stripped of a field', 'removed', 'removed, and was written by the dream cycle', 'removed in Git, and was written by the dream cycle'] as const) {
      test(`nothing is retired when the new page's file was ${change} and not synced`, () => unmanaged(databaseUrl, async (engine, home) => {
        const root = join(home, 'brain');
        await heldSynthesis(engine, { root, dream: change.endsWith('dream cycle') });
        const preview = await release(engine, 'synthesis');
        if (change === 'stripped of a field') writeFileSync(join(root, `${NEW}.md`), readFileSync(join(root, `${NEW}.md`), 'utf8').replace(/^dream_generated:.*\n/m, ''));
        else if (change === 'edited') writeFileSync(join(root, `${NEW}.md`), serializeMarkdown(dreamFrontmatter, 'Something else entirely.', '', { type: 'note', title: 'Storage plan', tags: [] }));
        else if (change.startsWith('removed in Git')) execFileSync('git', ['-C', root, 'rm', '-q', `${NEW}.md`]);
        else rmSync(join(root, `${NEW}.md`));
        expect((await release(engine, 'synthesis', preview.preview_hash!)).outcome_items).toEqual(changedSince(NEW));
        expect(await pageState(engine, FOLDER)).toEqual(Object.fromEntries([...OLD, NEW].map(slug => [slug, 'live'])));
        expect(await isHeld(engine)).toBe(true);
      }), 180_000);
    }

    test('a retired page\'s file is found under the name the page was synced from', () => unmanaged(databaseUrl, async (engine, home) => {
      const root = join(home, 'brain');
      const fileOf = (slug: string) => slug === OLD[0] ? `${FOLDER}/Storage-Plan-Part-1-aaaaaa.md` : `${slug}.md`;
      const { sync } = await heldSynthesis(engine, { root, fileOf });
      const applied = await release(engine, 'synthesis', (await release(engine, 'synthesis')).preview_hash!);
      expect(applied.outcome_items).toEqual(released({ retired: 4 }));
      expect(applied.outcome_items![0]!.detail).not.toHaveProperty('file_holds');
      expect(existsSync(join(root, fileOf(OLD[0]!)))).toBe(false);
      await sync();
      expect(await pageState(engine, FOLDER)).toEqual(synthesisAfter('retired'));
    }), 180_000);

    test('a page saved again right after the release keeps its file', () => unmanaged(databaseUrl, async (engine, home) => {
      const root = join(home, 'brain');
      const { sync } = await heldSynthesis(engine, { root });
      const file = join(root, `${OLD[0]}.md`);
      const preview = await release(engine, 'synthesis');
      installFaultHook(async point => {
        if (point !== 'generation:activated') return;
        installFaultHook(undefined);
        await editFirst(engine);
        writeFileSync(file, serializeMarkdown(dreamFrontmatter, `${CLAIMS[0]}\n\n${NOTE}`, '', { type: 'note', title: 'Storage plan', tags: [] }));
      });
      expect((await release(engine, 'synthesis', preview.preview_hash!)).outcome_items).toEqual(released({ file_holds: [expect.stringContaining(OLD[0]!)] }));
      await sync();
      expect(readFileSync(file, 'utf8')).toContain(NOTE);
      expect(await pageState(engine, FOLDER)).toEqual(synthesisAfter('live with the note'));
    }), 180_000);

    test('a release that kept an edited page can be undone, and leaves that page alone again', () => unmanaged(databaseUrl, async engine => {
      await heldSynthesis(engine);
      const preview = await release(engine, 'synthesis');
      await editFirst(engine);
      await release(engine, 'synthesis', preview.preview_hash!);
      const restore = async (expectHash?: string) => (await repairRunner(engine, { apply: expectHash !== undefined, noEmbed: true, logger: quiet })).run('generations', await resolveRepairScope(engine, S),
        { explicit: true, sourceFlag: S, generations: { kind: 'synthesis', mode: 'restore', key: `transcript:${TRANSCRIPT}` }, ...(expectHash ? { expect: expectHash } : {}) });
      const undone = await restore((await restore()).preview_hash!);
      expect(undone.outcome_items).toEqual([expect.objectContaining({ outcome: 'restored', detail: expect.objectContaining({ revived: 3, retired: 1 }) })]);
      expect(await pageState(engine, FOLDER)).toEqual({ ...Object.fromEntries(OLD.map(slug => [slug, 'live'])), [OLD[0]!]: 'live with the note', [NEW]: 'retired' });
    }), 180_000);

    test('a result held again after its release is released on its own, not reported as the earlier one', () => unmanaged(databaseUrl, async engine => {
      const { again } = await heldSynthesis(engine);
      const preview = await release(engine, 'synthesis');
      for (const slug of OLD.slice(1)) await putDream(engine, slug, `${CLAIMS[OLD.indexOf(slug)]}\n\n${NOTE}`);
      await release(engine, 'synthesis', preview.preview_hash!);
      const [live] = await engine.executeRaw<{ input_pin: string; input_size: number }>("SELECT input_pin, input_size FROM derived_generations WHERE state='live'");
      expect(live!.input_pin).toBe('h2');
      expect(Number(live!.input_size)).toBeGreaterThan(0);
      for (const slug of OLD.slice(1)) await putDream(engine, slug, CLAIMS[OLD.indexOf(slug)]!);
      await again();
      expect(await isHeld(engine)).toBe(true);
      const second = await release(engine, 'synthesis');
      await engine.softDeletePages([NEW], { sourceId: S });
      expect((await release(engine, 'synthesis', second.preview_hash!)).outcome_items).toEqual(changedSince(NEW));
      expect(await isHeld(engine)).toBe(true);
    }), 180_000);

    for (const managed of [false, true]) {
      const writer = managed ? 'managed' : 'unmanaged';

      test(`${writer}: an edited atom the held result drops stays live and is named`, () => atomBrain(managed, databaseUrl, async brain => {
        await heldAtoms(brain);
        const preview = await release(brain.engine, 'atom');
        await noteOn(brain, ATOMS[0]!);
        expect((await release(brain.engine, 'atom', preview.preview_hash!)).outcome_items).toEqual(released({ kept_edited: [ATOMS[0]] }));
        expect(await pageState(brain.engine, 'atoms')).toEqual(atomsAfter({ [ATOMS[0]!]: 'live with the note', [MERGED]: 'live' }));
      }), 240_000);

      test(`${writer}: an edited atom is not overwritten by the held result`, () => atomBrain(managed, databaseUrl, async brain => {
        await heldAtoms(brain, [atomItem(ATOMS[0]!, 'New text.'), atomItem(MERGED, atomsMerged)]);
        const preview = await release(brain.engine, 'atom');
        await noteOn(brain, ATOMS[0]!);
        expect((await release(brain.engine, 'atom', preview.preview_hash!)).outcome_items).toEqual(released({ kept_edited: [ATOMS[0]] }));
        expect(await pageState(brain.engine, 'atoms')).toEqual(atomsAfter({ [ATOMS[0]!]: 'live with the note', [MERGED]: 'live' }));
        expect((await brain.engine.getPage(ATOMS[0]!, { sourceId: S }))!.compiled_truth).not.toContain('New text.');
      }), 240_000);

      test(`${writer}: every atom from before the ledger stays live and is named, also one without saved versions`, () => atomBrain(managed, databaseUrl, async brain => {
        const { engine } = brain;
        for (const atom of firstAtoms) await brain.put(atom.slug, atom.content);
        await engine.setConfig('generations.max_items', '8');
        const added = Array.from({ length: 7 }, (_, i) => `atoms/added-${i + 1}`);
        expect((await brain.publish([ATOMS[0]!, ATOMS[1]!, ...added].map(slug => atomItem(slug, 'New text.')))).state).toBe('held');
        await engine.setConfig('generations.max_items', '64');
        expect((await release(engine, 'atom', (await release(engine, 'atom')).preview_hash!)).outcome_items).toEqual(released({ kept_edited: ATOMS }));
        expect(await pageState(engine, 'atoms')).toEqual(Object.fromEntries([...ATOMS, ...added].map(slug => [slug, 'live'])));
        for (const slug of ATOMS) expect((await engine.getPage(slug, { sourceId: S }))!.compiled_truth).not.toContain('New text.');
      }), 240_000);

      test(`${writer}: nothing is retired when a page the owner saved already says what the only new atom would`, () => atomBrain(managed, databaseUrl, async brain => {
        await heldAtoms(brain);
        const preview = await release(brain.engine, 'atom');
        await brain.put(MERGED, atomItem(MERGED, atomsMerged).content);
        expect((await release(brain.engine, 'atom', preview.preview_hash!)).outcome_items).toEqual(changedSince(MERGED));
        expect(await pageState(brain.engine, 'atoms')).toEqual(Object.fromEntries([...ATOMS, MERGED].map(slug => [slug, 'live'])));
        expect(await isHeld(brain.engine)).toBe(true);
      }), 240_000);

      for (const stamp of [{ extracted_by: 'extract_atoms' }, { extracted_by: 'extract_atoms', source_slug: 'notes/origin' }]) {
        test(`${writer}: nothing is retired when an unrecorded page ${'source_slug' in stamp ? 'of the same origin' : 'without an origin'} sits where the only new atom would go`, () => atomBrain(managed, databaseUrl, async brain => {
          await heldAtoms(brain);
          const preview = await release(brain.engine, 'atom');
          await brain.put(MERGED, serializeMarkdown(stamp, NOTE, '', { type: 'atom', title: 'Atom 9', tags: [] }));
          expect((await release(brain.engine, 'atom', preview.preview_hash!)).outcome_items).toEqual(changedSince(MERGED));
          expect(await pageState(brain.engine, 'atoms')).toEqual({ ...Object.fromEntries(ATOMS.map(slug => [slug, 'live'])), [MERGED]: 'live with the note' });
          expect(await isHeld(brain.engine)).toBe(true);
        }), 240_000);
      }

      test(`${writer}: an atom gbrain has no record of stays live and is named, whatever its saved versions show`, () => atomBrain(managed, databaseUrl, async brain => {
        const extra = 'atoms/older-7';
        await heldAtoms(brain);
        await brain.put(extra, atomItem(extra, 'Older claim.').content);
        await editAtom(brain, extra, { body: `Older claim.\n\n${NOTE}` });
        await editAtom(brain, extra, { body: 'Older claim, reworded.' });
        await editAtom(brain, extra, { body: `Older claim.\n\n${NOTE}` });
        expect((await release(brain.engine, 'atom', (await release(brain.engine, 'atom')).preview_hash!)).outcome_items).toEqual(released({ kept_edited: [extra] }));
        expect(await pageState(brain.engine, 'atoms')).toEqual(atomsAfter({ [extra]: 'live with the note', [MERGED]: 'live' }));
      }), 240_000);

      test(`${writer}: an atom made private counts as edited, in the next release too`, () => atomBrain(managed, databaseUrl, async brain => {
        const sameText = [firstAtoms[0]!, atomItem(MERGED, atomsMerged)];
        await heldAtoms(brain, sameText);
        await editAtom(brain, ATOMS[0]!, { frontmatter: { visibility: 'private' } });
        expect((await release(brain.engine, 'atom', (await release(brain.engine, 'atom')).preview_hash!)).outcome_items).toEqual(released({ kept_edited: [ATOMS[0]] }));
        await brain.engine.setConfig('generations.shrink_floor', '1');
        expect((await brain.publish([atomItem(MERGED, atomsMerged)])).state).toBe('held');
        expect((await release(brain.engine, 'atom', (await release(brain.engine, 'atom')).preview_hash!)).outcome_items).toEqual(released({ kept_edited: [ATOMS[0]] }));
        expect(await pageState(brain.engine, 'atoms')).toEqual(atomsAfter({ [ATOMS[0]!]: 'live', [MERGED]: 'live' }));
        expect((await brain.engine.getPage(ATOMS[0]!, { sourceId: S }))!.frontmatter.visibility).toBe('private');
      }), 240_000);

      test(`${writer}: an atom the owner changed to exactly the held text counts as edited, in the next release too`, () => atomBrain(managed, databaseUrl, async brain => {
        await heldAtoms(brain, [atomItem(ATOMS[0]!, NOTE), atomItem(MERGED, atomsMerged)]);
        await editAtom(brain, ATOMS[0]!, { body: NOTE });
        expect((await release(brain.engine, 'atom', (await release(brain.engine, 'atom')).preview_hash!)).outcome_items).toEqual(released({ kept_edited: [ATOMS[0]] }));
        await brain.engine.setConfig('generations.shrink_floor', '1');
        expect((await brain.publish([atomItem(MERGED, atomsMerged)])).state).toBe('held');
        expect((await release(brain.engine, 'atom', (await release(brain.engine, 'atom')).preview_hash!)).outcome_items).toEqual(released({ kept_edited: [ATOMS[0]] }));
        expect(await pageState(brain.engine, 'atoms')).toEqual(atomsAfter({ [ATOMS[0]!]: 'live with the note', [MERGED]: 'live' }));
      }), 240_000);

      test(`${writer}: a held result is not released once its origin page was made private`, () => atomBrain(managed, databaseUrl, async brain => {
        await heldAtoms(brain);
        const preview = await release(brain.engine, 'atom');
        await editAtom(brain, 'notes/origin', { frontmatter: { visibility: 'private' } });
        expect((await release(brain.engine, 'atom', preview.preview_hash!)).outcome_items).toEqual(changedSince('notes/origin'));
        expect(await pageState(brain.engine, 'atoms')).toEqual(Object.fromEntries(ATOMS.map(slug => [slug, 'live'])));
      }), 240_000);
    }

    test('managed: a page saved where a new atom would go, right before the writes are admitted, is not overwritten', () => atomBrain(true, databaseUrl, async brain => {
      await heldAtoms(brain);
      const preview = await release(brain.engine, 'atom');
      const { engine } = brain;
      const read = engine.readPageSnapshot;
      let reads = 0;
      engine.readPageSnapshot = async function (this: BrainEngine, slug, opts) {
        if (this === engine && slug === MERGED && ++reads === 3) {
          await brain.put(MERGED, serializeMarkdown({ extracted_by: 'extract_atoms', source_slug: 'notes/origin' }, NOTE, '', { type: 'atom', title: 'Atom 9', tags: [] }));
        }
        return read.call(this, slug, opts);
      };
      try {
        expect((await release(engine, 'atom', preview.preview_hash!)).outcome_items).toEqual(changedSince(MERGED));
      } finally { engine.readPageSnapshot = read; }
      expect(reads).toBeGreaterThanOrEqual(3);
      expect(await pageState(engine, 'atoms')).toEqual({ ...Object.fromEntries(ATOMS.map(slug => [slug, 'live'])), [MERGED]: 'live with the note' });
    }), 240_000);

    test('managed: a page saved after the release looked for it, but queued before the release, is not overwritten', () => atomBrain(true, databaseUrl, async ({ engine, publish, put }) => {
      await heldAtoms({ engine, publish, put });
      const preview = await release(engine, 'atom');
      const read = engine.readPageSnapshot;
      let reads = 0;
      engine.readPageSnapshot = async function (this: BrainEngine, slug, opts) {
        const third = this === engine && slug === MERGED && ++reads === 3;
        const found = await read.call(this, slug, opts);
        if (third) {
          expect(found).toBeNull();
          await put(MERGED, serializeMarkdown({ extracted_by: 'extract_atoms', source_slug: 'notes/origin', visibility: 'private' }, NOTE, '', { type: 'atom', title: 'Atom 9', tags: [] }));
        }
        return found;
      };
      try { expect((await release(engine, 'atom', preview.preview_hash!)).outcome_items).toEqual(changedSince(MERGED)); }
      finally { engine.readPageSnapshot = read; }
      expect(reads).toBeGreaterThanOrEqual(3);
      expect(await pageState(engine, 'atoms')).toEqual({ ...Object.fromEntries(ATOMS.map(slug => [slug, 'live'])), [MERGED]: 'live with the note' });
      expect((await engine.getPage(MERGED, { sourceId: S }))!.frontmatter.visibility).toBe('private');
      expect(await isHeld(engine)).toBe(true);
    }), 240_000);

    test('a held result that turned from partial to complete since the preview is not released', () => atomBrain(false, databaseUrl, async brain => {
      await heldAtoms(brain);
      await brain.engine.executeRaw(`UPDATE derived_generations SET held_context = held_context || '{"partial": true}'::jsonb WHERE state='held'`);
      const preview = await release(brain.engine, 'atom');
      await brain.engine.executeRaw(`UPDATE derived_generations SET held_context = held_context || '{"partial": false}'::jsonb WHERE state='held'`);
      expect((await release(brain.engine, 'atom', preview.preview_hash!)).outcome_items).toEqual(changedSince('partial'));
      expect(await pageState(brain.engine, 'atoms')).toEqual(Object.fromEntries(ATOMS.map(slug => [slug, 'live'])));
    }), 180_000);

    test('a held result that turns from partial to complete while the release starts is not released', () => atomBrain(false, databaseUrl, async brain => {
      await heldAtoms(brain);
      const [held] = await brain.engine.executeRaw<{ hold_id: string }>(`UPDATE derived_generations SET held_context = held_context || '{"partial": true}'::jsonb WHERE state='held' RETURNING hold_id`);
      const { content } = atomItem(MERGED, atomsMerged);
      await expect(publishGeneration(brain.engine, atomGenerationAdapter as GenerationAdapter<unknown>, { key: atomKey, items: [markdownItem(MERGED, content)],
        release: { holdId: held!.hold_id, reason: 'shrunk' } })).rejects.toMatchObject({ code: 'generation_fenced' });
      expect(await pageState(brain.engine, 'atoms')).toEqual(Object.fromEntries(ATOMS.map(slug => [slug, 'live'])));
    }), 180_000);

    test('a released transcript result counts as extracted, so the transcript is not read again', () => atomBrain(false, databaseUrl, async ({ engine }) => {
      const key = { kind: 'atom', sourceId: S, ownerKey: `transcript:${TRANSCRIPT}` };
      const input = { pin: 'abcdef0123456789abcdef', size: 400 };
      const item = (slug: string) => markdownItem(slug, serializeMarkdown({ source_path: TRANSCRIPT, extracted_by: 'extract_atoms', source_hash: 'pending:abcdef0123456789' }, `Claim of ${slug}.`, '', { type: 'atom', title: slug, tags: [] }));
      const publish = (slugs: string[], pin: typeof input) => publishGeneration(engine, atomGenerationAdapter as GenerationAdapter<unknown>,
        { key, items: slugs.map(item), input: pin, context: { locator: TRANSCRIPT, transcriptInput: pin } });
      expect((await publish(ATOMS, { pin: '0123456789abcdef0123', size: 400 })).state).toBe('published');
      expect((await publish([MERGED], input)).state).toBe('held');
      expect((await release(engine, 'atom', (await release(engine, 'atom')).preview_hash!)).outcome_items).toEqual(released({ retired: 6 }));
      expect((await engine.getPage(MERGED, { sourceId: S }))!.frontmatter.source_hash).toBe(input.pin.slice(0, 16));
    }), 180_000);

    test.skipIf(backend !== 'postgres')('managed: a hold is recorded only once a release of that key has finished reading it', () => atomBrain(true, databaseUrl, async ({ engine, publish }) => {
      expect((await publish(firstAtoms)).state).toBe('admitted');
      const locked = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      const reading = engine.transaction(async tx => {
        await tx.executeRaw('SELECT pg_advisory_xact_lock(hashtext($1)::bigint)', [generationKeyLock(atomKey)]);
        locked.resolve();
        await finish.promise;
      });
      await locked.promise;
      const holding = publish([atomItem(MERGED, atomsMerged)]);
      await waitFor(async () => (await engine.executeRaw("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event='advisory'")).length > 0);
      expect(await isHeld(engine)).toBe(false);
      finish.resolve();
      await reading;
      expect((await holding).state).toBe('held');
    }), 180_000);

    test.skipIf(backend !== 'postgres')('an edit in progress when the release starts is waited for and kept', () => unmanaged(databaseUrl, async engine => {
      await heldSynthesis(engine);
      const preview = await release(engine, 'synthesis');
      const edited = Promise.withResolvers<void>();
      const commit = Promise.withResolvers<void>();
      const edit = engine.transaction(async tx => { await editFirst(tx); edited.resolve(); await commit.promise; });
      await edited.promise;
      const applying = release(engine, 'synthesis', preview.preview_hash!);
      await waitFor(async () => (await engine.executeRaw("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'")).length > 0);
      commit.resolve();
      await edit;
      expect((await applying).outcome_items).toEqual(released({ retired: 3, kept_edited: [OLD[0]] }));
      expect(await pageState(engine, FOLDER)).toEqual(synthesisAfter('live with the note'));
    }), 180_000);

    test.skipIf(backend !== 'postgres')('an edit that waits for the release is saved on a live page', () => unmanaged(databaseUrl, async engine => {
      await heldSynthesis(engine);
      const preview = await release(engine, 'synthesis');
      let edit: Promise<unknown> | undefined;
      installFaultHook(async point => {
        if (point !== 'generation:published' || edit) return;
        edit = editFirst(engine);
        await waitFor(async () => (await engine.executeRaw("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'")).length > 0);
      });
      await release(engine, 'synthesis', preview.preview_hash!);
      expect(edit).toBeDefined();
      await edit;
      expect(await pageState(engine, FOLDER)).toEqual(synthesisAfter('live with the note'));
    }), 180_000);
  });
}
