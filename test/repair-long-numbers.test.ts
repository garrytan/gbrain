/**
 * `gbrain repair long-numbers`: a long number that an earlier gbrain rounded gets its digits back in the row and in the file, from places that all
 * name the same, and everything else stays. Nothing is queued, embedded or read again, and a run can be taken back.
 *
 * PGLite, and Postgres when DATABASE_URL is set (test/e2e/repair-long-numbers-postgres.test.ts).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { longNumbersFiles } from '../src/commands/repair-long-numbers.ts';
import { performSync } from '../src/commands/sync.ts';
import { discoverExtractablePages } from '../src/core/cycle/extract-atoms.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { readGitSourceHolds } from '../src/core/persistence/sync-holds.ts';
import { segmentedContentHash } from '../src/core/persistence/page-prepare.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resolveRepairScope, type RepairResult } from '../src/core/repair/core.ts';
import { operations } from '../src/core/operations.ts';
import { editNumbers } from '../src/core/repair/long-numbers-files.ts';
import { repairRunner } from '../src/core/repair/registry.ts';
import { contentHash } from '../src/core/utils.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { TYPED_LATE, typedDuring } from './helpers/typed-late.ts';

const ID = '1234567890123456789', OTHER = '1234567890123456701', THREAD = '2234567890123456789', LUCKY = '1334567890123456800';
const rounded = (digits: string) => String(Number(digits));

describe('the digits of a file', () => {
  const file = (yaml: string) => Buffer.from(`---\n${yaml}\n---\n\nText ${rounded(ID)}.\n`);
  const put = (yaml: string, ...path: string[]) => editNumbers(file(yaml), [{ path, from: Number(ID), to: ID }]);
  test('change at their place only', () => {
    expect(put(`title: 'A: b'   # ${rounded(ID)}\npost_id: ${rounded(ID)}\nlikes: 42`, 'post_id')).toEqual(file(`title: 'A: b'   # ${rounded(ID)}\npost_id: ${ID}\nlikes: 42`));
    expect(put(`a: "${rounded(ID)}"\nb: '${rounded(ID)}'`, 'b')).toEqual(file(`a: "${rounded(ID)}"\nb: '${ID}'`));
    expect(put(`in:\n  - x: ${rounded(ID)}\n  - x: ${rounded(ID)}`, 'in', '1', 'x')).toEqual(file(`in:\n  - x: ${rounded(ID)}\n  - x: ${ID}`));
    expect(put(`post_id: ${ID}`, 'post_id')).toEqual(file(`post_id: ${ID}`));
  });
  test('stay when the file says something else, writes the number another way or names it twice through one place', () => {
    for (const yaml of ['post_id: 5', 'title: A', `post_id: ${OTHER}`, 'post_id: 1.2345678901234568e18', `x: &a ${rounded(ID)}\npost_id: *a`, 'post_id: [']) expect(put(yaml, 'post_id')).toBeNull();
    expect(editNumbers(Buffer.concat([file(`post_id: ${rounded(ID)}`), Buffer.from([0xff])]), [{ path: ['post_id'], from: Number(ID), to: ID }])).toBeNull();
  });
});

const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...args], { env: process.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

for (const backend of testBackends()) {
  describe(`gbrain repair long-numbers (${backend})`, () => {
    let engine: BrainEngine, close: () => Promise<void>, home: string, n = 0, source: string, checkout: string;

    beforeAll(async () => {
      home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-put-back-')));
      if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite;
        close = () => pglite.disconnect();
      }
    }, 120_000);
    afterAll(async () => { await disposePersistenceConsumer(engine); await close?.(); rmSync(home, { recursive: true, force: true }); });
    beforeEach(() => { source = `s${++n}`; checkout = join(home, source); });

    const inHome = <T>(run: () => Promise<T>) => withEnv({ GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: home }, run);
    const managed = (on: boolean) => engine.executeRaw('UPDATE persistence_brain SET enabled = $1 WHERE singleton = 1', [on]);
    const write = (files: Record<string, string>, message: string) => {
      for (const [name, text] of Object.entries(files)) { mkdirSync(dirname(join(checkout, name)), { recursive: true }); writeFileSync(join(checkout, name), text); }
      git(checkout, 'add', '-A');
      git(checkout, 'commit', '-qm', message);
    };
    const page = (fields: string, text = 'A post.') => `---\ntitle: A post\ntype: note\n${fields}\nlikes: 42\n---\n\n${text}\n`;
    const sync = (more: Record<string, unknown> = {}) => inHome(() => performSync(engine, { repoPath: checkout, sourceId: source, noPull: true, noEmbed: true, noExtract: true, concurrency: 1, ...more } as never));
    /** A folder with these files, read as an earlier gbrain did: every long number in the rows is rounded, with the content hash that fits. */
    const brain = async (files: Record<string, string>, opts: { config?: string; before?: Record<string, string> | Array<Record<string, string>>; own?: boolean } = {}) => {
      await managed(false);
      mkdirSync(checkout);
      git(checkout, 'init', '-q');
      git(checkout, 'config', 'user.name', 'Example');
      git(checkout, 'config', 'user.email', 'example@example.invalid');
      for (const before of [opts.before ?? []].flat()) write(before, 'before');
      write(files, 'files');
      await engine.executeRaw('INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)', [source, checkout]);
      await sync();
      await round();
      if (opts.own === false) return;
      await inHome(() => claimWorktree(engine, source, checkout));
      await managed(true);
      if (opts.config) await engine.executeRaw('UPDATE sources SET config = config || $2::text::jsonb WHERE id = $1', [source, opts.config]);
    };
    const round = async () => {
      const lossy = (value: unknown): unknown => typeof value === 'string' && /^\d{16,25}$/.test(value) ? Number(value) : Array.isArray(value) ? value.map(lossy)
        : value !== null && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, lossy(item)])) : value;
      for (const row of await engine.executeRaw<any>('SELECT id, slug, title, type, compiled_truth, timeline, frontmatter, body_storage FROM pages WHERE source_id = $1', [source])) {
        const frontmatter = lossy(row.frontmatter) as Record<string, unknown>;
        const hash = row.body_storage === 'segmented' ? await segmentedContentHash(engine, (await engine.readPageSnapshot(row.slug, { sourceId: source }))!, [], frontmatter) : contentHash({ ...row, frontmatter, tags: [] });
        await engine.transaction(async tx => {
          await tx.executeRaw('SET LOCAL session_replication_role = replica');
          await tx.executeRaw('UPDATE pages SET frontmatter = $2::text::jsonb, content_hash = $3 WHERE id = $1', [row.id, JSON.stringify(frontmatter), hash]);
        });
      }
    };
    const repair = (more: Record<string, unknown> = {}): Promise<RepairResult> => inHome(async () => {
      const scope = await resolveRepairScope(engine, source);
      const runner = await repairRunner(engine, { apply: more.apply === true, noEmbed: true, logger: { info() {}, warn() {}, error() {} } });
      return runner.run('long-numbers', scope, { explicit: true, sourceFlag: source, longNumbers: longNumbersFiles(scope.brain_id), ...more } as never);
    });
    const apply = async (more: Record<string, unknown> = {}) => { const preview = await repair(more); return repair({ ...more, apply: true, expect: preview.preview_hash }); };
    const outcomes = (result: RepairResult) => (result.details as any).outcomes;
    const list = (result: RepairResult) => readFileSync((result.details as any).list, 'utf8').trim().split('\n').slice(1).map(line => line.split('\t'));
    const rows = async () => Object.fromEntries((await engine.executeRaw<{ slug: string; text: string }>("SELECT slug, frontmatter->>'post_id' AS text FROM pages WHERE source_id = $1 ORDER BY slug", [source])).map(row => [row.slug, row.text]));
    const everything = async () => ({
      pages: await engine.executeRaw(`SELECT slug, frontmatter - 'post_id' - 'threads' AS fields, compiled_truth, timeline, updated_at::text, trust_tier, content_author, (content_author_hash = content_hash) AS authored,
        (text_projection_revision = knowledge_revision) AS sealed FROM pages WHERE source_id = $1 ORDER BY slug`, [source]),
      jobs: await engine.executeRaw('SELECT count(*)::int AS n FROM page_projection_jobs'), requests: await engine.executeRaw('SELECT count(*)::int AS n FROM persistence_requests'),
      chunks: await engine.executeRaw('SELECT c.id, c.chunk_text, c.embedded_at FROM content_chunks c JOIN pages p ON p.id = c.page_id WHERE p.source_id = $1 ORDER BY c.id', [source]),
      versions: await engine.executeRaw('SELECT count(*)::int AS n FROM page_versions'), links: await engine.executeRaw('SELECT count(*)::int AS n FROM links'),
    });
    const revisions = () => engine.executeRaw('SELECT slug, knowledge_revision::text, content_hash FROM pages WHERE source_id = $1 ORDER BY slug', [source]);
    /** Nothing is left for a sync to read, hold or save. */
    const syncsClean = async () => {
      const before = await revisions(), head = git(checkout, 'rev-parse', 'HEAD');
      const linksDue = await engine.executeRaw('SELECT slug FROM pages WHERE source_id = $1 AND updated_at > links_extracted_at', [source]);
      await sync();
      await sync({ full: true });
      expect(await revisions()).toEqual(before);
      expect(git(checkout, 'rev-parse', 'HEAD')).toBe(head);
      expect(await readGitSourceHolds(engine, { sourceIds: [source] })).toEqual([]);
      expect(await engine.executeRaw('SELECT slug FROM pages WHERE source_id = $1 AND updated_at > links_extracted_at', [source])).toEqual(linksDue);
    };

    test('a save that stops because two numbers fit goes through after the repair', async () => {
      const near = String(BigInt(ID) - 1n);
      await brain({ 'posts/one.md': page(`threads:\n  - ${ID}\n  - ${near}`) });
      const call = (name: string, params: Record<string, unknown>) => inHome(() => operations.find(op => op.name === name)!.handler(
        { engine, config: { engine: backend, embedding_disabled: true }, logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: true, sourceId: source } as never, params)) as Promise<any>;
      const withoutTheFirst = async () => {
        const { content, revision } = await call('get_page', { slug: 'posts/one', include_content: true });
        return call('put_page', { slug: 'posts/one', content: content.replace(/(threads:\n)\s+- .*\n/, '$1'), expected_revision: revision }).then(() => 'saved', error => error.code);
      };
      const text = () => readFileSync(join(checkout, 'posts/one.md'), 'utf8'), before = text();
      expect(await withoutTheFirst()).toBe('invalid_params');
      expect(text()).toBe(before);
      expect(await apply()).toMatchObject({ complete: true, repaired: 1 });
      expect(await withoutTheFirst()).toBe('saved');
      expect(text()).toContain(near);
      expect(text()).not.toContain(ID);
    });

    test('a right file puts the digits back in the row, and nothing else changes', async () => {
      await brain({ 'posts/one.md': page(`post_id: ${ID}\nthreads:\n  - ${THREAD}\n  - 7`), 'posts/plain.md': page('post_id: 12') });
      const before = await everything(), head = git(checkout, 'rev-parse', 'HEAD');
      const preview = await repair();
      expect(outcomes(preview)).toEqual({ put_back: 2 });
      expect(await rows()).toEqual({ 'posts/one': rounded(ID), 'posts/plain': '12' });
      const done = await repair({ apply: true, expect: preview.preview_hash });
      expect(done).toMatchObject({ complete: true, repaired: 1, remaining: {}, failed: [] });
      expect(await engine.executeRaw(`SELECT frontmatter - 'title' AS f FROM pages WHERE source_id = $1 AND slug = 'posts/one'`, [source])).toMatchObject([{ f: { post_id: ID, threads: [THREAD, 7], likes: 42 } }]);
      expect(await everything()).toEqual(before);
      expect([git(checkout, 'rev-parse', 'HEAD'), git(checkout, 'status', '--porcelain')]).toEqual([head, '']);
      await syncsClean();
      expect(outcomes(await repair())).toEqual({});
      expect((await repair()).affected).toBe(0);
    });

    for (const [name, config, commits] of [['strict', '{"canonical": "git"}', 1], ['not strict', '{}', 0]] as const) test(`an older version in Git puts them back in the file too (${name})`, async () => {
      const files = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`posts/p${i}.md`, `${2_000_000_000_000_000_001n + BigInt(i) * 1_000_003n}`]));
      const as = (put: (digits: string) => string) => Object.fromEntries(Object.entries(files).map(([file, digits]) => [file, page(`post_id: ${put(digits)}`)]));
      await brain(as(rounded), { before: as(String), config });
      const before = await everything(), head = git(checkout, 'rev-list', '--count', 'HEAD');
      const done = await apply();
      expect(done).toMatchObject({ complete: true, repaired: 5, details: { applied: { commits } } });
      for (const [file, digits] of Object.entries(files)) expect(readFileSync(join(checkout, file), 'utf8')).toBe(page(`post_id: ${digits}`));
      expect(Object.values(await rows())).toEqual(Object.values(files));
      expect(await everything()).toEqual(before);
      expect(Number(git(checkout, 'rev-list', '--count', 'HEAD'))).toBe(Number(head) + commits);
      if (commits) { expect(git(checkout, 'status', '--porcelain')).toBe(''); await syncsClean(); }
    });

    test('only places that agree count, and a right number stays', async () => {
      await brain({
        'posts/address.md': page(`post_id: ${rounded(ID)}\nurl: https://example.com/status/${ID}`),
        'posts/text.md': page(`post_id: ${rounded(ID)}`, `See https://example.com/status/${ID}.`),
        [`posts/named-${ID}.md`]: page(`post_id: "${rounded(ID)}"`),
        'posts/two.md': page(`post_id: ${rounded(ID)}\nurl: https://example.com/status/${ID}`, `See ${OTHER}.`),
        'posts/both.md': page(`post_id: ${rounded(ID)}`, `See ${ID} and ${rounded(ID)}.`),
        [`posts/right-${LUCKY}.md`]: page(`post_id: ${LUCKY}`, `See ${BigInt(LUCKY) + 1n}.`),
        'posts/unknown.md': page(`post_id: ${rounded(THREAD)}`),
        'posts/short.md': page('post_id: 10000000000000000', 'After 10000000000000001.'),
      });
      const preview = await repair(), said = Object.fromEntries(list(preview).map(line => [line[1], line[5]]));
      expect(said).toEqual({ 'posts/address': 'put_back', 'posts/text': 'put_back', [`posts/named-${ID}`]: 'put_back', 'posts/two': 'places_disagree', 'posts/both': 'places_disagree',
        [`posts/right-${LUCKY}`]: 'right_as_its_name', 'posts/unknown': 'nothing_found', 'posts/short': 'too_short' });
      expect(statSync((preview.details as any).list).mode & 0o777).toBe(0o600);
      const untouched = readFileSync(join(checkout, 'posts/two.md'), 'utf8');
      expect(await repair({ apply: true, expect: preview.preview_hash })).toMatchObject({ complete: true, repaired: 3 });
      expect(await rows()).toMatchObject({ 'posts/address': ID, 'posts/text': ID, [`posts/named-${ID}`]: ID, 'posts/two': rounded(ID), 'posts/both': rounded(ID), [`posts/right-${LUCKY}`]: LUCKY, 'posts/unknown': rounded(THREAD), 'posts/short': '10000000000000000' });
      expect(readFileSync(join(checkout, `posts/named-${ID}.md`), 'utf8')).toBe(page(`post_id: "${ID}"`));
      expect(readFileSync(join(checkout, 'posts/two.md'), 'utf8')).toBe(untouched);
    });

    test('a right number beside another one that rounds to it stays, and only the same place of an older version counts', async () => {
      const at = (yaml: string) => page(yaml), near = '1334567890123456801';
      expect(rounded(near)).toBe(LUCKY);
      await brain({
        'posts/pair.md': at(`post_id: 1\npost: {id: 10000000000000000, parent_id: 10000000000000001}`),
        'posts/list.md': at(`post_id: 1\nids: [${LUCKY}, ${near}]`),
        'posts/sibling.md': at(`post_id: ${LUCKY}\nparent_id: ${near}`),
        'posts/counter.md': at('post_id: 10000000000000000'),
        'posts/shifted.md': at(`post_id: 1\nids: [${LUCKY}, 5]`),
        'posts/same.md': at(`post_id: 1\nids: [5, ${rounded(ID)}]`),
      }, { before: { 'posts/counter.md': at('post_id: 10000000000000001'), 'posts/shifted.md': at(`post_id: 1\nids: [${near}, 6]`), 'posts/same.md': at(`post_id: 1\nids: [5, ${ID}]`) } });
      const preview = await repair();
      expect(Object.fromEntries(list(preview).map(line => [`${line[1]} ${line[2]}`, line[5]]))).toMatchObject({ 'posts/pair post.id': 'nothing_found', 'posts/list ids.0': 'nothing_found',
        'posts/sibling post_id': 'nothing_found', 'posts/counter post_id': 'too_short', 'posts/shifted ids.0': 'nothing_found', 'posts/same ids.1': 'put_back' });
    });

    test('two numbers of a list that round alike stay when nothing says which is which', async () => {
      const near = '1234567890123456788', at = (yaml: string, text?: string) => page(`post_id: 1\n${yaml}`, text), two = `ids: [${rounded(ID)}, ${rounded(near)}]`;
      await brain({
        'posts/went.md': at(`ids: [${rounded(near)}]`),
        'posts/text.md': at(two, `See ${ID}.`),
        'posts/beside.md': at(`ids: ["${ID}", ${rounded(near)}]`, `See ${ID}.`),
        'posts/posts.md': at(`posts: [{id: ${rounded(ID)}, n: 1}, {id: ${rounded(near)}, n: 2}]\nurl: https://example.com/status/${ID}`),
        'posts/same.md': at(two, `See ${ID}.`),
        'posts/zeros.md': at(`ids: [${rounded(ID)}]`),
        'posts/twice.md': at(`ids: [${rounded(near)}]`),
        'posts/elsewhere.md': at(`posts: [{thread: ${rounded(THREAD)}}, {thread: ${rounded(THREAD)}}]`),
        'posts/root.md': page(`post_id: 1\naddress: https://example.com/status/${THREAD}`),
        'posts/swapped.md': at(`posts: [{id: ${rounded(near)}, done: false}, {id: ${rounded(ID)}, done: true}]`),
        'posts/thread.md': at(`root: ${rounded(ID)}\nids: [${rounded(ID)}, 5]`, `See ${ID}.`),
      }, { before: [{ 'posts/went.md': at(`ids: [${ID}]`), 'posts/zeros.md': at(`ids: [${ID}]`), 'posts/swapped.md': at(`posts: [{id: ${ID}, done: true}, {id: ${near}, done: false}]`) }, { 'posts/twice.md': at(`ids: [${ID}]`) }, { 'posts/twice.md': at(two), 'posts/zeros.md': at(`ids: [${ID}, "${rounded(ID)}"]`), 'posts/went.md': at(`ids: [${ID}, ${near}]`), 'posts/same.md': at(`ids: [${ID}, ${near}]`, `See ${ID}.`) }] });
      await managed(false);
      await engine.executeRaw(`UPDATE pages SET frontmatter = jsonb_set(frontmatter, '{ids,0}', to_jsonb($2::text)) WHERE source_id = $1 AND slug = 'posts/beside'`, [source, ID]);
      await managed(true);
      const preview = await repair();
      expect(Object.fromEntries(list(preview).map(line => [`${line[1]} ${line[2]}`, `${line[5]} ${line[4]}`.trim()]))).toEqual({
        'posts/went ids.0': `places_disagree ${ID} or ${near}`, 'posts/text ids.0': `several_fit ${ID}`, 'posts/text ids.1': `several_fit ${ID}`, 'posts/beside ids.1': `several_fit ${ID}`,
        'posts/posts posts.0.id': `several_fit ${ID}`, 'posts/posts posts.1.id': `several_fit ${ID}`, 'posts/same ids.0': `put_back ${ID}`, 'posts/same ids.1': `put_back ${near}`,
        'posts/zeros ids.0': `places_disagree ${ID} or ${rounded(ID)}`, 'posts/swapped posts.0.id': `several_fit ${ID} or ${near}`, 'posts/swapped posts.1.id': `several_fit ${ID} or ${near}`,
        'posts/twice ids.0': `places_disagree ${ID} or ${rounded(ID)}`, 'posts/elsewhere posts.0.thread': `several_fit ${THREAD}`, 'posts/elsewhere posts.1.thread': `several_fit ${THREAD}`,
        'posts/thread root': `put_back ${ID}`, 'posts/thread ids.0': `put_back ${ID}`,
      });
      await repair({ apply: true, expect: preview.preview_hash });
      const ids = async (slug: string) => (await engine.executeRaw<{ ids: string }>(`SELECT (frontmatter->'ids')::text AS ids FROM pages WHERE source_id = $1 AND slug = $2`, [source, slug]))[0]!.ids.replace(/["\s]/g, '');
      expect([await ids('posts/went'), await ids('posts/text'), await ids('posts/same')]).toEqual([`[${rounded(near)}]`, `[${rounded(ID)},${rounded(near)}]`, `[${ID},${near}]`]);
    });

    test('taking back leaves a file that was right, and covers every run of a page', async () => {
      const REPLY = '1534567890123456701';
      await brain({ 'posts/mixed.md': page(`post_id: ${rounded(ID)}\nthread: ${THREAD}\nreply_to: ${rounded(REPLY)}`, `See ${ID}.`), 'posts/other.md': page(`post_id: 1\nurls: "x ${REPLY}"`) }, { config: '{"canonical": "git"}' });
      const file = () => readFileSync(join(checkout, 'posts/mixed.md'), 'utf8'), before = file();
      await apply();
      expect(file()).toContain(`thread: ${THREAD}`);
      await apply({ driftClass: 'other-page' });
      expect(file()).toBe(page(`post_id: ${ID}\nthread: ${THREAD}\nreply_to: ${REPLY}`, `See ${ID}.`));
      expect(await apply({ driftClass: 'restore' })).toMatchObject({ complete: true, repaired: 1, remaining: {} });
      expect(file()).toBe(before);
      expect(await rows()).toMatchObject({ 'posts/mixed': rounded(ID) });
      expect(outcomes(await repair({ driftClass: 'restore' }))).toEqual({});
    });

    test('what an earlier run wrote proves nothing after it was taken back', async () => {
      const near = '1234567890123456788', ids = (...list: string[]) => `ids: [${list.join(', ')}]`, two = [rounded(ID), rounded(near)];
      await withEnv({ GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' }, () => brain({
        'posts/guess.md': page(ids(...two), `See ${ID}.`), 'posts/kept.md': page(ids(...two), `See ${ID}.`), 'posts/proved.md': page(ids(...two)), 'posts/half.md': page(ids(...two), `See ${ID}.`),
      }, { config: '{"canonical": "git"}', before: { 'posts/proved.md': page(ids(ID, near)) } }));
      // What gbrain 0.60.897.0 did with the first two: the text's number for both.
      const ledger = await inHome(async () => longNumbersFiles((await resolveRepairScope(engine, source)).brain_id).ledger), run = { at: new Date().toISOString(), brain_id: (await resolveRepairScope(engine, source)).brain_id, run: 'earlier', mode: 'put-back' as const };
      const found = await engine.executeRaw<{ id: number; slug: string; revision: string; frontmatter: { ids: Array<string | number> } }>('SELECT id::int AS id, slug, knowledge_revision::text AS revision, frontmatter FROM pages WHERE source_id = $1', [source]);
      const wrote = (slug: string) => slug === 'posts/proved' ? [ID, near] : [ID, ID];
      await inHome(async () => {
        ledger.record({ ...run, pages: found.map(row => ({ id: row.id, source_id: source, slug: row.slug, revision: row.revision, changes: row.frontmatter.ids.map((from, n) => ({ path: ['ids', String(n)], from, to: wrote(row.slug)[n]!, file: true })) })) });
        ledger.record({ ...run, done: found.filter(row => row.slug !== 'posts/half').map(row => row.id) });
      });
      write({ 'posts/guess.md': page(ids(ID, ID), `See ${ID}.`), 'posts/half.md': page(ids(ID, ID), `See ${ID}.`), 'posts/proved.md': page(ids(ID, near)) }, 'put back');
      await managed(false);
      for (const row of found) if (row.slug !== 'posts/half') await engine.executeRaw("UPDATE pages SET frontmatter = jsonb_set(frontmatter, '{ids}', $2::text::jsonb) WHERE id = $1", [row.id, JSON.stringify(wrote(row.slug))]);
      await engine.executeRaw("INSERT INTO page_versions (page_id, compiled_truth, frontmatter) SELECT id, 'x', frontmatter FROM pages WHERE source_id = $1 AND slug = 'posts/kept'", [source]);
      await managed(true);
      expect(await apply({ driftClass: 'restore' })).toMatchObject({ complete: true, repaired: 3, remaining: {} });
      expect(Object.fromEntries(list(await repair()).map(line => [`${line[1]} ${line[2]}`, `${line[5]} ${line[4]}`]))).toEqual({
        'posts/guess ids.0': `several_fit ${ID}`, 'posts/guess ids.1': `several_fit ${ID}`, 'posts/kept ids.0': `several_fit ${ID}`, 'posts/kept ids.1': `several_fit ${ID}`,
        'posts/half ids.0': `several_fit ${ID}`, 'posts/half ids.1': `several_fit ${ID}`,
        'posts/proved ids.0': `put_back ${ID}`, 'posts/proved ids.1': `put_back ${near}`,
      });
    });

    test('taking back leaves a page that the run found right or did not touch', async () => {
      await brain({ 'posts/own.md': page(`post_id: ${rounded(ID)}`, `See ${ID}.`), 'posts/ours.md': page(`post_id: ${rounded(THREAD)}`, `See ${THREAD}.`) }, { config: '{"canonical": "git"}' });
      const preview = await repair();
      write({ 'posts/own.md': page(`post_id: ${ID}`, `See ${ID}.`) }, 'fixed by hand');
      await managed(false);
      await engine.executeRaw('UPDATE pages SET frontmatter = jsonb_set(frontmatter, $2::text[], to_jsonb($3::text)) WHERE source_id = $1 AND slug = $4', [source, ['post_id'], ID, 'posts/own']);
      await managed(true);
      expect(await repair({ apply: true, expect: preview.preview_hash })).toMatchObject({ repaired: 1 });
      const back = await repair({ driftClass: 'restore' });
      expect(list(back).map(line => line[1])).toEqual(['posts/ours']);
      await repair({ driftClass: 'restore', apply: true, expect: back.preview_hash });
      expect(await rows()).toEqual({ 'posts/ours': rounded(THREAD), 'posts/own': ID });
    });

    test('taking back leaves a page whose file has an uncommitted edit whole, and takes it back after the commit', async () => {
      await brain({ 'posts/open.md': page(`post_id: ${rounded(ID)}`, `See ${ID}.`), 'posts/fine.md': page(`post_id: ${rounded(THREAD)}`, `See ${THREAD}.`) }, { config: '{"canonical": "git"}' });
      expect(await apply()).toMatchObject({ repaired: 2, remaining: {} });
      const file = join(checkout, 'posts/open.md'), mine = `${readFileSync(file, 'utf8')}Mine.\n`;
      writeFileSync(file, mine);
      expect(await apply({ driftClass: 'restore' })).toMatchObject({ complete: true, repaired: 1, remaining: { uncommitted_edits: 1 } });
      expect(await rows()).toEqual({ 'posts/fine': rounded(THREAD), 'posts/open': ID });
      expect(readFileSync(file, 'utf8')).toBe(mine);
      git(checkout, 'commit', '-qam', 'mine');
      expect(await apply({ driftClass: 'restore' })).toMatchObject({ complete: true, repaired: 1, remaining: {} });
      expect(await rows()).toEqual({ 'posts/fine': rounded(THREAD), 'posts/open': rounded(ID) });
      expect(readFileSync(file, 'utf8')).toBe(mine.replace(`post_id: ${ID}`, `post_id: ${rounded(ID)}`));
    });

    test('taking back that was cut off between row and file is offered again', async () => {
      const text = page(`post_id: ${rounded(ID)}`, `See ${ID}.`), path = join(checkout, 'posts/a.md');
      const commit = (message: string) => { if (git(checkout, 'status', '--porcelain')) git(checkout, 'commit', '-qam', message); };
      await brain({ 'posts/a.md': text });
      await apply();
      const repaired = readFileSync(path, 'utf8'), ledger = (await inHome(async () => longNumbersFiles((await resolveRepairScope(engine, source)).brain_id))).ledger.path;
      expect(repaired).toContain(`post_id: ${ID}`);
      commit('repaired');
      await apply({ driftClass: 'restore' });
      expect(readFileSync(path, 'utf8')).toBe(text);
      // What a kill in between leaves: the row is back, the file isn't, and the ledger has no line of what was done.
      writeFileSync(path, repaired);
      commit('as the kill left it');
      const lines = readFileSync(ledger, 'utf8').trimEnd().split('\n');
      expect(JSON.parse(lines.at(-1)!)).toMatchObject({ mode: 'restore', done: [expect.any(Number)] });
      writeFileSync(ledger, `${lines.slice(0, -1).join('\n')}\n`);
      expect(await rows()).toEqual({ 'posts/a': rounded(ID) });
      expect(outcomes(await repair({ driftClass: 'restore' }))).toEqual({ take_back: 1 });
      await apply({ driftClass: 'restore' });
      expect(readFileSync(path, 'utf8')).toBe(text);
      expect(await rows()).toEqual({ 'posts/a': rounded(ID) });
      expect(outcomes(await repair({ driftClass: 'restore' }))).toEqual({});
    });

    test('two pages of one file, from before a file could have only one, are written one after the other', async () => {
      await brain({ 'posts/a.md': page(`post_id: ${rounded(ID)}`, `See ${ID}.`), 'posts/b.md': page(`post_id: ${rounded(ID)}`, `See ${ID}.`) }, { config: '{"canonical": "git"}' });
      const [index] = await engine.executeRaw<{ def: string }>("SELECT pg_get_indexdef('pages_live_origin_key'::regclass) AS def");
      await engine.executeRaw('DROP INDEX pages_live_origin_key');
      try {
        await engine.transaction(async tx => { await tx.executeRaw('SET LOCAL session_replication_role = replica'); await tx.executeRaw("UPDATE pages SET source_path = 'posts/a.md' WHERE source_id = $1", [source]); });
        expect(await apply()).toMatchObject({ repaired: 1, remaining: { changed_since_preview: 1 } });
        expect(await apply()).toMatchObject({ repaired: 1, remaining: {} });
        expect(await rows()).toEqual({ 'posts/a': ID, 'posts/b': ID });
        expect(readFileSync(join(checkout, 'posts/a.md'), 'utf8')).toBe(page(`post_id: ${ID}`, `See ${ID}.`));
      } finally {
        await managed(false);
        await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [source]);
        await engine.executeRaw(index!.def);
      }
    });

    test('a page without a file, its kept versions and another page', async () => {
      await managed(false);
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [source]);
      for (const [slug, post] of [['posts/kept', ID], ['posts/other', THREAD]] as const) await engine.putPage(slug, { type: 'note', title: 'A post', compiled_truth: 'A post.', timeline: '', frontmatter: { post_id: Number(post) } } as never, { sourceId: source });
      await engine.putPage('posts/bundle', { type: 'note', title: 'Many', compiled_truth: 'Many.', timeline: '', frontmatter: { posts: [THREAD] } } as never, { sourceId: source });
      await engine.executeRaw("INSERT INTO page_versions (page_id, compiled_truth, frontmatter) SELECT id, 'x', $2::text::jsonb FROM pages WHERE source_id = $1 AND slug = 'posts/kept'", [source, `{"post_id": ${ID}}`]);
      const preview = await repair();
      expect(outcomes(preview)).toEqual({ put_back: 1, other_page: 1 });
      await repair({ apply: true, expect: preview.preview_hash });
      expect(await rows()).toMatchObject({ 'posts/kept': ID, 'posts/other': rounded(THREAD) });
      expect(await apply({ driftClass: 'other-page' })).toMatchObject({ repaired: 1 });
      expect(await rows()).toMatchObject({ 'posts/other': THREAD });
    });

    test('a read-only mirror takes the digits of its files, and its files stay', async () => {
      await brain({ 'posts/right.md': page(`post_id: ${ID}`), 'posts/wrong.md': page(`post_id: ${rounded(ID)}`, `See ${ID}.`) }, { config: '{"mirror_read_only": true}' });
      const preview = await repair();
      expect(outcomes(preview)).toEqual({ put_back: 1, files_read_only: 1 });
      await repair({ apply: true, expect: preview.preview_hash });
      expect(await rows()).toEqual({ 'posts/right': ID, 'posts/wrong': rounded(ID) });
      expect(git(checkout, 'status', '--porcelain')).toBe('');
    });

    test('a private page stays private', async () => {
      await brain({ 'posts/mine.md': page(`visibility: private\naccess: private\npost_id: ${rounded(ID)}`, `See ${ID}.`) }, { config: '{"canonical": "git"}' });
      const preview = await repair();
      expect(JSON.stringify(preview.details)).not.toContain('posts/mine');
      await repair({ apply: true, expect: preview.preview_hash });
      expect(await engine.executeRaw("SELECT frontmatter->>'visibility' AS v, frontmatter->>'access' AS a, frontmatter->>'post_id' AS id FROM pages WHERE source_id = $1", [source])).toEqual([{ v: 'private', a: 'private', id: ID }]);
    });

    test("a person's uncommitted edit and a page saved since the preview stay as they are", async () => {
      const text = `See ${ID}.`, files = Object.fromEntries(['early', 'late', 'saved', 'staged', 'fine'].map(name => [`posts/${name}.md`, page(`post_id: ${rounded(ID)}`, text)]));
      await brain(files, { config: '{"canonical": "git"}' });
      const edit = (name: string) => writeFileSync(join(checkout, `posts/${name}.md`), `${files[`posts/${name}.md`]}Mine.\n`);
      edit('early');
      const preview = await repair();
      expect(outcomes(preview)).toEqual({ put_back: 4, uncommitted_edits: 1 });
      edit('late');
      edit('staged');
      git(checkout, 'add', 'posts/staged.md');
      writeFileSync(join(checkout, 'posts/staged.md'), files['posts/staged.md']!);
      await managed(false);
      await engine.executeRaw("UPDATE pages SET compiled_truth = 'Saved since.' WHERE source_id = $1 AND slug = 'posts/saved'", [source]);
      await managed(true);
      expect(await repair({ apply: true, expect: preview.preview_hash })).toMatchObject({ complete: true, repaired: 1, remaining: { uncommitted_edits: 2, changed_since_preview: 1 } });
      expect(await rows()).toEqual({ 'posts/early': rounded(ID), 'posts/fine': ID, 'posts/late': rounded(ID), 'posts/saved': rounded(ID), 'posts/staged': rounded(ID) });
      for (const name of ['early', 'late']) expect(readFileSync(join(checkout, `posts/${name}.md`), 'utf8')).toBe(`${files[`posts/${name}.md`]}Mine.\n`);
      expect(git(checkout, 'show', '--name-only', '--format=', 'HEAD')).toBe('posts/fine.md');
    });

    test('a run that was cut off goes on, from the files and from the rows', async () => {
      const files = Object.fromEntries(['a', 'b', 'c'].map(name => [`posts/${name}.md`, page(`post_id: ${rounded(ID)}`, `See ${ID}.`)]));
      await brain(files, { config: '{"canonical": "git"}' });
      const preview = await repair(), expected = { apply: true, expect: preview.preview_hash };
      // Cut off after a file was written and before its commit; then after the commit and before the rows.
      writeFileSync(join(checkout, 'posts/a.md'), files['posts/a.md']!.replace(rounded(ID), ID));
      const transaction = engine.transaction;
      engine.transaction = (() => { throw new Error('cut off'); }) as never;
      try { await repair(expected).then(result => expect(result.complete && !result.failed.length).toBe(false), error => expect(String(error)).toContain('cut off')); } finally { engine.transaction = transaction; }
      expect(git(checkout, 'status', '--porcelain')).toBe('');
      expect(Object.values(await rows())).toEqual([rounded(ID), rounded(ID), rounded(ID)]);
      expect(await repair(expected)).toMatchObject({ complete: true, failed: [], repaired: 3 });
      expect(Object.values(await rows())).toEqual([ID, ID, ID]);
      expect(Number(git(checkout, 'rev-list', '--count', 'HEAD'))).toBe(2);
      await syncsClean();
    });

    test('a sync between the commit and the rows brings the digits itself, and the run goes on', async () => {
      await brain(Object.fromEntries(['a', 'b'].map(name => [`posts/${name}.md`, page(`post_id: ${rounded(ID)}`, `See ${ID}.`)])), { config: '{"canonical": "git"}' });
      const preview = await repair(), expected = { apply: true, expect: preview.preview_hash }, transaction = engine.transaction;
      engine.transaction = (() => { throw new Error('cut off'); }) as never;
      try { await repair(expected).catch(() => null); } finally { engine.transaction = transaction; }
      await sync();
      expect(Object.values(await rows())).toEqual([ID, ID]);
      expect(await repair(expected)).toMatchObject({ complete: true, failed: [], repaired: 0, remaining: {}, details: { applied: { already: 2 } } });
      await syncsClean();
    });

    test('a commit that Git refuses leaves files and rows as they were', async () => {
      const text = page(`post_id: ${rounded(ID)}`, `See ${ID}.`);
      await brain({ 'posts/a.md': text }, { config: '{"canonical": "git"}' });
      const preview = await repair(), objects = join(checkout, '.git');
      writeFileSync(join(objects, 'index.lock'), '');
      const result = await repair({ apply: true, expect: preview.preview_hash }).catch(error => error);
      rmSync(join(objects, 'index.lock'));
      if (readFileSync(join(checkout, 'posts/a.md'), 'utf8') === text) expect(await rows()).toEqual({ 'posts/a': rounded(ID) });
      else expect(git(checkout, 'show', 'HEAD:posts/a.md')).toContain(`post_id: ${ID}`);
      expect(result).toBeDefined();
      await repair({ apply: true, expect: preview.preview_hash });
      expect(await rows()).toEqual({ 'posts/a': ID });
    });

    test('what somebody types into a file while the repair writes it, or takes it back after Git refused, stays', async () => {
      const text = page(`post_id: ${rounded(ID)}`, `See ${ID}.`), file = join(checkout, 'posts/a.md');
      await brain({ 'posts/a.md': text }, { config: '{"canonical": "git"}' });
      const preview = await repair(), hook = join(checkout, '.git/hooks/pre-commit');
      writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      expect(await inHome(() => typedDuring(file, () => repair({ apply: true, expect: preview.preview_hash }).catch(() => null)))).toBe(text + TYPED_LATE);
      rmSync(hook);
      git(checkout, 'commit', '-qam', 'mine');
      await sync();
      await round();
      const again = await repair();
      expect(await inHome(() => typedDuring(file, () => repair({ apply: true, expect: again.preview_hash })))).toBe(text.replace(`post_id: ${rounded(ID)}`, `post_id: ${ID}`) + TYPED_LATE + TYPED_LATE);
      expect(git(checkout, 'show', 'HEAD:posts/a.md')).toContain(`post_id: ${ID}`);
    });

    test('a whole run is taken back, but for a number that somebody changed since', async () => {
      const files = { 'posts/a.md': page(`post_id: ${rounded(ID)}`, `See ${ID}.`), 'posts/b.md': page(`post_id: '${rounded(ID)}'`, `See ${ID}.`), 'posts/c.md': page(`post_id: ${rounded(ID)}`, `See ${ID}.`), 'posts/right.md': page(`post_id: ${ID}`) };
      await brain(files, { config: '{"canonical": "git"}' });
      const before = await engine.executeRaw('SELECT slug, frontmatter::text AS f, content_hash FROM pages WHERE source_id = $1 AND slug <> $2 ORDER BY slug', [source, 'posts/c']);
      expect(await apply()).toMatchObject({ repaired: 4 });
      await managed(false);
      await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"post_id": 5}' WHERE source_id = $1 AND slug = 'posts/c'`, [source]);
      await managed(true);
      const preview = await repair({ driftClass: 'restore' });
      expect(outcomes(preview)).toEqual({ take_back: 3, changed_since: 1 });
      expect(await repair({ driftClass: 'restore', apply: true, expect: preview.preview_hash })).toMatchObject({ complete: true, repaired: 3, remaining: {} });
      expect(await engine.executeRaw('SELECT slug, frontmatter::text AS f, content_hash FROM pages WHERE source_id = $1 AND slug <> $2 ORDER BY slug', [source, 'posts/c'])).toEqual(before);
      for (const name of ['a', 'b', 'right'] as const) expect(readFileSync(join(checkout, `posts/${name}.md`), 'utf8')).toBe(files[`posts/${name}.md`]);
      expect(git(checkout, 'status', '--porcelain')).toBe('');
      expect(outcomes(await repair())).toMatchObject({ put_back: 3 });
    });

    test('a page that was read by a model is not read again', async () => {
      await brain({ 'posts/one.md': page(`post_id: ${ID}`, 'A long post. '.repeat(80)), 'posts/two.md': page(`post_id: ${ID}`, 'Another long post. '.repeat(80)) }, { config: '{"canonical": "git"}' });
      await managed(false);
      await engine.executeRaw(`INSERT INTO extract_atoms_page_state (source_incarnation, page_id, content_hash, tombstoned) SELECT s.incarnation, p.id, p.content_hash, true FROM pages p JOIN sources s ON s.id = p.source_id WHERE s.id = $1 AND p.slug = 'posts/one'`, [source]);
      await engine.executeRaw(`INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter) SELECT source_id, 'atoms/x', 'atom', 'x', 'x', '', jsonb_build_object('source_hash', left(content_hash, 16)) FROM pages WHERE source_id = $1 AND slug = 'posts/two'`, [source]);
      await engine.executeRaw(`INSERT INTO chronicle_page_state (source_id, page_id, content_hash, extractor_version, slug, state, trigger) SELECT source_id, id, content_hash, 1, slug, 'skipped', 'auto' FROM pages WHERE source_id = $1 AND slug = 'posts/one'`, [source]);
      await engine.executeRaw(`INSERT INTO write_gate_receipts (target_table, target_id, source_id, content_hash, tier, detector_version, verdict, acknowledged_at, acknowledged_revision) SELECT 'pages', id::text, source_id, content_hash, 'owner', 1, 'flag', now(), knowledge_revision::text FROM pages WHERE source_id = $1 AND slug = 'posts/one'`, [source]);
      await managed(true);
      const due = async () => (await discoverExtractablePages(engine, source) as Array<{ slug: string }>).map(found => found.slug).sort();
      expect(await due()).toEqual([]);
      expect(await apply()).toMatchObject({ repaired: 2 });
      expect(await due()).toEqual([]);
      expect(await engine.executeRaw(`SELECT c.state FROM chronicle_page_state c JOIN pages p ON p.id = c.page_id AND p.content_hash = c.content_hash WHERE p.source_id = $1`, [source])).toEqual([{ state: 'skipped' }]);
      expect(await engine.executeRaw(`SELECT p.slug FROM write_gate_receipts r JOIN pages p ON p.id::text = r.target_id AND p.knowledge_revision::text = r.acknowledged_revision WHERE p.source_id = $1`, [source])).toEqual([{ slug: 'posts/one' }]);
    });

    test('a page stored in pieces', async () => {
      const line = 'The quick brown fox jumps over the lazy dog and runs on. ', half = line.repeat(60_000);
      await brain({ 'posts/long.md': page(`post_id: ${rounded(ID)}`, `${half}See ${ID}.\n${half}`), 'posts/both.md': page(`post_id: ${rounded(ID)}`, `${half}See ${ID} and ${rounded(ID)}.\n${half}`) }, { config: '{"canonical": "git"}' });
      expect(await engine.executeRaw('SELECT DISTINCT body_storage AS s FROM pages WHERE source_id = $1', [source])).toEqual([{ s: 'segmented' }]);
      const before = await everything(), preview = await repair();
      expect(outcomes(preview)).toEqual({ put_back: 1, places_disagree: 1 });
      expect(await repair({ apply: true, expect: preview.preview_hash })).toMatchObject({ complete: true, repaired: 1 });
      expect(await rows()).toEqual({ 'posts/both': rounded(ID), 'posts/long': ID });
      expect(await everything()).toEqual(before);
      const [, long] = await revisions();
      await sync();
      await sync({ full: true });
      expect((await revisions())[1]).toEqual(long);
    }, 60_000);

    test('a brain without managed writes, and a remote caller', async () => {
      await brain({ 'posts/a.md': page(`post_id: ${rounded(ID)}`, `See ${ID}.`) }, { own: false });
      expect(await apply()).toMatchObject({ complete: true, repaired: 1 });
      expect(await rows()).toEqual({ 'posts/a': ID });
      expect(readFileSync(join(checkout, 'posts/a.md'), 'utf8')).toContain(`post_id: ${ID}`);
      expect(git(checkout, 'status', '--porcelain').trim()).toBe('M posts/a.md');
      expect(await apply({ driftClass: 'restore' })).toMatchObject({ complete: true, repaired: 1, remaining: {} });
      expect(await rows()).toEqual({ 'posts/a': rounded(ID) });
      expect(git(checkout, 'status', '--porcelain')).toBe('');
      await expect(repair({ longNumbers: undefined })).rejects.toThrow('local CLI');
      await expect(repair({ apply: true })).rejects.toThrow('preview listed');
      await expect(repair({ apply: true, expect: 'f'.repeat(64) })).rejects.toThrow();
    });
  });
}
