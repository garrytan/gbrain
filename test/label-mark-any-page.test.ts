/**
 * `gbrain repair visibility --slug` makes any page private, whatever its file looks like and however its body is stored.
 *
 * 1. Protects: a file without a frontmatter block, one whose title and date gbrain reads from its path, one that starts with
 *    a rule, a BOM or blank lines, one with an empty `visibility:` key, one whose facts fence opens twice, a page stored in
 *    segments and one that an import would now split into segments all take the label. The file changes by the label alone
 *    (and the lines gbrain had read from the path), the row by its frontmatter alone: title, type, tags, text, timeline,
 *    chunks, facts and trust tier stay, and a version is kept. Git holds the marked file, a later sync and a full sync
 *    find nothing to do, an edit of the file keeps the label, and a brain rebuilt from Git has it too. A key without the
 *    private-page grant then finds the page nowhere.
 * 2. Fails when: a page is held or refused for its shape, another byte of its file changes, a sync takes the label off or
 *    rewrites the page, or a reader without the grant still gets its text.
 * 3. Real seams: the managed-brain harness (claimed Git worktree, managed sync, Git effect), the gbrain repair command
 *    entry, a minted token through the MCP dispatch; a brain without managed persistence with a checkout. PGLite, and
 *    Postgres with DATABASE_URL.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { AuthInfo } from '../src/core/operations.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { importFile } from '../src/core/import-file.ts';
import { readPageBodyPolicy } from '../src/core/page-body/limits.ts';
import { importStreamedMarkdownFile } from '../src/core/page-body/streamed-import.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { markedFileText } from '../src/core/persistence/label-mark-text.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { _resetWriteThroughCacheForTest } from '../src/core/write-through.ts';
import { runRepairCommand } from '../src/commands/repair.ts';
import { _resetCliExitVerdictForTests } from '../src/core/cli-force-exit.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { durableGitRepo, git } from './helpers/git-publication.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';

const OPTS = { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true };
const LABEL = 'visibility: private\n';
const BLOCK = `---\n${LABEL}---\n`;
const SECOND_MARKER = '<!--- gbrain:facts:begin -->\n';
const MEETING_BLOCK = '---\ntitle: Sync Example\ndate: "2026-01-02"\nvisibility: private\n---\n';
const FACT_ROWS = '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|---|---|---|---|---|---|---|---|---|\n'
  + '| 1 | Alice Example works at acme-example. | fact | 1.0 | world | medium | 2026-10-01 |  | test |  |\n';
const LONG = Array.from({ length: 16_000 }, (_, i) => `- ${String(i).padStart(9, '0')} acme-example journal line with enough text to fill a segment\n`).join('');

/** Each page's file, and the file the label leaves. `fromPath`: the page was imported with the title and date its path names. */
const PAGES: Record<string, { file: string; marked: (file: string, fromPath?: boolean) => string }> = {
  'notes/bare-example': { file: 'Quokka report for widget-co.\n\nSecond paragraph.\n', marked: file => BLOCK + file },
  'notes/heading-example': { file: '# Heading Example\n\nQuokka heading text. See [[notes/bare-example]].\n\n## Timeline\n\n- 2026-01-05 | Quokka sighting.\n', marked: file => BLOCK + file },
  'meetings/2026-01-02-sync-example': { file: 'Quokka call notes.\n', marked: (file, fromPath) => (fromPath ? MEETING_BLOCK : BLOCK) + file },
  'notes/crlf-example': { file: 'Quokka line one.\r\n\r\nLine two.\r\n', marked: file => BLOCK + file },
  'notes/bom-example': { file: '\uFEFFQuokka after a byte order mark.\n', marked: file => '\uFEFF' + BLOCK + file.slice(1) },
  'notes/rule-example': { file: '---\n\nQuokka under a rule.\n\nAnother line.\n', marked: file => BLOCK + file },
  'notes/lead-example': { file: '\n\n---\ntitle: Lead Example\ntype: note\n---\n\nQuokka after blank lines.\n', marked: file => file.replace('type: note\n', `type: note\n${LABEL}`) },
  'notes/empty-key-example': { file: '---\ntitle: Empty Key\nvisibility:\ntype: note\n---\n\nQuokka with an empty key.\n', marked: file => file.replace('visibility:\n', LABEL) },
  'notes/fence-example': { file: `---\ntitle: Fence Example\ntype: note\n---\n\nQuokka fence.\n\n## Facts\n\n<!--- gbrain:facts:begin -->\n<!--- gbrain:facts:begin -->\n${FACT_ROWS}<!--- gbrain:facts:end -->\n`,
    marked: file => file.replace('type: note\n', `type: note\n${LABEL}`) },
  'notes/long-example': { file: `---\ntitle: Long Example\ntype: note\ntags: [alpha]\n---\n\nQuokka intro.\n\n${LONG}\n## Timeline\n\n- 2026-01-01 | First event.\n`, marked: file => file.replace('tags: [alpha]\n', `tags: [alpha]\n${LABEL}`) },
  'notes/long-bare-example': { file: `Quokka journal.\n\n${LONG}`, marked: file => BLOCK + file },
};
const SLUGS = Object.keys(PAGES);

