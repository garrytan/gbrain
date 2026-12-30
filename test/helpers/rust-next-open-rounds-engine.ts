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
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
const kinds = [...Object.keys(LEFT_OUT), 'other-tables', 'image-embeddings', 'other-embeddings'];
let engine: BrainEngine;

describe.skipIf(!PROGRAM)('a brain is copied while everybody saves', () => {
  beforeAll(async () => {
    engine = url ? new PostgresEngine() : new PGLiteEngine();
    await engine.connect((url ? { engine: 'postgres', database_url: url } : { engine: 'pglite' }) as never);
    await engine.initSchema();
    await fillBrain(engine);
    // Those can't be moved: test/helpers/rust-next-over-and-back-engine.ts.
    await engine.executeRaw('DELETE FROM access_rules');
  }, 120_000);
  afterAll(async () => { await engine?.disconnect(); rmSync(home, { recursive: true, force: true }); });

  test('whatever is changed between the rounds, and wherever one is stopped, the copy is as one that is made now', async () => {
    const { below, change } = await changesOfAnyRow(engine, Number(process.env.GBRAIN_TEST_CHANGES_SEED ?? 1));
    const killed = join(home, 'killed');
    const bringOver = (bin: string) => new BringOver(engine, bin, dir, kinds, undefined, () => undefined);
    const compared = async () => {
      const out: string[] = [];
      const open = async () => Object.create(engine, { disconnect: { value: async () => undefined } }) as BrainEngine;
      await runEngineCopy('compare', ['--to', dir, '--leave-out', kinds.join(','), '--json'], { open, bin: PROGRAM, out: l => out.push(l), err: () => undefined });
      const { ok, private_marks, differences, counts, error } = JSON.parse(out.join('\n'));
      return { ok, private_marks, differences, counts: counts?.filter((c: { postgres: number; copy: number }) => c.postgres !== c.copy), error };
    };
    const same = { ok: true, private_marks: { count: 0, first: [] }, differences: { count: 0, first: [] }, counts: [], error: undefined };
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
      expect({ ...about, said, tidied, ...await compared() }).toEqual({ ...about, said: null, tidied: '', ...same });
    }
    expect(stopped).toBeGreaterThan(0);
  }, 900_000);
});
