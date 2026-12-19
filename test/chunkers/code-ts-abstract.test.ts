/**
 * TypeScript abstract classes and members are chunked in .ts and .tsx alike. The TSX entries of TOP_LEVEL_TYPES and
 * NESTED_EMIT_CONFIG had no `abstract_class_declaration`, and neither language listed `abstract_method_signature` as a
 * nested child: in a .tsx file an abstract class that is not exported reached no chunk at all (its text was not
 * searchable), an exported one stayed one chunk, and an abstract method got no chunk of its own in either language
 * (in .ts its text was in no chunk, since the class chunk holds the declaration line and a member list).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { importCodeFile } from '../../src/core/import-file.ts';
import { chunkCodeText, chunkerStamp, GRAMMAR_REVISIONS } from '../../src/core/chunkers/code.ts';
import { grammarOnlyDrift } from '../../src/core/sync-cost-gate.ts';
import { findCodeDef } from '../../src/commands/code-def.ts';

const TS_PATH = 'src/repo.ts';
const TS_SOURCE = `export abstract class Repo<T> {
  abstract findByOwner(owner: string): T[];
  count(): number {
    return 0;
  }
}
`;

const TSX_PATH = 'src/widget.tsx';
const TSX_SOURCE = `export function Badge(props: { label: string }) {
  return <span>{props.label}</span>;
}

abstract class Widget {
  abstract renderBody(): JSX.Element;
  mount(target: HTMLElement): void {
    target.dataset.widget = 'yes';
  }
}
`;

const shape = async (source: string, path: string) => (await chunkCodeText(source, path))
  .map(c => [c.metadata.symbolType, c.metadata.symbolName, c.metadata.startLine, c.metadata.parentSymbolPath]);

describe('TypeScript abstract classes and methods get their own chunks', () => {
  test('.ts: an abstract method is its own chunk under its class', async () => {
    expect(await shape(TS_SOURCE, TS_PATH)).toEqual([
      ['class', 'Repo', 1, []],
      ['abstract method signature', 'findByOwner', 2, ['Repo']],
      ['method definition', 'count', 3, ['Repo']],
    ]);
  });

  test('.tsx: an abstract class that is not exported is chunked and nested like a .ts one', async () => {
    expect(await shape(TSX_SOURCE, TSX_PATH)).toEqual([
      ['export statement', 'Badge', 1, []],
      ['class', 'Widget', 5, []],
      ['abstract method signature', 'renderBody', 6, ['Widget']],
      ['method definition', 'mount', 7, ['Widget']],
    ]);
  });

  test('the typescript and tsx grammar revisions re-chunk those files only', () => {
    expect([GRAMMAR_REVISIONS.typescript, GRAMMAR_REVISIONS.tsx]).toEqual([3, 3]);
    expect(grammarOnlyDrift('8;lua=1;typescript=2;tsx=2;javascript=2;python=2;ruby=2;elixir=1', chunkerStamp()))
      .toEqual(new Set(['typescript', 'tsx']));
  });
});

describe('search and code-def on imported TypeScript files', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await importCodeFile(engine, TS_PATH, TS_SOURCE, { noEmbed: true });
    await importCodeFile(engine, TSX_PATH, TSX_SOURCE, { noEmbed: true });
  }, 60_000);

  afterAll(async () => { await engine.disconnect(); });

  test('keyword search finds abstract methods in both languages', async () => {
    expect((await engine.searchKeyword('findByOwner', { limit: 5 })).length).toBeGreaterThan(0);
    expect((await engine.searchKeyword('renderBody', { limit: 5 })).length).toBeGreaterThan(0);
  });

  test('code-def finds the .tsx abstract class and its method', async () => {
    const def = async (name: string) => (await findCodeDef(engine, name, { allSources: true })).map(r => [r.symbol_type, r.start_line]);
    expect(await def('Widget')).toEqual([['class', 5]]);
    expect(await def('mount')).toEqual([['method definition', 7]]);
  });
});