const repair = async (engine: BrainEngine, argv: string[]) => {
  let printed = '';
  const original = console.log;
  console.log = (...parts: unknown[]) => { printed += `${parts.map(String).join(' ')}\n`; };
  try { await withEnv({ GBRAIN_INTERACTIVE: '0', CI: '1' }, () => runRepairCommand(engine, [...argv, '--json'])); } finally { console.log = original; }
  _resetCliExitVerdictForTests();
  return JSON.parse(printed).results[0];
};
const slugArgs = (slugs: string[], source = 'default') => ['visibility', '--source', source, ...slugs.flatMap(slug => ['--slug', slug])];
async function markPrivate(engine: BrainEngine, slugs: string[], source?: string): Promise<void> {
  const preview = await repair(engine, slugArgs(slugs, source));
  expect(preview.details?.held ?? []).toEqual([]);
  expect(preview.listing.map((entry: { item: string }) => entry.item).sort()).toEqual(slugs.map(slug => `${source ?? 'default'}:${slug}`).sort());
  const applied = await repair(engine, [...slugArgs(slugs, source), '--apply', '--expect', preview.preview_hash]);
  expect({ applied: applied.applied, failed: applied.failed, outcomes: applied.outcome_items ?? [] }).toEqual({ applied: slugs.length, failed: [], outcomes: [] });
}

/** What a label must leave alone: everything the row and its parts hold but the label itself. */
async function kept(engine: BrainEngine, source: string, slug: string) {
  const [row] = await engine.executeRaw<Record<string, unknown>>(`SELECT p.title, p.type, p.trust_tier::text AS tier, p.body_storage, p.source_path, md5(COALESCE(p.compiled_truth,'')) AS truth, md5(COALESCE(p.timeline,'')) AS timeline,
      p.body_generation, p.frontmatter - 'visibility' AS frontmatter, p.text_projection_revision IS NOT DISTINCT FROM p.knowledge_revision AS sealed,
      (SELECT jsonb_agg(t.tag ORDER BY t.tag) FROM tags t WHERE t.page_id=p.id) AS tags,
      (SELECT md5(string_agg(c.id::text || ':' || c.chunk_text, '|' ORDER BY c.id)) FROM content_chunks c WHERE c.page_id=p.id) AS chunks,
      (SELECT jsonb_agg(f.fact ORDER BY f.id) FROM facts f WHERE f.source_id=p.source_id AND f.source_markdown_slug=p.slug AND f.expired_at IS NULL) AS facts
    FROM pages p WHERE p.source_id=$1 AND p.slug=$2 AND p.deleted_at IS NULL`, [source, slug]);
  return row!;
}
const state = async (engine: BrainEngine, slug: string, source = 'default') => (await engine.executeRaw<{ visibility: string | null; revision: string; content_hash: string; versions: number; guarded: boolean }>(
  `SELECT frontmatter->>'visibility' AS visibility, knowledge_revision::text AS revision, content_hash, (SELECT count(*)::int FROM page_versions v WHERE v.page_id=p.id) AS versions,
    EXISTS (SELECT 1 FROM page_label_guards g WHERE g.page_id=p.id) AS guarded FROM pages p WHERE source_id=$2 AND slug=$1 AND deleted_at IS NULL`, [slug, source]))[0]!;
