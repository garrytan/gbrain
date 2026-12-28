/**
 * #13720: importing a folder again never takes out what was written on its pages since the last import. Each file is
 * compared with what the last import read: an unchanged file changes nothing, a changed file keeps what the brain added,
 * and a file whose page was edited too is refused by name while the rest of the folder imports.
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { runImport } from '../src/commands/import.ts';
import { operationsByName } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { compactWriteReceipts } from '../src/core/persistence/journal.ts';
import { declarePersistenceProtocol } from '../src/core/persistence/protocol.ts';
import { restoreKeptPage } from '../src/core/persistence/kept-restore.ts';
import { purgeDeletedPagesCoordinated } from '../src/core/persistence/purge-deleted.ts';
import { managedBrain, settleManagedGitEffects, type ManagedBrain } from './helpers/managed-brain.ts';
import { testBackends } from './helpers/test-backends.ts';

const PAGE = 'people/alice-example';
const FILE = `${PAGE}.md`;
const HEAD = '---\ntype: person\nborn: 1990-04-02\nzip: 02134\ntags: [north]\n---\n\n';
const note = (text: string, head = HEAD) => `${head}# Alice Example\n\n${text}\n`;

function folder({ engine, ctx, root }: ManagedBrain) {
  const agent = { ...ctx, remote: true } as OperationContext;
  const dir = join(root, '..', 'notes');
  const call = (name: string, params: Record<string, unknown>, as = ctx) => operationsByName[name]!.handler(as, params);
  const save = (path: string, text: string, to = dir) => { mkdirSync(dirname(join(to, path)), { recursive: true }); writeFileSync(join(to, path), text); };
  const page = async (slug = PAGE) => (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
  const text = async (slug = PAGE) => { const { page: p } = await page(slug); return `${p.compiled_truth}\n${p.timeline ?? ''}`; };
  const receipts = (set: string) => engine.transaction(async tx => { await declarePersistenceProtocol(tx); await tx.executeRaw(`UPDATE persistence_requests SET ${set}`); });
  const compact = async () => {
    await settleManagedGitEffects(engine);
    await receipts("completed_at=now()-interval '90 days'");
    await compactWriteReceipts(engine, 30);
    expect(await engine.executeRaw("SELECT 1 FROM persistence_requests WHERE intent->>'kind'='managed_file_import'")).toHaveLength(0);
  };
  return { engine, ctx, root, dir, agent, call, save, page, text,
    /** The receipts as an older gbrain wrote them, whole or with their intent compacted away. */
    asOlder: async (compacted: boolean) => {
      await receipts("outcome=outcome-'import_base'-'own_file'");
      if (compacted) await compact();
    },
    compact,
    canonical: (slug = PAGE) => readFileSync(join(root, `${slug}.md`), 'utf8'),
    timeline: async () => (await engine.getTimeline(PAGE, { sourceId: 'default' })).map(entry => entry.summary).sort(),
    tier: async (slug = PAGE) => (await engine.executeRaw<{ trust_tier: string }>('SELECT trust_tier FROM pages WHERE slug=$1', [slug]))[0]!.trust_tier,
    importFolder: async (from = dir, ...flags: string[]) => {
      const { imported, skipped, errors, failures } = await runImport(engine, [from, '--no-embed', ...flags], { sourceId: 'default' });
      return { counts: { imported, skipped, errors }, refused: failures.map(failure => `${failure.path}: ${failure.error}`) };
    },
    /** One of each thing an agent adds to a page without touching its text. */
    enrich: async () => {
      await call('add_timeline_entry', { slug: PAGE, date: '2026-12-01', summary: 'Signed the renewal' }, agent);
      await call('remember', { fact: 'Alice Example moved to the north office', entity: PAGE, provenance: 'chat' }, agent);
      await call('takes_add', { slug: PAGE, claim: 'Will renew in spring', kind: 'bet', holder: 'brain', weight: 0.7 });
      await call('add_link', { from: PAGE, to: 'companies/acme-example', link_type: 'works_at' });
    },
    edit: async (from: string, to: string, slug = PAGE) => {
      const { content, revision } = await call('get_page', { slug, include_content: true }) as { content: string; revision: string };
      expect(content).toContain(from);
      await call('put_page', { slug, content: content.replace(from, to), expected_revision: revision });
    } };
}
type Folder = ReturnType<typeof folder>;
const ADDED = ['Signed the renewal', 'moved to the north office', 'Will renew in spring', 'works_at'];
const counts = (imported: number, skipped: number, errors = 0) => ({ imported, skipped, errors });

