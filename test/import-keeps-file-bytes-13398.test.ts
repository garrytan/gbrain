/**
 * #13398: importing a file that already is its page's canonical file reads it and does not re-render it. `gbrain sync` of a
 * plain folder (no Git, so no history to get the text back from), `gbrain import` of a file or folder inside its source root
 * (a connector's folder too) and the queued `import` job all take this path (persistence/import-prepare.ts, kept-import-file.ts).
 * Fails when: an import changes a byte the page did not add (a YAML comment, key order, `02134`, `1.10`, a date, a byte
 * order mark, line endings, indentation, trailing spaces, a `## Timeline` heading), replaces a file it changes nothing in,
 * drops what only the database holds, re-renders a note it cannot add that to, publishes a version that was only on disk
 * while the import was prepared, locks a page because its `tags:` entry cannot be extended, or hands gbrain's own commit a secret that
 * only the raw file shows. PGLite always; Postgres too when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runImport } from '../src/commands/import.ts';
import { performSync } from '../src/commands/sync.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { parseGoogleSourceConfig, runGoogleSync } from '../src/core/google/google-source.ts';
import { makeImportHandler } from '../src/core/minions/handlers/import.ts';
import { prepareRemoteJob, withSubmissionAuthority } from '../src/core/minions/submission-authority.ts';
import { operations } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { submissionAuthority } from '../src/core/persistence/authority.ts';
import { sha256 } from '../src/core/persistence/digest.ts';
import { managedImportContent, prepareManagedImportMutation, type ManagedImportIntent } from '../src/core/persistence/import-prepare.ts';
import type { WriteRequest } from '../src/core/persistence/model.ts';
import { getWorktreeBinding } from '../src/core/persistence/ownership.ts';
import { runManagedSourceLifecycle } from '../src/core/persistence/source-lifecycle.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { connectTemplateBrain } from './helpers/brain-template.ts';
import { persistencePostgresTemplate } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';
import { release } from './helpers/git-coalescing-fixture.ts';
import { contact, createConnectorFixture, googleConfig, json, options, settleConnectorWrites, withGoogleAccount } from './helpers/connector-fixture.ts';
import { managedBrain, settleManagedGitEffects, type ManagedBrain } from './helpers/managed-brain.ts';

const backends = [undefined, ...(process.env.DATABASE_URL ? [process.env.DATABASE_URL] : [])];
const S = 'notes-example';
const FACTS = '<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|\n| 1 | Likes tea | preference | 1.0 | world | medium | 2026-01-01 |  | chat |  |\n<!--- gbrain:facts:end -->';
const ALICE = '---\n# reviewed by hand\ntitle: Alice Example\ntype: person\nzip: 02134\nversion: 1.10\nborn: 1990-04-02\ntags: [team, advisor] # two\n---\n\n# Alice Example\n\nWorks at acme-example.\n';
const NOTES: Record<string, string> = {
  'people/alice-example.md': ALICE,
  'notes/plain.md': '# Garden plan\n\nPlant the beans in May.\n',
  'notes/windows.md': '---\r\ntitle: Windows note\r\ntype: note\r\n---\r\n\r\nFirst line.\r\n\r\nSecond line.  \r\n',
  'notes/bom.md': '\uFEFF---\ntitle: Marked\ntype: note\n---\n\nText.\n',
  'notes/timeline.md': '---\ntitle: Dated\ntype: note\n---\n\nBody text.\n\n## Timeline\n\n- **2026-01-02** | Met alice-example\n',
  'notes/spaces.md': '---\ntitle: Spaces\ntype: note\n---\n\n\n\n    indented code first\n\nEnd without newline   ',
  'notes/facts.md': `---\ntitle: Facts\ntype: note\n---\n\n## Facts\n\n${FACTS}\n\nAfter.\n`,
};

interface Vault extends ManagedBrain { dir: string; write(path: string, text: string): string; read(path: string): string; sync(): ReturnType<typeof performSync> }
/** One migrated database per engine; each test starts from its own copy. */
const templates = new Map<string, Awaited<ReturnType<typeof persistencePostgresTemplate>>>();
beforeAll(async () => { for (const url of backends) if (url) templates.set(url, await persistencePostgresTemplate(url)); }, 120_000);
afterAll(async () => { for (const template of templates.values()) await template.dispose(); });
const pgliteCopy = async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-import-13398-')), engine = await connectTemplateBrain(join(dir, 'brain'));
  return { engine, close: async () => { await engine.disconnect(); rmSync(dir, { recursive: true, force: true }); } };
};
/** A managed brain and a folder of notes registered as a source the way `gbrain sources add --path` does; `git` commits the folder first and gives it the identity gbrain's own commits need. */
const vault = (url: string | undefined, files: Record<string, string>, run: (v: Vault) => Promise<void>, git = false) => managedBrain(async brain => {
  const dir = join(brain.root, '..', 'vault');
  mkdirSync(dir);
  const write = (path: string, text: string) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); return join(dir, path); };
  for (const [path, text] of Object.entries(files)) write(path, text);
  if (git) { inGit(dir, 'init', '-q'); inGit(dir, 'config', 'user.name', 'Example'); inGit(dir, 'config', 'user.email', 'example@example.com'); inGit(dir, 'add', '.'); inGit(dir, 'commit', '-qm', 'notes'); }
  expect(await runManagedSourceLifecycle(brain.engine, { operation: 'add', sourceId: S, path: dir })).toMatchObject({ state: 'committed' });
  await run({ ...brain, dir, write, read: path => readFileSync(join(dir, path), 'utf8'), sync: () => performSync(brain.engine, { sourceId: S, noPull: true, noEmbed: true }) });
}, { open: url ? () => templates.get(url)!.clone() : pgliteCopy });
const inGit = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=Example', '-c', 'user.email=example@example.com', ...args], { encoding: 'utf8' });
const importFile = async (engine: BrainEngine, path: string) => expect(await runImport(engine, [path, '--no-embed'], { sourceId: S })).toMatchObject({ errors: 0 });
/** Waits for gbrain's own commits. The upkeep after an import interrupts one that is running, which would try again 30 s later. */
const settle = async (engine: BrainEngine) => { await release(engine); await settleManagedGitEffects(engine, S); };
const page = (engine: BrainEngine, slug: string) => engine.getPage(slug, { sourceId: S });
/** A tag the database holds and the file does not, as a write with `sync.write_through` off leaves it. */
const databaseTag = (engine: BrainEngine, slug: string, tag: string) => engine.transaction(tx => withCoordinatedWrite(tx, [S], () => tx.addTag(slug, tag, { sourceId: S }), TEST_WRITE_ATTRIBUTION));

