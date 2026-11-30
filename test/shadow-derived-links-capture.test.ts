/**
 * The argument checks of the shadow write comparison's derived-link pair (src/shadow/derived-links-capture.ts): which rewrite calls the replay can carry.
 * The paired capture and replay themselves are tested end to end in test/shadow-write-compare.test.ts (PGLite) and test/e2e/shadow-write-compare.test.ts.
 */
import { describe, expect, test } from 'bun:test';
import { derivedArgsRefused, derivedOrigin, DERIVED_OPTIONS } from '../src/shadow/derived-links-capture.ts';

const origin = { slug: 'people/alice-example', sourceId: 'default', expectedRevision: '7', sourceIncarnation: 'inc-1' };
const row = { from_slug: 'people/alice-example', to_slug: 'companies/acme-example', link_type: 'mentions' };

describe('derivedOrigin', () => {
  test('names the origin page and the revision the rewrite expects', () => {
    expect(derivedOrigin([origin, [row]])).toEqual({ source: 'default', slug: 'people/alice-example', expectedRevision: '7' });
  });

  test('is null when the first argument names no page', () => {
    for (const first of [undefined, null, 'people/alice-example', {}, { slug: '', sourceId: 'default' }, { slug: 'a', sourceId: '' }, { slug: 'a', sourceId: 3 }]) {
      expect(derivedOrigin([first, []])).toBeNull();
    }
  });
});

describe('derivedArgsRefused', () => {
  test('a plain rewrite, with or without the options the Rust store carries, is replayable', () => {
    expect(derivedArgsRefused([origin, [row]])).toBeNull();
    expect(derivedArgsRefused([origin, [row], {}])).toBeNull();
    expect(derivedArgsRefused([{ ...origin, snapshot: undefined }, [row]])).toBeNull();
    for (const k of DERIVED_OPTIONS) expect(derivedArgsRefused([origin, [row], { [k]: true }])).toBeNull();
    expect(derivedArgsRefused([origin, [row], { wanted: undefined }])).toBeNull();
  });

  test('a rewrite with no origin or no row list is target_unresolved', () => {
    expect(derivedArgsRefused([{}, [row]])).toBe('target_unresolved');
    expect(derivedArgsRefused([origin, 'not rows'])).toBe('target_unresolved');
  });

  test('an origin snapshot or an option the Rust store refuses is rust_derived_option_unsupported', () => {
    expect(derivedArgsRefused([{ ...origin, snapshot: { body: 'x' } }, [row]])).toBe('rust_derived_option_unsupported');
    expect(derivedArgsRefused([{ ...origin, snapshot: null }, [row]])).toBe('rust_derived_option_unsupported');
    for (const k of ['wanted', 'lineGrammar', 'temporalBody']) expect(derivedArgsRefused([origin, [row], { [k]: true }])).toBe('rust_derived_option_unsupported');
  });
});
