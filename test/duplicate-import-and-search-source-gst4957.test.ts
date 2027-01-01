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
import { runManagedSourceLifecycle, topologyIntent } from '../src/core/persistence/source-lifecycle.ts';
import { boundDuplicateImportReceipt, duplicateImportRefusal, filePathFromSourceUri, findPriorDirectoryImport, formatDuplicateImportWarning, sameImportedFile } from '../src/core/duplicate-import-check.ts';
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
      expect(warnLines.join('')).toContain("gbrain get companies/acme-example --source notes");
      expect(warnLines.join('')).not.toContain("gbrain delete");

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

describe('GST-4957 Pass 1 review hardening regressions', () => {
  test('unrelated same-slug pages stay distinct in get_page and search, while newer default edits beat older synced twins regardless of rank order', () =>
    managedBrain(async ({ engine, root }) => {
      const parent = join(root, '..');
      const teamDir = join(parent, 'team-notes');
      mkdirSync(join(teamDir, 'projects'), { recursive: true });
      writeFileSync(
        join(teamDir, 'projects', 'overview.md'),
        personDoc('Team Overview', 'Kubernetes cluster networking deployment runbook rollout infrastructure monitoring.'),
      );
      await runManagedSourceLifecycle(engine, managedSourceAddInput({ id: 'team', localPath: teamDir, force: true, federated: true }));
      await performSync(engine, { sourceId: 'team', noPull: true, noEmbed: true });

      // Independently authored default page sharing only the slug (older timestamp, unrelated body, no file origin in teamDir)
      const ctx = await makeCtx(engine, false);
      await executeOperation('put_page', {
        slug: 'projects/overview',
        source_id: 'default',
        content: personDoc('Personal Overview', 'Quarterly grocery meal prep marathon training calendar goals.'),
      }, ctx);
      await engine.executeRaw(
        `UPDATE pages SET updated_at = now() - interval '2 hours' WHERE source_id = 'default' AND slug = 'projects/overview'`,
      );
      await engine.executeRaw(
        `UPDATE pages SET updated_at = now() WHERE source_id = 'team' AND slug = 'projects/overview'`,
      );

      // Unqualified get_page must NOT hijack default:projects/overview to team:projects/overview
      const got = await executeOperation('get_page', { slug: 'projects/overview' }, ctx) as { source_id?: string; compiled_truth?: string };
      expect(got.source_id).toBe('default');
      expect(got.compiled_truth).toContain('marathon training');

      // Search must keep both unrelated pages separate
      const hits = await executeOperation('search', { query: 'overview', limit: 10 }, ctx) as SearchResult[];
      const overviewSources = hits.filter(h => h.slug === 'projects/overview').map(h => h.source_id).sort();
      expect(overviewSources).toEqual(['default', 'team']);

      // Newer default edit must beat an older synced twin even when the older synced twin ranks FIRST
      const notesDir = makeNotesDir(parent, 'order-notes');
      await runImport(engine, [notesDir, '--no-embed']);
      await runManagedSourceLifecycle(engine, managedSourceAddInput({ id: 'notes', localPath: notesDir, force: true, federated: true }));
      await performSync(engine, { sourceId: 'notes', noPull: true, noEmbed: true });
      await engine.executeRaw(
        `UPDATE pages SET updated_at = now() - interval '1 hour' WHERE source_id = 'notes' AND slug = 'people/alice-example'`,
      );
      await engine.executeRaw(
        `UPDATE pages SET updated_at = now() WHERE source_id = 'default' AND slug = 'people/alice-example'`,
      );
      const [notesPage] = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE source_id = 'notes' AND slug = 'people/alice-example'`);
      const [defaultPage] = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE source_id = 'default' AND slug = 'people/alice-example'`);
      const olderSyncedFirst: SearchResult[] = [
        {
          page_id: Number(notesPage!.id),
          slug: 'people/alice-example',
          title: 'Alice Example',
          type: 'person',
          source_id: 'notes',
          chunk_id: 1,
          chunk_index: 0,
          chunk_source: 'compiled_truth',
          chunk_text: 'Older synced copy',
          score: 0.95,
          stale: false,
        },
        {
          page_id: Number(defaultPage!.id),
          slug: 'people/alice-example',
          title: 'Alice Example',
          type: 'person',
          source_id: 'default',
          chunk_id: 2,
          chunk_index: 0,
          chunk_source: 'compiled_truth',
          chunk_text: 'Newer default edit',
          score: 0.80,
          stale: false,
        },
      ];
      const collapsed = await collapseResults(engine, olderSyncedFirst, { sourceIds: ['default', 'notes'], skipRedirectReads: true });
      expect(collapsed).toHaveLength(1);
      expect(collapsed[0]!.source_id).toBe('default');
      expect(collapsed[0]!.score).toBe(0.95);
      expect(collapsed[0]!.collapsed).toEqual([{ slug: 'people/alice-example', source_id: 'notes', reason: 'twin' }]);

      // Unpinned one-shot recall (--budget-policy) must still reach federated synced sources
      const oneShot = await recallVerbForCaller(engine, ['--query', 'kubernetes', '--budget-policy', 'query_first'], { cwd: parent, env: undefined });
      expect(oneShot).not.toBeNull();
      expect(oneShot!.results?.some(r => r.slug === 'projects/overview' && r.source_id === 'team')).toBe(true);
    }));

  test('subtree precision, empty child directory, interrupted import without ingest_log, spoofed ingest_log, pathless attach, and pre-upgrade intent replay', () =>
    managedBrain(async ({ engine, root }) => {
      const parent = join(root, '..');
      const notesDir = makeNotesDir(parent, 'subtree-notes');
      const emptyDir = join(notesDir, 'empty-sub');
      mkdirSync(emptyDir, { recursive: true });
      await runImport(engine, [notesDir, '--no-embed']);

      // Simulate interrupted import that committed pages without writing ingest_log
      await engine.executeRaw(`DELETE FROM ingest_log WHERE source_type = 'directory'`);

      // Adding child dir people/ names ONLY people/alice-example, never companies/acme-example
      const peopleMatches = await findPriorDirectoryImport(engine, join(notesDir, 'people'), 'people-only');
      expect(peopleMatches).toHaveLength(1);
      expect(peopleMatches[0]!.live_page_count).toBe(1);
      expect(peopleMatches[0]!.sample_slugs).toEqual(['people/alice-example']);

      // Adding empty sibling subdir succeeds without refusal
      const emptyRes = await runManagedSourceLifecycle(engine, managedSourceAddInput({ id: 'empty-sub', localPath: emptyDir, force: false }));
      expect(emptyRes.state).toBe('committed');

      // Spoofed caller-authored ingest_log entry never blocks a clean directory
      const cleanDir = makeNotesDir(parent, 'spoof-target');
      await engine.logIngest({
        source_id: 'default',
        source_type: 'directory',
        source_ref: cleanDir,
        pages_updated: ['people/alice-example'],
        summary: 'spoofed remote entry',
      });
      expect(await findPriorDirectoryImport(engine, cleanDir, 'clean-src')).toEqual([]);
      const cleanRes = await runManagedSourceLifecycle(engine, managedSourceAddInput({ id: 'clean-src', localPath: cleanDir }));
      expect(cleanRes.state).toBe('committed');

      // Attaching a path to an existing pathless source runs the duplicate-import guard
      await runManagedSourceLifecycle(engine, managedSourceAddInput({ id: 'pathless-src' }));
      let attachErr: unknown;
      try {
        await runManagedSourceLifecycle(engine, managedSourceAddInput({ id: 'pathless-src', localPath: notesDir }));
      } catch (e) {
        attachErr = e;
      }
      expect((attachErr as { code?: string })?.code).toBe('overlapping_path');

      // Pre-upgrade sources add --force intent digest stays identical without allowDuplicateImport
      const legacy = JSON.stringify(topologyIntent({ operation: 'add', sourceId: 'notes', path: notesDir, requireGitContent: false }));
      const current = JSON.stringify(topologyIntent({ operation: 'add', sourceId: 'notes', path: notesDir, requireGitContent: false, allowDuplicateImport: true }));
      expect(current).toBe(legacy);
    }));

  describe('unmanaged git import write-through safety and pathless attach', () => {
    let wtEngine: PGLiteEngine;
    let wtDir: string;

    beforeAll(async () => {
      wtDir = mkdtempSync(join(tmpdir(), 'gbrain-gst4957-wt-'));
      wtEngine = new PGLiteEngine();
      await wtEngine.connect({ engine: 'pglite' });
      await wtEngine.initSchema();
    });

    afterAll(async () => {
      await wtEngine.disconnect();
      rmSync(wtDir, { recursive: true, force: true });
    });

    test('unmanaged git import sets sync.repo_path so refusal warns against write-through file deletion; unmanaged pathless attach also refuses', async () => {
      const gitDir = makeNotesDir(wtDir, 'git-notes');
      initGitRepo(gitDir);
      await runImport(wtEngine, [gitDir, '--no-embed']);
      expect(await wtEngine.getConfig('sync.repo_path')).toBe(gitDir);

      let err: unknown;
      try {
        await addSource(wtEngine, { id: 'notes', localPath: gitDir });
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(SourceOpError);
      expect((err as SourceOpError).code).toBe('overlapping_path');
      expect((err as Error).message).toContain('sync.repo_path');
      expect((err as Error).message).toContain('do not run');

      const matches = await findPriorDirectoryImport(wtEngine, gitDir, 'notes');
      expect(matches[0]?.shares_write_root).toBe(true);
      expect(formatDuplicateImportWarning('notes', matches)).toContain('unset sync.repo_path');

      // Existing pathless unmanaged source attaching an already-imported dir also refuses
      await addSource(wtEngine, { id: 'attach-src' });
      let attachErr: unknown;
      try {
        await addSource(wtEngine, { id: 'attach-src', localPath: gitDir });
      } catch (e) {
        attachErr = e;
      }
      expect(attachErr).toBeInstanceOf(SourceOpError);
      expect((attachErr as SourceOpError).code).toBe('overlapping_path');
    });
  });

  test('multi-chunk redirect target preserves extra chunks, SQL errors propagate on registration, receipt is bounded, and up_to_date skips post-sync check', async () => {
    // 1. Multi-chunk redirect target keeps its second chunk when outranked by a stub
    const stubEngine = {
      pageCollapseFacts: async () => [
        { id: 10, target: 'people/target', body: null, body_chars: 40, lead: 'Moved to target' },
        { id: 20, target: null, body: 'hash-target', body_chars: 400, lead: 'Target chunk one body' },
      ],
    } as unknown as BrainEngine;
    const rows: SearchResult[] = [
      { page_id: 10, slug: 'people/old-stub', title: 'Old', type: 'person', source_id: 'default', chunk_id: 1, chunk_index: 0, chunk_source: 'compiled_truth', chunk_text: 'Moved to [[people/target]]', score: 0.9, stale: false },
      { page_id: 20, slug: 'people/target', title: 'Target', type: 'person', source_id: 'default', chunk_id: 2, chunk_index: 0, chunk_source: 'compiled_truth', chunk_text: 'Chunk zero compiled truth', score: 0.8, stale: false },
      { page_id: 20, slug: 'people/target', title: 'Target', type: 'person', source_id: 'default', chunk_id: 3, chunk_index: 1, chunk_source: 'timeline', chunk_text: 'Chunk one details', score: 0.7, stale: false },
    ];
    const collapsed = await collapseResults(stubEngine, rows, { skipRedirectReads: true });
    expect(collapsed.map(r => r.chunk_id)).toEqual([2, 3]);

    // 2. Real SQL error propagates from findPriorDirectoryImport; missing-table 42P01 falls open
    const timeoutEngine = {
      listImportOriginDirs: async () => { throw new Error('canceling statement due to statement timeout'); },
      sampleImportedDirSlugs: async () => [],
    } as unknown as BrainEngine;
    await expect(findPriorDirectoryImport(timeoutEngine, '/tmp/x', 'notes')).rejects.toThrow('statement timeout');

    const missingTableEngine = {
      listImportOriginDirs: async () => { const e = new Error('relation "pages" does not exist') as Error & { code: string }; e.code = '42P01'; throw e; },
      sampleImportedDirSlugs: async () => [],
    } as unknown as BrainEngine;
    expect(await findPriorDirectoryImport(missingTableEngine, '/tmp/x', 'notes')).toEqual([]);

    // 3. boundDuplicateImportReceipt caps large overlap lists well within topology receipt limits
    const huge = Array.from({ length: 20 }, (_, i) => ({
      source_id: `src-${i}`,
      source_ref: '/' + 'a'.repeat(1000),
      live_page_count: 100,
      sample_slugs: Array.from({ length: 10 }, (_, j) => `slug-${j}-` + 'b'.repeat(250)),
    }));
    const bounded = boundDuplicateImportReceipt(huge);
    expect(bounded.entries).toHaveLength(5);
    expect(bounded.truncated_sources).toBe(15);
    expect(Buffer.byteLength(JSON.stringify(bounded))).toBeLessThan(6000);

    // 4. maybeDuplicateImportNotice is a no-op on up_to_date and incremental synced status (runs on first_sync)
    let queries = 0;
    const spyEngine = {
      getSource: async () => { queries++; return null; },
      listImportOriginDirs: async () => { queries++; return []; },
      sampleImportedDirSlugs: async () => { queries++; return []; },
      sampleDefaultHashTwinSlugs: async () => { queries++; return []; },
    } as unknown as BrainEngine;
    await maybeDuplicateImportNotice(spyEngine, 'notes', 'up_to_date');
    await maybeDuplicateImportNotice(spyEngine, 'notes', 'synced');
    expect(queries).toBe(0);
  });
});

