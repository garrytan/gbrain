/**
 * C and C++ definitions are named after what they declare. A C/C++ function keeps its name inside its declarator chain
 * (`Node *make_node(int v)`: pointer_declarator > function_declarator > identifier), not in a `name` field, so
 * extractSymbolName fell through to the first identifier-like child: the return type (`Node`, `std::string`) or nothing
 * (`int`, `unsigned long`). code-def matches `symbol_name`, so it found no C or C++ function, answered a type name with
 * the function that returns it, and short nameless functions were folded into anonymous `merged` chunks.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { importCodeFile } from '../../src/core/import-file.ts';
import { chunkCodeText, chunkerStamp, GRAMMAR_REVISIONS } from '../../src/core/chunkers/code.ts';
import { grammarOnlyDrift } from '../../src/core/sync-cost-gate.ts';
import { findCodeDef } from '../../src/commands/code-def.ts';

const C_PATH = 'src/ledger.c';
const C_SOURCE = `#include <stdlib.h>

typedef struct node { int value; struct node *next; } Node;

static int add(int a, int b) {
    return a + b;
}

Node *make_node(int value) {
    Node *n = malloc(sizeof(Node));
    n->value = value;
    n->next = NULL;
    return n;
}

char *dup_string(const char *s);

unsigned long hash_bytes(const unsigned char *bytes, size_t length) {
    unsigned long h = 5381;
    for (size_t i = 0; i < length; i++) h = ((h << 5) + h) + bytes[i];
    return h;
}
`;

const CPP_PATH = 'src/ledger.cpp';
const CPP_SOURCE = `#include <string>

std::string format_amount(long cents) {
    return std::to_string(cents / 100) + "." + std::to_string(cents % 100);
}

int Ledger::post_entry(const Entry &entry) {
    entries_.push_back(entry);
    return static_cast<int>(entries_.size());
}

Ledger::~Ledger() {
    entries_.clear();
}

bool Ledger::operator==(const Ledger &other) const {
    return entries_ == other.entries_;
}

template <typename T>
T max_of(T a, T b) {
    return a > b ? a : b;
}
`;

const named = async (source: string, path: string) =>
  (await chunkCodeText(source, path)).map(c => [c.metadata.symbolType, c.metadata.symbolName, c.metadata.startLine, c.metadata.endLine]);

describe('C and C++ chunks carry the name their declarator declares', () => {
  test('C functions are named after themselves, not the type they return', async () => {
    const chunks = await named(C_SOURCE, C_PATH);
    expect(chunks.filter(([type]) => type === 'function')).toEqual([
      ['function', 'add', 5, 7],
      ['function', 'make_node', 9, 14],
      ['function', 'hash_bytes', 18, 22],
    ]);
    expect(chunks.map(([, name]) => name)).not.toContain('Node');
  });

  test('a short C function keeps its own chunk instead of folding into an anonymous merged run', async () => {
    const chunks = await chunkCodeText(C_SOURCE, C_PATH);
    expect(chunks.some(c => c.metadata.symbolType === 'merged' && c.text.includes('static int add('))).toBe(false);
  });

  test('a prototype standing alone is named after the function it declares', async () => {
    expect((await named(C_SOURCE, C_PATH)).filter(([type]) => type === 'declaration')).toEqual([['declaration', 'dup_string', 16, 16]]);
  });

  test('C++: a library return type, a qualified name, a destructor, an operator and a template', async () => {
    expect((await named(CPP_SOURCE, CPP_PATH)).filter(([type]) => type !== 'preproc include')).toEqual([
      ['function', 'format_amount', 3, 5],
      ['function', 'post_entry', 7, 10],
      ['function', '~Ledger', 12, 14],
      ['function', 'operator==', 16, 18],
      ['template declaration', 'max_of', 20, 23],
    ]);
  });

  test('the c and cpp grammar revisions re-chunk C and C++ files only', () => {
    expect([GRAMMAR_REVISIONS.c, GRAMMAR_REVISIONS.cpp]).toEqual([1, 1]);
    expect(grammarOnlyDrift('8;lua=1;typescript=2;tsx=2;javascript=2;python=2;ruby=2;elixir=1', chunkerStamp())).toEqual(new Set(['c', 'cpp']));
  });
});

describe('code-def on imported C and C++ files', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await importCodeFile(engine, C_PATH, C_SOURCE, { noEmbed: true });
    await importCodeFile(engine, CPP_PATH, CPP_SOURCE, { noEmbed: true });
  }, 60_000);

  afterAll(async () => { await engine.disconnect(); });

  const def = async (name: string) => (await findCodeDef(engine, name, { allSources: true })).map(r => [r.symbol_type, r.start_line]);

  test('code-def finds each C function by its name', async () => {
    expect(await def('add')).toEqual([['function', 5]]);
    expect(await def('make_node')).toEqual([['function', 9]]);
    expect(await def('hash_bytes')).toEqual([['function', 18]]);
  });

  test('code-def finds C++ functions, methods and templates by their name', async () => {
    expect(await def('format_amount')).toEqual([['function', 3]]);
    expect(await def('post_entry')).toEqual([['function', 7]]);
    expect(await def('max_of')).toEqual([['template declaration', 20]]);
  });

  test('a return type no longer resolves to the function that returns it', async () => {
    expect(await def('Node')).toEqual([]);
    expect(await def('std::string')).toEqual([]);
  });
});
