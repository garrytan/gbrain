/**
 * #13720: the brain's own file of a page may hold text gbrain has not read, typed there by hand. It exists nowhere else, so
 * an import from outside the brain's folder is refused for that file, by name, and the other files import.
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { serializePageToMarkdown } from '../src/core/markdown.ts';
import { operationsByName } from '../src/core/operations.ts';
import { runImport } from '../src/commands/import.ts';
import { managedBrain, type ManagedBrain } from './helpers/managed-brain.ts';
import { testBackends } from './helpers/test-backends.ts';

const FILE = 'alice-example.md';
const PAGE = 'alice-example';
const NOTE = '# Alice Example\n\nAlice runs sales.\n';
const TYPED = 'She prefers calls on Friday.';

function folder({ engine, root, ctx }: ManagedBrain) {
  const dir = join(root, '..', 'notes');
  const save = (path: string, text: string, to = dir) => { mkdirSync(dirname(join(to, path)), { recursive: true }); writeFileSync(join(to, path), text); };
  const own = (path = FILE) => readFileSync(join(root, path), 'utf8');
  return { engine, root, ctx, dir, save, own,
    text: async (slug = PAGE) => (await engine.readPageSnapshot(slug, { sourceId: 'default' }))?.page.compiled_truth,
    run: async (path = dir, ...flags: string[]) => {
      const { imported, skipped, errors, failures } = await runImport(engine, [path, '--no-embed', ...flags], { sourceId: 'default' });
      return { counts: { imported, skipped, errors }, refused: failures.map(failure => failure.error) };
    },
    type: () => { const typed = `${own().trimEnd()}\n\n${TYPED}\n`; writeFileSync(join(root, FILE), typed); return typed; } };
}

for (const backend of testBackends()) describe(`a file of the brain that gbrain has not read (${backend})`, () => {
  const brain = (name: string, run: (f: ReturnType<typeof folder>) => Promise<void>, git = false) => test(name, () => managedBrain(async managed => {
    const f = folder(managed);
    f.save(FILE, NOTE);
    f.save('companies/acme-example.md', '# Acme Example\n\nA company.\n');
    expect((await f.run()).counts).toEqual({ imported: 2, skipped: 0, errors: 0 });
    await run(f);
  }, { ...(backend === 'postgres' ? { databaseUrl: process.env.DATABASE_URL } : {}), ...(git ? { setup: ({ root }: { root: string }) => { execFileSync('git', ['init', '-q'], { cwd: root }); } } : {}) }), 240_000);

  for (const git of [false, true]) brain(`keeps a typed line, whatever is imported over it, with ${git ? 'a' : 'no'} Git checkout`, async f => {
    const typed = f.type();
    f.save('companies/acme-example.md', '# Acme Example\n\nA larger company.\n');
    const first = await f.run();
    expect(first.counts).toEqual({ imported: 1, skipped: 1, errors: 1 });
    expect(first.refused[0]).toContain(`${join(f.root, FILE)} holds text gbrain has not read`);
    expect(await f.text('companies/acme-example')).toContain('A larger company.');
    for (const args of [[f.dir, '--fresh'], [join(f.dir, FILE)]]) {
      expect((await f.run(...args as [string])).counts.errors).toBe(1);
      expect(f.own()).toBe(typed);
    }
    f.save(FILE, NOTE.replace('sales', 'marketing'));
    expect((await f.run()).counts.errors).toBe(1);
    expect(f.own()).toBe(typed);
    f.save(FILE, NOTE);

    expect((await f.run(join(f.root, FILE))).counts).toEqual({ imported: 1, skipped: 0, errors: 0 });
    expect((await f.run()).counts).toEqual({ imported: 0, skipped: 2, errors: 0 });
    expect(await f.text()).toContain(TYPED);
    expect(f.own()).toContain(TYPED);
  }, git);

  brain('keeps a date or trust label typed into the frontmatter', async f => {
    f.save(FILE, NOTE.replace('#', '---\ncaptured_at: 2020-01-01\n---\n\n#'));
    expect((await f.run()).refused).toEqual([]);
    const written = f.own();
    for (const [typed, n] of [["captured_at: '2018-07-04'", 1], ["ingested_at: '2019-05-01T00:00:00Z'", 2], ['trust_tier: external', 3]] as const) {
      const file = written.replace(/^---\n([^]*?)\n---\n/, (_, head: string) => `---\n${[...head.split('\n').filter(line => !line.startsWith(typed.split(':')[0]!)), typed].join('\n')}\n---\n`);
      f.save(FILE, file, f.root);
      f.save(FILE, NOTE.replace('sales', `office ${n}`));
      for (const flags of [[], ['--fresh']]) expect((await f.run(f.dir, ...flags)).refused[0]).toContain(`gbrain import ${join(f.root, FILE)} --source default`);
      expect(f.own()).toBe(file);
    }
    f.save(FILE, written, f.root);
    expect((await f.run()).refused).toEqual([]);
  });

  const withLine = (file: string, line: string) => file.startsWith('---\n') ? file.replace(/^---\n/, `---\n${line}\n`) : `---\n${line}\n---\n\n${file}`;
  brain('keeps a frontmatter key typed without a value, or with one that YAML reads as a comment', async f => {
    const written = f.own();
    f.save(FILE, NOTE.replace('sales', 'marketing'));
    for (const typed of ['ticket: #1234', 'my_note: ""', 'my_flag: null', 'visibility:']) {
      f.save(FILE, withLine(written, typed), f.root);
      for (const flags of [[], ['--fresh']]) expect((await f.run(f.dir, ...flags)).refused[0] ?? typed).toContain('holds text gbrain has not read');
      expect(f.own()).toBe(withLine(written, typed));
    }
  });

  brain('keeps a marker typed into the frontmatter', async f => {
    const written = f.own();
    f.save(FILE, NOTE.replace('sales', 'marketing'));
    for (const typed of ['embed_skip: true', 'embed_skip:', 'embed_skip: {reason: manual}', 'quarantine: {reason: manual}', 'content_flag: {reason: manual}', 'atoms_scan_hash: abc', 'trust_tier:']) {
      f.save(FILE, withLine(written, typed), f.root);
      for (const flags of [[], ['--fresh']]) expect((await f.run(f.dir, ...flags)).refused[0] ?? typed).toContain('holds text gbrain has not read');
      expect(f.own()).toBe(withLine(written, typed));
    }
  });

  for (const [key, line] of [['trust_tier', 'trust_tier: external_untrusted'], ['embed_skip', 'embed_skip: {reason: manual}']] as const) {
    brain(`a typed ${key} is still there when the advice was followed and the folder is imported again`, async f => {
      const frontmatter = async () => (await f.engine.readPageSnapshot(PAGE, { sourceId: 'default' }))!.page.frontmatter;
      f.save(FILE, withLine(f.own(), line), f.root);
      f.save(FILE, NOTE.replace('sales', 'marketing'));
      expect((await f.run()).counts.errors).toBe(1);
      f.save(FILE, NOTE);
      expect((await f.run(join(f.root, FILE))).counts.imported).toBe(1);
      expect(await frontmatter()).toContainKey(key);
      expect((await f.run()).counts).toEqual({ imported: 0, skipped: 2, errors: 0 });
      for (const [n, flags] of [[1, []], [2, []], [3, ['--fresh']]] as const) {
        f.save(FILE, NOTE.replace('sales', `office ${n}`));
        expect((await f.run(f.dir, ...flags)).refused).toEqual([]);
        expect(await f.text()).toContain(`office ${n}`);
        expect(await frontmatter()).toContainKey(key);
        expect(f.own()).toContain(`${key}:`);
      }
      f.save(FILE, f.own().split('\n').filter(text => !text.startsWith(key) && !text.startsWith('  reason')).join('\n'), f.root);
      expect((await f.run(join(f.root, FILE))).counts.imported).toBe(1);
      f.save(FILE, NOTE.replace('sales', 'office 4'));
      expect((await f.run()).refused).toEqual([]);
      expect(await frontmatter()).not.toContainKey(key);

      f.save(FILE, withLine(NOTE, line));
      expect((await f.run()).refused).toEqual([]);
      expect(await frontmatter()).toContainKey(key);
      f.save(FILE, NOTE.replace('sales', 'office 5'));
      expect((await f.run()).refused).toEqual([]);
      expect(await frontmatter()).not.toContainKey(key);
    });
  }

  brain('a marker the file states with a new text counts, whatever the brain did with the old one, and a lower trust label set in the brain stays', async f => {
    const SKIP = 'embed_skip: {reason: manual}';
    const page = async () => (await f.engine.readPageSnapshot(PAGE, { sourceId: 'default' }))!.page.frontmatter;
    const tier = async () => (await f.engine.executeRaw<{ trust_tier: string }>('SELECT trust_tier FROM pages WHERE slug = $1', [PAGE]))[0]!.trust_tier;
    const unmarked = () => f.own().split('\n').filter(text => !/^(trust_tier|embed_skip|  reason):/.test(text)).join('\n');
    const inBrain = async (...lines: string[]) => { f.save(FILE, lines.reduce(withLine, unmarked()), f.root); expect((await f.run(join(f.root, FILE))).refused).toEqual([]); };
    let n = 0;
    const inFolder = async (flags: readonly string[], ...lines: string[]) => {
      f.save(FILE, lines.reduce(withLine, NOTE.replace('sales', `office ${++n}`)));
      expect((await f.run(f.dir, ...flags)).refused).toEqual([]);
      expect(await f.text()).toContain(`office ${n}`);
    };
    for (const flags of [[], ['--fresh']]) {
      await inFolder(flags, 'trust_tier: external_untrusted', SKIP);
      for (const set of [[], ['trust_tier: user_confirmed'], ['trust_tier: tool_observed']]) {
        await inBrain(...set);
        await inFolder(flags, 'trust_tier: external_untrusted', SKIP);
        expect(await page()).toMatchObject({ trust_tier: 'external_untrusted', embed_skip: { reason: 'manual' } });
        expect(await tier()).toBe('external_untrusted');
        expect(f.own()).toContain('trust_tier: external_untrusted');
      }
      await inFolder(flags, 'trust_tier: tool_observed');
      await inBrain('trust_tier: external_untrusted');
      for (const stated of ['trust_tier: tool_observed', 'trust_tier: bogus', 'trust_tier: ""', 'trust_tier:']) {
        await inFolder(flags, stated);
        expect(await page()).toMatchObject({ trust_tier: 'external_untrusted' });
        expect(await tier()).toBe('external_untrusted');
      }
      await inBrain('trust_tier: user_confirmed');
      await inFolder(flags);
      expect(await page()).not.toContainKey('trust_tier');
    }
  });

  brain('what an agent wrote stays at its trust when the file replaces the text around it and the page is read from the file of the brain', async f => {
    const agent = { ...f.ctx, remote: true };
    const tier = async () => (await f.engine.executeRaw<{ trust_tier: string }>('SELECT trust_tier FROM pages WHERE slug = $1', [PAGE]))[0]!.trust_tier;
    for (const [n, add] of [(text: string) => withLine(text, 'nickname: Al'), (text: string) => `${text.trimEnd()}\n\n<!-- timeline -->\n\n- **2026-12-01** | Alice moved.\n`].entries()) {
      const { revision } = (await f.engine.readPageSnapshot(PAGE, { sourceId: 'default' }))!;
      await operationsByName.put_page!.handler(agent, { slug: PAGE, content: add(f.own().replace('sales', 'support').replace(/office \d/, 'support')), expected_revision: revision, request_id: randomUUID() });
      expect(await tier()).toBe('agent_written');
      for (const [m, stated] of [NOTE, withLine(NOTE, 'trust_tier: tool_observed')].entries()) {
        f.save(FILE, stated.replace('sales', `office ${n}${m}`));
        expect((await f.run(f.dir, '--fresh')).refused).toEqual([]);
        expect(await f.text()).toContain(`office ${n}${m}`);
        f.save(FILE, f.own().replace('Alice runs', 'Alice Example runs'), f.root);
        expect((await f.run(join(f.root, FILE))).counts.imported).toBe(1);
        expect(await tier()).toBe('agent_written');
      }
    }
  });

  brain('a file that an import left without a tag of its page is replaced as usual', async f => {
    f.save(FILE, `---\ntags: [north, west]\n---\n\n${NOTE}`);
    expect((await f.run()).refused).toEqual([]);
    const own = `---\ntags: [north, # the office\n  south]\n---\n\n${NOTE}`;
    f.save(FILE, own, f.root);
    expect((await f.run(join(f.root, FILE))).counts.imported).toBe(1);
    expect(f.own()).toBe(own);
    expect((await f.engine.readPageSnapshot(PAGE, { sourceId: 'default' }))!.tags.sort()).toEqual(['north', 'south', 'west']);
    f.save(FILE, NOTE.replace('sales', 'marketing'));
    expect((await f.run()).refused).toEqual([]);
    expect(await f.text()).toContain('marketing');
    for (const tag of ['north', 'south', 'west']) expect(f.own()).toContain(tag);
  });

  brain('after the advice was followed the folder imports again, whatever was typed, and what was typed is on the page or in its history', async f => {
    const TAGS = 'tags: [north, west]';
    const cases: { typed: string; key?: string; folder?: string[]; own?: string[] }[] = [
      ...["captured_at: '2018-07-04'", "ingested_at: '2019-05-01T00:00:00Z'", 'trust_tier: external_untrusted', 'embed_skip: {reason: manual}', 'quarantine: {reason: manual}',
        'content_flag: {reason: manual}', 'atoms_scan_hash: abc', 'ticket: #1234', 'my_note: ""', 'my_flag: null'].map(typed => ({ typed, key: typed.split(':')[0]! })),
      { typed: 'embed_skip: {reason: oversized}' },
      { typed: 'embed_skip:' },
      { typed: 'trust_tier:' },
      { typed: 'embed_skip: {reason: manual}', key: 'embed_skip', folder: [TAGS, 'embed_skip: {reason: manual, assessed_at: "2026-01-01T00:00:00Z"}'], own: ['tags: [north, # the office\n  south]'] },
    ];
    const pages = cases.map((c, n) => ({ ...c, slug: `cases/case-${n}`, path: `cases/case-${n}.md` }));
    const each = async (text: string) => { for (const c of pages) f.save(c.path, (c.folder ?? []).reduce(withLine, `# Case\n\nAlice runs ${text}.\n`)); };
    await each('sales');
    expect((await f.run()).refused).toEqual([]);
    for (const c of pages) {
      const plain = f.own(c.path).split('\n').filter(text => !text.startsWith(`${c.typed.split(':')[0]}:`)).join('\n');
      f.save(c.path, `${[...(c.own ?? []), c.typed].reduce(withLine, c.own ? '# Case\n\nAlice runs sales.\n' : plain).trimEnd()}\n\n${TYPED}\n`, f.root);
    }
    await each('marketing');
    expect((await f.run()).refused).toHaveLength(pages.length);
    for (const c of pages) expect((await f.run(join(f.root, c.path))).refused).toEqual([]);
    for (const [text, flags] of [['marketing', ['--fresh']], ['finance', []]] as const) {
      await each(text);
      expect((await f.run(f.dir, ...flags)).refused).toEqual([]);
      for (const c of pages) {
        expect([c.typed, await f.text(c.slug)]).toEqual([c.typed, expect.stringContaining(text)]);
        const { page } = (await f.engine.readPageSnapshot(c.slug, { sourceId: 'default' }))!;
        const saved = [page, ...await f.engine.getVersions(c.slug, { sourceId: 'default' })];
        expect([c.typed, saved.some(version => version.compiled_truth?.includes(TYPED) && (!c.key || c.key in version.frontmatter))]).toEqual([c.typed, true]);
      }
    }
  });

  brain('keeps a new note that has no page yet', async f => {
    f.save('inbox.md', '# Inbox\n\nCall the printer.\n', f.root);
    f.save('inbox.md', '# Inbox\n\nAnother inbox.\n');
    f.save('ideas.md', '# Ideas\n\nA lantern.\n');
    const { counts, refused } = await f.run();
    expect(counts).toEqual({ imported: 1, skipped: 3, errors: 1 });
    expect(refused[0]).toContain(join(f.root, 'inbox.md'));
    expect(f.own('inbox.md')).toContain('Call the printer.');
    expect(await f.text('inbox')).toBeUndefined();
  });

  brain('a file that still says what its page said before is replaced as usual', async f => {
    const before = f.own();
    f.save(FILE, NOTE.replace('sales', 'marketing'));
    expect((await f.run()).counts).toEqual({ imported: 1, skipped: 1, errors: 0 });
    writeFileSync(join(f.root, FILE), before);
    f.save(FILE, NOTE.replace('sales', 'finance'));
    expect((await f.run()).counts).toEqual({ imported: 1, skipped: 1, errors: 0 });
    expect(f.own()).toContain('finance');
  });

  brain('a file whose page is kept in the database only is replaced as usual, until someone types in it', async f => {
    const slug = 'sources/report', path = `${slug}.md`;
    f.save('gbrain.yml', 'storage:\n  db_only:\n    - sources/\n', f.root);
    const draft = (n: number) => f.save(path, `# Report\n\nDraft ${n}.\n`);
    draft(1);
    expect((await f.run()).refused).toEqual([]);
    const revise = async (change: (text: string) => string) => {
      const { page, revision } = (await f.engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      await operationsByName.put_page!.handler(f.ctx, { slug, content: change(serializePageToMarkdown(page, [])), expected_revision: revision, request_id: randomUUID() });
    };
    await revise(text => text.replace('type: ', 'visibility: private\ntype: '));
    for (const n of [2, 3]) {
      draft(n);
      expect((await f.run()).refused).toEqual([]);
      expect(await f.text(slug)).toContain(`Draft ${n}.`);
    }
    const written = f.own(path);
    for (const typed of [`${written}\n${TYPED}\n`, written.replace(/^---\n/, '---\nnickname: Friday report\n'), written.replace(/^---\n/, '---\ntags: [friday]\n'), written.replace(/^---\n/, '---\ncaptured_at: 2018-07-04\n'), `${written}\n<!-- timeline -->\n\n- **2026-12-01** | ${TYPED}\n`]) {
      expect(typed).not.toBe(written);
      f.save(path, typed, f.root);
      draft(4);
      for (const flags of [[], ['--fresh']]) expect((await f.run(f.dir, ...flags)).refused[0]).toContain('holds text gbrain has not read');
      expect(f.own(path)).toBe(typed);
    }
    f.save(path, written, f.root);
    expect((await f.run()).refused).toEqual([]);
    expect(await f.text(slug)).toContain('Draft 4.');
  });
});
