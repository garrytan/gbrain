/**
 * C++ namespaces, classes and structs nest. C++ had no NESTED_EMIT_CONFIG entry, so a top-level `namespace` was one
 * chunk named after the namespace, and nothing it defined got a chunk of its own: code-def found no class, struct or
 * function declared inside a namespace (C# had the same gap until #3602). Now the namespace, each class and struct
 * in it, and each function or template get their own chunk with their parent path; a parent keeps the text outside
 * what it nests (prototypes, fields, an anonymous namespace), as Elixir's parents do (#7080).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { importCodeFile } from '../../src/core/import-file.ts';
import { chunkCodeText, chunkerStamp, GRAMMAR_REVISIONS, stripChunkHeader } from '../../src/core/chunkers/code.ts';
import { grammarOnlyDrift } from '../../src/core/sync-cost-gate.ts';
import { findCodeDef } from '../../src/commands/code-def.ts';

const PATH = 'src/ledger.cpp';
const SOURCE = `#include <string>

namespace ledger {

class Account {
public:
    explicit Account(long opening) : balance_(opening) {}
    long balance() const { return balance_; }
    void deposit(long cents);
private:
    long balance_;
};

void Account::deposit(long cents) {
    balance_ += cents;
}

long total_of(const Account *accounts, int count) {
    long total = 0;
    for (int i = 0; i < count; i++) total += accounts[i].balance();
    return total;
}

namespace detail {
struct Entry {
    long cents;
    std::string memo;
};
}

namespace {
int open_accounts = 0;
}

}

template <typename T>
struct Box {
    T value;
};
`;

describe('C++ definitions inside namespaces and classes get their own chunks', () => {
  test('the namespace, its class, its nested namespace and struct are named chunks with their parent path', async () => {
    const parents = (await chunkCodeText(SOURCE, PATH))
      .filter(c => c.metadata.symbolType !== 'function' && c.metadata.startLine <= 35)
      .map(c => [c.metadata.symbolType, c.metadata.symbolName, c.metadata.startLine, c.metadata.endLine, c.metadata.parentSymbolPath]);
    expect(parents).toEqual([
      ['namespace definition', 'ledger', 3, 35, []],
      ['class', 'Account', 5, 12, ['ledger']],
      ['namespace definition', 'detail', 24, 29, ['ledger']],
      ['struct specifier', 'Entry', 25, 28, ['ledger', 'detail']],
    ]);
  });

  test('each method and function is its own chunk under its parent', async () => {
    const functions = (await chunkCodeText(SOURCE, PATH))
      .filter(c => c.metadata.symbolType === 'function')
      .map(c => [c.metadata.startLine, c.metadata.endLine, c.metadata.parentSymbolPath]);
    expect(functions).toEqual([
      [7, 7, ['ledger', 'Account']],
      [8, 8, ['ledger', 'Account']],
      [14, 16, ['ledger']],
      [18, 22, ['ledger']],
    ]);
  });

  test('a parent keeps the text it does not nest: prototypes, fields, an anonymous namespace; a template stays whole', async () => {
    const bodies = (await chunkCodeText(SOURCE, PATH)).map(c => stripChunkHeader(c.text)).join('\n');
    for (const line of ['void deposit(long cents);', 'long balance_;', 'std::string memo;', 'int open_accounts = 0;', 'public:', 'private:',
      'template <typename T>\nstruct Box {']) {
      expect(bodies).toContain(line);
    }
  });

  test('the cpp grammar revision re-chunks C++ files only', () => {
    expect(GRAMMAR_REVISIONS.cpp).toBe(1);
    expect(grammarOnlyDrift('8;lua=1;typescript=2;tsx=2;javascript=2;python=2;ruby=2;elixir=1', chunkerStamp())).toEqual(new Set(['cpp']));
  });
});

describe('code-def on an imported C++ file', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await importCodeFile(engine, PATH, SOURCE, { noEmbed: true });
  }, 60_000);

  afterAll(async () => { await engine.disconnect(); });

  const def = async (name: string) => (await findCodeDef(engine, name, { allSources: true })).map(r => [r.symbol_type, r.start_line]);

  test('code-def finds a class and a struct declared inside namespaces', async () => {
    expect(await def('Account')).toContainEqual(['class', 5]);
    expect(await def('Entry')).toContainEqual(['struct specifier', 25]);
    expect(await def('ledger')).toEqual([['namespace definition', 3]]);
  });
});
