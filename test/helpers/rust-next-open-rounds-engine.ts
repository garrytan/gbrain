/**
 * What `gbrain engine move` copies while everybody goes on saving, with the real engine: any row of a brain is changed between the rounds, some rounds are
 * killed, and after each of them the whole copy is held against the brain.
 *
 * 1. Protects: a copy that was brought up to date is the same as one that is made now, private marks included, however often it was stopped.
 * 2. Fails when: a change isn't noticed, something that is gone stays, or a stopped round leaves something half.
 * 3. Needs the built program: GBRAIN_TEST_RUST_NEXT_BIN is its absolute path. The brain is PGLite, or the empty database GBRAIN_TEST_COPY_DATABASE_URL names.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BringOver } from '../../src/commands/engine-bring-over.ts';
import { runEngineCopy } from '../../src/commands/engine-copy.ts';
import { LEFT_OUT } from '../../src/core/brain-copy/tables.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { fillBrain } from './brain-with-everything.ts';
import { changesOfAnyRow, type AnyChange } from './change-any-row.ts';

const PROGRAM = process.env.GBRAIN_TEST_RUST_NEXT_BIN!;
const url = process.env.GBRAIN_TEST_COPY_DATABASE_URL;
const home = mkdtempSync(join(tmpdir(), 'or-'));
const dir = join(home, 'copy');
const kinds = [...Object.keys(LEFT_OUT), 'other-tables', 'image-embeddings', 'other-embeddings', 'source-limits'];
let engine: BrainEngine;

describe.skipIf(!PROGRAM)('a brain is copied while everybody saves', () => {
  beforeAll(async () => {
    engine = url ? new PostgresEngine() : new PGLiteEngine();
    await engine.connect((url ? { engine: 'postgres', database_url: url } : { engine: 'pglite' }) as never);
    if (url) { await engine.executeRaw('DROP SCHEMA public CASCADE'); await engine.executeRaw('CREATE SCHEMA public'); }
    await engine.initSchema();
    await fillBrain(engine);
    // Those can't be moved: test/helpers/rust-next-over-and-back-engine.ts.
    await engine.executeRaw('DELETE FROM access_rules');
  }, 120_000);
  afterAll(async () => { await engine?.disconnect(); rmSync(home, { recursive: true, force: true }); });

  const compared = async (dir: string) => {
    const out: string[] = [];
    const open = async () => Object.create(engine, { disconnect: { value: async () => undefined } }) as BrainEngine;
    await runEngineCopy('compare', ['--to', dir, '--leave-out', kinds.join(','), '--json'], { open, bin: PROGRAM, out: l => out.push(l), err: () => undefined });
    const { ok, private_marks, differences, counts, error } = JSON.parse(out.join('\n'));
    return { ok, private_marks, differences, counts: counts?.filter((c: { postgres: number; copy: number }) => c.postgres !== c.copy), error };
  };
  const same = { ok: true, private_marks: { count: 0, first: [] }, differences: { count: 0, first: [] }, counts: [], error: undefined };

  test('a first copy that was stopped goes on with what is there by then, also where a new page has the name of one that it already has', async () => {
    const run = (sql: string, params: unknown[] = []) => engine.executeRaw<{ id: number }>(sql, params);
    await run("INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, content_hash, chunker_version) SELECT 'default', 'many/' || n, 'note', 'Many ' || n, 'About ' || n || '.', '', 'h', 4 FROM generate_series(1, 2600) n");
    const at = join(home, 'stopped'), half = join(home, 'half'), heard: string[] = [];
    const copying = (bin: string) => new BringOver(engine, bin, at, kinds, undefined, line => { heard.push(line); }).open();
    writeFileSync(half, `#!/bin/sh\n{ IFS= read -r first; printf '%s\\n' "$first"; head -n 2300; } | "${PROGRAM}" "$@"\n`, { mode: 0o755 });
    await expect(copying(half)).rejects.toThrow('stopped before the end');
    const last = Number(/Saved to row (\d+)/.exec(heard.join())![1]);
    const [first, second] = await run("SELECT id FROM pages WHERE slug LIKE 'many/%' AND id <= $1 ORDER BY id LIMIT 2", [last]);
    const slugOf = async (id: number) => (await engine.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE id = $1', [id]))[0]!.slug;
    const names = [await slugOf(first!.id), await slugOf(second!.id)];
    await run('DELETE FROM pages WHERE id = $1', [first!.id]);
    await run("UPDATE pages SET slug = 'many/renamed' WHERE id = $1", [second!.id]);
    for (const [i, slug] of names.entries()) await run("INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, content_hash, chunker_version, frontmatter) VALUES ('default', $1, 'note', 'New', 'Somebody else is meant.', '', 'h', 4, $2::text::jsonb)", [slug, i ? '{}' : '{"visibility": "private"}']);
    expect(await copying(PROGRAM)).toBeNull();
    expect(heard.join()).toMatch(/Going on after row \d+/);
    expect(spawnSync(PROGRAM, ['tidy-copy', at]).status).toBe(0);
    expect(await compared(at)).toEqual(same);
    const files = String(spawnSync('git', ['-C', join(at, 'files/default'), 'ls-files', ...names.map(slug => `${slug}.md`), 'many/renamed.md']).stdout).trim().split('\n');
    expect(files.sort()).toEqual([names[1], 'many/renamed'].map(slug => `${slug}.md`).sort());
    await run("DELETE FROM pages WHERE slug LIKE 'many/%'");
  }, 300_000);

  test('a comparison whose result can\'t be read is kept, and the next run takes it instead of comparing for hours again', async () => {
    const at = join(home, 'kept'), broken = join(home, 'broken'), good = join(home, 'good'), asked = join(home, 'asked'), kept = join(at, 'as-of.compared');
    writeFileSync(broken, `#!/bin/sh\nif [ "$1" = compare ]; then "${PROGRAM}" "$@" | tee "${good}" | while IFS= read -r line; do case "$line" in *differences*) echo cut;; *) printf '%s\\n' "$line";; esac; done; else exec "${PROGRAM}" "$@"; fi\n`, { mode: 0o755 });
    writeFileSync(asked, `#!/bin/sh\necho "$1" >> "${asked}.log"\nexec "${PROGRAM}" "$@"\n`, { mode: 0o755 });
    const over = (bin: string) => new BringOver(engine, bin, at, kinds, undefined, () => undefined).open();
    for (let n = 0; n < 2; n++) await expect(over(broken)).rejects.toMatchObject({ message: expect.stringContaining('the result can\'t be read'), suggestion: expect.stringContaining(kept) });
    expect(statSync(kept).mode & 0o777).toBe(0o600);
    // A gbrain that can read it.
    const last = (text: string) => text.trimEnd().split('\n').at(-1)!;
    const text = readFileSync(kept, 'utf8');
    writeFileSync(kept, text.replace(last(text), () => last(readFileSync(good, 'utf8'))));
    await engine.executeRaw("UPDATE pages SET compiled_truth = compiled_truth || ' And since.' WHERE slug = 'notes/exact'");
    expect(await over(asked)).toBeNull();
    const steps = readFileSync(`${asked}.log`, 'utf8').split('\n');
    expect([steps.includes('compare'), steps.includes('compare-some'), existsSync(kept)]).toEqual([false, true, false]);
    spawnSync(PROGRAM, ['tidy-copy', at]);
    expect(await compared(at)).toEqual(same);

    // One that was killed before it took the file away leaves it there, and it says nothing about what comes later.
    writeFileSync(kept, text.replace(last(text), () => last(readFileSync(good, 'utf8'))), { mode: 0o600 });
    const loses = join(home, 'loses');
    writeFileSync(loses, `#!/bin/sh\nif [ "$1" = change ]; then grep --line-buffered -v 'Not here' | "${PROGRAM}" "$@"; else exec "${PROGRAM}" "$@"; fi\n`, { mode: 0o755 });
    await engine.executeRaw("UPDATE pages SET compiled_truth = 'Not here.' WHERE slug = 'notes/exact'");
    for (const bin of [loses, PROGRAM]) expect((await over(bin))?.found.differences.count, bin).toBeGreaterThan(0);
  }, 300_000);

  test('whatever is changed between the rounds, and wherever one is stopped, the copy is as one that is made now', async () => {
    const { below, change } = await changesOfAnyRow(engine, Number(process.env.GBRAIN_TEST_CHANGES_SEED ?? 1));
    const killed = join(home, 'killed');
    const bringOver = (bin: string) => new BringOver(engine, bin, dir, kinds, undefined, () => undefined);
    let stopped = 0;
    for (let round = 0; round < Number(process.env.GBRAIN_TEST_ROUNDS ?? 8); round++) {
      const changes: AnyChange[] = [];
      for (let n = round && below(6); n > 0; n--) changes.push(await change());
      for (let tries = below(3); tries > 0; tries--) {
        writeFileSync(killed, `#!/bin/sh\nexec timeout -s KILL 0.0${1 + below(9)} "${PROGRAM}" "$@"\n`, { mode: 0o755 });
        await bringOver(killed).open().then(() => undefined, () => { stopped++; });
        if (below(2)) changes.push(await change());
      }
      const said = await bringOver(PROGRAM).open().then(all => all && { private_marks: all.found.private_marks, differences: all.found.differences }, async (e: Error) => {
        // This brain can't be read any more, or the copy has no place for what it says now.
        for (const { undo } of changes.reverse()) await undo?.();
        return bringOver(PROGRAM).open().then(all => all && { after: e.message, ...all.found }, (again: Error) => ({ e: e.message, again: again.message }));
      });
      const tidied = String(spawnSync(PROGRAM, ['tidy-copy', dir]).stderr);
      const about = { round, changes: changes.map(c => `${c.table}: ${c.what}`) };
      expect({ ...about, said, tidied, ...await compared(dir) }).toEqual({ ...about, said: null, tidied: '', ...same });
    }
    expect(stopped).toBeGreaterThan(0);
  }, 900_000);
});