const segmentsOn = async (engine: BrainEngine) => { await engine.setConfig('pages.segmented_storage', 'on'); await engine.setConfig('pages.max_bytes', String(64 * 1024 * 1024)); };
const writeAll = (root: string, files: Record<string, string>) => { for (const [slug, text] of Object.entries(files)) { mkdirSync(dirname(join(root, slug)), { recursive: true }); writeFileSync(join(root, `${slug}.md`), text); } };
const commit = (root: string) => { git(root, 'add', '-A'); git(root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'owner notes'); };
const files = (slugs = SLUGS) => Object.fromEntries(slugs.map(slug => [slug, PAGES[slug]!.file]));

/** What a key without the private-page grant gets from every read that could name the page. */
async function outsider(engine: BrainEngine) {
  const minted = await mintLegacyToken(engine, { name: 'bot-example', scopes: ['read'], takesHolders: ['world'] });
  const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
  const auth = await provider.verifyAccessToken(minted.token) as unknown as AuthInfo;
  return async (op: string, args: Record<string, unknown>) => {
    const out = await dispatchToolCall(engine, op, args, { remote: true, transport: 'http', sourceId: 'default', auth } as never);
    return (out.content[0] as { text: string }).text;
  };
}

for (const backend of testBackends()) describe(`[${backend}] any page can be made private`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  const setup = async ({ engine, root }: { engine: BrainEngine; root: string }) => { await segmentsOn(engine); writeFileSync(join(root, '.gitignore'), 'archive/\n'); durableGitRepo(root, ['.gitignore']); };
  const onDisk = (root: string, slug: string) => readFileSync(join(root, `${slug}.md`), 'utf8');

  test('every shape of file takes the label and nothing else; syncs, edits and a rebuild from Git keep it', () => managedBrain(async ({ engine, root }) => {
    // Sync holds a file with a doubled marker today; such a page came from a gbrain that still imported it.
    const fence = 'notes/fence-example', sound = PAGES[fence]!.file.replace(SECOND_MARKER, '');
    writeAll(root, { ...files(), [fence]: sound }); commit(root);
    await performManagedSync(engine, OPTS); await settleManagedGitEffects(engine);
    writeFileSync(join(root, `${fence}.md`), onDisk(root, fence).replace(SECOND_MARKER, SECOND_MARKER + SECOND_MARKER)); commit(root);
    await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
      await tx.executeRaw(`UPDATE pages SET compiled_truth=replace(compiled_truth, $2, $2 || $2) WHERE source_id='default' AND slug=$1`, [fence, SECOND_MARKER]);
      await tx.executeRaw(`UPDATE pages SET text_projection_revision=knowledge_revision WHERE source_id='default' AND slug=$1`, [fence]);
    }, TEST_WRITE_ATTRIBUTION));
    // What the import left on disk is what the mark has to keep.
    const disk = Object.fromEntries(SLUGS.map(slug => [slug, onDisk(root, slug)]));
    const before = Object.fromEntries(await Promise.all(SLUGS.map(async slug => [slug, { kept: await kept(engine, 'default', slug), state: await state(engine, slug) }] as const)));
    expect(before['notes/long-example']!.kept.body_storage).toBe('segmented');
    const read = await outsider(engine);
    const probes: Array<[string, Record<string, unknown>]> = [['search', { query: 'Quokka' }], ['query', { query: 'Quokka' }], ['recall', { query: 'Alice Example acme-example' }], ['list_pages', {}],
      ...['notes/heading-example', 'notes/long-example', 'notes/fence-example'].flatMap(slug => [['get_page', { slug }], ['get_timeline', { slug }], ['get_links', { slug }], ['get_backlinks', { slug }]] as Array<[string, Record<string, unknown>]>)];
    expect(await read('get_page', { slug: 'notes/long-example' })).toContain('Quokka intro');
    expect(await read('search', { query: 'Quokka' })).toContain('notes/bare-example');

    await markPrivate(engine, SLUGS);
    await settleManagedGitEffects(engine);
    for (const slug of SLUGS) {
      expect({ slug, text: onDisk(root, slug) === PAGES[slug]!.marked(disk[slug]!) }).toEqual({ slug, text: true });
      expect({ slug, ...await kept(engine, 'default', slug) }).toEqual({ slug, ...before[slug]!.kept });
      const now = await state(engine, slug);
      expect(now).toMatchObject({ visibility: 'private', guarded: true, versions: before[slug]!.state.versions + 1 });
    }
    expect(git(root, 'status', '--porcelain').trim()).toBe('');
    for (const [op, args] of probes) {
      const text = await read(op, args);
      expect({ op, args, leaked: /Quokka (?!")|Alice Example works|journal line|First event|sighting|Example"/.test(text) || (args.slug === undefined && /notes\/\w+/.test(text)) }).toEqual({ op, args, leaked: false });
    }

    const marked = Object.fromEntries(await Promise.all(SLUGS.map(async slug => [slug, await state(engine, slug)] as const)));
    for (const full of [false, true]) {
      await performManagedSync(engine, { ...OPTS, full }); await settleManagedGitEffects(engine);
      for (const slug of SLUGS) expect({ full, slug, ...await state(engine, slug) }).toEqual({ full, slug, ...marked[slug]! });
    }

    for (const slug of SLUGS) writeFileSync(join(root, `${slug}.md`), `${onDisk(root, slug)}\nAdded by hand.\n`);
    commit(root);
    await performManagedSync(engine, OPTS); await settleManagedGitEffects(engine);
    for (const slug of SLUGS) {
      const now = await state(engine, slug);
      expect({ slug, visibility: now.visibility, moved: now.revision !== marked[slug]!.revision }).toEqual({ slug, visibility: 'private', moved: slug !== fence });
    }
    const texts = Object.fromEntries(SLUGS.map(slug => [slug, onDisk(root, slug)]));
    await managedBrain(async ({ engine: rebuilt, root: clone }) => {
      writeAll(clone, texts); commit(clone);
      await performManagedSync(rebuilt, OPTS);
      // The doubled marker is still the owner's to repair: a rebuild leaves that file out and names it.
      for (const slug of SLUGS.filter(slug => slug !== fence)) expect({ slug, visibility: (await state(rebuilt, slug)).visibility }).toEqual({ slug, visibility: 'private' });
    }, { databaseUrl, setup });
  }, { databaseUrl, setup }), 420_000);

  test('a page saved whole before pages were split is marked as it is stored, though an import would split it now', () => managedBrain(async ({ engine, root }) => {
    const slug = 'notes/long-example';
    await engine.setConfig('pages.segmented_storage', 'off');
    writeAll(root, files([slug])); commit(root);
    await performManagedSync(engine, OPTS); await settleManagedGitEffects(engine);
    const disk = onDisk(root, slug), before = await kept(engine, 'default', slug);
    expect(before.body_storage).not.toBe('segmented');
    await engine.setConfig('pages.segmented_storage', 'on');
    await markPrivate(engine, [slug]); await settleManagedGitEffects(engine);
    expect(onDisk(root, slug) === PAGES[slug]!.marked(disk)).toBe(true);
    expect(await kept(engine, 'default', slug)).toEqual(before);
    expect(git(root, 'status', '--porcelain').trim()).toBe('');
  }, { databaseUrl, setup }), 240_000);

  test('on a source whose Git is the record, a page that turns private loses its file, whatever it looked like', () => managedBrain(async ({ engine, root }) => {
    const slugs = ['notes/bare-example', 'notes/long-example', 'notes/long-bare-example', 'notes/empty-key-example'];
    writeAll(root, files(slugs)); commit(root);
    await performManagedSync(engine, OPTS); await settleManagedGitEffects(engine);
    await engine.updateSourceConfig('default', { canonical: 'git' });
    const before = Object.fromEntries(await Promise.all(slugs.map(async slug => [slug, await kept(engine, 'default', slug)] as const)));
    await markPrivate(engine, slugs); await settleManagedGitEffects(engine);
    for (const slug of slugs) {
      expect({ slug, file: existsSync(join(root, `${slug}.md`)), tracked: git(root, 'ls-files', '--', `${slug}.md`).trim() }).toEqual({ slug, file: false, tracked: '' });
      expect({ slug, ...await kept(engine, 'default', slug) }).toEqual({ slug, ...before[slug]!, ...{ source_path: null } });
      expect((await state(engine, slug)).visibility).toBe('private');
    }
    await performManagedSync(engine, { ...OPTS, full: true });
    for (const slug of slugs) expect({ slug, visibility: (await state(engine, slug)).visibility }).toEqual({ slug, visibility: 'private' });
  }, { databaseUrl, setup }), 240_000);

  test('a secret that only the file still shows, in a purged row of a page in pieces, keeps the commit in the push check', () => managedBrain(async ({ engine, root }) => {
    const secret = `ghp_${'a1B2c3D4e5F6'.repeat(3)}`, claim = `The deploy key is ${secret}`;
    const text = (title: string) => `---\ntitle: ${title}\ntype: note\n---\n\n## Facts\n\n<!--- gbrain:facts:begin -->\n${FACT_ROWS}| 2 | ${title === 'Keyed' ? claim : 'Likes green tea'} | fact | 1.0 | world | medium | 2026-10-01 |  | test |  |\n<!--- gbrain:facts:end -->\n\n${LONG}`;
    writeAll(root, { 'notes/keyed-example': text('Keyed'), 'notes/plain-example': text('Plain') }); commit(root);
    await performManagedSync(engine, OPTS); await settleManagedGitEffects(engine);
    await engine.executeRaw(`INSERT INTO fact_purges (source_id, visibility, subject, fact_hash, actor, reason) SELECT 'default', 'world', '*', gbrain_fact_fingerprint(c), 'local_cli:test', 'page purge' FROM unnest($1::text[]) c`, [[claim, 'Likes green tea']]);
    for (const [slug, adopted] of [['notes/keyed-example', true], ['notes/plain-example', false]] as const) {
      expect((await kept(engine, 'default', slug)).body_storage).toBe('segmented');
      await markPrivate(engine, [slug]); await settleManagedGitEffects(engine);
      expect(git(root, 'show', '--stat=200', '--format=', 'HEAD')).toContain(`${slug}.md`);
      expect({ slug, adopted: git(root, 'log', '-1', '--format=%B').includes('gbrain-adopted:') }).toEqual({ slug, adopted });
    }
  }, { databaseUrl, setup }), 240_000);

  test('a file too large to hold as one string changes by the label alone', () => managedBrain(async ({ engine, root }) => {
    const big = LONG.repeat(Math.ceil((26 * 1024 * 1024) / LONG.length));
    const shapes = { 'meetings/2026-01-02-big-example': `Quokka call notes.\n\n${big}`, 'notes/big-line-example': `\uFEFF${'Quokka é '.repeat(40_000)}\n\n${big}` };
    writeAll(root, shapes); commit(root);
    // An import that reads a file without a header as it is, before the brain is managed: no title or date from its path.
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    for (const slug of Object.keys(shapes)) {
      const path = join(root, `${slug}.md`);
      expect(await importStreamedMarkdownFile(engine, path, `${slug}.md`, { noEmbed: true, sourceId: 'default', inferFrontmatter: false }, statSync(path), await readPageBodyPolicy(engine))).toMatchObject({ status: 'imported' });
    }
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    for (const [slug, text] of Object.entries(shapes)) {
      const before = await kept(engine, 'default', slug);
      await markPrivate(engine, [slug]); await settleManagedGitEffects(engine);
      const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '', file = onDisk(root, slug);
      expect({ slug, head: file.slice(0, 120), whole: file === bom + BLOCK + text.slice(bom.length) }).toEqual({ slug, head: (bom + BLOCK + text.slice(bom.length)).slice(0, 120), whole: true });
      expect({ slug, ...await kept(engine, 'default', slug) }).toEqual({ slug, ...before });
    }
    const marked = Object.fromEntries(await Promise.all(Object.keys(shapes).map(async slug => [slug, await state(engine, slug)] as const)));
    await performManagedSync(engine, { ...OPTS, full: true }); await settleManagedGitEffects(engine);
    for (const slug of Object.keys(shapes)) expect({ slug, ...await state(engine, slug) }).toEqual({ slug, ...marked[slug]!, visibility: 'private' });
  }, { databaseUrl, setup }), 600_000);

  test('without managed persistence, the same files in a checkout take the label the same way', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-label-mark-'));
    try {
      await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
        const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
        try {
          await segmentsOn(engine);
          const checkout = join(home, 'checkout');
          writeAll(checkout, files());
          await engine.executeRaw("INSERT INTO sources (id, name, local_path) VALUES ('source-b', 'source-b', $1)", [checkout]);
          const load = async () => { for (const slug of SLUGS) await importFile(engine, join(checkout, `${slug}.md`), `${slug}.md`, { noEmbed: true, sourceId: 'source-b' }); };
          await load();
          const before = Object.fromEntries(await Promise.all(SLUGS.map(async slug => [slug, await kept(engine, 'source-b', slug)] as const)));
          await markPrivate(engine, SLUGS, 'source-b');
          for (const slug of SLUGS) {
            expect({ slug, text: onDisk(checkout, slug) === PAGES[slug]!.marked(PAGES[slug]!.file, true) }).toEqual({ slug, text: true });
            expect({ slug, ...await kept(engine, 'source-b', slug) }).toEqual({ slug, ...before[slug]! });
          }
          const marked = Object.fromEntries(await Promise.all(SLUGS.map(async slug => [slug, await state(engine, slug, 'source-b')] as const)));
          await load();
          for (const slug of SLUGS) expect({ slug, ...await state(engine, slug, 'source-b') }).toEqual({ slug, ...marked[slug]!, visibility: 'private' });
        } finally { _resetWriteThroughCacheForTest(); await disposePersistenceConsumer(engine); await close(); }
      });
    } finally { rmSync(home, { recursive: true, force: true }); }
  }, 300_000);
});

describe('the lines a file without a header gets', () => {
  const edit = { set: { visibility: 'private' }, remove: [] };
  test('a title or date gbrain reads only from the path is written down beside the label; the text is untouched', () => {
    const body = 'Talked about the launch.\n';
    const marked = markedFileText('meetings/2026-01-02-sync', 'meetings/2026-01-02 sync.md', body, edit)!;
    expect(marked.text.endsWith(`visibility: private\n---\n${body}`)).toBe(true);
    expect({ ...marked.after.frontmatter, visibility: undefined }).toEqual({ ...marked.before.frontmatter, visibility: undefined });
    expect([marked.after.title, marked.after.type, marked.after.compiled_truth]).toEqual([marked.before.title, marked.before.type, marked.before.compiled_truth]);
    expect(marked.text).toContain('date: ');
  });
  test('a frontmatter block whose label cannot be edited as a line is refused', () => {
    expect(markedFileText('notes/a', 'notes/a.md', '---\n{title: A, type: note}\n---\n\nText.\n', edit)).toBeNull();
  });
});
