/**
 * `gbrain engine copy` and `gbrain engine compare` with the real engine: a made-up brain with a row of every kind, copied and held against the original.
 *
 * 1. Protects: all of a brain is in its copy, a member finds no private word there, and a copy that was cut short goes on.
 * 2. Fails when: a row or a private mark that differs on either side ends in success, or a cut-short copy ends as a whole one.
 * 3. Needs the built program: GBRAIN_TEST_RUST_NEXT_BIN is its absolute path. The brain is PGLite, or the empty database GBRAIN_TEST_COPY_DATABASE_URL names.
 * 4. Seam: the command gets an open brain. The questions to the copy run as their own processes.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runEngineCopy, SEARCH_ONLY } from '../../src/commands/engine-copy.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { fillBrain } from './brain-with-everything.ts';

const PROGRAM = process.env.GBRAIN_TEST_RUST_NEXT_BIN!;
if (!PROGRAM && process.env.GBRAIN_TEST_REQUIRE_RUST_NEXT === '1') throw new Error('GBRAIN_TEST_REQUIRE_RUST_NEXT=1 needs GBRAIN_TEST_RUST_NEXT_BIN');
const url = process.env.GBRAIN_TEST_COPY_DATABASE_URL;
const home = mkdtempSync(join(tmpdir(), 'cp-'));
const dir = join(home, 'copy');
let engine: BrainEngine;

async function run(command: 'copy' | 'compare', to: string, args: string[] = [], bin = PROGRAM) {
  const [out, err]: [string[], string[]] = [[], []];
  // The command closes the brain it opened, and this one stays open.
  const open = async () => Object.create(engine, { disconnect: { value: async () => undefined } }) as BrainEngine;
  const code = await runEngineCopy(command, ['--to', to, ...args], { open, bin, out: l => out.push(l), err: l => err.push(l) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}
/** All that `who` gets from the copy, by words alone. */
async function answer(words: string, who: string, ...flags: string[]): Promise<string> {
  const { DATABASE_URL: _a, GBRAIN_DATABASE_URL: _b, GBRAIN_RUST_NEXT_BIN: _c, GBRAIN_SOURCE: _d, ...rest } = process.env as Record<string, string>;
  const p = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', 'query', words, '--as', who, ...flags], { env: { ...rest, GBRAIN_HOME: home, GBRAIN_SEARCH_ARMS: 'keyword' }, stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(err);
  return flags.length ? out : `${out}${err}`;
}
const finds = async (words: string, who: string): Promise<string[]> => (JSON.parse(await answer(words, who, '--json')) as Array<{ slug: string; citation: { source: string } }>).map(r => `${r.citation.source}/${r.slug}`).sort();

