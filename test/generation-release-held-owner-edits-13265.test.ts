/**
 * #13265: on a brain without a managed writer, `repair generations --kind synthesis --mode release-held` releases a held
 * transcript synthesis again, and a release (synthesis or atoms, managed or not) never retires or overwrites a page
 * someone edited since gbrain recorded it: the page stays live, the outcome names it, and everything else is released.
 * PGLite always, Postgres when DATABASE_URL is set.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { generationHeldCheck } from '../src/commands/doctor/checks/generations.ts';
import { performSync } from '../src/commands/sync.ts';
import { activateSynthesisGenerations } from '../src/core/cycle/synthesize-generations.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { atomGenerationAdapter } from '../src/core/generations/adapters/atoms.ts';
import { markdownItem } from '../src/core/generations/adapters/page.ts';
import type { GenerationAdapter } from '../src/core/generations/contract.ts';
import { publishGeneration } from '../src/core/generations/publish.ts';
import { serializeMarkdown } from '../src/core/markdown.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { managedAtomSession, publishManagedAtomGeneration, readAtomOrigin } from '../src/core/persistence/atom-maintenance.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { resolveRepairScope, type RepairResult } from '../src/core/repair/core.ts';
import { repairRunner } from '../src/core/repair/registry.ts';
import { managedBrain } from './helpers/managed-brain.ts';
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

/** Four recorded pages of one transcript, and a held result that replaces them with one. `root`: the pages are files of that Git checkout. */
async function heldSynthesis(engine: BrainEngine, opts: { root?: string; beforeHold?: () => Promise<unknown> } = {}): Promise<{ sync(): Promise<unknown> }> {
  const { root } = opts;
  const sync = () => performSync(engine, { repoPath: root!, sourceId: S, noPull: true, noEmbed: true, full: true });
  if (root) {
    mkdirSync(root);
    execFileSync('git', ['-C', root, 'init', '-q', '-b', 'main']);
    await engine.executeRaw('UPDATE sources SET local_path=$1 WHERE id=$2', [root, S]);
    await engine.setConfig('sync.repo_path', root);
    await engine.setConfig('sync.write_through', 'true');
  }
  const write = async (pages: Array<[slug: string, body: string]>) => {
    if (!root) { for (const [slug, body] of pages) await putDream(engine, slug, body); return; }
    for (const [slug, body] of pages) {
      const file = join(root, `${slug}.md`);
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
  expect((await activate([NEW], 'h2', 'Second, longer version of the session with one more turn.')).held).toEqual([expect.objectContaining({ reason: 'shrunk' })]);
  return { sync };
}

const editFirst = (engine: BrainEngine) => putDream(engine, OLD[0]!, `${CLAIMS[0]}\n\n${NOTE}`);
const released = (detail: Record<string, unknown>) => [expect.objectContaining({ outcome: 'released', detail: expect.objectContaining(detail) })];
const synthesisAfter = (first: string) => ({ [NEW]: 'live', [OLD[0]!]: first, [OLD[1]!]: 'retired', [OLD[2]!]: 'retired', [OLD[3]!]: 'retired' });

const atomsMerged = 'One merged claim.';
const atomItem = (slug: string, body: string) => ({ slug, content: serializeMarkdown({ source_slug: 'notes/origin', extracted_by: 'extract_atoms' }, body, '', { type: 'atom', title: `Atom ${slug.at(-1)}`, tags: [] }) });
const ATOMS = [1, 2, 3, 4, 5, 6].map(n => `atoms/claim-${n}`);
const atomKey = { kind: 'atom', sourceId: S, ownerKey: 'source_slug:notes/origin' };

afterEach(() => installFaultHook(undefined));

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

    for (const named of [false, true]) {
      test(`an edited atom ${named ? 'is not overwritten by the held result' : 'the held result drops stays live'}`, () => unmanaged(databaseUrl, async engine => {
        await engine.putPage('notes/origin', { type: 'note', title: 'Origin', compiled_truth: 'Origin body for the atoms. '.repeat(5), timeline: '', frontmatter: {} }, { sourceId: S });
        const publish = (items: Array<{ slug: string; content: string }>, runId: string) => publishGeneration(engine, atomGenerationAdapter as GenerationAdapter<unknown>,
          { key: atomKey, items: items.map(item => markdownItem(item.slug, item.content)), runId });
        expect((await publish(ATOMS.map((slug, i) => atomItem(slug, `Claim number ${i + 1}.`)), 'run-1')).state).toBe('published');
        const target = named ? ATOMS[0]! : 'atoms/merged-9';
        expect((await publish([atomItem(target, atomsMerged)], 'run-2')).state).toBe('held');
        const preview = await release(engine, 'atom');
        const page = (await engine.getPage(ATOMS[0]!, { sourceId: S }))!;
        await engine.putPage(page.slug, { type: page.type, title: page.title, compiled_truth: `${page.compiled_truth}\n\n${NOTE}`, timeline: '', frontmatter: page.frontmatter }, { sourceId: S });
        const applied = await release(engine, 'atom', preview.preview_hash!);
        expect(applied.outcome_items).toEqual(released({ retired: 5, kept_edited: [ATOMS[0]] }));
        expect(await pageState(engine, 'atoms')).toEqual({ ...Object.fromEntries(ATOMS.map(slug => [slug, 'retired'])), ...(named ? {} : { [target]: 'live' }), [ATOMS[0]!]: 'live with the note' });
        expect((await engine.getPage(ATOMS[0]!, { sourceId: S }))!.compiled_truth).not.toContain(atomsMerged);
      }), 180_000);

      test(`managed: an edited atom ${named ? 'is not overwritten by the held result' : 'the held result drops stays live'}`, () => managedBrain(async ({ engine, ctx }) => {
        const put = (slug: string, content: string, revision?: string) => submitPageMutation(ctx, { operation: 'put_page',
          params: { slug, source_id: S, request_id: randomUUID(), content, ...(revision ? { expected_revision: revision } : {}) } });
        await put('notes/origin', serializeMarkdown({}, 'Origin body for the atoms. '.repeat(5), '', { type: 'note', title: 'Origin', tags: [] }));
        const session = (await managedAtomSession(engine, S))!;
        const publish = async (atoms: Array<{ slug: string; content: string }>, runId: string) => {
          const page = (await engine.getPage('notes/origin', { sourceId: S }))!;
          const origin = await readAtomOrigin(engine, session, { kind: 'page', slug: page.slug, content: page.compiled_truth, contentHash: page.content_hash! });
          return publishManagedAtomGeneration(engine, session, origin, atoms.map(atom => ({ ...atom, links: [] })), { key: atomKey, content: page.compiled_truth, runId });
        };
        expect((await publish(ATOMS.map((slug, i) => atomItem(slug, `Claim number ${i + 1}.`)), 'run-1')).state).toBe('admitted');
        const target = named ? ATOMS[0]! : 'atoms/merged-9';
        expect((await publish([atomItem(target, atomsMerged)], 'run-2')).state).toBe('held');
        const preview = await release(engine, 'atom');
        const snapshot = (await engine.readPageSnapshot(ATOMS[0]!, { sourceId: S }))!;
        await put(ATOMS[0]!, serializeMarkdown(snapshot.page.frontmatter, `${snapshot.page.compiled_truth}\n\n${NOTE}`, '', { type: snapshot.page.type, title: snapshot.page.title, tags: [] }), snapshot.revision);
        const applied = await release(engine, 'atom', preview.preview_hash!);
        expect(applied.outcome_items).toEqual(released({ kept_edited: [ATOMS[0]] }));
        expect(await pageState(engine, 'atoms')).toEqual({ ...Object.fromEntries(ATOMS.map(slug => [slug, 'retired'])), ...(named ? {} : { [target]: 'live' }), [ATOMS[0]!]: 'live with the note' });
        expect((await engine.getPage(ATOMS[0]!, { sourceId: S }))!.compiled_truth).not.toContain(atomsMerged);
      }, { databaseUrl }), 240_000);
    }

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
