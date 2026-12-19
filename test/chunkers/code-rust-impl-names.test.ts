/**
 * A Rust `impl` block is named after the type it implements. impl_item has no `name` field, so extractSymbolName took
 * the first identifier-like child: the trait in `impl fmt::Display for Point`, nothing in `impl<T> Wrapper<T>` (a
 * generic_type is no identifier). A nameless impl is not nested, so its methods got no chunks of their own and
 * code-def could not find them; a trait impl's methods were qualified by the trait (`fmt::Display::fmt`), so the
 * callers of a helper called from two Display impls read as the same function twice.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { importCodeFile } from '../../src/core/import-file.ts';
import { chunkCodeText, chunkerStamp, GRAMMAR_REVISIONS } from '../../src/core/chunkers/code.ts';
import { grammarOnlyDrift } from '../../src/core/sync-cost-gate.ts';
import { findCodeDef } from '../../src/commands/code-def.ts';

const PATH = 'src/shapes.rs';
const SOURCE = `use std::fmt;

pub struct Wrapper<T> {
    inner: T,
}

impl<T: fmt::Display> Wrapper<T> {
    pub fn show(&self) -> String {
        pad(&self.inner.to_string())
    }
}

pub struct Point {
    x: i32,
}

impl fmt::Display for Point {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        let text = pad(&self.x.to_string());
        write!(f, "{}", text)
    }
}

pub struct Line {
    len: i32,
}

impl fmt::Display for Line {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        let text = pad(&self.len.to_string());
        write!(f, "{}", text)
    }
}

impl<T: fmt::Display> From<T> for Wrapper<T> {
    fn from(inner: T) -> Self {
        Wrapper { inner }
    }
}

pub trait Describe {
    fn describe(&self) -> String;
}

impl<T: fmt::Display> Describe for T {
    fn describe(&self) -> String {
        pad(&self.to_string())
    }
}

fn pad(s: &str) -> String {
    format!(" {} ", s)
}
`;

describe('Rust impl blocks are named after the type they implement', () => {
  test('generic and trait impls carry the type name, and each method nests under it', async () => {
    const chunks = (await chunkCodeText(SOURCE, PATH))
      .filter(c => c.metadata.symbolType === 'impl item' || (c.metadata.parentSymbolPath ?? []).length > 0)
      .map(c => [c.metadata.symbolType, c.metadata.symbolName, c.metadata.startLine, c.metadata.symbolNameQualified]);
    expect(chunks).toEqual([
      ['impl item', 'Wrapper', 7, 'Wrapper'],
      ['function', 'show', 8, 'Wrapper::show'],
      ['impl item', 'Point', 17, 'Point'],
      ['function', 'fmt', 18, 'Point::fmt'],
      ['impl item', 'Line', 28, 'Line'],
      ['function', 'fmt', 29, 'Line::fmt'],
      ['impl item', 'Wrapper', 35, 'Wrapper'],
      ['function', 'from', 36, 'Wrapper::from'],
      ['impl item', 'Describe', 45, 'Describe'],
      ['function', 'describe', 46, 'Describe::describe'],
    ]);
  });

  test('the rust grammar revision re-chunks Rust files only', () => {
    expect(GRAMMAR_REVISIONS.rust).toBe(1);
    expect(grammarOnlyDrift('8;lua=1;typescript=2;tsx=2;javascript=2;python=2;ruby=2;elixir=1', chunkerStamp())).toEqual(new Set(['rust']));
  });
});

describe('code-def and code-callers on an imported Rust file', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await importCodeFile(engine, PATH, SOURCE, { noEmbed: true });
  }, 60_000);

  afterAll(async () => { await engine.disconnect(); });

  const def = async (name: string) => (await findCodeDef(engine, name, { allSources: true })).map(r => [r.symbol_type, r.start_line]);

  test('code-def finds a method of a generic impl, and a type returns its impls', async () => {
    expect(await def('show')).toEqual([['function', 8]]);
    expect(await def('from')).toEqual([['function', 36]]);
    expect(await def('Point')).toEqual([['struct item', 13], ['impl item', 17]]);
  });

  test('code-callers names each Display impl by its type', async () => {
    const callers = (await engine.getCallersOf('pad', { allSources: true })).map(e => e.from_symbol_qualified).sort();
    expect(callers).toEqual(['Describe::describe', 'Line::fmt', 'Point::fmt', 'Wrapper::show']);
  });
});
