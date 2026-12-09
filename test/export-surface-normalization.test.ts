import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import ts from 'typescript';
import pkg from '../package.json';
import { canonicalTypeText, equivalentMethodContracts, hasPrivateClassMemberDeclaration, preserveEquivalentSpellings, stripImportQualifiers, typeSurface, type TypeSurfaceEntry } from './helpers/export-surface.ts';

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

test('export capture does not treat comments as the restored private helper', () => {
  const file = join(import.meta.dir, '..', 'src', 'core', 'postgres-engine.ts');
  const facadeFile = join(import.meta.dir, '..', 'src', 'core', 'postgres-engine', 'facade-members.ts');
  const original = readFileSync(file, 'utf8');
  const facadeOriginal = readFileSync(facadeFile, 'utf8');
  const privateHelper = '  private get chunkRead() { return unscopedExecutor(refuseAborted(this.engineSql), \'chunk reads: master engine.executeRaw, unscoped\'); }';
  const companionType = '  declare private readonly chunkRead: ReturnType<typeof unscopedExecutor>;';
  expect(original).toContain(privateHelper);
  expect(facadeOriginal).toContain(companionType);
  try {
    writeFileSync(file, original.replace(privateHelper, '  // private chunkRead'));
    writeFileSync(facadeFile, facadeOriginal.replace(companionType, '  // private chunkRead'));
    const prior = JSON.parse(readFileSync(join(import.meta.dir, 'fixtures', 'goldens', 'exports', 'types.json'), 'utf8')) as { golden: Record<string, TypeSurfaceEntry[]> };
    const postgres = typeSurface({ preserveSpellingFrom: prior.golden })['.']?.find((entry) => entry.name === 'PostgresEngine');
    expect(postgres?.members).not.toContain('private chunkRead');
  } finally {
    writeFileSync(file, original);
    writeFileSync(facadeFile, facadeOriginal);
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
    writeFileSync(file, `export type LiteralProbe = ${first};\n`);
    const before = typeSurface()[subpath];
    writeFileSync(file, `export type LiteralProbe = ${second};\n`);
    const after = typeSurface()[subpath];
    expect({ helperPreservesLiteral, capturePreservesLiteral: JSON.stringify(after) !== JSON.stringify(before) }).toEqual({ helperPreservesLiteral: true, capturePreservesLiteral: true });
  } finally {
    delete exports[subpath];
    unlinkSync(file);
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
    writeFileSync(file, `export type ReplacementProbe = ${first};\n`);
    const before = typeSurface()[subpath];
    writeFileSync(file, `export type ReplacementProbe = ${second};\n`);
    const after = typeSurface()[subpath];
    expect({ helperPreservesLiteral, capturePreservesLiteral: JSON.stringify(after) !== JSON.stringify(before) }).toEqual({ helperPreservesLiteral: true, capturePreservesLiteral: true });
  } finally {
    delete exports[subpath];
    unlinkSync(file);
  }
}, 120_000);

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

test('checker-path method comparison rejects a narrowed facade parameter', () => {
  const dir = mkdtempSync(join(tmpdir(), 'export-surface-bivariance-'));
  const file = join(dir, 'facade.ts');
  writeFileSync(file, `
    export interface BrainEngine {
      readLinkedMember(system: string): Promise<string>;
    }
    export class PostgresFacadeMembers {
      readLinkedMember(system: 'slack'): Promise<string> {
        return Promise.resolve(system);
      }
    }
  `);
  try {
    const program = ts.createProgram([file], { strict: true, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext });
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
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checker-path method comparison preserves rest and optional parameter contracts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'export-surface-parameters-'));
  const file = join(dir, 'parameters.ts');
  writeFileSync(file, `
    export interface Contracts {
      rest(...values: string[]): void;
      array(values: string[]): void;
      optional(value?: string): void;
      required(value: string | undefined): void;
      optionalCopy(value?: string): void;
    }
  `);
  try {
    const program = ts.createProgram([file], { strict: true, target: ts.ScriptTarget.ESNext });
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
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
