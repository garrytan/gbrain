/**
 * #13720: the brain's own file of a page may hold text gbrain has not read, typed there by hand. It exists nowhere else, so
 * an import from outside the brain's folder is refused for that file, by name, and the other files import.
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { runImport } from '../src/commands/import.ts';
import { managedBrain, type ManagedBrain } from './helpers/managed-brain.ts';
import { testBackends } from './helpers/test-backends.ts';

const FILE = 'alice-example.md';
const PAGE = 'alice-example';
const NOTE = '# Alice Example\n\nAlice runs sales.\n';
const TYPED = 'She prefers calls on Friday.';

function folder({ engine, root }: ManagedBrain) {
  const dir = join(root, '..', 'notes');
  const save = (path: string, text: string, to = dir) => { mkdirSync(dirname(join(to, path)), { recursive: true }); writeFileSync(join(to, path), text); };
  const own = (path = FILE) => readFileSync(join(root, path), 'utf8');
  return { engine, root, dir, save, own,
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
});
