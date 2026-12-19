/**
 * PHP enums and constants declared at file level get their own chunks. `enum_declaration` (PHP 8.1) and
 * `const_declaration` were missing from the PHP TOP_LEVEL_TYPES, so in any file with a function, a class or an
 * interface they reached no chunk: an enum, its cases and its methods were neither searchable nor found by code-def.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { importCodeFile } from '../../src/core/import-file.ts';
import { chunkCodeText, chunkerStamp, GRAMMAR_REVISIONS, stripChunkHeader } from '../../src/core/chunkers/code.ts';
import { grammarOnlyDrift } from '../../src/core/sync-cost-gate.ts';
import { findCodeDef } from '../../src/commands/code-def.ts';

const PATH = 'src/Ledger.php';
const SOURCE = `<?php
namespace App\\Ledger;

const MAX_CENTS = 1000000000000;

enum Side: string {
    case Debit = 'debit';
    case Credit = 'credit';

    public function sign(): int {
        return $this === self::Debit ? -1 : 1;
    }
}

interface Ledger {
    public function post(Side $side, int $cents): void;
}

function total(array $entries): int {
    return array_sum($entries);
}
`;

describe('PHP enums and constants at file level get their own chunks', () => {
  test('a constant and an enum with a method beside an interface and a function', async () => {
    const chunks = await chunkCodeText(SOURCE, PATH);
    expect(chunks.map(c => [c.metadata.symbolType, c.metadata.symbolName, c.metadata.startLine, c.metadata.endLine])).toEqual([
      ['const declaration', null, 4, 4],
      ['enum', 'Side', 6, 13],
      ['interface', 'Ledger', 15, 17],
      ['function', 'total', 19, 21],
    ]);
    expect(stripChunkHeader(chunks[0]!.text)).toContain('const MAX_CENTS = 1000000000000;');
  });

  test('the php grammar revision re-chunks PHP files only', () => {
    expect(GRAMMAR_REVISIONS.php).toBe(1);
    expect(grammarOnlyDrift('8;lua=1;typescript=2;tsx=2;javascript=2;python=2;ruby=2;elixir=1', chunkerStamp())).toEqual(new Set(['php']));
  });
});

describe('search and code-def on an imported PHP file', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await importCodeFile(engine, PATH, SOURCE, { noEmbed: true });
  }, 60_000);

  afterAll(async () => { await engine.disconnect(); });

  test('code-def finds the enum', async () => {
    expect((await findCodeDef(engine, 'Side', { allSources: true })).map(r => [r.symbol_type, r.start_line])).toEqual([['enum', 6]]);
  });

  test('keyword search finds the enum method and the constant', async () => {
    expect((await engine.searchKeyword('sign', { limit: 5 })).length).toBeGreaterThan(0);
    expect((await engine.searchKeyword('MAX_CENTS', { limit: 5 })).length).toBeGreaterThan(0);
  });
});
