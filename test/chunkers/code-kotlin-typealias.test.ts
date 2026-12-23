/**
 * #12311 — Kotlin top-level typealias declarations must emit named `type` chunks,
 * remain searchable, and resolve in `gbrain code-def` even in files with other
 * declarations (functions, classes, properties, objects).
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { importCodeFile } from '../../src/core/import-file.ts';
import { chunkCodeText } from '../../src/core/chunkers/code.ts';
import { DEF_TYPES, findCodeDef } from '../../src/commands/code-def.ts';

const MULTI_DECL_KOTLIN = `package app.billing

// typealias CommentedAlias = Int
/* typealias BlockCommentAlias = Long */

typealias Cents = Long
typealias BasisPoints = Int

private typealias PrivateEntry = ByteArray
internal typealias RequestFilter = (String) -> Boolean
public typealias MeterReading = Double

@Deprecated("Use MeterReading")
typealias LegacyReading = Double

actual typealias PlatformStamp = Long

internal typealias LookupTable<K, V> = Map<K, List<V>>
typealias AsyncPredicate<in T> = suspend (T) -> Boolean
typealias MultiLineCache<T> =
    Map<String, T?>

val literalWithKeyword = "typealias StringLiteralAlias = String"
val rawLiteralWithKeyword = """
    typealias RawStringAlias = Int
""".trimIndent()

class Invoice(val amount: Cents) {
    fun formatted(): String = amount.toString()
}

object Defaults {
    const val ZERO: Cents = 0L
}

fun sumCents(entries: List<Cents>): Cents = entries.sum()
`;

const TYPEALIAS_ONLY_KOTLIN = `package app.types

typealias SoloAlias<T> = List<T>
`;

const KOTLIN_SCRIPT = `typealias ScriptRunner = () -> Unit

fun runOnce(runner: ScriptRunner) = runner()
`;

describe('Kotlin typealias semantic chunking (#12311)', () => {
  test('emits named type chunks for plain, visibility-modified, annotated, and generic typealiases alongside other declarations', async () => {
    const chunks = await chunkCodeText(MULTI_DECL_KOTLIN, 'src/main/kotlin/app/billing/Billing.kt');
    const byName = new Map(
      chunks
        .filter(c => c.metadata.symbolName !== null)
        .map(c => [c.metadata.symbolName as string, c]),
    );

    const expectedAliases = [
      { name: 'Cents', line: 6, snippet: 'typealias Cents = Long' },
      { name: 'BasisPoints', line: 7, snippet: 'typealias BasisPoints = Int' },
      { name: 'PrivateEntry', line: 9, snippet: 'private typealias PrivateEntry = ByteArray' },
      { name: 'RequestFilter', line: 10, snippet: 'internal typealias RequestFilter = (String) -> Boolean' },
      { name: 'MeterReading', line: 11, snippet: 'public typealias MeterReading = Double' },
      { name: 'LegacyReading', line: 13, snippet: '@Deprecated("Use MeterReading")' },
      { name: 'PlatformStamp', line: 16, snippet: 'actual typealias PlatformStamp = Long' },
      { name: 'LookupTable', line: 18, snippet: 'internal typealias LookupTable<K, V> = Map<K, List<V>>' },
      { name: 'AsyncPredicate', line: 19, snippet: 'typealias AsyncPredicate<in T> = suspend (T) -> Boolean' },
      { name: 'MultiLineCache', line: 20, snippet: 'Map<String, T?>' },
    ];

    for (const alias of expectedAliases) {
      const chunk = byName.get(alias.name);
      expect(chunk, `missing named chunk for ${alias.name}`).toBeDefined();
      expect(chunk!.metadata.language).toBe('kotlin');
      expect(chunk!.metadata.symbolType).toBe('type');
      expect(chunk!.metadata.symbolNameQualified).toBe(alias.name);
      expect(chunk!.metadata.startLine).toBe(alias.line);
      expect(chunk!.text).toContain(alias.snippet);
      expect(DEF_TYPES).toContain(chunk!.metadata.symbolType);
    }

    // Multiline typealias captures its full line span.
    expect(byName.get('MultiLineCache')!.metadata.endLine).toBe(21);

    // Sibling declarations remain intact.
    expect(byName.get('Invoice')?.metadata.symbolType).toBe('class');
    expect(byName.get('Defaults')?.metadata.symbolType).toBe('object declaration');
    expect(byName.get('sumCents')?.metadata.symbolType).toBe('function');
  });

  test('does not emit type chunks for typealias keywords inside comments or string literals', async () => {
    const chunks = await chunkCodeText(MULTI_DECL_KOTLIN, 'src/main/kotlin/app/billing/Billing.kt');
    const names = new Set(chunks.map(c => c.metadata.symbolName).filter(Boolean));

    for (const fake of ['CommentedAlias', 'BlockCommentAlias', 'StringLiteralAlias', 'RawStringAlias']) {
      expect(names.has(fake)).toBe(false);
    }
    expect(chunks.some(c => c.text.includes('CommentedAlias'))).toBe(false);
    expect(chunks.some(c => c.text.includes('BlockCommentAlias'))).toBe(false);
  });

  test('adjacent short typealias declarations are protected from small-sibling merging', async () => {
    const src = `typealias FirstId = Long
