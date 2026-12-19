/**
 * Solidity declarations at file level other than contracts, functions, modifiers and events get their own chunks.
 * `interface_declaration`, `library_declaration`, `struct_declaration`, `enum_declaration`, `error_declaration`,
 * `user_defined_type_definition` and `constant_variable_declaration` were missing from the Solidity TOP_LEVEL_TYPES,
 * so in any file with a contract or a free function they reached no chunk: an interface or a library was neither
 * searchable nor found by code-def.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { importCodeFile } from '../../src/core/import-file.ts';
import { chunkCodeText, chunkerStamp, GRAMMAR_REVISIONS } from '../../src/core/chunkers/code.ts';
import { grammarOnlyDrift } from '../../src/core/sync-cost-gate.ts';
import { findCodeDef } from '../../src/commands/code-def.ts';

const PATH = 'contracts/Ledger.sol';
const SOURCE = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface ILedger {
    function balanceOf(address account) external view returns (uint256);
    event Posted(address indexed account, uint256 cents);
}

library CentsMath {
    function addCents(uint256 a, uint256 b) internal pure returns (uint256) {
        return a + b;
    }
}

struct Entry {
    address account;
    uint256 cents;
}

enum Side { Debit, Credit }

error InsufficientBalance(uint256 available, uint256 required);

type Cents is uint256;

uint256 constant MAX_CENTS = 10 ** 12;

contract Ledger is ILedger {
    mapping(address => uint256) private balances;

    function balanceOf(address account) external view returns (uint256) {
        return balances[account];
    }

    function post(Entry calldata entry) external {
        balances[entry.account] = CentsMath.addCents(balances[entry.account], entry.cents);
        emit Posted(entry.account, entry.cents);
    }
}
`;

describe('Solidity declarations at file level get their own chunks', () => {
  test('interface, library, struct, enum, error, value type and constant beside a contract', async () => {
    const chunks = await chunkCodeText(SOURCE, PATH);
    expect(chunks.map(c => [c.metadata.symbolType, c.metadata.symbolName, c.metadata.startLine, c.metadata.endLine])).toEqual([
      ['interface', 'ILedger', 4, 7],
      ['library declaration', 'CentsMath', 9, 13],
      ['struct declaration', 'Entry', 15, 18],
      ['enum', 'Side', 20, 20],
      ['error declaration', 'InsufficientBalance', 22, 22],
      ['user defined type definition', 'Cents', 24, 24],
      ['constant variable declaration', 'MAX_CENTS', 26, 26],
      ['contract declaration', 'Ledger', 28, 39],
    ]);
  });

  test('the solidity grammar revision re-chunks Solidity files only', () => {
    expect(GRAMMAR_REVISIONS.solidity).toBe(1);
    expect(grammarOnlyDrift('8;lua=1;typescript=2;tsx=2;javascript=2;python=2;ruby=2;elixir=1', chunkerStamp())).toEqual(new Set(['solidity']));
  });
});

describe('search and code-def on an imported Solidity file', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await importCodeFile(engine, PATH, SOURCE, { noEmbed: true });
  }, 60_000);

  afterAll(async () => { await engine.disconnect(); });

  test('code-def finds the interface, the library, the struct and the error', async () => {
    const def = async (name: string) => (await findCodeDef(engine, name, { allSources: true })).map(r => [r.symbol_type, r.start_line]);
    expect(await def('ILedger')).toEqual([['interface', 4]]);
    expect(await def('CentsMath')).toEqual([['library declaration', 9]]);
    expect(await def('Entry')).toEqual([['struct declaration', 15]]);
    expect(await def('InsufficientBalance')).toEqual([['error declaration', 22]]);
  });

  test('keyword search finds the library function', async () => {
    expect((await engine.searchKeyword('addCents', { limit: 5 })).length).toBeGreaterThan(0);
  });
});
