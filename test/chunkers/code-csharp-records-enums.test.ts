/**
 * C# enums, records, record structs and delegates declared in a namespace or a type get their own chunks. The C#
 * nested-emit config (#3602) listed namespaces, classes, interfaces and structs as parents and methods, constructors and
 * properties as leaves, so an enum, a record or a delegate inside a namespace was neither: it reached no chunk at all
 * (the namespace chunk holds its declaration line and a member list). With a file-scoped namespace, the usual C#
 * layout, every such type in the file was invisible to search and to code-def.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { importCodeFile } from '../../src/core/import-file.ts';
import { chunkCodeText, chunkerStamp, GRAMMAR_REVISIONS } from '../../src/core/chunkers/code.ts';
import { grammarOnlyDrift } from '../../src/core/sync-cost-gate.ts';
import { findCodeDef } from '../../src/commands/code-def.ts';

const PATH = 'src/Ledger/Money.cs';
const SOURCE = `namespace Example.Ledger;

public enum Currency
{
    Eur,
    Usd
}

public record Entry(long Cents, Currency Currency)
{
    public long Euros() => Cents / 100;
}

public readonly record struct Rate(decimal Value);

public delegate void Posted(Entry entry);

public class Converter
{
    public decimal Convert(Entry entry, Rate rate) => entry.Cents * rate.Value / 100m;
}
`;

describe('C# types declared in a namespace get their own chunks', () => {
  test('an enum, a record with a method, a record struct and a delegate are chunks under the namespace', async () => {
    const chunks = (await chunkCodeText(SOURCE, PATH))
      .map(c => [c.metadata.symbolType, c.metadata.symbolName, c.metadata.startLine, c.metadata.parentSymbolPath])
      .sort((a, b) => (a[2] as number) - (b[2] as number));
    expect(chunks).toEqual([
      ['file scoped namespace declaration', 'Example.Ledger', 1, []],
      ['enum', 'Currency', 3, ['Example.Ledger']],
      ['record declaration', 'Entry', 9, ['Example.Ledger']],
      ['method declaration', 'Euros', 11, ['Example.Ledger', 'Entry']],
      ['record struct declaration', 'Rate', 14, ['Example.Ledger']],
      ['delegate declaration', 'Posted', 16, ['Example.Ledger']],
      ['class', 'Converter', 18, ['Example.Ledger']],
      ['method declaration', 'Convert', 20, ['Example.Ledger', 'Converter']],
    ]);
  });

  test('the c_sharp grammar revision re-chunks C# files only', () => {
    expect(GRAMMAR_REVISIONS.c_sharp).toBe(1);
    expect(grammarOnlyDrift('8;lua=1;typescript=2;tsx=2;javascript=2;python=2;ruby=2;elixir=1', chunkerStamp())).toEqual(new Set(['c_sharp']));
  });
});

describe('search and code-def on an imported C# file', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await importCodeFile(engine, PATH, SOURCE, { noEmbed: true });
  }, 60_000);

  afterAll(async () => { await engine.disconnect(); });

  test('code-def finds each type declared in the namespace', async () => {
    const def = async (name: string) => (await findCodeDef(engine, name, { allSources: true })).map(r => [r.symbol_type, r.start_line]);
    expect(await def('Currency')).toEqual([['enum', 3]]);
    expect(await def('Entry')).toEqual([['record declaration', 9]]);
    expect(await def('Rate')).toEqual([['record struct declaration', 14]]);
    expect(await def('Posted')).toEqual([['delegate declaration', 16]]);
  });

  test('keyword search finds an enum member', async () => {
    expect((await engine.searchKeyword('Usd', { limit: 5 })).length).toBeGreaterThan(0);
  });
});