describe('GST-4957 Pass 2 review hardening regressions', () => {
  test('remote get_page redacts local file: source_uri while preserving non-file URIs and local reads', () =>
    managedBrain(async ({ engine, root }) => {
      const notesDir = makeNotesDir(join(root, '..'), 'redact-notes');
      writeFileSync(
        join(notesDir, 'people', 'alice-example.md'),
        personDoc('Alice Example', 'World bio for redaction check.', 'visibility: world\n'),
      );
      await runImport(engine, [notesDir, '--no-embed']);

      const localCtx = await makeCtx(engine, false);
      const remoteCtx = await makeCtx(engine, true);

      const localPage = await executeOperation('get_page', { slug: 'people/alice-example' }, localCtx) as { source_uri?: string | null };
      expect(localPage.source_uri).toMatch(/^file:\/\//);

      const remotePage = await executeOperation('get_page', { slug: 'people/alice-example' }, remoteCtx) as { source_uri?: string | null };
      expect(remotePage.source_uri).toBeNull();

      // Non-file source_uri (e.g. https URL) remains visible on remote get_page
      await engine.executeRaw(
        `UPDATE pages SET source_uri = 'https://example.com/alice' WHERE source_id = 'default' AND slug = 'people/alice-example'`,
      );
      const remoteHttp = await executeOperation('get_page', { slug: 'people/alice-example' }, remoteCtx) as { source_uri?: string | null };
      expect(remoteHttp.source_uri).toBe('https://example.com/alice');
    }));

  test('edit_page, append_page, and delete_page name the twin source_id on revision mismatch without leaking private sources', () =>
    managedBrain(async ({ engine, root }) => {
      const notesDir = makeNotesDir(join(root, '..'), 'edit-loop-notes');
      writeFileSync(
        join(notesDir, 'people', 'alice-example.md'),
        personDoc('Alice Example', 'Original tier1 text.', 'visibility: world\n'),
      );
      await runImport(engine, [notesDir, '--no-embed']);
      await runManagedSourceLifecycle(engine, managedSourceAddInput({ id: 'notes', localPath: notesDir, federated: true, force: true }));
      await performSync(engine, { sourceId: 'notes', noPull: true, noEmbed: true });
      await new Promise(r => setTimeout(r, 25));
      writeFileSync(
        join(notesDir, 'people', 'alice-example.md'),
        personDoc('Alice Example', 'Updated tier2 text in notes.', 'visibility: world\n'),
      );
      await performSync(engine, { sourceId: 'notes', noPull: true, noEmbed: true });

      const ctx = await makeCtx(engine, false);
      const got = await executeOperation('get_page', { slug: 'people/alice-example', include_content: true }, ctx) as { source_id: string; revision: string };
      expect(got.source_id).toBe('notes');

      // edit_page without source_id targets default, refuses with revision_conflict naming source notes
      let editErr: unknown;
      try {
        await executeOperation('edit_page', {
          slug: 'people/alice-example',
          expected_revision: got.revision,
          edits: [{ old_text: 'Updated tier2 text in notes.', new_text: 'Edited text.' }],
        }, ctx);
      } catch (e) { editErr = e; }
      expect((editErr as { code?: string })?.code).toBe('revision_conflict');
      expect((editErr as { suggestion?: string })?.suggestion).toContain('source notes');
      expect((editErr as { fix?: { mcp?: { arguments?: Record<string, unknown> } } })?.fix?.mcp?.arguments).toMatchObject({
        slug: 'people/alice-example',
        source_id: 'notes',
      });

      // append_page without source_id refuses with revision_changed naming source notes
      let appendErr: unknown;
      try {
        await executeOperation('append_page', {
          slug: 'people/alice-example',
          expected_revision: got.revision,
          request_id: '00000000-0000-4000-8000-000000004957',
          text: 'Appended note.',
        }, ctx);
      } catch (e) { appendErr = e; }
      expect((appendErr as { code?: string })?.code).toBe('revision_changed');
      expect((appendErr as { suggestion?: string })?.suggestion).toContain('source notes');

      // delete_page without source_id refuses with revision_conflict naming source notes (does not delete default)
      let delErr: unknown;
      try {
        await executeOperation('delete_page', {
          slug: 'people/alice-example',
          expected_revision: got.revision,
        }, ctx);
      } catch (e) { delErr = e; }
      expect((delErr as { code?: string })?.code).toBe('revision_conflict');
      expect((delErr as { suggestion?: string })?.suggestion).toContain('source notes');
      expect((await engine.getPage('people/alice-example', { sourceId: 'default' }))?.deleted_at ?? null).toBeNull();

      // Private twin in notes must NEVER be named to a remote caller on revision mismatch
      await new Promise(r => setTimeout(r, 25));
      writeFileSync(
        join(notesDir, 'people', 'alice-example.md'),
        personDoc('Alice Example', 'Private secret body.', 'visibility: private\n'),
      );
      await performSync(engine, { sourceId: 'notes', noPull: true, noEmbed: true });
      const privNotesSnap = await engine.readPageSnapshot('people/alice-example', { sourceId: 'notes' });
      const remoteCtx = await makeCtx(engine, true);
      let remoteEditErr: unknown;
      try {
        await executeOperation('edit_page', {
          slug: 'people/alice-example',
          expected_revision: privNotesSnap!.revision,
          edits: [{ old_text: 'Original tier1 text.', new_text: 'Probe.' }],
        }, remoteCtx);
      } catch (e) { remoteEditErr = e; }
      expect((remoteEditErr as { code?: string })?.code).toBe('revision_conflict');
      expect((remoteEditErr as { suggestion?: string })?.suggestion ?? '').not.toContain('source notes');
    }));

  test('exact file identity prevents sibling/subdir hijack, symmetric sourceIds honors newer default edit, and code imports record provenance', () =>
    managedBrain(async ({ engine, root }) => {
      const parent = join(root, '..');
      const vaultDir = join(parent, 'vault-exact');
      mkdirSync(join(vaultDir, 'archive', 'projects'), { recursive: true });
      mkdirSync(join(vaultDir, 'projects'), { recursive: true });
      // Two distinct files in the same directory tree that naturally share slug projects/overview
      writeFileSync(
        join(vaultDir, 'archive', 'projects', 'overview.md'),
        personDoc('Archive Overview', 'Historical quarterly retrospective budget archive ledger.'),
      );
      // Import only vault-exact/archive/ into default -> source_uri points at vault-exact/archive/projects/overview.md
      await runImport(engine, [join(vaultDir, 'archive'), '--no-embed']);
      // Remove archive/ and place a completely distinct projects/overview.md at vault-exact/projects/overview.md
      rmSync(join(vaultDir, 'archive'), { recursive: true, force: true });
      writeFileSync(
        join(vaultDir, 'projects', 'overview.md'),
        personDoc('Current Overview', 'Active Kubernetes deployment rollout cluster operations.'),
      );
      await runManagedSourceLifecycle(engine, managedSourceAddInput({ id: 'vault', localPath: vaultDir, federated: true, force: true }));
      await performSync(engine, { sourceId: 'vault', noPull: true, noEmbed: true });

      await engine.executeRaw(`UPDATE pages SET updated_at = now() - interval '2 hours' WHERE source_id = 'default' AND slug = 'projects/overview'`);
      await engine.executeRaw(`UPDATE pages SET updated_at = now() WHERE source_id = 'vault' AND slug = 'projects/overview'`);

      // Exact file check rejects archive/projects/overview.md vs projects/overview.md
      expect(sameImportedFile(`file://${join(vaultDir, 'archive', 'projects', 'overview.md')}`, vaultDir, 'projects/overview.md')).toBe(false);
      expect(sameImportedFile(`file://${join(vaultDir, 'projects', 'overview.md')}`, vaultDir, 'projects/overview.md')).toBe(true);
      expect(sameImportedFile(`file://${join(vaultDir, 'projects', 'overview.md')}`, vaultDir, '../../etc/passwd')).toBe(false);

      const ctx = await makeCtx(engine, false);
      // Unqualified get_page must NOT hijack default:projects/overview to vault:projects/overview
      const got = await executeOperation('get_page', { slug: 'projects/overview' }, ctx) as { source_id: string; compiled_truth: string };
      expect(got.source_id).toBe('default');
      expect(got.compiled_truth).toContain('Historical quarterly retrospective');

      // Search must keep both distinct pages
      const hits = await executeOperation('search', { query: 'overview', limit: 10 }, ctx) as SearchResult[];
      expect(hits.filter(h => h.slug === 'projects/overview').map(h => h.source_id).sort()).toEqual(['default', 'vault']);

      // Symmetric sourceIds order: when synced source is listed BEFORE default, a strictly newer default edit still wins get_page
      const symDir = makeNotesDir(parent, 'sym-notes');
      await runImport(engine, [symDir, '--no-embed']);
      await runManagedSourceLifecycle(engine, managedSourceAddInput({ id: 'sym', localPath: symDir, federated: true, force: true }));
      await performSync(engine, { sourceId: 'sym', noPull: true, noEmbed: true });
      await engine.executeRaw(`UPDATE pages SET updated_at = now() - interval '1 hour' WHERE source_id = 'sym' AND slug = 'people/alice-example'`);
      await engine.executeRaw(`UPDATE pages SET updated_at = now() WHERE source_id = 'default' AND slug = 'people/alice-example'`);
      const symFirstCtx: OperationContext = { ...ctx, localFederatedSourceIds: ['sym', 'default'] };
      const symGot = await executeOperation('get_page', { slug: 'people/alice-example' }, symFirstCtx) as { source_id: string };
      expect(symGot.source_id).toBe('default');

      // Code file imported into default stamps source_uri so registering that dir refuses with overlapping_path
      const codeDir = join(parent, 'code-only-dir');
      mkdirSync(codeDir, { recursive: true });
      writeFileSync(join(codeDir, 'helper.ts'), 'export function addNumbers(a: number, b: number): number { return a + b; }\n');
      await runImport(engine, [codeDir, '--no-embed'], { strategy: 'code' });
      let codeErr: unknown;
      try {
        await runManagedSourceLifecycle(engine, managedSourceAddInput({ id: 'code-src', localPath: codeDir }));
      } catch (e) { codeErr = e; }
      expect((codeErr as { code?: string })?.code).toBe('overlapping_path');
    }));

  test('legacy raw file:// URIs with #, ?, and % decode without truncation and refusal/warning never recommend blind gbrain delete', () =>
    managedBrain(async ({ engine, root }) => {
      expect(filePathFromSourceUri('file:///vault/C#/notes.md')).toBe('/vault/C#/notes.md');
      expect(filePathFromSourceUri('file:///vault/what?/notes.md')).toBe('/vault/what?/notes.md');
      expect(filePathFromSourceUri('file:///vault/my%20notes/C%23/a.md')).toBe('/vault/my notes/C#/a.md');
      expect(filePathFromSourceUri('file:///vault/100% done/a.md')).toBe('/vault/100% done/a.md');
      expect(filePathFromSourceUri('file:///C:/Users/notes/a.md')).toBe('C:/Users/notes/a.md');
      expect(filePathFromSourceUri('file://evil.example/etc/passwd')).toBeNull();

      // End-to-end directory containing literal '#' in its path is detected and blocked on sources add
      const hashDir = makeNotesDir(join(root, '..'), 'notes#v2');
      await runImport(engine, [hashDir, '--no-embed']);
      let hashErr: unknown;
      try {
        await runManagedSourceLifecycle(engine, managedSourceAddInput({ id: 'hash-notes', localPath: hashDir }));
      } catch (e) { hashErr = e; }
      expect((hashErr as { code?: string })?.code).toBe('overlapping_path');

      // Refusal and warning wording never instruct running gbrain delete before syncing/verifying destination
      const sampleMatch = [{ source_id: 'default', source_ref: hashDir, live_page_count: 2, sample_slugs: ['people/alice-example'] }];
      const refusal = duplicateImportRefusal('hash-notes', hashDir, sampleMatch);
      expect(refusal.message).not.toContain('gbrain delete');
      expect(refusal.suggestion ?? '').not.toContain('gbrain delete');
      expect(formatDuplicateImportWarning('hash-notes', sampleMatch)).not.toContain('gbrain delete');
    }));

  test('Astra recheck regressions: remote attribution redaction, deferred append receipt hint, POSIX backslash + symlink confinement, 3-source order invariance, and plain-dir first-sync warning', () =>
    managedBrain(async ({ engine, root }) => {
      const parent = join(root, '..');

      // 1. POSIX literal backslash file vs subdir file & symlink escape confinement
      const bsDir = join(parent, 'backslash-check');
      mkdirSync(join(bsDir, 'a'), { recursive: true });
      const literalBs = join(bsDir, 'a\\b.md');
      const subFile = join(bsDir, 'a', 'b.md');
      writeFileSync(literalBs, 'literal backslash file');
      writeFileSync(subFile, 'subdir file');
      expect(sameImportedFile(`file://${literalBs}`, bsDir, 'a/b.md')).toBe(false);
      expect(sameImportedFile(`file://${subFile}`, bsDir, 'a/b.md')).toBe(true);

      const outsideFile = join(parent, 'outside-secret.md');
      writeFileSync(outsideFile, 'outside');
      symlinkSync(outsideFile, join(bsDir, 'escaped.md'));
      expect(sameImportedFile(`file://${outsideFile}`, bsDir, 'escaped.md')).toBe(false);

      // 2. Remote get_write_attribution strips file: source_uri from write_origin while preserving local attribution & non-file URIs
      const attrDir = makeNotesDir(parent, 'attr-notes');
      writeFileSync(join(attrDir, 'people', 'alice-example.md'), personDoc('Alice Example', 'World bio for attribution check.', 'visibility: world\n'));
      await runImport(engine, [attrDir, '--no-embed']);
      await engine.executeRaw(
        `UPDATE pages SET write_origin = jsonb_build_object('channel', 'import', 'source_uri', $1::text) WHERE source_id = 'default' AND slug = 'people/alice-example'`,
        [`file://${join(attrDir, 'people', 'alice-example.md')}`],
      );
      const localCtx = await makeCtx(engine, false);
      const remoteAdminCtx: OperationContext = {
        ...(await makeCtx(engine, true)),
        auth: { token: 'tok-admin', clientId: 'admin-test', scopes: ['read', 'write', 'admin'] },
      };
      const localAttr = await executeOperation('get_write_attribution', { slug: 'people/alice-example', source_id: 'default' }, localCtx) as { write_origin?: { source_uri?: string } | null };
      expect(localAttr.write_origin?.source_uri).toMatch(/^file:\/\//);
      const remoteAttr = await executeOperation('get_write_attribution', { slug: 'people/alice-example', source_id: 'default' }, remoteAdminCtx) as { write_origin?: { source_uri?: string } | null };
      expect(remoteAttr.write_origin?.source_uri).toBeUndefined();
      await engine.executeRaw(
        `UPDATE pages SET write_origin = jsonb_build_object('channel', 'capture', 'source_uri', 'https://example.com/ref') WHERE source_id = 'default' AND slug = 'people/alice-example'`,
      );
      const remoteHttpAttr = await executeOperation('get_write_attribution', { slug: 'people/alice-example', source_id: 'default' }, remoteAdminCtx) as { write_origin?: { source_uri?: string } | null };
      expect(remoteHttpAttr.write_origin?.source_uri).toBe('https://example.com/ref');

      // 3. Plain-directory first sync carries firstSync=true and emits overlap warning, while 2nd sync stays quiet
      const plainDir = makeNotesDir(parent, 'plain-first-warn');
      writeFileSync(join(plainDir, 'people', 'alice-example.md'), personDoc('Alice Example', 'Initial January text for 3-source and deferred append checks.', 'visibility: world\n'));
      await runImport(engine, [plainDir, '--no-embed', '--fresh']);
      await runManagedSourceLifecycle(engine, managedSourceAddInput({ id: 'copy-a', localPath: plainDir, federated: true, force: true }));
      const firstSyncRes = await performSync(engine, { sourceId: 'copy-a', noPull: true, noEmbed: true });
      expect(firstSyncRes.status).toBe('synced');
      expect(firstSyncRes.firstSync).toBe(true);
      const firstWarnLines: string[] = [];
      const spy1 = spyOn(console, 'error').mockImplementation((...args: unknown[]) => { firstWarnLines.push(args.join(' ')); });
      try {
        await maybeDuplicateImportNotice(engine, 'copy-a', firstSyncRes.status, firstSyncRes.firstSync === true);
      } finally { spy1.mockRestore(); }
      expect(firstWarnLines.join('\n')).toContain('[gbrain sync] Warning:');
      expect(firstWarnLines.join('\n')).toContain("source 'default'");

      const secondSyncRes = await performSync(engine, { sourceId: 'copy-a', noPull: true, noEmbed: true });
      expect(secondSyncRes.firstSync).toBeUndefined();
      const secondWarnLines: string[] = [];
      const spy2 = spyOn(console, 'error').mockImplementation((...args: unknown[]) => { secondWarnLines.push(args.join(' ')); });
      try {
        await maybeDuplicateImportNotice(engine, 'copy-a', secondSyncRes.status, secondSyncRes.firstSync === true);
      } finally { spy2.mockRestore(); }
      expect(secondWarnLines).toHaveLength(0);

      // 4. Deferred append_page (wait_ms: 0) failed receipt names copy-a on get_write_request
      await new Promise(r => setTimeout(r, 25));
      writeFileSync(join(plainDir, 'people', 'alice-example.md'), personDoc('Alice Example', 'February synced text in copy-a.', 'visibility: world\n'));
      await performSync(engine, { sourceId: 'copy-a', noPull: true, noEmbed: true });
      const copyASnap = await engine.readPageSnapshot('people/alice-example', { sourceId: 'copy-a' });
      const reqId = '00000000-0000-4000-8000-000000004958';
      const ctxNow = await makeCtx(engine, false);
      let deferredErr: unknown;
      try {
        await executeOperation('append_page', {
          slug: 'people/alice-example',
          expected_revision: copyASnap!.revision,
          request_id: reqId,
          text: 'Deferred append note.',
          wait_ms: 0,
        }, ctxNow);
      } catch (e) { deferredErr = e; }
      if ((deferredErr as { code?: string })?.code === 'write_pending') {
        // Wait briefly for background worker to settle the failed receipt
        let receipt: Record<string, unknown> = {};
        for (let i = 0; i < 40; i++) {
          receipt = await executeOperation('get_write_request', { request_id: reqId }, ctxNow) as Record<string, unknown>;
          if (receipt.state === 'failed' || receipt.state === 'conflict') break;
          await new Promise(r => setTimeout(r, 50));
        }
        expect(receipt.state).toBe('failed');
        expect(String(receipt.suggestion ?? '')).toContain('source copy-a');
        expect((receipt.diagnosis as { fix?: { mcp?: { arguments?: Record<string, unknown> } } } | undefined)?.fix?.mcp?.arguments).toMatchObject({
          slug: 'people/alice-example',
          source_id: 'copy-a',
        });
      } else {
        expect((deferredErr as { code?: string })?.code).toBe('revision_changed');
        expect((deferredErr as { suggestion?: string })?.suggestion).toContain('source copy-a');
      }

      // 5. Three-source copy-group ordering invariance (default Jan unsynced, copy-a Feb synced, copy-b Mar unsynced)
      await runManagedSourceLifecycle(engine, managedSourceAddInput({ id: 'copy-b', federated: true }));
      await executeOperation('put_page', {
        slug: 'people/alice-example',
        source_id: 'copy-b',
        content: personDoc('Alice Example', 'March latest edit in copy-b. February synced text in copy-a.', 'visibility: world\n'),
      }, ctxNow);
      await engine.executeRaw(`UPDATE pages SET updated_at = '2026-01-15T00:00:00Z' WHERE source_id = 'default' AND slug = 'people/alice-example'`);
      await engine.executeRaw(`UPDATE pages SET updated_at = '2026-02-15T00:00:00Z' WHERE source_id = 'copy-a' AND slug = 'people/alice-example'`);
      await engine.executeRaw(`UPDATE pages SET updated_at = '2026-03-15T00:00:00Z' WHERE source_id = 'copy-b' AND slug = 'people/alice-example'`);

      const order1 = await executeOperation('get_page', { slug: 'people/alice-example' }, { ...ctxNow, localFederatedSourceIds: ['default', 'copy-a', 'copy-b'] }) as { source_id: string; compiled_truth: string };
      const order2 = await executeOperation('get_page', { slug: 'people/alice-example' }, { ...ctxNow, localFederatedSourceIds: ['copy-a', 'default', 'copy-b'] }) as { source_id: string; compiled_truth: string };
      const order3 = await executeOperation('get_page', { slug: 'people/alice-example' }, { ...ctxNow, localFederatedSourceIds: ['copy-b', 'copy-a', 'default'] }) as { source_id: string; compiled_truth: string };
      expect(order1.source_id).toBe('copy-b');
      expect(order2.source_id).toBe('copy-b');
      expect(order3.source_id).toBe('copy-b');
      expect(order1.compiled_truth).toContain('March latest edit in copy-b');
      expect(order2.compiled_truth).toContain('March latest edit in copy-b');
      expect(order3.compiled_truth).toContain('March latest edit in copy-b');
    }));
});
