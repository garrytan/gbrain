/**
 * Swift type aliases and constants/variables declared at file level get their own chunks. `typealias_declaration` and
 * `property_declaration` were missing from the Swift TOP_LEVEL_TYPES, so in any file with a function, a type or an
 * import they reached no chunk: a `typealias` or a global `let` was neither searchable nor found by code-def.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { importCodeFile } from '../../src/core/import-file.ts';
import { chunkCodeText, chunkerStamp, GRAMMAR_REVISIONS, stripChunkHeader } from '../../src/core/chunkers/code.ts';
import { grammarOnlyDrift } from '../../src/core/sync-cost-gate.ts';
import { findCodeDef } from '../../src/commands/code-def.ts';

const PATH = 'Sources/Ledger/Ledger.swift';
const SOURCE = `import Foundation

typealias Cents = Int

let maxCents: Cents = 1_000_000_000_000

func total(_ entries: [Cents]) -> Cents {
    return entries.reduce(0, +)
}
`;

describe('Swift type aliases and constants at file level get their own chunks', () => {
  test('a type alias and a constant beside an import and a function', async () => {
    const chunks = await chunkCodeText(SOURCE, PATH);
    expect(chunks.map(c => [c.metadata.symbolType, c.metadata.symbolName, c.metadata.startLine, c.metadata.endLine])).toEqual([
      ['import', 'Foundation', 1, 1],
      ['typealias declaration', 'Cents', 3, 3],
      ['property declaration', 'maxCents', 5, 5],
      ['function', 'total', 7, 9],
    ]);
  });

  test('a run of small constants merges, as Kotlin top-level vals do', async () => {
    const source = 'import Foundation\n\nlet a = 1\nlet b = 2\nlet c = 3\n\nfunc sum() -> Int {\n    return a + b + c\n}\n';
    const chunks = await chunkCodeText(source, 'Sources/Ledger/Run.swift');
    expect(chunks.map(c => [c.metadata.symbolType, c.metadata.startLine, c.metadata.endLine])).toEqual([
      ['merged', 1, 5],
      ['function', 7, 9],
    ]);
    expect(stripChunkHeader(chunks[0]!.text)).toContain('let c = 3');
  });

  test('the swift grammar revision re-chunks Swift files only', () => {
    expect(GRAMMAR_REVISIONS.swift).toBe(1);
    expect(grammarOnlyDrift('8;lua=1;typescript=2;tsx=2;javascript=2;python=2;ruby=2;elixir=1', chunkerStamp())).toEqual(new Set(['swift']));
  });
});

describe('search and code-def on an imported Swift file', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await importCodeFile(engine, PATH, SOURCE, { noEmbed: true });
  }, 60_000);

  afterAll(async () => { await engine.disconnect(); });

  test('code-def finds the type alias and the constant', async () => {
    const def = async (name: string) => (await findCodeDef(engine, name, { allSources: true })).map(r => [r.symbol_type, r.start_line]);
    expect(await def('Cents')).toEqual([['typealias declaration', 3]]);
    expect(await def('maxCents')).toEqual([['property declaration', 5]]);
  });

  test('keyword search finds the constant', async () => {
    expect((await engine.searchKeyword('maxCents', { limit: 5 })).length).toBeGreaterThan(0);
  });
});
