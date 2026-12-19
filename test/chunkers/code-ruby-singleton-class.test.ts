/**
 * Ruby class methods defined in `class << self … end` get their own chunks. The nested-emit scan of a class body
 * stopped at the `singleton_class` node, which is neither a parent nor a leaf, so the methods inside it reached no
 * chunk: not their own, and not the class's (its chunk holds the declaration line and a member list). Search could not
 * find their text and code-def could not find their names, while `def self.m` methods were found.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { importCodeFile } from '../../src/core/import-file.ts';
import { chunkCodeText, chunkerStamp, GRAMMAR_REVISIONS } from '../../src/core/chunkers/code.ts';
import { grammarOnlyDrift } from '../../src/core/sync-cost-gate.ts';
import { findCodeDef } from '../../src/commands/code-def.ts';

const PATH = 'app/models/account.rb';
const SOURCE = `module Ledger
  class Account
    class << self
      def open(name)
        new(name)
      end

      def default_currency
        "EUR"
      end
    end

    def self.closed
      []
    end

    def initialize(name)
      @name = name
    end
  end
end
`;

describe('methods in a Ruby `class << self` block get their own chunks', () => {
  test('each class method nests under its class, like `def self.m`', async () => {
    const methods = (await chunkCodeText(SOURCE, PATH))
      .filter(c => c.metadata.symbolType === 'function')
      .map(c => [c.metadata.symbolName, c.metadata.startLine, c.metadata.endLine, c.metadata.symbolNameQualified]);
    expect(methods).toEqual([
      ['open', 4, 6, 'Ledger::Account#open'],
      ['default_currency', 8, 10, 'Ledger::Account#default_currency'],
      ['closed', 13, 15, 'Ledger::Account#closed'],
      ['initialize', 17, 19, 'Ledger::Account#initialize'],
    ]);
  });

  test('the ruby grammar revision re-chunks Ruby files only', () => {
    expect(GRAMMAR_REVISIONS.ruby).toBe(3);
    expect(grammarOnlyDrift('8;lua=1;typescript=2;tsx=2;javascript=2;python=2;ruby=2;elixir=1', chunkerStamp())).toEqual(new Set(['ruby']));
  });
});

describe('code-def on an imported Ruby file', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await importCodeFile(engine, PATH, SOURCE, { noEmbed: true });
  }, 60_000);

  afterAll(async () => { await engine.disconnect(); });

  test('code-def finds a class method defined in `class << self`', async () => {
    const def = async (name: string) => (await findCodeDef(engine, name, { allSources: true })).map(r => [r.symbol_type, r.start_line]);
    expect(await def('open')).toEqual([['function', 4]]);
    expect(await def('default_currency')).toEqual([['function', 8]]);
  });
});