/** The row of an import of `file`, admitted with the bytes it holds now. */
async function admittedImport(engine: BrainEngine, file: string, sourcePath: string): Promise<WriteRequest> {
  const binding = (await getWorktreeBinding(engine, S))!, bytes = readFileSync(file), hash = sha256(bytes);
  const { slug, content } = managedImportContent(sourcePath, bytes);
  const authority = await submissionAuthority({ engine, remote: false, sourceId: S } as OperationContext, 'put_page', S, binding.source_incarnation, slug);
  const intent: ManagedImportIntent = { kind: 'managed_file_import', slug, content, sourcePath, path: sourcePath, inputPath: file, inputHash: hash, targetHash: hash, ownerEpoch: String(binding.owner_epoch), noEmbed: true };
  return { request_id: 'example', operation: 'put_page', source_id: S, source_incarnation: binding.source_incarnation, slug, page_id: null,
    principal_kind: authority.principal.kind, principal_id: authority.principal.id, authority, intent, worktree_id: binding.worktree_id } as unknown as WriteRequest;
}

describe.each(backends.map(url => [url ? 'postgres' : 'pglite', url] as const))('an import leaves its own file as it was written (%s)', (_name, url) => {
  const ways: Array<[string, (v: Vault) => Promise<unknown>]> = [
    ['gbrain sync of a plain folder', async v => expect(await v.sync()).toMatchObject({ status: 'synced', added: Object.keys(NOTES).length })],
    ['gbrain import of single files', async v => { for (const path of Object.keys(NOTES)) await importFile(v.engine, join(v.dir, path)); }],
    ['the queued import job', v => makeImportHandler(v.engine)({ data: { dir: v.dir, sourceId: S, noEmbed: true } } as never)],
  ];
  for (const [name, run] of ways) test(`${name} changes no byte and replaces no file`, () => vault(url, NOTES, async v => {
    const state = () => Object.fromEntries(Object.keys(NOTES).map(path => { const { ino, mtimeMs } = statSync(join(v.dir, path)); return [path, { text: v.read(path), ino, mtimeMs }]; }));
    const before = state();
    await run(v);
    expect(state()).toEqual(before);
    expect((await page(v.engine, 'people/alice-example'))?.compiled_truth).toContain('Works at acme-example.');
    expect((await page(v.engine, 'notes/plain'))?.title).toBe('Garden plan');
    expect((await page(v.engine, 'notes/timeline'))?.timeline).toContain('Met alice-example');
    expect(await v.sync()).toMatchObject({ status: 'synced', added: 0 });
    expect(state()).toEqual(before);
  }), 180_000);

  test('an edit is kept as written, also one only in a comment', () => vault(url, { 'people/alice-example.md': ALICE }, async v => {
    await v.sync();
    const moved = ALICE.replace('acme-example.', 'widget-co.');
    v.write('people/alice-example.md', moved);
    expect(await v.sync()).toMatchObject({ status: 'synced', added: 1 });
    expect((await page(v.engine, 'people/alice-example'))?.compiled_truth).toContain('Works at widget-co.');
    expect(v.read('people/alice-example.md')).toBe(moved);
    const commented = moved.replace('# reviewed by hand', '# reviewed by hand\n# second look in spring');
    v.write('people/alice-example.md', commented);
    expect((await v.sync()).status).toBe('synced');
    expect(v.read('people/alice-example.md')).toBe(commented);
  }), 180_000);

  const list = '---\ntags:\n  - team # first\n  - advisor\nzip: 02134\n---\n\nText.\n', crlf = '---\r\ntitle: W\r\nzip: 02134\r\n---\r\n\r\nText.  \r\n', bare = 'Just text,  no title.  \n\n\n';
  const tagged: Array<[string, string, string]> = [
    ['a one-line list', ALICE, ALICE.replace('[team, advisor]', '[team, advisor, database-only]')],
    ['a one-line list with spaces inside', ALICE.replace('[team, advisor]', '[ team,advisor   ]'), ALICE.replace('[team, advisor]', '[ team,advisor, database-only   ]')],
    ['words with commas', ALICE.replace('[team, advisor]', 'team, advisor'), ALICE.replace('[team, advisor]', 'team, advisor, database-only')],
    ['a block list', list, list.replace('  - advisor\n', '  - advisor\n  - database-only\n')],
    ['no tags key, Windows line endings', crlf, crlf.replace('02134\r\n', '02134\r\ntags: [database-only]\r\n')],
    ['no frontmatter (what the import read is written above the text)', bare, `---\ntitle: N5\ntype: note\ntags: [database-only]\n---\n\n${bare}`],
  ];
  test('a tag only the database holds is the one thing added', () => vault(url, Object.fromEntries(tagged.map(([, text], i) => [`misc/n${i}.md`, text])), async v => {
    await v.sync();
    for (const [i, [name, text, expected]] of tagged.entries()) {
      await databaseTag(v.engine, `misc/n${i}`, 'database-only');
      const file = v.write(`misc/n${i}.md`, text.replace(/(Text|Works|Just)/, 'Now $1'));
      await importFile(v.engine, file);
      expect([name, v.read(`misc/n${i}.md`)]).toEqual([name, expected.replace(/(Text|Works|Just)/, 'Now $1')]);
      expect(await v.engine.getTags(`misc/n${i}`, { sourceId: S })).toContain('database-only');
    }
  }), 180_000);

  test('a note that cannot take the tag without a rewrite is imported and left as it is', () => vault(url, { 'misc/odd.md': '---\ntags: &t [team]\nzip: 02134\n---\n\nText.\n' }, async v => {
    await v.sync();
    await databaseTag(v.engine, 'misc/odd', 'database-only');
    const edited = v.read('misc/odd.md').replace('Text.', 'New text.');
    await importFile(v.engine, v.write('misc/odd.md', edited));
    expect(v.read('misc/odd.md')).toBe(edited);
    expect((await page(v.engine, 'misc/odd'))?.compiled_truth).toBe('New text.');
  }), 180_000);

  test('a repaired facts table changes only the cell that was wrong', () => vault(url, {}, async v => {
    const note = (confidence: string) => `---\r\n# keep\r\nzip: 02134\r\n---\r\n\r\n  Intro.  \r\n\r\n${FACTS.replace('| 1.0 |', `| ${confidence} |`)}\n\r\nAfter.  \r\n\r\n\r\n`;
    await importFile(v.engine, v.write('notes/percent.md', note('90%')));
    expect(v.read('notes/percent.md')).toBe(note('0.9'));
    expect(await v.sync()).toMatchObject({ status: 'synced', added: 0 });
  }), 180_000);

  test('a stale note keeps the text its facts and takes tables hold beside a withdrawn or purged row', () => vault(url, {}, async v => {
    const facts = (extra = '') => `Intro.\n\n${FACTS.replace('<!--- gbrain:facts:end -->', `${extra}| 2 | Likes jam | preference | 1.0 | world | medium | 2026-01-01 |  | chat |  |\n<!--- gbrain:facts:end -->`)}\n\nAfter.\n`;
    const takes = (more: string[] = [], value = '') => `Intro.\n\n<!--- gbrain:takes:begin -->\n${[
      ['#', 'claim', 'kind', 'who', 'weight', 'since', 'source', ...more], ['---', '---', '---', '---', '---', '---', '---', ...more.map(() => '---')],
      ['1', 'Tea is good', 'take', 'brain', '0.8', '2026-01', 'chat', ...more.map(() => '')], ['2', 'Jam is good', 'take', 'brain', '0.7', '2026-01', 'chat', ...more.map(name => ({ resolved: '2026-02-01', quality: 'correct', value })[name] ?? '')],
    ].map(cells => `| ${cells.join(' | ')} |\n`).join('')}<!--- gbrain:takes:end -->\n`;
    const resolution = ['resolved', 'quality', 'evidence', 'value', 'unit', 'by'];
    const kept: Record<string, string> = {
      'withdrawn-remark.md': facts('My own remark.\n'), 'withdrawn-pipe.md': facts('| my own remark\n'), 'withdrawn-marker.md': facts('I typed gbrain:facts here.\n'), 'withdrawn-after-marker.md': facts().replace(':begin -->', ':begin --> my own remark'),
      'purged-remark.md': facts('My own remark.\n'), 'purged-pipe.md': facts('| my own remark\n'), 'purged-column.md': takes(['mine'], ''), 'purged-value.md': takes(resolution, '5 (counted by hand)'),
    };
    const updated: Record<string, string> = { 'withdrawn.md': facts(), 'purged.md': facts(), 'purged-take.md': takes(), 'purged-resolved.md': takes(resolution, '5') };
    await v.engine.executeRaw(`INSERT INTO fact_withdrawals(source_id,visibility,subject,fact_hash) SELECT $1,'world',s,gbrain_fact_fingerprint('Likes tea') FROM unnest($2::text[]) s`,
      [S, Object.keys({ ...kept, ...updated }).filter(path => path.startsWith('withdrawn')).map(path => path.slice(0, -3))]);
    await v.engine.executeRaw(`INSERT INTO fact_purges(source_id,visibility,subject,fact_hash,actor,reason) SELECT $1,'world',s,gbrain_fact_fingerprint('Likes tea'),'test','test' FROM unnest(ARRAY['purged','purged-remark','purged-pipe']) s`, [S]);
    await v.engine.executeRaw(`INSERT INTO take_purges(source_id,subject,claim_hash) VALUES($1,'*',gbrain_fact_fingerprint('Tea is good'))`, [S]);
    for (const [path, text] of Object.entries({ ...kept, ...updated })) v.write(path, text);
    expect((await v.sync()).status).toBe('synced');
    const stored = async (path: string) => (await page(v.engine, path.slice(0, -3)))!.compiled_truth;
    for (const [path, text] of Object.entries(kept)) {
      expect([path, v.read(path)]).toEqual([path, text]);
      expect([path, /\| (Likes tea|Tea is good) \|/.test(await stored(path))]).toEqual([path, false]);
    }
    for (const path of Object.keys(updated)) {
      expect([path, v.read(path)]).toEqual([path, `${await stored(path)}\n`]);
      expect([path, /\| (Likes tea|Tea is good) \|/.test(v.read(path)), /Likes jam|Jam is good/.test(v.read(path))]).toEqual([path, false, true]);
    }
    const before = Object.keys({ ...kept, ...updated }).map(v.read);
    expect((await v.sync()).status).toBe('synced');
    expect(Object.keys({ ...kept, ...updated }).map(v.read)).toEqual(before);
  }), 180_000);

  test('a sync an admin starts over MCP keeps a remark in a facts table that lacks a private row', () => {
    const row = (n: number, claim: string, visibility: string) => `| ${n} | ${claim} | preference | 1.0 | ${visibility} | medium | 2026-01-01 |  | chat |  |\n`;
    const facts = (rows: string) => `Intro.\n\n${FACTS.replace('<!--- gbrain:facts:end -->', `${rows}<!--- gbrain:facts:end -->`)}\n\nAfter.\n`;
    const full = facts(row(2, 'Likes jam', 'private') + row(3, 'Likes toast', 'world'));
    const remark = facts(`My own remark.\n${row(3, 'Likes toast', 'world')}`), clean = facts(row(3, 'Likes toast', 'world'));
    return vault(url, { 'remark.md': full, 'clean.md': full }, async v => {
      await v.engine.executeRaw("UPDATE persistence_host_bindings SET git_durability='enabled'");
      await v.sync();
      v.write('remark.md', remark); v.write('clean.md', clean);
      inGit(v.dir, 'commit', '-qam', 'edited');
      await v.engine.executeRaw(`INSERT INTO oauth_clients(client_id,client_name,client_secret_hash,scope,source_id,allowed_operations) VALUES('sync-client','example-client','test-only','admin',$1,ARRAY['submit_job'])`, [S]);
      const auth = { clientId: 'sync-client', principal: { kind: 'oauth_client', id: 'sync-client' }, scopes: ['admin'], sourceId: S, allowedOperations: ['submit_job'] };
      const accepted = await prepareRemoteJob({ engine: v.engine, remote: true, sourceId: S, auth } as unknown as OperationContext, 'sync', { noPull: true });
      await withSubmissionAuthority(accepted.authority, () => performSync(v.engine, { ...accepted.data, noEmbed: true, noExtract: true }));
      expect(v.read('remark.md')).toBe(remark);
      for (const slug of ['remark', 'clean']) expect((await page(v.engine, slug))!.compiled_truth).toContain('Likes jam');
      expect(v.read('clean.md')).toContain('Likes jam');
    }, true);
  }, 180_000);

  test('an agent can still write to a page whose file was kept', () => vault(url, { 'notes/plain.md': NOTES['notes/plain.md']!, 'notes/windows.md': NOTES['notes/windows.md']!, 'people/alice-example.md': ALICE }, async v => {
    await v.sync();
    for (const slug of ['notes/plain', 'notes/windows', 'people/alice-example']) {
      await operations.find(op => op.name === 'add_timeline_entry')!.handler({ ...v.ctx, sourceId: S }, { slug, date: '2026-05-04', summary: 'Checked with the owner' });
      expect(v.read(`${slug}.md`)).toContain('Checked with the owner');
    }
  }), 180_000);

  const header = (tags: string) => `---\ntitle: Alice of Acme\ntype: person\nzip: 02134\n${tags}---\n\n# Alice Example\n\nWorks at acme-example.\n`;
  const filled: Array<[string, string, string]> = [['nothing', 'tags:\n', 'tags: [team]\n'], ['only a comment', 'tags: # none yet\n', 'tags: [team] # none yet\n'], ['null', 'tags: null\n', 'tags: [team]\n'], ['~', 'tags: ~\n', 'tags: [team]\n'], ['no entry', '', 'tags: [team]\n']];
  const unreadable: Array<[string, string]> = [['words in quotes', 'tags: "a, b"\n'], ['an anchor', 'tags: &t [a]\n'], ['a number', 'tags: 12\n'], ['a map', 'tags: {a: 1}\n'], ['a list over several lines', 'tags: [\n  a,\n  b\n]\n'], ['folded text', 'tags: >\n  a\n'], ['a key in quotes', '"tags": [a]\n']];
  for (const kind of ['plain folder', 'Git checkout', 'uncommitted in a Git checkout']) test(`a page whose file has a tags entry gbrain cannot extend can still be written and deleted (${kind})`, () => {
    const edits = [...filled.map(([name, tags, after]) => [name, header(tags), header(after)] as const), ...unreadable.map(([name, tags]) => [name, header(tags), header(tags)] as const)];
    const call = async (v: Vault, name: string, params: Record<string, unknown>) => (await operations.find(op => op.name === name)!.handler({ ...v.ctx, sourceId: S }, params)) as Record<string, unknown>;
    const revision = async (v: Vault, slug: string) => (await v.engine.readPageSnapshot(slug, { sourceId: S }))!.revision;
    const git = kind !== 'plain folder', uncommitted = kind.startsWith('uncommitted');
    return vault(url, Object.fromEntries(edits.map((_, i) => [`p/n${i}.md`, git ? header('').replace('Works', 'Worked') : header('tags: [team]\n')])), async v => {
      if (git) await v.engine.executeRaw("UPDATE persistence_host_bindings SET git_durability='enabled'");
      await v.sync();
      // In Git the file never had this tag: one the owner takes out of it goes (file-edits-follow-git.test.ts).
      if (git) for (const i of edits.keys()) await databaseTag(v.engine, `p/n${i}`, 'team');
      for (const [i, [, text]] of edits.entries()) v.write(`p/n${i}.md`, text);
      if (git && !uncommitted) inGit(v.dir, 'commit', '-qam', 'edit');
      expect(await (uncommitted ? performSync(v.engine, { sourceId: S, noPull: true, noEmbed: true, workingTree: true }) : v.sync())).toMatchObject({ status: 'synced' });
      for (const [i, [name, , after]] of edits.entries()) {
        const slug = `p/n${i}`;
        expect([name, v.read(`${slug}.md`)]).toEqual([name, after]);
        expect([name, await v.engine.getTags(slug, { sourceId: S })]).toEqual([name, expect.arrayContaining(['team'])]);
        await call(v, 'add_timeline_entry', { slug, date: '2026-05-04', summary: 'Checked with the owner' });
        expect([name, v.read(`${slug}.md`)]).toEqual([name, expect.stringContaining('Checked with the owner')]);
      }
      // The entry's form makes no difference to these writes, so the slower Git arms try one.
      for (const [i, [name]] of [...unreadable.entries()].slice(git ? -1 : 0)) {
        const slug = `p/n${filled.length + i}`, path = join(v.dir, `${slug}.md`);
        for (const remove of [false, true]) {
          v.write(`${slug}.md`, header(unreadable[i]![1]).replace('Works at', remove ? 'Left' : 'Worked at'));
          await importFile(v.engine, path);
          expect([name, v.read(`${slug}.md`)]).toEqual([name, expect.stringContaining(unreadable[i]![1])]);
          if (remove) await call(v, 'delete_page', { slug, expected_revision: await revision(v, slug) });
          else await call(v, 'put_page', { slug, content: '---\ntitle: New\ntype: person\n---\n\nNew text.\n', expected_revision: await revision(v, slug) });
          expect([name, remove ? existsSync(path) : v.read(`${slug}.md`)]).toEqual([name, remove ? false : expect.stringContaining('New text.')]);
        }
      }
    }, git);
  }, 300_000);

  for (const git of [false, true]) test(`a page write or delete still refuses over an edit of the owner that was not imported yet (${git ? 'Git checkout' : 'plain folder'})`, () => vault(url, { 'p/list.md': header('tags: [team, advisor]\n'), 'p/odd.md': header('tags: "team, advisor"\n') }, async v => {
    if (git) await v.engine.executeRaw("UPDATE persistence_host_bindings SET git_durability='enabled'");
    await v.sync();
    await databaseTag(v.engine, 'p/odd', 'database-only');
    const kept = header('tags: "team, advisor"\n').replace('Works at', 'Met in the caf\uFFFD. Worked at');
    v.write('p/odd.md', kept);
    if (git) { inGit(v.dir, 'commit', '-qam', 'edit'); await v.sync(); } else await importFile(v.engine, join(v.dir, 'p/odd.md'));
    expect((await page(v.engine, 'p/odd'))?.compiled_truth).toContain('Worked at');
    expect([v.read('p/odd.md'), await v.engine.getTags('p/odd', { sourceId: S })]).toEqual([kept, ['advisor', 'database-only', 'team']]);
    const edits: Array<[string, string, string | Buffer]> = [['a tag removed from a list', 'p/list', header('tags: [team]\n')], ['a tag added to a list', 'p/list', header('tags: [team, advisor, new]\n')],
      ['a list replaced by a map with a remark', 'p/list', header('tags: {team: "check with the owner on Friday"}\n')],
      ['a tag removed and a comment added in an entry that cannot be extended', 'p/odd', kept.replace('"team, advisor"', '"team" # advisor left in May')],
      ['a remark in such an entry', 'p/odd', kept.replace('"team, advisor"', '{team: "check with the owner on Friday"}')],
      ['a tag added to such an entry', 'p/odd', kept.replace('advisor', 'advisor, new')], ['text beside such an entry', 'p/odd', kept.replace('Worked', 'Left')], ['a letter corrected in another encoding', 'p/odd', Buffer.concat([Buffer.from(kept.split('\uFFFD')[0]!), Buffer.from([0xe9]), Buffer.from(kept.split('\uFFFD')[1]!)])], ['a title beside such an entry', 'p/odd', kept.replace('of Acme', 'of Example')]];
    // Older versions could record the disk hash of an edit they had not imported (#8071, #8089).
    if (git) await v.engine.executeRaw("UPDATE op_checkpoints SET completed_keys=jsonb_set(completed_keys,'{0,disk_sha256}',to_jsonb($1::text)) WHERE op='sync-import-provenance' AND completed_keys->0->>'origin'='p/list.md'", [sha256(edits[2]![2])]);
    for (const [name, slug, text] of edits) for (const [op, params] of [['add_timeline_entry', { date: '2026-05-04', summary: 'Checked' }], ['delete_page', {}]] as const) {
      const file = join(v.dir, `${slug}.md`);
      writeFileSync(file, text);
      const refused = await operations.find(item => item.name === op)!.handler({ ...v.ctx, sourceId: S }, { slug, ...params, ...(op === 'delete_page' ? { expected_revision: (await v.engine.readPageSnapshot(slug, { sourceId: S }))!.revision } : {}) }).then(() => 'written', (error: { code?: string }) => error.code);
      expect([name, op, refused, readFileSync(file, 'latin1')]).toEqual([name, op, 'source_changed', Buffer.from(text).toString('latin1')]);
    }
    v.write('p/odd.md', kept);
    await operations.find(item => item.name === 'add_timeline_entry')!.handler({ ...v.ctx, sourceId: S }, { slug: 'p/odd', date: '2026-05-04', summary: 'Checked with the owner' });
    expect(v.read('p/odd.md')).toContain('Checked with the owner');
  }, git), 180_000);

  test('in a Git checkout the file is committed as written, unless only its raw text holds a secret', () => vault(url, { 'seed.md': 'Seed.\n' }, async v => {
    const note = (comment: string) => `---\n# ${comment}\nzip: 02134\n---\n\nText.\n`;
    await v.engine.executeRaw("UPDATE persistence_host_bindings SET git_durability='enabled'");
    const secret = note(`key ${'AKIA' + 'Z7QX4N2MPLR9TKWB'}`);
    // The heading becomes the page's title, so gbrain's rendering shows its secret twice and the comment's not at all.
    const titled = `---\n# key ${'AKIA' + 'Z7QX4N2MPLR9TKWB'}\n---\n\n# Key ${'AKIA' + 'Q3WN8RTB5KXJ7MDZ'}\n\nText.\n`;
    await importFile(v.engine, v.write('a.md', note('by hand')));
    await importFile(v.engine, v.write('b.md', secret));
    await importFile(v.engine, v.write('c.md', titled));
    await settle(v.engine);
    expect([v.read('a.md'), v.read('b.md'), v.read('c.md')]).toEqual([note('by hand'), secret, titled]);
    expect(await page(v.engine, 'b')).toBeTruthy();
    expect(inGit(v.dir, 'status', '--porcelain', '-uall').split('\n').filter(Boolean)).toEqual(['?? b.md', '?? c.md']);
    expect(inGit(v.dir, 'show', 'HEAD:a.md')).toBe(note('by hand'));
  }, true), 180_000);

  test('gbrain sync of a Git checkout adds only the database tag and the repaired cell, committed or not', () => vault(url, { 'seed.md': 'Seed.\n' }, async v => {
    const table = (confidence: string) => `---\n# keep\nzip: 02134\nversion: 1.10\n---\n\nIntro.  \n\n${FACTS.replace('| 1.0 |', `| ${confidence} |`)}\n\nAfter.\n`;
    const files: Record<string, [string, string]> = {
      'people/alice-example.md': [ALICE, ALICE.replace('[team, advisor]', '[team, advisor, database-only]')],
      'notes/percent.md': [table('90%'), table('0.9')],
      'bare.md': [`After.  \n\n${FACTS.replace('| 1.0 |', '| 90% |')}\n`, `After.  \n\n${FACTS.replace('| 1.0 |', '| 0.9 |')}\n`],
      'misc/odd.md': ['---\ntags: &t [team]\nzip: 02134\n---\n\nText.\n', '---\ntags: &t [team]\nzip: 02134\n---\n\nText.\n'],
    };
    await v.engine.executeRaw("UPDATE persistence_host_bindings SET git_durability='enabled'");
    for (const [path, [text]] of Object.entries(files)) v.write(path, text.replace('90%', '1.0'));
    inGit(v.dir, 'add', '.'); inGit(v.dir, 'commit', '-qm', 'notes');
    await v.sync();
    for (const slug of ['people/alice-example', 'misc/odd']) await databaseTag(v.engine, slug, 'database-only');
    for (const [round, commit] of [['Once', true], ['Twice', false]] as const) {
      // The second edit starts from the file with the tag gbrain added: without it, the owner would have taken that tag out.
      if (!commit) files['people/alice-example.md']![0] = files['people/alice-example.md']![1];
      const edited = (text: string) => text.replace(/(Works|After|Text)/, `${round} $1`);
      for (const [path, [text]] of Object.entries(files)) v.write(path, edited(text));
      if (commit) inGit(v.dir, 'commit', '-qam', round);
      await performSync(v.engine, { sourceId: S, noPull: true, noEmbed: true, workingTree: !commit });
      for (const [path, [, expected]] of Object.entries(files)) {
        expect([round, path, v.read(path)]).toEqual([round, path, edited(expected)]);
        expect((await page(v.engine, path.replace('.md', '')))?.compiled_truth).toContain(round);
      }
      expect(await v.engine.getTags('people/alice-example', { sourceId: S })).toContain('database-only');
      await settle(v.engine);
      inGit(v.dir, 'add', '.'); inGit(v.dir, 'commit', '-qm', `${round}, settled`, '--allow-empty');
      await v.sync();
    }
  }, true), 180_000);

  test('a full gbrain sync after gbrain import leaves a note without a header alone', () => vault(url, { 'docs/guides/setup.md': '# Setup\n\nRun it.\n', 'journal/day.md': 'A quiet day.\n' }, async v => {
    await v.engine.executeRaw("UPDATE persistence_host_bindings SET git_durability='enabled'");
    const paths = ['docs/guides/setup.md', 'journal/day.md'], before = paths.map(v.read);
    for (const path of paths) await importFile(v.engine, join(v.dir, path));
    await settle(v.engine);
    expect(await v.engine.getTags('docs/guides/setup', { sourceId: S })).toContain('guide');
    await performSync(v.engine, { sourceId: S, noPull: true, noEmbed: true, full: true });
    await settle(v.engine);
    expect(paths.map(v.read)).toEqual(before);
    expect(inGit(v.dir, 'status', '--porcelain', '-uall')).toBe('');
    expect(inGit(v.dir, 'rev-list', '--count', 'HEAD').trim()).toBe('1');
  }, true), 180_000);

  test('gbrain sync of a Git checkout keeps the line endings Git does not store', () => vault(url, { '.gitattributes': '*.md text eol=crlf\n', 'seed.md': 'Seed.\r\n' }, async v => {
    await v.engine.executeRaw("UPDATE persistence_host_bindings SET git_durability='enabled'");
    const note = (confidence: string) => `---\n# keep\nzip: 02134\n---\n\nIntro.  \n\n${FACTS.replace('| 1.0 |', `| ${confidence} |`)}\n\nAfter.\n`, crlf = (text: string) => text.replaceAll('\n', '\r\n');
    v.write('sync.md', crlf(note('90%')));
    inGit(v.dir, 'add', '.'); inGit(v.dir, 'commit', '-qm', 'notes');
    expect(inGit(v.dir, 'show', 'HEAD:sync.md')).toBe(note('90%'));
    await v.sync();
    await importFile(v.engine, v.write('import.md', crlf(note('90%'))));
    await settle(v.engine);
    for (const path of ['sync.md', 'import.md']) expect([path, v.read(path), inGit(v.dir, 'show', `HEAD:${path}`)]).toEqual([path, crlf(note('0.9')), note('0.9')]);
    expect(inGit(v.dir, 'status', '--porcelain', '-uall')).toBe('');
  }, true), 180_000);

  test('gbrain sync of an uncommitted file leaves a secret only its raw text shows for the owner to commit', () => vault(url, { 'note.md': 'Text.\n' }, async v => {
    await v.engine.executeRaw("UPDATE persistence_host_bindings SET git_durability='enabled'");
    await v.sync();
    const edited = v.write('note.md', `---\n# key ${'AKIA' + 'Z7QX4N2MPLR9TKWB'}\n---\n\nText.\n\n${FACTS.replace('| 1.0 |', '| 90% |')}\n`) && v.read('note.md');
    await performSync(v.engine, { sourceId: S, noPull: true, noEmbed: true, workingTree: true });
    await settle(v.engine);
    expect((await page(v.engine, 'note'))?.compiled_truth).toContain('| 0.9 |');
    expect([v.read('note.md'), inGit(v.dir, 'show', 'HEAD:note.md')]).toEqual([edited, 'Text.\n']);
  }, true), 180_000);

  test('on a git-canonical source a file whose raw text holds a secret waits for its owner to commit it', () => vault(url, { 'seed.md': 'Seed.\n' }, async v => {
    await v.engine.executeRaw("UPDATE persistence_host_bindings SET git_durability='enabled'");
    await v.engine.executeRaw(`UPDATE sources SET config = config || '{"canonical":"git"}'::jsonb WHERE id=$1`, [S]);
    const secret = `---\n# key ${'AKIA' + 'Z7QX4N2MPLR9TKWB'}\nzip: 02134\n---\n\nText.\n`, file = v.write('b.md', secret);
    const refused = await runImport(v.engine, [file, '--no-embed'], { sourceId: S });
    expect(refused).toMatchObject({ imported: 0, errors: 1 });
    expect(JSON.stringify(refused.failures)).toContain('looks like a secret');
    expect([await page(v.engine, 'b'), inGit(v.dir, 'status', '--porcelain', '-uall').trim()]).toEqual([null, '?? b.md']);
    inGit(v.dir, 'add', 'b.md'); inGit(v.dir, 'commit', '-qm', 'reviewed by its owner');
    await importFile(v.engine, file);
    expect(await page(v.engine, 'b')).toBeTruthy();
    expect([v.read('b.md'), inGit(v.dir, 'status', '--porcelain', '-uall')]).toEqual([secret, '']);
  }, true), 180_000);

  test('a file that still holds a purged row beside a remark is not committed by gbrain', () => vault(url, { 'seed.md': 'Seed.\n' }, async v => {
    await v.engine.executeRaw("UPDATE persistence_host_bindings SET git_durability='enabled'");
    await v.engine.executeRaw(`INSERT INTO fact_purges(source_id,visibility,subject,fact_hash,actor,reason) VALUES($1,'world','*',gbrain_fact_fingerprint('Likes tea'),'test','test')`, [S]);
    const other = '| 2 | Likes jam | preference | 1.0 | world | medium | 2026-01-01 |  | chat |  |\n<!--- gbrain:facts:end -->';
    const clean = `${FACTS.replace('<!--- gbrain:facts:end -->', other)}\n`, remark = clean.replace('| 2 |', 'My own remark.\n| 2 |');
    await importFile(v.engine, v.write('clean.md', clean));
    await importFile(v.engine, v.write('remark.md', remark));
    await settle(v.engine);
    expect(v.read('remark.md')).toBe(remark);
    expect((await page(v.engine, 'remark'))!.compiled_truth).not.toContain('Likes tea');
    expect(inGit(v.dir, 'status', '--porcelain', '-uall').trim()).toBe('?? remark.md');
    expect(inGit(v.dir, 'log', '-p', '--all')).not.toContain('Likes tea');
    await v.engine.executeRaw(`UPDATE sources SET config = config || '{"canonical":"git"}'::jsonb WHERE id=$1`, [S]);
    const refused = await runImport(v.engine, [v.write('second.md', remark), '--no-embed'], { sourceId: S });
    expect(refused).toMatchObject({ imported: 0, errors: 1 });
    expect(JSON.stringify(refused.failures)).toContain('withdrawn or purged');
    expect(await page(v.engine, 'second')).toBeNull();
  }, true), 180_000);

  test('a version saved and undone while the import is prepared is not published', () => vault(url, { 'notes/plain.md': '# Garden plan\n\nPlant the beans in May.\n' }, async v => {
    const file = join(v.dir, 'notes/plain.md'), before = v.read('notes/plain.md');
    let swapped = 0;
    const engine = new Proxy(v.engine, { get: (target, key) => {
      const value = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      return key !== 'readPageSnapshot' ? value.bind(target) : async (...args: unknown[]) => { swapped++; writeFileSync(file, 'Half an edit.\n'); return value.apply(target, args); };
    } });
    const row = await admittedImport(v.engine, file, 'notes/plain.md');
    await expect(prepareManagedImportMutation(engine, row, { engine: engine.kind })).rejects.toMatchObject({ code: 'source_changed' });
    expect(swapped).toBeGreaterThan(0);
    writeFileSync(file, before);
    await importFile(v.engine, file);
    expect(v.read('notes/plain.md')).toBe(before);
  }), 180_000);
});

