import { expect, test } from 'bun:test';
import { canonicalTypeText, preserveEquivalentSpellings, type TypeSurfaceEntry } from './helpers/export-surface.ts';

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
