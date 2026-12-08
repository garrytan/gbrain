import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import ts from 'typescript';
import { canonicalTypeText, equivalentMethodContracts, preserveEquivalentSpellings, type TypeSurfaceEntry } from './helpers/export-surface.ts';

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
