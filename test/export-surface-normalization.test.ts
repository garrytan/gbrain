import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import ts from 'typescript';
import { type TypeSurfaceEntry } from './helpers/export-surface.ts';

function canonicalTypeText(text: string): string {
  return canonicalArraySuffix(canonicalObjectFields(canonicalLiteralUnions(canonicalOptionalUndefined(stripOptionalParameterParens(canonicalArraySyntax(text))))));
}

function preserveEquivalentSpellings(surface: Record<string, TypeSurfaceEntry[]>, prior: Record<string, TypeSurfaceEntry[]>): void {
  for (const [subpath, entries] of Object.entries(surface)) {
    const priorByName = new Map((prior[subpath] ?? []).map(entry => [entry.name, entry]));
    for (const entry of entries) {
      const old = priorByName.get(entry.name);
      if (!old || old.kind !== entry.kind) continue;
      for (const field of ['signature', 'members', 'statics'] as const) {
        if (!entry[field] || !old[field]) continue;
        const spelling = new Map(old[field]!.map(text => [canonicalTypeText(text), text]));
        entry[field] = entry[field]!.map(text => spelling.get(canonicalTypeText(text)) ?? text);
      }
    }
  }
}

function equivalentMethodContracts(checker: ts.TypeChecker, left: ts.Type, right: ts.Type): boolean {
  const leftSignatures = checker.getSignaturesOfType(left, ts.SignatureKind.Call);
  const rightSignatures = checker.getSignaturesOfType(right, ts.SignatureKind.Call);
  return leftSignatures.length === rightSignatures.length && leftSignatures.every((signature, index) =>
    equivalentSignatureContract(checker, signature, rightSignatures[index]!));
}

function equivalentSignatureContract(checker: ts.TypeChecker, left: ts.Signature, right: ts.Signature): boolean {
  const leftShape = signatureShape(left);
  const rightShape = signatureShape(right);
  if (left.parameters.length !== right.parameters.length || leftShape.minArgumentCount !== rightShape.minArgumentCount || leftShape.hasRestParameter !== rightShape.hasRestParameter ||
    (left.typeParameters?.length ?? 0) !== (right.typeParameters?.length ?? 0)) return false;
  for (let index = 0; index < left.parameters.length; index++) if (!equivalentSymbolType(checker, left.parameters[index]!, right.parameters[index]!)) return false;
  for (let index = 0; index < (left.typeParameters?.length ?? 0); index++) {
    if (!equivalentTypes(checker, checker.getBaseConstraintOfType(left.typeParameters![index]!), checker.getBaseConstraintOfType(right.typeParameters![index]!))) return false;
  }
  return equivalentTypes(checker, checker.getReturnTypeOfSignature(left), checker.getReturnTypeOfSignature(right));
}

function signatureShape(signature: ts.Signature): { minArgumentCount: number; hasRestParameter: boolean } {
  const parameters = signature.getDeclaration().parameters;
  return {
    minArgumentCount: parameters.filter(parameter => !parameter.questionToken && !parameter.initializer && !parameter.dotDotDotToken).length,
    hasRestParameter: parameters.some(parameter => Boolean(parameter.dotDotDotToken)),
  };
}

function equivalentSymbolType(checker: ts.TypeChecker, left: ts.Symbol, right: ts.Symbol): boolean {
  const leftAt = left.valueDeclaration ?? left.declarations?.[0];
  const rightAt = right.valueDeclaration ?? right.declarations?.[0];
  return Boolean(leftAt && rightAt && equivalentTypes(checker, checker.getTypeOfSymbolAtLocation(left, leftAt), checker.getTypeOfSymbolAtLocation(right, rightAt)));
}

function equivalentTypes(checker: ts.TypeChecker, left: ts.Type | undefined, right: ts.Type | undefined): boolean {
  return left === right || Boolean(left && right && checker.isTypeAssignableTo(left, right) && checker.isTypeAssignableTo(right, left));
}

function matchingAngle(text: string, start: number): number {
  let depth = 0;
  for (let i = start; i < text.length; i++) { if (text[i] === '<') depth++; else if (text[i] === '>' && --depth === 0) return i; }
  return -1;
}

