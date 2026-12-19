/**
 * Java annotation types (`@interface`) get their own chunks. `annotation_type_declaration` was neither one of Java's
 * TOP_LEVEL_TYPES nor a nested child, so as soon as a file had a recognized node (its `package` line, which every
 * real source file has), the annotation type reached no chunk: its text was not searchable and code-def could not
 * find it. One declared inside a class was lost the same way (the class chunk holds its declaration line and a member
 * list).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { importCodeFile } from '../../src/core/import-file.ts';
import { chunkCodeText, chunkerStamp, GRAMMAR_REVISIONS } from '../../src/core/chunkers/code.ts';
import { grammarOnlyDrift } from '../../src/core/sync-cost-gate.ts';
import { findCodeDef } from '../../src/commands/code-def.ts';

const AUDITED_PATH = 'src/main/java/example/ledger/Audited.java';
const AUDITED = `package example.ledger;

import java.lang.annotation.Retention;
import java.lang.annotation.RetentionPolicy;

@Retention(RetentionPolicy.RUNTIME)
public @interface Audited {
    String reviewer();
    int level() default 1;
}
`;

const HOLDER_PATH = 'src/main/java/example/ledger/Holder.java';
const HOLDER = `package example.ledger;

public class Holder {
    public @interface Marker {
        String value();
    }

    public void run() {}
}
`;

const shape = async (source: string, path: string) => (await chunkCodeText(source, path))
  .filter(c => c.metadata.symbolType === 'annotation type declaration')
  .map(c => [c.metadata.symbolName, c.metadata.startLine, c.metadata.endLine, c.metadata.parentSymbolPath]);

describe('Java annotation types get their own chunks', () => {
  test('a top-level annotation type after a package line, its annotations included', async () => {
    expect(await shape(AUDITED, AUDITED_PATH)).toEqual([['Audited', 6, 10, []]]);
  });

  test('an annotation type declared inside a class nests under it', async () => {
    expect(await shape(HOLDER, HOLDER_PATH)).toEqual([['Marker', 4, 6, ['Holder']]]);
  });

  test('the java grammar revision re-chunks Java files only', () => {
    expect(GRAMMAR_REVISIONS.java).toBe(1);
    expect(grammarOnlyDrift('8;lua=1;typescript=2;tsx=2;javascript=2;python=2;ruby=2;elixir=1', chunkerStamp())).toEqual(new Set(['java']));
  });
});

describe('search and code-def on imported Java files', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await importCodeFile(engine, AUDITED_PATH, AUDITED, { noEmbed: true });
    await importCodeFile(engine, HOLDER_PATH, HOLDER, { noEmbed: true });
  }, 60_000);

  afterAll(async () => { await engine.disconnect(); });

  test('code-def finds both annotation types', async () => {
    const def = async (name: string) => (await findCodeDef(engine, name, { allSources: true })).map(r => [r.symbol_type, r.start_line]);
    expect(await def('Audited')).toEqual([['annotation type declaration', 6]]);
    expect(await def('Marker')).toEqual([['annotation type declaration', 4]]);
  });

  test('keyword search finds an annotation element', async () => {
    expect((await engine.searchKeyword('reviewer', { limit: 5 })).length).toBeGreaterThan(0);
  });
});
