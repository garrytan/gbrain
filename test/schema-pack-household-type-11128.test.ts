/**
 * #11128: `gbrain-base-v2` (the init default) must declare `household`, matching
 * `gbrain-base.yaml`, so `household_add` records do not trigger
 * `page_type_undeclared` warnings or get retyped to `note` by `unify-types`.
 */
import { describe, expect, test } from 'bun:test';
import { classifyStoredType } from '../src/core/schema-pack/type-usage.ts';
import { bundledPackPath } from '../src/core/schema-pack/bundled-assets.ts';
import { loadPackFromFile } from '../src/core/schema-pack/loader.ts';
import { mergeInheritedManifest } from '../src/core/schema-pack/merge.ts';
import { extractableTypesFromPack } from '../src/core/schema-pack/extractable.ts';

describe('household page type in gbrain-base-v2 (#11128)', () => {
  test('gbrain-base-v2 declares household as a non-extractable annotation, and company-brain inherits it', () => {
    const base = loadPackFromFile(bundledPackPath('gbrain-base-v2')!);
    expect(classifyStoredType('household', base)).toEqual({ kind: 'canonical' });
    expect(base.page_types.find(t => t.name === 'household')).toMatchObject({
      primitive: 'annotation',
      path_prefixes: [],
      aliases: [],
      extractable: false,
      expert_routing: false,
    });
    expect(extractableTypesFromPack(base).has('household')).toBe(false);

    const company = mergeInheritedManifest(
      [base],
      loadPackFromFile(bundledPackPath('company-brain')!),
      { page_types: [], link_types: [] },
    );
    expect(classifyStoredType('household', company)).toEqual({ kind: 'canonical' });
  });
});