describe.skipIf(!PROGRAM)('copying a brain into the real engine', () => {
  beforeAll(async () => {
    engine = url ? new PostgresEngine() : new PGLiteEngine();
    await engine.connect((url ? { engine: 'postgres', database_url: url } : { engine: 'pglite' }) as never);
    await engine.initSchema();
    await fillBrain(engine, 300);
  }, 300_000);
  afterAll(async () => {
    Bun.spawnSync(['pkill', '-f', dir]);
    await engine?.disconnect();
    rmSync(home, { recursive: true, force: true });
  });

  test('refuses first, and touches nothing', async () => {
    await engine.executeRaw("INSERT INTO tasks (owner_id, task_id, title) VALUES ('alice', 't1', 'Call Bob')");
    const refused = await run('copy', dir);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain('--leave-out tasks');
    expect(existsSync(dir)).toBe(false);
    await engine.executeRaw('DELETE FROM tasks');
  });

  test('a folder with something else in it needs another folder, and stays as it was', async () => {
    const other = join(home, 'other');
    mkdirSync(other);
    writeFileSync(join(other, 'notes.txt'), 'mine');
    const refused = await run('copy', other);
    expect([refused.code, refused.err]).toEqual([1, expect.stringContaining('Run the command again with a new folder.')]);
    expect(refused.err).not.toContain('What is copied so far stays');
    expect(readdirSync(other)).toEqual(['notes.txt']);
  });

  test('a copy that is cut short isn\'t one, and goes on to the end', async () => {
    const cut = join(home, 'cut.sh');
    // The first line goes on at once: the engine answers it before the rest is sent.
    writeFileSync(cut, `#!/bin/sh\nif [ "$1" = copy ]; then { IFS= read -r first; printf '%s\\n' "$first"; head -n 250; } | "${PROGRAM}" copy "$2"; else exec "${PROGRAM}" "$@"; fi\n`);
    chmodSync(cut, 0o755);
    const short = await run('copy', dir, [], cut);
    expect([short.code, short.err]).toEqual([1, expect.stringContaining('the other side stopped before the end')]);
    expect((await run('compare', dir)).err).toContain('was stopped before its end');
    const rest = await run('copy', dir);
    expect(rest.err).toMatch(/Going on after row [1-9]/);
    expect([rest.code, rest.out]).toEqual([0, expect.stringContaining('Everything is there.')]);
    // Nobody may take it for a moved brain.
    expect(rest.out.split('\n').at(-1)).toBe(SEARCH_ONLY);
    const again = await run('copy', dir, ['--json']);
    expect(JSON.parse(again.out)).toMatchObject({ ok: true, search_only: SEARCH_ONLY, private_marks: { count: 0 }, differences: { count: 0 }, hidden_only_here: { count: 0 } });
  }, 120_000);

  test('a member finds what is open in Postgres, and no private word', async () => {
    mkdirSync(join(home, '.gbrain'));
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'rust-next', database_path: dir, rust_next_bin: PROGRAM }));
    expect(await finds('lighthouse', 'alice')).toContain('default/meetings/secret');
    expect(await finds('submarine', 'alice')).toEqual(['default/notes/labelled']);
    for (const words of ['lighthouse', 'submarine', 'quietly']) expect({ words, found: await finds(words, 'bob') }).toEqual({ words, found: [] });
    // Postgres shows Bob no private page in his own source either.
    for (const words of ['payroll', 'leave']) expect({ words, found: await finds(words, 'bob') }).toEqual({ words, found: [] });
    // What Postgres shows nobody, the owner doesn't find either: what waits to be made again, passages of an older text, what came from outside.
    for (const who of ['alice', 'bob']) for (const words of ['windmill', 'orchard', 'sextant', 'marzipan']) expect({ who, words, found: await finds(words, who) }).toEqual({ who, words, found: [] });
    const shown = await answer('Alice works', 'alice');
    expect(shown).toContain('Alice works at Widget');
    for (const word of ['zeppelin', 'sank', 'swam', 'harpoon', 'kite']) expect(shown).not.toContain(word);
    expect(await finds('payroll', 'alice')).toEqual(['work/notes/salary']);
    expect(await finds('harbour cranes', 'bob')).toContain('default/companies/acme-example');
  }, 120_000);

  test('a program that isn\'t there is an answer, not a wait', async () => {
    const none = await run('compare', dir, [], join(home, 'nothing-here'));
    expect([none.code, none.err]).toEqual([1, expect.stringContaining('nothing-here')]);
  });

  const changes: Array<[string, string, string]> = [
    ['a page is private now', `UPDATE pages SET frontmatter = '{"visibility": "private"}' WHERE slug = 'companies/acme-example'`, "UPDATE pages SET frontmatter = '{}' WHERE slug = 'companies/acme-example'"],
    ['a fact is private now', "UPDATE facts SET visibility = 'private' WHERE fact = 'Somebody sails'", "UPDATE facts SET visibility = 'world' WHERE fact = 'Somebody sails'"],
    ['a source is private now', `UPDATE sources SET config = '{"private_to": "bob"}' WHERE id = 'old'`, `UPDATE sources SET config = '{"federated": true}' WHERE id = 'old'`],
    ['a version is private now', `UPDATE page_versions SET frontmatter = '{"visibility": "private"}' WHERE change_reason = 'moved'`, "UPDATE page_versions SET frontmatter = '{}' WHERE change_reason = 'moved'"],
    ['a page waits to be made again, so it is private now', "INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) SELECT 'pages', id::text, 'default', 'input_purged' FROM pages WHERE slug = 'companies/acme-example'", "DELETE FROM needs_rederive WHERE derived_id = (SELECT id::text FROM pages WHERE slug = 'companies/acme-example') AND derived_table = 'pages'"],
    ['what came from outside is shown now, and was as good as private', "UPDATE config SET value = 'label' WHERE key = 'trust.read_policy'", "UPDATE config SET value = 'filter' WHERE key = 'trust.read_policy'"],
    ['a version whose timeline is empty now', "UPDATE page_versions SET timeline = '' WHERE change_reason = 'moved'", "UPDATE page_versions SET timeline = NULL WHERE change_reason = 'moved'"],
    ['a word in a page', "UPDATE pages SET compiled_truth = replace(compiled_truth, 'Note 77.', 'Note 78.') WHERE slug = 'many/77'", "UPDATE pages SET compiled_truth = replace(compiled_truth, 'Note 78.', 'Note 77.') WHERE slug = 'many/77'"],
    ['a take', 'UPDATE takes SET weight = 0.36 WHERE row_num = 2', 'UPDATE takes SET weight = 0.35 WHERE row_num = 2'],
    ['a new tag', "INSERT INTO tags (page_id, tag) SELECT id, 'new' FROM pages WHERE slug = 'many/5'", "DELETE FROM tags WHERE tag = 'new'"],
    ['a new page', "INSERT INTO pages (source_id, slug, type, title, compiled_truth) VALUES ('default', 'notes/new', 'note', 'New', 'x')", "DELETE FROM pages WHERE slug = 'notes/new'"],
    ['a link is gone', "UPDATE links SET link_type = 'mentions2' WHERE link_type = 'employs'", "UPDATE links SET link_type = 'employs' WHERE link_type = 'mentions2'"],
    ['a timeline entry', "UPDATE timeline_entries SET summary = 'Met Bob.' WHERE summary = 'Met Alice.'", "UPDATE timeline_entries SET summary = 'Met Alice.' WHERE summary = 'Met Bob.'"],
    ['a new withdrawal', "INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash) VALUES ('default', 'world', 'x', 'ee55')", "DELETE FROM fact_withdrawals WHERE fact_hash = 'ee55'"],
  ];
  test('every change on the other side ends in an error, private marks first', async () => {
    await engine.executeRaw("SET session_replication_role = 'replica'");
    for (const [what, change, back] of changes) {
      await engine.executeRaw(change);
      const found = await run('compare', dir, ['--json']);
      const { ok, private_marks, differences } = JSON.parse(found.out) as { ok: boolean; private_marks: { count: number; first: unknown[] }; differences: { count: number } };
      expect({ what, code: found.code, ok }).toEqual({ what, code: 1, ok: false });
      if (what.includes('private') || what.includes('withdrawal')) expect({ what, marks: private_marks.count > 0 }).toEqual({ what, marks: true });
      else expect({ what, marks: private_marks.first }).toEqual({ what, marks: [] });
      expect(private_marks.count + differences.count).toBeGreaterThan(0);
      await engine.executeRaw(back);
    }
    expect((await run('compare', dir)).code).toBe(0);
  }, 300_000);

  test('says at the top of its help that the copy can only be searched', async () => {
    const lines: string[] = [];
    expect(await runEngineCopy('copy', ['--help'], { out: l => lines.push(l) })).toBe(0);
    expect(lines.join('\n').startsWith(SEARCH_ONLY)).toBe(true);
  });
});
