/**
 * GST-4957: Prevent and detect duplicate/stale pages when a user runs
 * `gbrain import <dir>` followed by `gbrain sources add <id> --path <dir>` +
 * `gbrain sync`, resolve stale unsynced-default copies in get/search/query/recall,
 * and show the source on every search/query/recall hit.
 *
 * 1. Protects:
 *    - Adding a source whose directory (exact, symlink, or parent/child) was
 *      already imported into another live source refuses with overlapping_path
 *      unless --force is passed or the previously imported pages were deleted.
 *    - Forcing `sources add` on a previously imported directory succeeds,
 *      exposes duplicate_import metadata, and post-sync overlap detection
 *      warns on stderr.
 *    - Unqualified `get_page`, `search`, `query`, and keyless MCP `recall`
 *      prefer a fresher actively synced twin over an unsynced default copy,
 *      while respecting explicit `--source`, newer edits on `default`, and
 *      remote `excludePrivate` access rules (no existence oracle, no false 404).
 *    - Every CLI and MCP hit (`formatSearchRow`, `formatResultExplain`,
 *      `renderRecallVerbResult`, MCP `search`/`query`/`recall`) surfaces `source_id`.
 * 2. Fails when: any of the above regressions return (duplicate sources add
 *    silently creates twin rows, stale default copy wins reads/search/recall,
 *    private synced twin leaks to remote caller, or hit formatter hides source_id).
 * 3. Runs on PGLite always and on Postgres when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { runImport } from '../src/commands/import.ts';
import { addSource, SourceOpError } from '../src/core/sources-ops.ts';
import { managedSourceAddInput } from '../src/core/persistence/managed-sources.ts';
import { runManagedSourceLifecycle } from '../src/core/persistence/source-lifecycle.ts';
import { performSync } from '../src/commands/sync.ts';
import { operationsByName } from '../src/core/operations.ts';
const executeOperation = (name: string, params: Record<string, unknown>, ctx: OperationContext) => operationsByName[name]!.handler(ctx, params);
import type { OperationContext } from '../src/core/ops/contract.ts';
import { formatSearchRow } from '../src/cli/search-row-format.ts';
import { formatResultExplain } from '../src/core/search/explain-formatter.ts';
import { parseFlags, recallVerbForCaller, renderRecallVerbResult, type RecallVerbResult } from '../src/commands/recall.ts';
import { maybeDuplicateImportNotice } from '../src/commands/sync/report.ts';
import { collapseResults } from '../src/core/search/collapse.ts';
import { localFederatedSourceIds } from '../src/core/source-resolver.ts';
import { scoresFollowRank } from '../src/core/search/score-contract.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { SearchResult } from '../src/core/types.ts';

const backends: Array<string | undefined> = [undefined, ...(process.env.DATABASE_URL ? [process.env.DATABASE_URL] : [])];
const engineName = (url: string | undefined) => (url ? 'postgres' : 'pglite');

const personDoc = (name: string, body: string, extraFrontmatter = '') =>
  `---\ntitle: "${name}"\ntype: "person"\n${extraFrontmatter}---\n\n# ${name}\n\n${body}\n`;

const companyDoc = (name: string, body: string) =>
  `---\ntitle: "${name}"\ntype: "company"\n---\n\n# ${name}\n\n${body}\n`;

function makeNotesDir(base: string, name: string): string {
  const dir = join(base, name);
  mkdirSync(join(dir, 'people'), { recursive: true });
  mkdirSync(join(dir, 'companies'), { recursive: true });
  writeFileSync(join(dir, 'people', 'alice-example.md'), personDoc('Alice Example', 'Alice handles pricing tier1-alpha for acme-example.'));
  writeFileSync(join(dir, 'companies', 'acme-example.md'), companyDoc('Acme Example', 'Acme pricing plan tier1-alpha is active.'));
  return dir;
}

function initGitRepo(dir: string): void {
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'initial notes'], { cwd: dir });
}

async function makeCtx(engine: BrainEngine, remote = false): Promise<OperationContext> {
  const fed = await localFederatedSourceIds(engine, 'default', 'seed_default').catch(() => undefined);
  return {
    engine,
    config: { engine: 'pglite', embedding_provider: 'none' } as OperationContext['config'],
    remote,
    dryRun: false,
    sourceId: 'default',
    ...(fed ? { localFederatedSourceIds: fed } : {}),
    logger: { info() {}, warn() {}, error() {} },
  };
}

describe.each(backends.map(url => [engineName(url), url] as const))('GST-4957 duplicate import prevention and stale twin resolution (%s)', (_name, url) => {
  test('managed sources add refuses re-adding a previously imported directory (exact, symlink, subdir) until cleaned or forced', () =>
    managedBrain(async ({ engine, root }) => {
      const parent = join(root, '..');
      const notesDir = makeNotesDir(parent, 'notes-plain');
      const linkDir = join(parent, 'notes-symlink');
      symlinkSync(notesDir, linkDir);

      await runImport(engine, [notesDir, '--no-embed']);

      // Exact path refused with overlapping_path
      let err: unknown;
      try {
        await runManagedSourceLifecycle(engine, managedSourceAddInput({ id: 'notes', localPath: notesDir }));
      } catch (e) {
        err = e;
      }
      expect(err).toBeDefined();
      expect((err as { code?: string }).code).toBe('overlapping_path');
      expect((err as Error).message).toContain('default');
      expect((err as Error).message).toContain('2');

      // Symlink pointing to the same imported directory also refuses
      let linkErr: unknown;
      try {
        await runManagedSourceLifecycle(engine, managedSourceAddInput({ id: 'notes-link', localPath: linkDir }));
      } catch (e) {
        linkErr = e;
      }
      expect((linkErr as { code?: string })?.code).toBe('overlapping_path');

      // Subdirectory of the imported directory also refuses
      let subErr: unknown;
      try {
        await runManagedSourceLifecycle(engine, managedSourceAddInput({ id: 'notes-sub', localPath: join(notesDir, 'people') }));
      } catch (e) {
        subErr = e;
      }
      expect((subErr as { code?: string })?.code).toBe('overlapping_path');

      // Unrelated directory with the same filename succeeds cleanly
      const otherDir = makeNotesDir(parent, 'unrelated-notes');
      const otherRes = await runManagedSourceLifecycle(engine, managedSourceAddInput({ id: 'other', localPath: otherDir }));
      expect(otherRes.state).toBe('committed');

      // --dry-run refuses without --force and reports duplicate_import with --force
      let dryErr: unknown;
      try {
        await runManagedSourceLifecycle(engine, { ...managedSourceAddInput({ id: 'notes', localPath: notesDir }), dryRun: true });
      } catch (e) {
        dryErr = e;
      }
      expect((dryErr as { code?: string })?.code).toBe('overlapping_path');
      const dryForced = await runManagedSourceLifecycle(engine, { ...managedSourceAddInput({ id: 'notes', localPath: notesDir, force: true }), dryRun: true });
      expect(dryForced.dry_run).toBe(true);
      expect(Array.isArray(dryForced.duplicate_import)).toBe(true);

      // --force succeeds and surfaces duplicate_import metadata
      const forced = await runManagedSourceLifecycle(engine, managedSourceAddInput({ id: 'notes', localPath: notesDir, force: true }));
      expect(forced.state).toBe('committed');
      expect(Array.isArray(forced.duplicate_import)).toBe(true);
      expect((forced.duplicate_import as Array<{ source_id: string; live_page_count: number }>)[0]).toMatchObject({
        source_id: 'default',
        live_page_count: 2,
      });

      // Deleting the old default copies lets a new source on another imported dir succeed without --force
      const gitNotesDir = join(parent, 'notes-git');
      mkdirSync(join(gitNotesDir, 'people'), { recursive: true });
      writeFileSync(join(gitNotesDir, 'people', 'bob-example.md'), personDoc('Bob Example', 'Bob runs operations.'));
      initGitRepo(gitNotesDir);
      await runImport(engine, [gitNotesDir, '--no-embed'], { sourceId: 'default' });
      // Before deleting bob-example from default, adding git-notes refuses
      let gitErr: unknown;
      try {
        await runManagedSourceLifecycle(engine, managedSourceAddInput({ id: 'git-notes', localPath: gitNotesDir }));
      } catch (e) {
        gitErr = e;
      }
      expect((gitErr as { code?: string })?.code).toBe('overlapping_path');
      // After deleting bob-example from default via real delete_page, adding git-notes succeeds without --force
      const ctx = await makeCtx(engine, false);
      const bobSnap = await engine.readPageSnapshot('people/bob-example', { sourceId: 'default' });
      await executeOperation('delete_page', { slug: 'people/bob-example', source_id: 'default', expected_revision: bobSnap!.revision }, ctx);
      const afterClean = await runManagedSourceLifecycle(engine, managedSourceAddInput({ id: 'git-notes', localPath: gitNotesDir }));
      expect(afterClean.state).toBe('committed');
      expect(afterClean.duplicate_import).toBeUndefined();
    }, { databaseUrl: url }));

  test('managed get_page, search, query, and keyless recall prefer fresher synced twin over stale default copy without breaking explicit --source or newer default edits', () =>
    managedBrain(async ({ engine, root }) => {
      const notesDir = makeNotesDir(join(root, '..'), 'repro-notes');

      // Step 1: README step 2 import into default
      await runImport(engine, [notesDir, '--no-embed']);

      // Step 2: Force-add source + sync (reproduces duplicate rows in default and notes)
      const added = await runManagedSourceLifecycle(engine, managedSourceAddInput({ id: 'notes', localPath: notesDir, federated: true, force: true }));
      expect(added.state).toBe('committed');
      const sync1 = await performSync(engine, { sourceId: 'notes', noPull: true, noEmbed: true });
      expect(['synced', 'first_sync']).toContain(sync1.status);

      // Step 3: Edit alice-example.md on disk and re-sync notes so notes is strictly fresher
      await new Promise(r => setTimeout(r, 25));
      writeFileSync(
        join(notesDir, 'people', 'alice-example.md'),
        personDoc('Alice Example', 'Alice handles pricing tier2-beta-edited for acme-example.'),
      );
      const sync2 = await performSync(engine, { sourceId: 'notes', noPull: true, noEmbed: true });
      expect(['synced', 'first_sync']).toContain(sync2.status);

      const ctx = await makeCtx(engine, false);

      // Unqualified get_page returns the fresher synced notes copy
      const got = await executeOperation('get_page', { slug: 'people/alice-example' }, ctx) as { source_id: string; compiled_truth: string };
      expect(got.source_id).toBe('notes');
      expect(got.compiled_truth).toContain('tier2-beta-edited');
      expect(got.compiled_truth).not.toContain('tier1-alpha');

      // Explicit --source default still returns the default copy
      const gotDefault = await executeOperation('get_page', { slug: 'people/alice-example', source_id: 'default' }, ctx) as { source_id: string; compiled_truth: string };
      expect(gotDefault.source_id).toBe('default');
      expect(gotDefault.compiled_truth).toContain('tier1-alpha');

      // Search collapses duplicate twins and returns the fresher notes copy with source_id
      const searched = await executeOperation('search', { query: 'pricing', limit: 10 }, ctx) as SearchResult[];
      const aliceSearch = searched.filter(r => r.slug === 'people/alice-example');
      expect(aliceSearch).toHaveLength(1);
      expect(aliceSearch[0]!.source_id).toBe('notes');
      expect(aliceSearch[0]!.chunk_text).toContain('tier2-beta-edited');

      // Query also collapses duplicate twins and returns the fresher notes copy with source_id
      const queried = await executeOperation('query', { query: 'pricing', limit: 10 }, ctx) as SearchResult[];
      const aliceQuery = queried.filter(r => r.slug === 'people/alice-example');
      expect(aliceQuery).toHaveLength(1);
      expect(aliceQuery[0]!.source_id).toBe('notes');
      expect(aliceQuery[0]!.chunk_text).toContain('tier2-beta-edited');

      // Keyless MCP recall collapses duplicates (2 unique pages, not 4!) and returns fresher notes copy
      const recalled = await executeOperation('recall', { query: 'pricing', limit: 10 }, ctx) as { results: Array<{ slug: string; source_id: string; chunk: string | null }> };
      expect(recalled.results.length).toBe(2);
      const aliceRecall = recalled.results.filter(r => r.slug === 'people/alice-example');
      expect(aliceRecall).toHaveLength(1);
      expect(aliceRecall[0]!.source_id).toBe('notes');
      expect(aliceRecall[0]!.chunk ?? '').toContain('tier2-beta-edited');

      // CLI recallVerbForCaller also spans federated sources and collapses to fresher notes copy
      const cliRecall = await recallVerbForCaller(engine, ['--query', 'pricing'], { cwd: root, env: undefined });
      expect(cliRecall?.results?.length).toBe(2);
      const cliAlice = cliRecall?.results?.find(r => r.slug === 'people/alice-example');
      expect(cliAlice?.source_id).toBe('notes');
      expect(cliAlice?.chunk ?? '').toContain('tier2-beta-edited');
      // Explicit --source default still scopes CLI recall to default
      const cliRecallDef = await recallVerbForCaller(engine, ['--query', 'pricing', '--source', 'default'], { cwd: root, env: undefined });
      expect(cliRecallDef?.results?.every(r => r.source_id === 'default')).toBe(true);

      // Post-sync overlap notice writes a clear stderr warning naming default and cleanup command
      const warnLines: string[] = [];
      const errSpy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => { warnLines.push(args.join(' ')); });
      try {
        await maybeDuplicateImportNotice(engine, 'notes');
      } finally {
        errSpy.mockRestore();
      }
      expect(warnLines.join('')).toContain("[gbrain sync] Warning:");
      expect(warnLines.join('')).toContain("source 'default'");
      expect(warnLines.join('')).toContain("gbrain delete companies/acme-example --source default");

      // collapseResults keeps scores monotonic when a lower-scored synced twin supersedes a higher-scored stale default twin
      const [defRow] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE source_id = 'default' AND slug = 'people/alice-example'");
      const [notesRow] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE source_id = 'notes' AND slug = 'people/alice-example'");
      const [acmeRow] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE source_id = 'notes' AND slug = 'companies/acme-example'");
      const synthetic: SearchResult[] = [
        { page_id: Number(defRow!.id), slug: 'people/alice-example', title: 'Alice Example', type: 'person', source_id: 'default', chunk_id: 1, chunk_index: 0, chunk_text: 'tier1-alpha', chunk_source: 'compiled_truth', score: 0.9, stale: false },
        { page_id: Number(acmeRow!.id), slug: 'companies/acme-example', title: 'Acme Example', type: 'company', source_id: 'notes', chunk_id: 2, chunk_index: 0, chunk_text: 'Acme pricing', chunk_source: 'compiled_truth', score: 0.8, stale: false },
        { page_id: Number(notesRow!.id), slug: 'people/alice-example', title: 'Alice Example', type: 'person', source_id: 'notes', chunk_id: 3, chunk_index: 0, chunk_text: 'tier2-beta-edited', chunk_source: 'compiled_truth', score: 0.6, stale: false },
      ];
      const collapsed = await collapseResults(engine, synthetic);
      expect(collapsed).toHaveLength(2);
      expect(collapsed[0]!.source_id).toBe('notes');
      expect(collapsed[0]!.slug).toBe('people/alice-example');
      expect(collapsed[0]!.score).toBeGreaterThanOrEqual(collapsed[1]!.score);
      expect(scoresFollowRank(collapsed)).toEqual(collapsed);

      // Heavy rewrite of alice-example.md (low word overlap) still collapses stale default copy
      await new Promise(r => setTimeout(r, 25));
      writeFileSync(
        join(notesDir, 'people', 'alice-example.md'),
        personDoc('Alice Example', 'Completely rewritten pricing schedule enterprise annual contract billing details.'),
      );
      await performSync(engine, { sourceId: 'notes', noPull: true, noEmbed: true });
      const searchedHeavy = await executeOperation('search', { query: 'pricing', limit: 10 }, ctx) as SearchResult[];
      const aliceHeavy = searchedHeavy.filter(r => r.slug === 'people/alice-example');
      expect(aliceHeavy).toHaveLength(1);
      expect(aliceHeavy[0]!.source_id).toBe('notes');
      expect(aliceHeavy[0]!.chunk_text).toContain('Completely rewritten pricing');

      // If default receives a newer edit AFTER notes synced, default wins (never hide newer user edits)
      await new Promise(r => setTimeout(r, 25));
      const curDefault = await engine.readPageSnapshot('people/alice-example', { sourceId: 'default' });
      await executeOperation('put_page', {
        slug: 'people/alice-example',
        source_id: 'default',
        expected_revision: curDefault!.revision,
        content: personDoc('Alice Example', 'Manually edited in default after sync.'),
      }, ctx);
      const gotNewerDefault = await executeOperation('get_page', { slug: 'people/alice-example' }, ctx) as { source_id: string; compiled_truth: string };
      expect(gotNewerDefault.source_id).toBe('default');
      expect(gotNewerDefault.compiled_truth).toContain('Manually edited in default after sync.');
    }, { databaseUrl: url }));

  test('remote get_page never leaks a private synced twin or turns a public default page into 404', () =>
    managedBrain(async ({ engine, root }) => {
      const notesDir = makeNotesDir(join(root, '..'), 'privacy-notes');
      // Make default copy world-visible
      writeFileSync(
        join(notesDir, 'people', 'alice-example.md'),
        personDoc('Alice Example', 'Public bio tier1-alpha.', 'visibility: world\n'),
      );
      await runImport(engine, [notesDir, '--no-embed']);

      await runManagedSourceLifecycle(engine, managedSourceAddInput({ id: 'notes', localPath: notesDir, federated: true, force: true }));
      await new Promise(r => setTimeout(r, 25));
      // Synced notes copy becomes private
      writeFileSync(
        join(notesDir, 'people', 'alice-example.md'),
        personDoc('Alice Example', 'Secret notes private-secret-token.', 'visibility: private\n'),
      );
      await performSync(engine, { sourceId: 'notes', noPull: true, noEmbed: true });

      const remoteCtx = await makeCtx(engine, true);
      const got = await executeOperation('get_page', { slug: 'people/alice-example' }, remoteCtx) as { source_id: string; compiled_truth: string };
      expect(got.source_id).toBe('default');
      expect(got.compiled_truth).toContain('tier1-alpha');
      expect(got.compiled_truth).not.toContain('private-secret-token');
    }, { databaseUrl: url }));
});

describe('GST-4957 unmanaged sources add duplicate import guard', () => {
  let engine: PGLiteEngine;
  let dir: string;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'gbrain-gst4957-unmanaged-'));
    engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite' });
    await engine.initSchema();
  });

  afterAll(async () => {
    await engine.disconnect();
    rmSync(dir, { recursive: true, force: true });
  });

  test('unmanaged addSource refuses overlapping prior directory import unless forced', async () => {
    const notesDir = makeNotesDir(dir, 'notes');
    await runImport(engine, [notesDir, '--no-embed']);

    let err: unknown;
    try {
      await addSource(engine, { id: 'notes', localPath: notesDir });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(SourceOpError);
    expect((err as SourceOpError).code).toBe('overlapping_path');

    const forced = await addSource(engine, { id: 'notes', localPath: notesDir, force: true });
    expect(forced.id).toBe('notes');
  });
});

describe('GST-4957 hit formatters show source_id', () => {
  test('formatSearchRow prints [source_id] on page and sourced fact rows, and omits it when source_id is absent', () => {
    const pageRow = {
      page_id: 1,
      slug: 'people/alice-example',
      title: 'Alice Example',
      type: 'person',
      source_id: 'notes',
      chunk_id: 1,
      chunk_index: 0,
      chunk_text: 'Alice handles pricing.',
      score: 0.3019,
      stale: false,
    } as SearchResult;
    expect(formatSearchRow(pageRow)).toBe('[0.3019] [notes] people/alice-example -- Alice handles pricing.');

    const factRowWithSource = {
      ...pageRow,
      result_type: 'fact' as const,
      fact_id: '7',
      page_slug: 'people/alice-example',
      chunk_text: 'Pricing is tier2.',
    };
    expect(formatSearchRow(factRowWithSource)).toBe('[0.3019] [notes] fact:7 people/alice-example -- Pricing is tier2.');

    const factRowWithoutSource = {
      ...factRowWithSource,
      source_id: undefined,
    };
    expect(formatSearchRow(factRowWithoutSource)).toBe('[0.3019] fact:7 people/alice-example -- Pricing is tier2.');
  });

  test('formatResultExplain prints [source_id] on the result header line', () => {
    const out = formatResultExplain(
      {
        page_id: 1,
        slug: 'people/alice-example',
        title: 'Alice Example',
        type: 'person',
        source_id: 'notes',
        chunk_id: 1,
        chunk_index: 0,
        chunk_text: 'Alice handles pricing.',
        score: 1.5,
        stale: false,
      } as SearchResult,
      1,
    );
    expect(out.split('\n')[0]).toBe('1. people/alice-example (score=1.5) [notes]');
  });

  test('renderRecallVerbResult prints [source_id] on fact and page hits', async () => {
    const out: string[] = [];
    const log = spyOn(console, 'log').mockImplementation((...args: unknown[]) => { out.push(args.join(' ')); });
    const wr = spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => { out.push(String(chunk)); return true; }) as never);
    try {
      const payload = {
        facts: [
          {
            fact_id: '42',
            source_id: 'notes',
            fact: 'Acme pricing is tier2',
            kind: 'fact',
            entity_slug: 'companies/acme-example',
            provenance: 'user_said',
          },
        ],
        results: [
          {
            slug: 'people/alice-example',
            source_id: 'notes',
            title: 'Alice Example',
            evidence: 'keyword_only',
            chunk: 'Alice handles pricing.',
          },
        ],
      } as RecallVerbResult;
      await renderRecallVerbResult(parseFlags(['--query', 'pricing']), payload);
    } finally {
      log.mockRestore();
      wr.mockRestore();
    }
    const text = out.join('\n');
    expect(text).toContain('#42 [fact] [notes] (companies/acme-example)');
    expect(text).toContain('[notes] people/alice-example [keyword_only] Alice Example');
  });
});
