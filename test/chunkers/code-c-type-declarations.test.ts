/**
 * C and C++ typedefs, enums and unions declared at file level get their own chunks. `type_definition`,
 * `enum_specifier` and `union_specifier` (and C++ `alias_declaration`) were missing from the C and C++
 * TOP_LEVEL_TYPES, so in any file with a recognized node (a function, an include) they reached no chunk: a
 * `typedef struct { … } Name;`, an `enum` or a `union` was neither searchable nor found by code-def.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { importCodeFile } from '../../src/core/import-file.ts';
import { chunkCodeText, chunkerStamp, GRAMMAR_REVISIONS, stripChunkHeader } from '../../src/core/chunkers/code.ts';
import { grammarOnlyDrift } from '../../src/core/sync-cost-gate.ts';
import { findCodeDef } from '../../src/commands/code-def.ts';

const C_PATH = 'src/ledger.c';
const C_SOURCE = `#include <stddef.h>

typedef struct ledger_entry {
    long cents;
    const char *memo;
} LedgerEntry;

typedef int (*entry_cmp)(const LedgerEntry *a, const LedgerEntry *b);
typedef LedgerEntry Posting;

enum currency {
    CURRENCY_EUR,
    CURRENCY_USD
};

union amount {
    long cents;
    double euros;
};

long entry_total(const LedgerEntry *entries, size_t count) {
    long total = 0;
    for (size_t i = 0; i < count; i++) total += entries[i].cents;
    return total;
}
`;

const CPP_PATH = 'src/ledger.cpp';
const CPP_SOURCE = `#include <vector>

using Ledger = std::vector<long>;

enum class Side { Debit, Credit };

long sum(const Ledger &ledger) {
    long total = 0;
    for (long cents : ledger) total += cents;
    return total;
}
`;

const types = async (source: string, path: string) => (await chunkCodeText(source, path))
  .filter(c => c.metadata.symbolType !== 'function' && c.metadata.symbolType !== 'preproc include')
  .map(c => [c.metadata.symbolType, c.metadata.symbolName, c.metadata.startLine, c.metadata.endLine]);

describe('C and C++ type declarations at file level get their own chunks', () => {
  test('C: a struct typedef, a function-pointer typedef, a typedef of a typedef, an enum and a union', async () => {
    expect(await types(C_SOURCE, C_PATH)).toEqual([
      ['type definition', 'LedgerEntry', 3, 6],
      ['type definition', 'entry_cmp', 8, 8],
      ['type definition', 'Posting', 9, 9],
      ['enum', 'currency', 11, 14],
      ['union specifier', 'amount', 16, 19],
    ]);
    const bodies = (await chunkCodeText(C_SOURCE, C_PATH)).map(c => stripChunkHeader(c.text)).join('\n');
    expect(bodies).toContain('typedef int (*entry_cmp)');
  });

  test('C++: a `using` alias and an enum class', async () => {
    expect(await types(CPP_SOURCE, CPP_PATH)).toEqual([
      ['alias declaration', 'Ledger', 3, 3],
      ['enum', 'Side', 5, 5],
    ]);
  });

  test('the c and cpp grammar revisions re-chunk C and C++ files only', () => {
    expect([GRAMMAR_REVISIONS.c, GRAMMAR_REVISIONS.cpp]).toEqual([1, 1]);
    expect(grammarOnlyDrift('8;lua=1;typescript=2;tsx=2;javascript=2;python=2;ruby=2;elixir=1', chunkerStamp())).toEqual(new Set(['c', 'cpp']));
  });
});

describe('search and code-def on imported C and C++ files', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await importCodeFile(engine, C_PATH, C_SOURCE, { noEmbed: true });
    await importCodeFile(engine, CPP_PATH, CPP_SOURCE, { noEmbed: true });
  }, 60_000);

  afterAll(async () => { await engine.disconnect(); });

  test('code-def finds the typedef, the enum, the union and the alias', async () => {
    const def = async (name: string) => (await findCodeDef(engine, name, { allSources: true })).map(r => [r.symbol_type, r.start_line]);
    expect(await def('LedgerEntry')).toEqual([['type definition', 3]]);
    expect(await def('entry_cmp')).toEqual([['type definition', 8]]);
    expect(await def('Posting')).toEqual([['type definition', 9]]);
    expect(await def('currency')).toEqual([['enum', 11]]);
    expect(await def('amount')).toEqual([['union specifier', 16]]);
    expect(await def('Ledger')).toEqual([['alias declaration', 3]]);
  });

  test('keyword search finds an enum constant', async () => {
    expect((await engine.searchKeyword('CURRENCY_USD', { limit: 5 })).length).toBeGreaterThan(0);
  });
});