typealias SecondId = Long
typealias ThirdId = String
`;
    // Default chunkSizeTokens (300) has merge threshold 45 tokens — each alias is tiny,
    // yet type definitions must stay separate named chunks rather than collapsing into "merged".
    const chunks = await chunkCodeText(src, 'src/Ids.kt');
    expect(chunks.map(c => [c.metadata.symbolName, c.metadata.symbolType])).toEqual([
      ['FirstId', 'type'],
      ['SecondId', 'type'],
      ['ThirdId', 'type'],
    ]);
  });

  test('handles typealias-only .kt files and .kts Kotlin scripts as named type chunks', async () => {
    const onlyChunks = await chunkCodeText(TYPEALIAS_ONLY_KOTLIN, 'src/Solo.kt');
    expect(onlyChunks).toHaveLength(1);
    expect(onlyChunks[0]!.metadata.symbolName).toBe('SoloAlias');
    expect(onlyChunks[0]!.metadata.symbolType).toBe('type');

    const ktsChunks = await chunkCodeText(KOTLIN_SCRIPT, 'build.gradle.kts');
    const runner = ktsChunks.find(c => c.metadata.symbolName === 'ScriptRunner');
    expect(runner?.metadata.symbolType).toBe('type');
    expect(ktsChunks.some(c => c.metadata.symbolName === 'runOnce')).toBe(true);
  });
});

describe('Kotlin typealias indexing and code-def lookup (#12311)', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await importCodeFile(engine, 'src/main/kotlin/app/billing/Billing.kt', MULTI_DECL_KOTLIN, { noEmbed: true });
  }, 60_000);

  afterAll(async () => {
    await engine.disconnect();
  });

  test('findCodeDef resolves plain, visibility-modified, and generic Kotlin typealiases alongside functions and classes', async () => {
    const cents = await findCodeDef(engine, 'Cents', { allSources: true, language: 'kotlin' });
    expect(cents.map(r => [r.symbol_type, r.start_line])).toEqual([['type', 6]]);

    const filter = await findCodeDef(engine, 'RequestFilter', { allSources: true, language: 'kotlin' });
    expect(filter.map(r => [r.symbol_type, r.start_line])).toEqual([['type', 10]]);

    const table = await findCodeDef(engine, 'LookupTable', { allSources: true, language: 'kotlin' });
    expect(table.map(r => [r.symbol_type, r.start_line])).toEqual([['type', 18]]);

    const sum = await findCodeDef(engine, 'sumCents', { allSources: true, language: 'kotlin' });
    expect(sum.map(r => [r.symbol_type, r.start_line])).toEqual([['function', 36]]);

    const invoice = await findCodeDef(engine, 'Invoice', { allSources: true, language: 'kotlin' });
    expect(invoice.map(r => [r.symbol_type, r.start_line])).toEqual([['class', 28]]);

    // Fake aliases inside comments and string literals must not resolve.
    for (const fake of ['CommentedAlias', 'BlockCommentAlias', 'StringLiteralAlias', 'RawStringAlias']) {
      expect(await findCodeDef(engine, fake, { allSources: true, language: 'kotlin' })).toEqual([]);
    }
  });

  test('typealias declarations are searchable by keyword', async () => {
    const hits = await engine.searchKeyword('LookupTable', { limit: 5 });
    expect(hits.length).toBeGreaterThanOrEqual(1);
    const centsHits = await engine.searchKeyword('typealias Cents', { limit: 5 });
    expect(centsHits.length).toBeGreaterThanOrEqual(1);
  });
});
