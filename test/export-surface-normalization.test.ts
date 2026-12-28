import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import ts from 'typescript';
import pkg from '../package.json';
import { canonicalTypeText, compilerHostWithSourceOverrides, equivalentMethodContracts, hasPrivateClassMemberDeclaration, preserveEquivalentSpellings, stripImportQualifiers, typeSurface, type TypeSurfaceEntry } from './helpers/export-surface.ts';

function surface(member: string, catalog: string): Record<string, TypeSurfaceEntry[]> {
  return {
    '.': [{ name: 'BrainEngine', kind: 'interface', members: [member] }],
    './skill-resolver': [{ name: 'CatalogTurnOptions', kind: 'type', signature: [catalog] }],
  };
}

test('export spelling preservation never hides changed member or catalog types', () => {
  const prior = surface(
    'readValue: (id: string) => Promise<string>',
    '{ audience?: "owner" | "others" | undefined; }',
  );
  const current = surface(
    'readValue: (id: string) => Promise<number>',
    '{ audience?: "owner" | "others" | "public" | undefined; }',
  );

  preserveEquivalentSpellings(current, prior);

  expect(current).toEqual(surface(
    'readValue: (id: string) => Promise<number>',
    '{ audience?: "owner" | "others" | "public" | undefined; }',
  ));
});

test('export spelling preservation keeps equivalent optional and field-order spelling', () => {
  const prior = surface(
    'readValue: (opts?: { lock?: boolean; }) => Promise<string>',
    '{ audience?: "owner" | "others" | undefined; page?: string; }',
  );
  const current = surface(
    'readValue: (opts?: { lock?: boolean; } | undefined) => Promise<string>',
    '{ page?: string; audience?: "others" | "owner"; }',
  );

  preserveEquivalentSpellings(current, prior);

  expect(current).toEqual(prior);
});

test('export spelling preservation keeps equivalent array and optional-intersection syntax', () => {
  const prior = surface(
    'readValue: (refs: ReadonlyArray<{ id: string; }>, opts?: Scope & { limit?: number; }) => Promise<Array<string>>',
    '{ ids: ReadonlyArray<string>; }',
  );
  const current = surface(
    'readValue: (refs: readonly { id: string; }[], opts?: (Scope & { limit?: number; })) => Promise<string[]>',
    '{ ids: readonly string[]; }',
  );

  preserveEquivalentSpellings(current, prior);

  expect(current).toEqual(prior);
});

test('export spelling preservation does not erase a changed alias target', () => {
  const prior = surface(
    'readValue: (probe: PurgeProbe & { kind: "named"; }) => Promise<string[]>',
    '{ ids: string[]; }',
  );
  const current = surface(
    'readValue: (probe: { kind: "named"; table: NamedProbeTable; sourceId: string; needles: readonly string[]; } & { kind: "named"; }) => Promise<string[]>',
    '{ ids: string[]; }',
  );

  preserveEquivalentSpellings(current, prior);

  expect(current).toEqual(surface(
    'readValue: (probe: { kind: "named"; table: NamedProbeTable; sourceId: string; needles: readonly string[]; } & { kind: "named"; }) => Promise<string[]>',
    '{ ids: string[]; }',
  ));
});

test('export spelling preservation keeps observed private member inventory', () => {
  const prior: Record<string, TypeSurfaceEntry[]> = {
    '.': [{ name: 'PostgresEngine', kind: 'class', members: ['private _removed', 'private _renamed'] }],
  };
  const current: Record<string, TypeSurfaceEntry[]> = {
    '.': [{ name: 'PostgresEngine', kind: 'class', members: ['private _added', 'private _renamedNow'] }],
  };

  preserveEquivalentSpellings(current, prior);

  expect(current).toEqual({
    '.': [{ name: 'PostgresEngine', kind: 'class', members: ['private _added', 'private _renamedNow'] }],
  });
});

test('export spelling preservation only restores independently verified private moves', () => {
  const prior: Record<string, TypeSurfaceEntry[]> = {
    '.': [{ name: 'PostgresEngine', kind: 'class', members: ['private chunkRead', 'private _unrelated'] }],
  };
  const current: Record<string, TypeSurfaceEntry[]> = {
    '.': [{ name: 'PostgresEngine', kind: 'class', members: ['private _added'] }],
  };

  preserveEquivalentSpellings(current, prior, new Set(), new Set(['.\0PostgresEngine\0chunkRead']));

  expect(current).toEqual({
    '.': [{ name: 'PostgresEngine', kind: 'class', members: ['private _added', 'private chunkRead'] }],
  });
});

test('private move verification rejects comment-only facade helpers', () => {
  const source = ts.createSourceFile('facade.ts', `
    class PostgresFacadeMembers {
      // private chunkRead
    }
  `, ts.ScriptTarget.Latest, true);

  expect(hasPrivateClassMemberDeclaration(source, 'PostgresFacadeMembers', 'chunkRead')).toBe(false);
});