for (const backend of testBackends()) describe(`a folder imported again (${backend})`, () => {
  const inFolder = (name: string, run: (f: Folder) => Promise<void>, setup?: (brain: { root: string }) => void) => test(name, () => managedBrain(async brain => {
    const f = folder(brain);
    f.save(FILE, note('Alice runs sales.'));
    f.save('companies/acme-example.md', '# Acme Example\n\nA company.\n');
    expect((await f.importFolder()).counts).toEqual(counts(2, 0));
    await run(f);
  }, { ...(backend === 'postgres' ? { databaseUrl: process.env.DATABASE_URL } : {}), ...(setup ? { setup } : {}) }), 240_000);

  for (const git of [false, true]) inFolder(`an unchanged file changes nothing, with ${git ? 'a' : 'no'} Git checkout`, async f => {
    await f.enrich();
    await f.edit('A company.', 'A company that makes anvils.', 'companies/acme-example');
    const before = [await f.page(), await f.page('companies/acme-example')];
    for (const added of ADDED) expect(await f.text()).toContain(added);
    expect((await f.importFolder()).counts).toEqual(counts(0, 2));
    expect([await f.page(), await f.page('companies/acme-example')]).toEqual(before);
    expect(await f.timeline()).toEqual(['Signed the renewal']);
    for (const added of ADDED) expect(f.canonical()).toContain(added);
  }, git ? ({ root }) => { execFileSync('git', ['init', '-q'], { cwd: root }); } : undefined);

  inFolder('a changed file brings its text and keeps what was added, every time it changes', async f => {
    await f.enrich();
    for (const role of ['marketing', 'finance', 'legal']) {
      f.save(FILE, note(`Alice runs ${role}.`));
      expect((await f.importFolder()).counts).toEqual(counts(1, 1));
      const text = await f.text();
      expect(text).toContain(`Alice runs ${role}.`);
      for (const added of ADDED) expect(text.split(added)).toHaveLength(2);
      for (const added of ADDED) expect(f.canonical()).toContain(added);
      expect(await f.timeline()).toEqual(['Signed the renewal']);
      expect((await f.importFolder()).counts).toEqual(counts(0, 2));
    }
    const [facts] = await f.engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM facts WHERE source_markdown_slug=$1 AND expired_at IS NULL", [PAGE]);
    expect(facts!.n).toBe(1);
  });

  inFolder('a changed file that was copied into the brain as well leaves there what the page keeps', async f => {
    await f.enrich();
    await f.edit('born:', 'nickname: Al\nborn:');
    for (const role of ['marketing', 'finance']) {
      f.save(FILE, note(`Alice runs ${role}.`));
      f.save(FILE, note(`Alice runs ${role}.`), f.root);
      expect((await f.importFolder()).counts).toEqual(counts(1, 1));
      for (const kept of [...ADDED, `Alice runs ${role}.`]) for (const text of [await f.text(), f.canonical()]) expect(text.split(kept)).toHaveLength(2);
      expect((await f.page()).page.frontmatter.nickname).toBe('Al');
      expect(f.canonical()).toContain('nickname: Al');
      expect((await f.importFolder()).counts).toEqual(counts(0, 2));
    }
  });

  inFolder('a file and a page that both changed: that file is refused by name, the rest imports, and --fresh takes the file', async f => {
    await f.enrich();
    await f.edit('Alice runs sales.', 'Alice runs sales. She prefers calls on Friday.');
    await f.call('put_page', { slug: 'people/bob-example', content: '# Bob Example\n' });
    f.save(FILE, note('Alice runs marketing.'));
    f.save('companies/acme-example.md', '# Acme Example\n\nA larger company.\n');
    const before = await f.page();
    for (let run = 0; run < 2; run++) {
      const { counts: seen, refused } = await f.importFolder();
      expect(seen).toEqual(run === 0 ? counts(1, 1, 1) : counts(0, 2, 1));
      expect(refused).toHaveLength(1);
      expect(refused[0]).toContain(`${FILE}: Import kept page ${PAGE}: its text was changed in the brain`);
      expect(await f.page()).toEqual(before);
    }
    expect(await f.text('companies/acme-example')).toContain('A larger company.');
    expect(await f.engine.executeRaw("SELECT 1 FROM persistence_requests WHERE state<>'committed'")).toHaveLength(0);

    await f.edit('A larger company.', 'A larger company in the north.', 'companies/acme-example');
    await f.edit('zip: 2134', 'zip: 99\nvisibility: private');
    f.save(FILE, note('Alice runs marketing.', HEAD.replace('02134', '02135')));
    expect((await f.importFolder(f.dir, '--fresh')).counts).toEqual(counts(1, 1));
    expect(await f.text()).toContain('Alice runs marketing.');
    expect(await f.text()).not.toContain('prefers calls on Friday');
    for (const added of ADDED) expect(await f.text()).toContain(added);
    expect(await f.text('companies/acme-example')).toContain('in the north');
    expect((await f.page()).page.frontmatter).toMatchObject({ zip: 2135, visibility: 'private' });
    expect((await f.importFolder()).counts).toEqual(counts(0, 2));
  });

  inFolder('a page edited in one part follows its file in the others', async f => {
    await f.edit('type: person', 'type: person\nvisibility: private');
    f.save(FILE, note('Alice runs marketing.'));
    expect((await f.importFolder()).counts).toEqual(counts(1, 1));
    expect((await f.page()).page.frontmatter.visibility).toBe('private');
    expect(await f.text()).toContain('Alice runs marketing.');

    f.save('companies/acme-example.md', '---\nvisibility: private\n---\n\n# Acme Example\n\nA company.\n');
    await f.edit('A company.', 'A company that makes anvils.', 'companies/acme-example');
    expect((await f.importFolder()).counts).toEqual(counts(1, 1));
    expect((await f.page('companies/acme-example')).page.frontmatter.visibility).toBe('private');
    expect(await f.text('companies/acme-example')).toContain('makes anvils');
  });

  inFolder('a frontmatter key taken out on one side goes, and keys the other side added stay', async f => {
    const frontmatter = async () => (await f.page()).page.frontmatter;
    const file = (keys: string) => f.save(FILE, note('Alice runs sales.', HEAD.replace('born: 1990-04-02\n', keys)));
    file('status: active\nteam: north\nregion: east\n');
    expect((await f.importFolder()).counts).toEqual(counts(1, 1));
    await f.edit('team: north\n', 'priority: high\ncaptured_at: 2019-05-01T08:00:00.000Z\n');
    const { ingested_at } = await frontmatter();
    expect(ingested_at).toBeString();
    file('team: north\nregion: west\nfloor: 3\n');
    expect((await f.importFolder()).counts).toEqual(counts(1, 1));
    expect(await frontmatter()).toMatchObject({ priority: 'high', region: 'west', floor: 3, captured_at: '2019-05-01T08:00:00.000Z', ingested_at });
    expect(await frontmatter()).not.toContainAnyKeys(['status', 'team']);
    expect(f.canonical()).not.toContain('status:');
    expect((await f.importFolder()).counts).toEqual(counts(0, 2));

    await f.edit('region: west', 'region: south');
    file('team: north\nfloor: 3\n');
    const { counts: seen, refused } = await f.importFolder();
    expect(seen).toEqual(counts(0, 2, 1));
    expect(refused[0]).toContain('its frontmatter key "region" was changed in the brain');
    expect(await frontmatter()).toMatchObject({ region: 'south' });
    expect((await f.importFolder(f.dir, '--fresh')).counts).toEqual(counts(1, 1));
    expect(await frontmatter()).not.toContainKey('region');
    expect(await frontmatter()).toMatchObject({ priority: 'high', floor: 3 });
  });

  inFolder('a type or key the file never stated is the brain\'s, also after an import carried it along', async f => {
    const slug = 'companies/acme-example', plain = 'companies/bolt-example';
    const file = (head: string, text: string, to = slug) => f.save(`${to}.md`, `${head && `---\n${head}\n---\n\n`}# ${to === slug ? 'Acme' : 'Bolt'} Example\n\n${text}\n`);
    file('', 'A company.', plain);
    await f.importFolder();
    await f.edit('type: company', 'type: vendor\nsubtype: gold', slug);
    for (const to of [slug, plain]) file('', 'A larger company.', to);
    expect((await f.importFolder()).counts).toEqual(counts(2, 1));
    const kept = async () => { const { page } = await f.page(slug); return [page.type, page.frontmatter.subtype]; };
    for (const [head, part] of [['subtype: silver', 'frontmatter key "subtype"'], ['type: partner', 'type']] as const) {
      file(head, 'A company.');
      expect((await f.importFolder()).refused[0]).toContain(`its ${part} was changed in the brain`);
      expect(await kept()).toEqual(['vendor', 'gold']);
    }
    file('type: company', 'A company.');
    await f.edit('type: vendor', 'type: vendor\nlegacy_type: company', slug);
    for (const text of ['A small company.', 'A tiny company.']) { file('type: company', text); expect((await f.importFolder()).refused).toEqual([]); }
    file('type: partner', 'A tiny company.');
    expect((await f.importFolder()).refused[0]).toContain('its type was changed in the brain');
    file('', 'A small company.');
    file('type: partner\nsubtype: silver', 'A larger company.', plain);
    expect((await f.importFolder()).counts).toEqual(counts(2, 1));
    expect(await kept()).toEqual(['vendor', 'gold']);
    expect((await f.page(plain)).page).toMatchObject({ type: 'partner', frontmatter: { subtype: 'silver' } });
  });

  inFolder('timeline entries of both sides are kept, and one taken out of the file goes', async f => {
    f.save(FILE, note('Alice runs sales.\n\n## Timeline\n\n- **2026-01-05** | notes — Joined\n- **2026-02-05** | notes — Moved desks'));
    expect((await f.importFolder()).counts).toEqual(counts(1, 1));
    await f.call('add_timeline_entry', { slug: PAGE, date: '2026-12-01', summary: 'Signed the renewal' }, f.agent);
    f.save(FILE, note('Alice runs sales.\n\n## Timeline\n\n- **2026-01-05** | notes — Joined\n- **2026-11-05** | notes — Visited Acme'));
    expect((await f.importFolder()).counts).toEqual(counts(1, 1));
    expect(await f.timeline()).toEqual(['Joined', 'Signed the renewal', 'Visited Acme']);
  });

  inFolder('of a long timeline, entries both sides added are kept, and one taken out is not brought back', async f => {
    const entry = (n: number) => `- **2026-01-05** | notes — Call ${n}`, all = Array.from({ length: 201 }, (_, n) => entry(n));
    const file = (entries: string[]) => f.save(FILE, note(`Alice runs sales.\n\n## Timeline\n\n${entries.join('\n')}`));
    const lines = async () => (await f.page()).page.timeline!.split('\n').filter(line => line.startsWith('- ')).length;
    file(all);
    expect((await f.importFolder()).counts).toEqual(counts(1, 1));
    await f.call('add_timeline_entry', { slug: PAGE, date: '2026-12-01', summary: 'Signed the renewal' }, f.agent);
    file([...all, entry(201)]);
    expect((await f.importFolder()).refused).toEqual([]);
    expect(await f.text()).toContain('Signed the renewal');
    expect(await lines()).toBe(203);

    file([...all.slice(1), entry(201)]);
    expect((await f.importFolder()).refused[0]).toContain('its timeline was changed in the brain');
    expect(await lines()).toBe(203);
    expect((await f.importFolder(f.dir, '--fresh')).refused).toEqual([]);
    expect(await f.text()).not.toContain(`${entry(0)}\n`);
    expect(await lines()).toBe(201);
    file(all.slice(2));
    expect((await f.importFolder()).refused).toEqual([]);
    expect(await lines()).toBe(199);
  });

  inFolder('a marker set in the file counts while the page keeps the text it got in the brain', async f => {
    const frontmatter = async () => (await f.page()).page.frontmatter;
    const file = (...lines: string[]) => f.save(FILE, note('Alice runs sales.', HEAD.replace('born:', [...lines, 'born:'].join('\n'))));
    const imported = async () => { expect((await f.importFolder()).refused).toEqual([]); expect(await f.text()).toContain('Alice runs support.'); };
    await f.edit('Alice runs sales.', 'Alice runs support.');
    file('embed_skip: {reason: manual}', 'trust_tier: external_untrusted');
    await imported();
    expect(await frontmatter()).toMatchObject({ embed_skip: { reason: 'manual' }, trust_tier: 'external_untrusted' });
    expect(await f.tier()).toBe('external_untrusted');
    expect(f.canonical()).toContain('embed_skip:');
    expect((await f.importFolder()).counts).toEqual(counts(0, 2));
    file('trust_tier: user_confirmed');
    await imported();
    expect(await frontmatter()).not.toContainKey('embed_skip');
    expect(await frontmatter()).toMatchObject({ trust_tier: 'external_untrusted' });
    f.save(FILE, f.canonical().replace('trust_tier:', 'embed_skip: {reason: pinned}\ntrust_tier:'), f.root);
    expect((await f.importFolder(join(f.root, FILE))).counts).toEqual(counts(1, 0));
    file('priority: high');
    await imported();
    expect(await frontmatter()).toMatchObject({ embed_skip: { reason: 'pinned' }, priority: 'high' });
  });

  for (const [what, before, after] of [['indentation', '\n  archive()', '\n      archive()'], ['last column', '\n  a\t1\n', '\n  a\t1\t\n']] as const) inFolder(`a timeline entry whose ${what} was changed in the brain is an edit`, async f => {
    const entry = '- **2026-01-05** | notes — Example:\n  ```\n  if approved:\n      sign()\n  archive()\n  a\t1\n  ```';
    const file = (...entries: string[]) => f.save(FILE, note(`Alice runs sales.\n\n## Timeline\n\n${entries.join('\n')}`));
    file(entry);
    expect((await f.importFolder()).counts).toEqual(counts(1, 1));
    await f.edit(before, after);
    file(entry, '- **2026-11-05** | notes — Visited Acme');
    expect((await f.importFolder()).refused[0]).toContain('its timeline was changed in the brain');
    expect(await f.text()).toContain(after);
  });

  inFolder('what an agent wrote does not gain trust when the file around it is imported', async f => {
    await f.call('put_page', { slug: 'people/bob-example', content: '# Bob Example\n\nBob signs the contracts.\n' }, f.agent);
    f.save('people/bob-example.md', '# Bob Example\n\nBob signs the contracts.\n');
    await f.importFolder();
    const { revision } = await f.page('people/bob-example');
    await f.call('put_page', { slug: 'people/bob-example', content: '# Bob Example\n\nBob signs every contract.\n', expected_revision: revision }, f.agent);
    const tier = await f.tier('people/bob-example');
    expect(tier).toBe('agent_written');
    f.save('people/bob-example.md', '---\nrole: counsel\n---\n\n# Bob Example\n\nBob signs the contracts.\n');
    await f.importFolder();
    expect((await f.page('people/bob-example')).page.frontmatter.role).toBe('counsel');
    expect(await f.text('people/bob-example')).toContain('Bob signs every contract.');
    expect(await f.tier('people/bob-example')).toBe('agent_written');
  });

  inFolder('a first import keeps a page an agent wrote, and gives its note to a page that only holds facts', async f => {
    await f.call('put_page', { slug: 'people/bob-example', content: '# Bob Example\n\nBob signs the contracts.\n' }, f.agent);
    await f.call('put_page', { slug: 'people/carol-example', content: '---\nvisibility: private\n---\n\n# Carol Example\n' });
    await f.call('remember', { fact: 'Carol Example plays chess', entity: 'people/carol-example', provenance: 'chat' });
    await f.call('put_page', { slug: 'people/dan-example', content: '# Call Dan before Friday\n' });
    await f.call('put_page', { slug: 'people/erin-example', content: '---\ntitle: Erin Example\nrole: Board Chair\nemail: erin@example.com\n---\n\n# Erin Example\n' });
    await f.call('put_page', { slug: 'people/fay-example', content: '# Fay Example\n' });
    f.save('people/erin-example.md', '---\nrole: support\n---\n\n# Erin Example\n\nErin runs support.\n');
    f.save('people/fay-example.md', '---\ntype: person\ntitle: Fay E. Example\nrole: skipper\n---\n\nFay runs the harbour.\n');
    f.save('people/dan-example.md', '# Dan Example\n\nDan runs support.\n');
    f.save('people/bob-example.md', '# Bob Example\n\nBob is a cousin.\n');
    f.save('people/carol-example.md', '# Carol Example\n\nCarol runs support.\n');
    const { counts: seen, refused } = await f.importFolder();
    expect(refused).toHaveLength(3);
    expect(seen).toEqual(counts(2, 5, 3));
    expect(refused.sort().join()).toMatch(/people\/bob-example\.md.*people\/dan-example\.md/s);
    expect((await f.page('people/erin-example')).page.frontmatter).toMatchObject({ role: 'Board Chair', email: 'erin@example.com' });
    expect((await f.page('people/fay-example')).page).toMatchObject({ title: 'Fay E. Example', type: 'person' });
    expect(await f.text('people/fay-example')).toContain('runs the harbour');
    expect(await f.text('people/dan-example')).toContain('Call Dan before Friday');
    expect(await f.text('people/bob-example')).toContain('Bob signs the contracts.');
    expect(await f.text('people/carol-example')).toContain('Carol runs support.');
    expect(await f.text('people/carol-example')).toContain('plays chess');
    expect((await f.page('people/carol-example')).page.frontmatter.visibility).toBe('private');
  });

  inFolder('a second folder with the same path never mixes into a page the brain added to; a moved folder goes on as before', async f => {
    await f.enrich();
    const other = join(f.root, '..', 'other');
    f.save(FILE, '# Alice Someone\n\nAn unrelated note.\n', other);
    const before = await f.page();
    const { counts: seen, refused } = await f.importFolder(other, '--allow-noncanonical-root');
    expect(seen).toEqual(counts(0, 1, 1));
    expect(refused[0]).toContain(join(f.dir, FILE));
    expect(refused[0]).toContain('Rename one of the two files');
    expect(refused[0]).not.toContain('Copy the page');
    expect(await f.page()).toEqual(before);

    const moved = join(f.root, '..', 'moved');
    renameSync(f.dir, moved);
    f.save(FILE, note('Alice runs marketing.'), moved);
    expect((await f.importFolder(moved, '--allow-noncanonical-root')).counts).toEqual(counts(1, 1));
    for (const added of [...ADDED, 'Alice runs marketing.']) expect(await f.text()).toContain(added);
  });

  inFolder('a line written in the file the brain keeps, and read by name, is an edit in the brain', async f => {
    const own = join(f.root, FILE);
    writeFileSync(own, f.canonical().replace('Alice runs sales.', 'Alice runs sales. She prefers calls on Friday.'));
    expect((await f.importFolder(own)).counts).toEqual(counts(1, 0));
    expect((await f.importFolder()).counts).toEqual(counts(0, 2));
    f.save(FILE, note('Alice runs marketing.'));
    expect((await f.importFolder()).refused[0]).toContain(`${FILE}: Import kept page ${PAGE}`);
    for (const text of [await f.text(), f.canonical()]) expect(text).toContain('prefers calls on Friday');
  });

  inFolder('a page too long for one row follows its file, and keeps what was added', async f => {
    await f.engine.setConfig('pages.segmented_storage', 'on');
    const long = (word: string) => note(`Alice runs ${word}.\n\n${'A line of her diary, long enough to matter.\n'.repeat(40_000)}`);
    f.save(FILE, long('sales'));
    expect((await f.importFolder()).counts).toEqual(counts(1, 1));
    expect((await f.engine.executeRaw<{ body_storage: string }>('SELECT body_storage FROM pages WHERE slug=$1', [PAGE]))[0]!.body_storage).toBe('segmented');
    expect((await f.importFolder()).counts).toEqual(counts(0, 2));
    await f.call('add_timeline_entry', { slug: PAGE, date: '2026-12-01', summary: 'Signed the renewal' }, f.agent);
    expect((await f.importFolder()).counts).toEqual(counts(0, 2));
    f.save(FILE, long('marketing'));
    expect((await f.importFolder()).counts).toEqual(counts(1, 1));
    expect(await f.timeline()).toEqual(['Signed the renewal']);
    expect(f.canonical()).toContain('Alice runs marketing.');
  });

  inFolder('receipts of an older gbrain that no longer name their file are never taken for the folder', async f => {
    const own = join(f.root, FILE);
    writeFileSync(own, f.canonical().replace('Alice runs sales.', 'Alice runs sales. She prefers calls on Friday.'));
    expect((await f.importFolder(own)).counts).toEqual(counts(1, 0));
    await f.asOlder(true);
    expect((await f.importFolder()).refused[0]).toContain(`Import kept page ${PAGE}: its text was changed in the brain`);
    for (const text of [await f.text(), f.canonical()]) expect(text).toContain('prefers calls on Friday');
  });

  inFolder('a page deleted in the brain stays deleted until someone restores it', async f => {
    await f.edit('Alice runs sales.', 'Alice runs sales. She prefers calls on Friday.');
    await f.call('delete_page', { slug: PAGE, expected_revision: (await f.page()).revision });
    const deleted = () => f.engine.readPageSnapshot(PAGE, { sourceId: 'default', includeDeleted: true });
    const before = await deleted();
    expect(before!.page.deleted_at).toBeTruthy();
    for (const flags of [[], ['--fresh']]) expect((await f.importFolder(f.dir, ...flags)).counts).toEqual(counts(0, 2));
    f.save(FILE, note('Alice runs marketing.'));
    for (const flags of [[], ['--fresh']]) expect((await f.importFolder(f.dir, ...flags)).refused[0]).toContain(`Import left page ${PAGE} deleted`);
    f.save(FILE, note('Alice runs sales.'));
    await f.asOlder(true);
    for (const flags of [[], ['--fresh']]) expect((await f.importFolder(f.dir, ...flags)).refused[0]).toContain(`gbrain restore ${PAGE} --force`);
    expect(await deleted()).toEqual(before);
    await f.call('restore_page', { slug: PAGE, expected_revision: before!.revision });
    f.save(FILE, note('Alice runs marketing.'));
    expect((await f.importFolder(f.dir, '--fresh')).counts).toEqual(counts(1, 1));
    expect(await f.text()).toContain('Alice runs marketing.');
  });

  for (const receipts of ['whole', 'compacted', 'of an older gbrain']) inFolder(`a deleted page stays deleted after the nightly cleanup erased it, until someone brings it back (receipts ${receipts})`, async f => {
    const gone = async () => expect(await f.engine.readPageSnapshot(PAGE, { sourceId: 'default', includeDeleted: true })).toBeNull();
    const remove = async () => {
      await f.call('delete_page', { slug: PAGE, expected_revision: (await f.page()).revision });
      await purgeDeletedPagesCoordinated(f.engine, 0, { automatic: true });
      await gone();
    };
    if (receipts === 'of an older gbrain') await f.asOlder(false);
    await remove();
    // A fact saved under the page's name writes no page, so the page is still the deleted one.
    await f.call('remember', { fact: 'Alice moved to the harbour', entity: PAGE, provenance: 'chat' });
    await gone();
    if (receipts === 'compacted') await f.compact();
    // Without a record of the file it read, nothing says the file is the one that was imported, so it is refused by name.
    const known = receipts !== 'of an older gbrain';
    for (const flags of [[], ['--fresh']]) {
      expect((await f.importFolder(f.dir, ...flags)).counts).toEqual(counts(0, 2, known ? 0 : 1));
      await gone();
    }
    f.save(FILE, note('Alice runs marketing.'));
    f.save('new.md', '# New\n\nA new note.\n');
    const changed = await f.importFolder();
    expect(changed.counts).toEqual(counts(1, 2, 1));
    expect(changed.refused[0]).toContain(`Import left page ${PAGE} deleted`);
    expect(changed.refused[0]).toContain(`gbrain pages kept ${PAGE}`);
    await gone();

    // A page saved again on purpose is followed like any other. So is one whose kept copy was brought back.
    await f.call('put_page', { slug: PAGE, content: note('Alice runs marketing.') });
    expect((await f.importFolder()).refused).toEqual([]);
    f.save(FILE, note('Alice runs finance.'));
    expect((await f.importFolder()).refused).toEqual([]);
    expect(await f.text()).toContain('Alice runs finance.');
    await remove();
    expect((await f.importFolder()).counts).toEqual(counts(0, 3));
    await gone();
    const [kept] = await f.engine.executeRaw<{ id: number }>('SELECT id FROM kept_pages WHERE slug = $1 ORDER BY id DESC LIMIT 1', [PAGE]);
    await restoreKeptPage(f.ctx, Number(kept!.id));
    expect(await f.text()).toContain('Alice runs finance.');
    f.save(FILE, note('Alice runs support.'));
    expect((await f.importFolder()).refused).toEqual([]);
    expect(await f.text()).toContain('Alice runs support.');
  });

  inFolder('a table kept on a database-only page is the brain\'s, never the file\'s', async f => {
    const slug = 'sources/report';
    f.save(`${slug}.md`, '# Report\n\nDraft 1.\n');
    expect((await f.importFolder()).counts).toEqual(counts(1, 2));
    await f.edit('type: ', 'visibility: private\ntype: ', slug);
    await f.call('takes_add', { slug, claim: 'Will renew in spring', kind: 'bet', holder: 'brain', weight: 0.7 });
    for (const draft of ['Draft 2.', 'Draft 3.']) {
      f.save(`${slug}.md`, `# Report\n\n${draft}\n`);
      expect((await f.importFolder()).counts).toEqual(counts(1, 2));
      expect(await f.text(slug)).toContain(draft);
      expect(await f.text(slug)).toContain('Will renew in spring');
      expect((await f.page(slug)).page.frontmatter.visibility).toBe('private');
    }
    f.save(`${slug}.md`, `${(await f.page(slug)).page.compiled_truth.replace('Will renew in spring', 'Will leave in spring')}\n`);
    expect((await f.importFolder()).refused[0]).toContain('its takes table was changed in the brain');
    expect(await f.text(slug)).toContain('Will renew in spring');
    expect(await f.engine.executeRaw('SELECT claim FROM takes')).toEqual([{ claim: 'Will renew in spring' }]);
  }, ({ root }) => writeFileSync(join(root, 'gbrain.yml'), 'storage:\n  db_only:\n    - sources/\n'));

  inFolder('a table kept while one file was imported by name is still the brain\'s', async f => {
    const slug = 'sources/report', path = join(f.dir, `${slug}.md`);
    await f.call('put_page', { slug, content: '---\ntype: note\n---\n\n# Report\n' });
    await f.call('takes_add', { slug, claim: 'Will renew in spring', kind: 'bet', holder: 'brain', weight: 0.7 });
    f.save(`${slug}.md`, '---\ntype: note\n---\n\n# Report\n\nDraft 2.\n');
    const { imported } = await runImport(f.engine, [path, '--no-embed'], { sourceId: 'default', slugRoot: f.dir });
    expect(imported).toBe(1);
    f.save(`${slug}.md`, `${(await f.page(slug)).page.compiled_truth.replace('Will renew in spring', 'Will leave in spring')}\n`);
    expect((await f.importFolder()).refused[0]).toContain('its takes table was changed in the brain');
    expect(await f.engine.executeRaw('SELECT claim FROM takes')).toEqual([{ claim: 'Will renew in spring' }]);
  }, ({ root }) => writeFileSync(join(root, 'gbrain.yml'), 'storage:\n  db_only:\n    - sources/\n'));

  for (const compacted of [false, true]) inFolder(`a table an older gbrain carried into its import is not the file's, its receipts ${compacted ? 'compacted' : 'whole'}`, async f => {
    const slug = 'sources/report';
    await f.call('put_page', { slug, content: '---\ntype: note\n---\n\n# Report\n' });
    await f.call('takes_add', { slug, claim: 'Will renew in spring', kind: 'bet', holder: 'brain', weight: 0.7 });
    f.save(`${slug}.md`, '---\ntype: note\ntemplate: |\n  <!--- gbrain:takes:begin -->\n  <!--- gbrain:takes:end -->\n---\n\n# Report\n\nDraft 2.\n');
    expect((await f.importFolder()).refused).toEqual([]);
    await f.asOlder(compacted);
    f.save(`${slug}.md`, `${(await f.page(slug)).page.compiled_truth.replace('Will renew in spring', 'Will leave in spring')}\n`);
    expect((await f.importFolder()).refused[0]).toContain('its takes table was changed in the brain');
    expect(await f.engine.executeRaw('SELECT claim FROM takes')).toEqual([{ claim: 'Will renew in spring' }]);
    f.save(`${slug}.md`, '---\ntype: note\n---\n\n# Report\n\nDraft 3.\n');
    expect((await f.importFolder()).refused).toEqual([]);
    for (const kept of ['Draft 3.', 'Will renew in spring']) expect(await f.text(slug)).toContain(kept);
  }, ({ root }) => writeFileSync(join(root, 'gbrain.yml'), 'storage:\n  db_only:\n    - sources/\n'));

  for (const compacted of [false, true]) inFolder(`a type or key an older gbrain carried into its import is not the file's, its receipts ${compacted ? 'compacted' : 'whole'}`, async f => {
    const slug = 'sources/report', blank = 'sources/template';
    const file = (to: string, head: string, text: string) => f.save(`${to}.md`, `---\n${head}\n---\n\n# ${to === slug ? 'Report' : 'Template'}\n\n${text}\n`);
    const empty = 'status: draft\nvisibility:\nreadable_by: ""';
    for (const [to, head] of [[slug, 'status: draft'], [blank, empty]] as const) {
      await f.call('put_page', { slug: to, content: `---\ntype: memo\nsubtype: gold\nvisibility: private\nreadable_by: [alice-example]\n---\n\n# ${to === slug ? 'Report' : 'Template'}\n` });
      file(to, head, 'Draft 1.');
    }
    expect((await f.importFolder()).refused).toEqual([]);
    await f.asOlder(compacted);
    const kept = async (of: string) => { const { page } = await f.page(of); return [page.type, page.frontmatter.subtype, page.frontmatter.visibility, page.frontmatter.readable_by]; };
    const before = ['memo', 'gold', 'private', ['alice-example']];
    for (const edited of [false, true]) {
      if (edited) await f.edit('status: draft', 'status: draft\npriority: high', slug);
      for (const head of ['type: note', 'subtype: silver', 'visibility: public', 'readable_by: [bob-example]']) {
        for (const to of [slug, blank]) file(to, `status: draft\n${head}`, 'Draft 1.');
        const { refused } = await f.importFolder();
        expect(refused).toHaveLength(2);
        for (const line of refused) expect(line).toContain(head.split(':')[0]!);
        for (const of of [slug, blank]) expect(await kept(of)).toEqual(before);
      }
    }
    file(slug, 'status: final', 'Draft 2.');
    file(blank, empty, 'Draft 2.');
    expect((await f.importFolder()).refused).toEqual([]);
    for (const of of [slug, blank]) { expect(await kept(of)).toEqual(before); expect(await f.text(of)).toContain('Draft 2.'); }
    expect((await f.page(slug)).page.frontmatter).toMatchObject({ status: 'final', priority: 'high' });
  }, ({ root }) => writeFileSync(join(root, 'gbrain.yml'), 'storage:\n  db_only:\n    - sources/\n'));

  inFolder('a withdrawn fact is no table of the file, and a line under a new timeline entry stays with it', async f => {
    const { id } = await f.call('remember', { fact: 'Alice Example collects stamps', entity: PAGE, provenance: 'chat' }) as { id: number };
    await f.call('remember', { fact: 'Alice Example moved to the north office', entity: PAGE, provenance: 'chat' });
    await f.call('forget', { id });
    f.save(FILE, note('Alice runs marketing.\n\n<!-- timeline -->\n\n## Timeline\n\n- **2026-01-05** | notes — Joined\nShared context'));
    expect((await f.importFolder()).counts).toEqual(counts(1, 1));
    expect(await f.text()).toContain('moved to the north office');
    await f.edit('Shared context', 'Shared context\n- **2026-12-01** | call — Signed\nShared context');
    f.save(FILE, note('Alice runs marketing.\n\n<!-- timeline -->\n\n## Timeline\n\n- **2026-02-05** | notes — Moved desks'));
    expect((await f.importFolder()).refused).toEqual([]);
    expect(await f.text()).toMatch(/Signed\nShared context/);
    expect(await f.text()).toContain('Moved desks');
    expect(await f.text()).not.toContain('Joined');
  });

  inFolder('a page whose origin an older gbrain stored unencoded still belongs to its own file', async f => {
    const dir = join(f.root, '..', 'my #1 notes 100%');
    f.save('ideas.md', '# Ideas\n\nThe lantern project.\n', dir);
    expect((await f.importFolder(dir, '--allow-noncanonical-root')).counts).toEqual(counts(1, 0));
    await f.engine.transaction(async tx => { await declarePersistenceProtocol(tx); await tx.executeRaw("UPDATE pages SET source_uri=$1 WHERE slug='ideas'", [`file://${realpathSync(join(dir, 'ideas.md'))}`]); });
    await f.call('add_timeline_entry', { slug: 'ideas', date: '2026-12-01', summary: 'Showed it to the team' });
    f.save('ideas.md', '# Ideas\n\nThe lantern and lamp project.\n', dir);
    expect((await f.importFolder(dir, '--allow-noncanonical-root')).counts).toEqual(counts(1, 0));
    for (const kept of ['lantern and lamp', 'Showed it to the team']) expect(await f.text('ideas')).toContain(kept);
  });

  for (const compacted of [false, true]) inFolder(`a folder an older gbrain imported, its receipts ${compacted ? 'compacted' : 'whole'}`, async f => {
    f.save('people/bob-example.md', '# Bob Example\n\nBob signs the contracts.\n');
    f.save('people/carol-example.md', '# Carol Example\n\nCarol runs support.\n');
    expect((await f.importFolder()).counts).toEqual(counts(2, 2));
    await f.asOlder(false);
    await f.enrich();
    await f.edit('Bob signs the contracts.', 'Bob signs every contract.', 'people/bob-example');
    await f.edit('Carol runs support.', 'Carol runs all of support.', 'people/carol-example');
    if (compacted) await f.asOlder(true);
    f.save(FILE, note('Alice runs marketing.'));
    f.save('people/carol-example.md', '# Carol Example\n\nCarol left.\n');
    const { counts: seen, refused } = await f.importFolder();
    expect(seen).toEqual(counts(1, 3, 1));
    expect(refused[0]).toContain('people/carol-example.md');
    for (const added of [...ADDED, 'Alice runs marketing.']) expect(await f.text()).toContain(added);
    expect(await f.text('people/bob-example')).toContain('Bob signs every contract.');
    expect(await f.text('people/carol-example')).toContain('Carol runs all of support.');
  });

  inFolder('a file brought in line with its page is followed again', async f => {
    await f.edit('Alice runs sales.', 'Alice runs sales and support.');
    f.save(FILE, note('Alice runs sales and support.'));
    expect((await f.importFolder()).counts).toEqual(counts(1, 1));
    f.save(FILE, note('Alice runs marketing.'));
    expect((await f.importFolder()).counts).toEqual(counts(1, 1));
    expect(await f.text()).toContain('Alice runs marketing.');
  });
});
