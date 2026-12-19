/**
 * Rust `macro_rules!` definitions, unions and `extern` blocks get their own chunks. `macro_definition`, `union_item`
 * and `foreign_mod_item` were missing from the Rust TOP_LEVEL_TYPES, so in any file with a recognized item (a
 * function, a struct, a `use`) they reached no chunk: a macro or a union was neither searchable nor found by code-def,
 * and the signatures of an `extern "C"` block were not searchable.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { importCodeFile } from '../../src/core/import-file.ts';
import { chunkCodeText, chunkerStamp, GRAMMAR_REVISIONS, stripChunkHeader } from '../../src/core/chunkers/code.ts';
import { grammarOnlyDrift } from '../../src/core/sync-cost-gate.ts';
import { findCodeDef } from '../../src/commands/code-def.ts';

const PATH = 'src/ledger.rs';
const SOURCE = `macro_rules! cents {
    ($e:expr) => { $e * 100 };
}

pub union Amount {
    cents: u64,
    euros: f64,
}

extern "C" {
    fn ledger_total(count: usize) -> u64;
}

pub fn total(count: usize) -> u64 {
    cents!(count as u64)
}
`;

describe('Rust macros, unions and extern blocks get their own chunks', () => {
  test('a macro_rules! definition, a union and an extern block beside a function', async () => {
    const chunks = await chunkCodeText(SOURCE, PATH);
    expect(chunks.map(c => [c.metadata.symbolType, c.metadata.symbolName, c.metadata.startLine, c.metadata.endLine])).toEqual([
      ['macro definition', 'cents', 1, 3],
      ['union item', 'Amount', 5, 8],
      ['foreign mod item', null, 10, 12],
      ['function', 'total', 14, 16],
    ]);
    expect(stripChunkHeader(chunks[2]!.text)).toContain('fn ledger_total(count: usize) -> u64;');
  });

  test('the rust grammar revision re-chunks Rust files only', () => {
    expect(GRAMMAR_REVISIONS.rust).toBe(1);
    expect(grammarOnlyDrift('8;lua=1;typescript=2;tsx=2;javascript=2;python=2;ruby=2;elixir=1', chunkerStamp())).toEqual(new Set(['rust']));
  });
});

describe('search and code-def on an imported Rust file', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await importCodeFile(engine, PATH, SOURCE, { noEmbed: true });
  }, 60_000);

  afterAll(async () => { await engine.disconnect(); });

  test('code-def finds the macro and the union', async () => {
    const def = async (name: string) => (await findCodeDef(engine, name, { allSources: true })).map(r => [r.symbol_type, r.start_line]);
    expect(await def('cents')).toEqual([['macro definition', 1]]);
    expect(await def('Amount')).toEqual([['union item', 5]]);
  });

  test('keyword search finds a signature of the extern block', async () => {
    expect((await engine.searchKeyword('ledger_total', { limit: 5 })).length).toBeGreaterThan(0);
  });
});