test('private move verification rejects type-only facade helpers', () => {
  const source = ts.createSourceFile('facade.ts', `
    class PostgresFacadeMembers {
      declare private readonly chunkRead: unknown;
    }
  `, ts.ScriptTarget.Latest, true);

  expect(hasPrivateClassMemberDeclaration(source, 'PostgresFacadeMembers', 'chunkRead')).toBe(false);
});

test('compiler source overrides support virtual files without leaking to another host', () => {
  const relativeFile = `test/export-surface-empty-${randomUUID()}.ts`;
  const file = join(import.meta.dir, '..', relativeFile);
  const options = { target: ts.ScriptTarget.ESNext };
  const overridden = compilerHostWithSourceOverrides(options, { [relativeFile]: '' });
  expect(overridden.fileExists(file)).toBe(true);
  // test-reads-source-ok[structural]: a virtual compiler-host file must shadow disk without creating a source file.
  expect(overridden.readFile(file)).toBe('');
  expect(overridden.getSourceFile(file, ts.ScriptTarget.ESNext)?.text).toBe('');
  const untouched = compilerHostWithSourceOverrides(options);
  expect(untouched.fileExists(file)).toBe(false);
  // test-reads-source-ok[structural]: a separate compiler host must not inherit the virtual source override.
  expect(untouched.readFile(file)).toBeUndefined();
  expect(untouched.getSourceFile(file, ts.ScriptTarget.ESNext)).toBeUndefined();
  expect(existsSync(file)).toBe(false);
});

test('export capture sourceOverrides does not treat comments as the restored private helper', () => {
  const file = join(import.meta.dir, '..', 'src', 'core', 'postgres-engine.ts');
  const facadeFile = join(import.meta.dir, '..', 'src', 'core', 'postgres-engine', 'facade-members.ts');
  // test-reads-source-ok[structural]: compiler export capture needs the real declaration to test a comment-only in-memory replacement.
  const original = readFileSync(file, 'utf8');
  // test-reads-source-ok[structural]: the companion declaration must be replaced in memory, not changed on disk.
  const facadeOriginal = readFileSync(facadeFile, 'utf8');
  const privateHelper = '  private get chunkRead() { return unscopedExecutor(refuseAborted(this.engineSql), \'chunk reads: master engine.executeRaw, unscoped\'); }';
  const companionType = '  declare private readonly chunkRead: ReturnType<typeof unscopedExecutor>;';
  expect(original).toContain(privateHelper);
  expect(facadeOriginal).toContain(companionType);
  const prior = JSON.parse(readFileSync(join(import.meta.dir, 'fixtures', 'goldens', 'exports', 'types.json'), 'utf8')) as { golden: Record<string, TypeSurfaceEntry[]> };
  const options = {
    preserveSpellingFrom: prior.golden,
    sourceOverrides: {
      [file]: original.replace(privateHelper, '  // private chunkRead'),
      [facadeFile]: facadeOriginal.replace(companionType, '  // private chunkRead'),
    },
  };
  try {
    const postgres = typeSurface(options)['.']?.find((entry) => entry.name === 'PostgresEngine');
    expect(postgres).toBeDefined();
    expect(postgres?.members).not.toContain('private chunkRead');
  } finally {
    // test-reads-source-ok[raw-bytes]: export capture must leave the engine source byte-identical for concurrent readers.
    expect(readFileSync(file, 'utf8')).toBe(original);
    // test-reads-source-ok[raw-bytes]: export capture must leave the companion source byte-identical for concurrent readers.
    expect(readFileSync(facadeFile, 'utf8')).toBe(facadeOriginal);
  }
}, 120_000);

test('export normalization preserves punctuation inside literal types', () => {
  for (const [left, right] of [['"{b;a}"', '"{a;b}"'], ['"Array<string>"', '"string[]"'], ['"b | a"', '"a | b"']]) {
    expect(canonicalTypeText(left!)).not.toBe(canonicalTypeText(right!));
  }
});