describe('a folder a connector fills', () => {
  const { engines, env, boundSource, setup, teardown } = createConnectorFixture();
  beforeAll(setup, 120_000);
  afterAll(teardown);

  test('gbrain import of a contact page a person edited keeps their edit as written', () => withEnv(env, async () => {
    for (const engine of engines) {
      const f = await boundSource(engine, googleConfig);
      await runGoogleSync(engine, f.id, parseGoogleSourceConfig(googleConfig, f.dir), options,
        withGoogleAccount(async () => json({ connections: [{ ...contact('c0012', 'Alice Example'), phoneNumbers: [{ value: '02025550101' }] }], nextSyncToken: 'synthetic' })));
      await settleConnectorWrites(engine, f.id);
      await disposePersistenceConsumer(engine);
      const file = join(f.dir, 'people/alice-example.md');
      const edited = readFileSync(file, 'utf8').replace('---\n', '---\n# met in spring\nzip: 02134\n') + '\n## My notes\n\n    code\n\nAsked for 1.10.  \n';
      expect(edited).toContain('02025550101');
      writeFileSync(file, edited);
      expect(await runImport(engine, [f.dir, '--no-embed'], { sourceId: f.id })).toMatchObject({ imported: 1, errors: 0 });
      expect(readFileSync(file, 'utf8')).toBe(edited);
      expect((await engine.getPage('people/alice-example', { sourceId: f.id }))?.compiled_truth).toContain('Asked for 1.10.');
    }
  }), 180_000);
});