function canonicalArraySyntax(text: string): string {
  let out = '';
  for (let i = 0; i < text.length;) {
    const array = text.startsWith('ReadonlyArray<', i) ? 'ReadonlyArray' : text.startsWith('Array<', i) ? 'Array' : null;
    if (array && (i === 0 || !/[A-Za-z0-9_$]/.test(text[i - 1]!))) {
      const end = matchingAngle(text, i + array.length);
      if (end !== -1) {
        const inner = canonicalArraySyntax(text.slice(i + array.length + 1, end));
        const value = `${hasTopLevelOperator(inner, '|') || hasTopLevelOperator(inner, '&') ? `(${inner})` : inner}[]`;
        out += array === 'ReadonlyArray' ? `readonly ${value}` : value; i = end + 1; continue;
      }
    }
    out += text[i++]!;
  }
  return out;
}

function hasTopLevelOperator(text: string, operator: '|' | '&'): boolean {
  let depth = 0;
  for (const char of text) { if ('<([{'.includes(char)) depth++; else if ('>)]}'.includes(char)) depth--; else if (char === operator && depth === 0) return true; }
  return false;
}

function canonicalOptionalUndefined(text: string): string {
  for (let at = text.lastIndexOf(' | undefined'); at >= 0; at = text.lastIndexOf(' | undefined', at - 1)) {
    const before = text.slice(0, at), unionDepth = nestingDepth(before, at);
    for (let optional = before.lastIndexOf('?: '); optional >= 0; optional = before.lastIndexOf('?: ', optional - 1)) {
      if (nestingDepth(before, optional) !== unionDepth) continue;
      if (!hasDelimiterAtDepth(before, optional + 3, at, unionDepth)) text = text.slice(0, at) + text.slice(at + ' | undefined'.length);
      break;
    }
  }
  return text;
}

function nestingDepth(text: string, end: number): number { let depth = 0; for (let i = 0; i < end; i++) { if ('<([{'.includes(text[i]!)) depth++; else if ('>)]}'.includes(text[i]!)) depth--; } return depth; }
function hasDelimiterAtDepth(text: string, start: number, end: number, depth: number): boolean {
  let current = nestingDepth(text, start);
  for (let i = start; i < end; i++) { if ('<([{'.includes(text[i]!)) current++; else if ('>)]}'.includes(text[i]!)) current--; else if ((text[i] === ',' || text[i] === ';') && current === depth) return true; }
  return false;
}
function canonicalLiteralUnions(text: string): string { return text.replace(/(?:"[^"]+"|'[^']+'|null|undefined)(?: \| (?:"[^"]+"|'[^']+'|null|undefined))+/g, part => part.split(' | ').sort().join(' | ')); }
function stripOptionalParameterParens(text: string): string { return text.replace(/(\w+\?: )\(([^()]+)\)(?=[,)])/g, '$1$2'); }
function canonicalArraySuffix(text: string): string { return text.replace(/readonly (\([^()]+\)|\{[^{}]*\}|[A-Za-z_$][A-Za-z0-9_$.]*)\[\]/g, 'ReadonlyArray<$1>').replace(/(\([^()]+\)|\{[^{}]*\}|[A-Za-z_$][A-Za-z0-9_$.]*)\[\]/g, 'Array<$1>'); }
function canonicalObjectFields(text: string): string {
  let out = '';
  for (let i = 0; i < text.length;) {
    if (text[i] !== '{') { out += text[i++]!; continue; }
    let depth = 0, end = i;
    for (; end < text.length; end++) { if (text[end] === '{') depth++; else if (text[end] === '}' && --depth === 0) break; }
    if (end === text.length) return text;
    out += `{${splitTopLevel(text.slice(i + 1, end), ';').map(canonicalTypeText).sort().join(';')}}`; i = end + 1;
  }
  return out;
}
function splitTopLevel(text: string, delimiter: string): string[] {
  const out: string[] = []; let start = 0, depth = 0;
  for (let i = 0; i < text.length; i++) { if ('<([{'.includes(text[i]!)) depth++; else if ('>)]}'.includes(text[i]!)) depth--; else if (text[i] === delimiter && depth === 0) { out.push(text.slice(start, i)); start = i + 1; } }
  out.push(text.slice(start)); return out;
}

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