test('export capture preserves optional-union syntax inside literal types', () => {
  const first = '"key?: string | undefined"';
  const second = '"key?: string"';
  const helperPreservesLiteral = stripImportQualifiers(first) !== stripImportQualifiers(second);

  const fixtureName = `export-surface-literal-probe-${randomUUID()}`;
  const subpath = `./${fixtureName}`;
  const file = join(import.meta.dir, '..', 'src', 'core', `${fixtureName}.ts`);
  const exports = pkg.exports as Record<string, string>;
  try {
    exports[subpath] = `./src/core/${fixtureName}.ts`;
    const before = typeSurface({ subpaths: [subpath], sourceOverrides: { [file]: `export type LiteralProbe = ${first};\n` } })[subpath];
    const after = typeSurface({ subpaths: [subpath], sourceOverrides: { [file]: `export type LiteralProbe = ${second};\n` } })[subpath];
    expect(before).toEqual([{ name: 'LiteralProbe', kind: 'type', signature: [first] }]);
    expect(after).toEqual([{ name: 'LiteralProbe', kind: 'type', signature: [second] }]);
    expect({ helperPreservesLiteral, capturePreservesLiteral: JSON.stringify(after) !== JSON.stringify(before) }).toEqual({ helperPreservesLiteral: true, capturePreservesLiteral: true });
  } finally {
    delete exports[subpath];
    expect(existsSync(file)).toBe(false);
  }
}, 120_000);

test('export capture preserves literal replacement metacharacters', () => {
  const first = '"$&"';
  const second = '"__gbrain_export_surface_literal_0__"';
  const helperPreservesLiteral = stripImportQualifiers(first) !== stripImportQualifiers(second);

  const fixtureName = `export-surface-replacement-probe-${randomUUID()}`;
  const subpath = `./${fixtureName}`;
  const file = join(import.meta.dir, '..', 'src', 'core', `${fixtureName}.ts`);
  const exports = pkg.exports as Record<string, string>;
  try {
    exports[subpath] = `./src/core/${fixtureName}.ts`;
    const before = typeSurface({ subpaths: [subpath], sourceOverrides: { [file]: `export type ReplacementProbe = ${first};\n` } })[subpath];
    const after = typeSurface({ subpaths: [subpath], sourceOverrides: { [file]: `export type ReplacementProbe = ${second};\n` } })[subpath];
    expect(before).toEqual([{ name: 'ReplacementProbe', kind: 'type', signature: [first] }]);
    expect(after).toEqual([{ name: 'ReplacementProbe', kind: 'type', signature: [second] }]);
    expect({ helperPreservesLiteral, capturePreservesLiteral: JSON.stringify(after) !== JSON.stringify(before) }).toEqual({ helperPreservesLiteral: true, capturePreservesLiteral: true });
  } finally {
    delete exports[subpath];
    expect(existsSync(file)).toBe(false);
  }
}, 120_000);

test('export capture rejects unknown explicit subpath filters', () => {
  expect(() => typeSurface({ subpaths: ['./nonexistent-subpath'] })).toThrow('unknown export subpath: ./nonexistent-subpath');
});

test('import qualifier normalization preserves literal contents and union spelling', () => {
  expect(stripImportQualifiers('"$&"')).toBe('"$&"');
  expect(stripImportQualifiers('"$&"')).not.toBe(stripImportQualifiers('"__gbrain_export_surface_literal_0__"'));
  expect(stripImportQualifiers('import("src/core/a.ts").Thing')).toBe('Thing');
  expect(stripImportQualifiers('"import(\\"src/core/a.ts\\").Thing"')).toBe('"import(\\"src/core/a.ts\\").Thing"');
  expect(stripImportQualifiers('__@Thing@7')).toBe('[Thing]');
  expect(stripImportQualifiers('"__@Thing@7"')).toBe('"__@Thing@7"');
  expect(stripImportQualifiers('"second" | "first"')).toBe('"first" | "second"');
});

test('import qualifier normalization preserves interpolated template literals', () => {
  expect(stripImportQualifiers('`prefix ${string} key?: string | undefined`'))
    .toBe('`prefix ${string} key?: string | undefined`');
  expect(stripImportQualifiers('`prefix ${string} "second" | "first"`'))
    .toBe('`prefix ${string} "second" | "first"`');
});

test('canonical type spelling treats nested Array syntax as equivalent', () => {
  expect(canonicalTypeText('Promise<Array<{ slug: string; title: string; }>>'))
    .toBe(canonicalTypeText('Promise<{ slug: string; title: string; }[]>'));
  expect(canonicalTypeText('Promise<Array<NewFact & { row_num: number; }>>'))
    .toBe(canonicalTypeText('Promise<(NewFact & { row_num: number; })[]>'));
});

for (const [kind, prefix] of [['call', ''], ['construct', 'new ']] as const) {
  test(`canonical type spelling preserves ${kind} overload order`, () => {
    const first = `read: { ${prefix}(x: number): number; ${prefix}(x: unknown): string; }`;
    const reversed = `read: { ${prefix}(x: unknown): string; ${prefix}(x: number): number; }`;
    expect(canonicalTypeText(first)).not.toBe(canonicalTypeText(reversed));
    const prior = surface(first, 'string');
    const current = surface(reversed, 'string');
    preserveEquivalentSpellings(current, prior);
    expect(current['.']?.[0]?.members).toEqual([reversed]);
  });
}

test('canonical type spelling only sorts distinct ordinary properties', () => {
  expect(canonicalTypeText('read: { (x: number): number; tag: string; (x: unknown): string; }'))
    .not.toBe(canonicalTypeText('read: { (x: unknown): string; tag: string; (x: number): number; }'));
  expect(canonicalTypeText('read: { nested: { (x: number): number; (x: unknown): string; }; }'))
    .not.toBe(canonicalTypeText('read: { nested: { (x: unknown): string; (x: number): number; }; }'));
  expect(canonicalTypeText('{ read(x: number): number; read(x: unknown): string; }'))
    .not.toBe(canonicalTypeText('{ read(x: unknown): string; read(x: number): number; }'));
  expect(canonicalTypeText('{ value: number; value: string; }'))
    .not.toBe(canonicalTypeText('{ value: string; value: number; }'));
  expect(canonicalTypeText('{ readonly second?: number; first: string; }'))
    .toBe(canonicalTypeText('{ first: string; readonly second?: number; }'));
});

test('checker-path method comparison rejects a narrowed facade parameter', () => {
  const file = join(import.meta.dir, `export-surface-bivariance-${randomUUID()}.ts`);
  const text = `
    export interface BrainEngine {
      readLinkedMember(system: string): Promise<string>;
    }
    export class PostgresFacadeMembers {
      readLinkedMember(system: 'slack'): Promise<string> {
        return Promise.resolve(system);
      }
    }
  `;
  const options = { strict: true, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext };
  const program = ts.createProgram([file], options, compilerHostWithSourceOverrides(options, { [file]: text }));
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(file)!;
  const module = checker.getSymbolAtLocation(source)!;
  const exported = checker.getExportsOfModule(module);
  const brain = checker.getDeclaredTypeOfSymbol(exported.find((symbol) => symbol.name === 'BrainEngine')!);
  const facade = checker.getDeclaredTypeOfSymbol(exported.find((symbol) => symbol.name === 'PostgresFacadeMembers')!);
  const brainMember = checker.getPropertyOfType(brain, 'readLinkedMember')!;
  const facadeMember = checker.getPropertyOfType(facade, 'readLinkedMember')!;
  const brainType = checker.getTypeOfSymbolAtLocation(brainMember, brainMember.valueDeclaration!);
  const facadeType = checker.getTypeOfSymbolAtLocation(facadeMember, facadeMember.valueDeclaration!);

  // This is true because TypeScript treats method parameters bivariantly.
  expect(checker.isTypeAssignableTo(facadeType, brainType)).toBe(true);
  expect(checker.isTypeAssignableTo(brainType, facadeType)).toBe(true);
  expect(equivalentMethodContracts(checker, facadeType, brainType)).toBe(false);
  expect(existsSync(file)).toBe(false);
});

test('checker-path method comparison preserves rest and optional parameter contracts', () => {
  const file = join(import.meta.dir, `export-surface-parameters-${randomUUID()}.ts`);
  const text = `
    export interface Contracts {
      rest(...values: string[]): void;
      array(values: string[]): void;
      optional(value?: string): void;
      required(value: string | undefined): void;
      optionalCopy(value?: string): void;
    }
  `;
  const options = { strict: true, target: ts.ScriptTarget.ESNext };
  const program = ts.createProgram([file], options, compilerHostWithSourceOverrides(options, { [file]: text }));
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(file)!;
  const module = checker.getSymbolAtLocation(source)!;
  const contracts = checker.getDeclaredTypeOfSymbol(checker.getExportsOfModule(module)[0]!);
  // Signature internals are not part of TypeScript's public API contract.
  const publicChecker = new Proxy(checker, {
    get(target, property) {
      if (property !== 'getSignaturesOfType') return Reflect.get(target, property);
      return (type: ts.Type, kind: ts.SignatureKind) => target.getSignaturesOfType(type, kind).map(signature =>
        new Proxy(signature, {
          get(value, key) {
            if (key === 'minArgumentCount' || key === 'hasRestParameter') {
              throw new Error(`Non-public Signature field: ${String(key)}`);
            }
            return Reflect.get(value, key);
          },
        }));
    },
  });
  const method = (name: string): ts.Type => {
    const symbol = checker.getPropertyOfType(contracts, name)!;
    return checker.getTypeOfSymbolAtLocation(symbol, symbol.valueDeclaration!);
  };
  expect(equivalentMethodContracts(publicChecker, method('optional'), method('optionalCopy'))).toBe(true);
  expect(equivalentMethodContracts(publicChecker, method('optional'), method('required'))).toBe(false);
  expect(equivalentMethodContracts(publicChecker, method('rest'), method('array'))).toBe(false);
  expect(equivalentMethodContracts(publicChecker, method('array'), method('rest'))).toBe(false);
  expect(existsSync(file)).toBe(false);
});
