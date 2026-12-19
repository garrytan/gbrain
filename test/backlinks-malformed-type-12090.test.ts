/**
 * #12090: a malformed `get_backlinks` type selector is refused, not read as
 * omitted.
 *
 * Protects: `parseBacklinkType`, shared by the edge mode (`backlinkTypeFilter`)
 * and the page mode (`readBacklinkPage`), answers `invalid_params` for a
 * supplied selector that is not a string (an array, a boolean, an object, a
 * number), before any engine read, as it does for a blank string
 * (blank-read-selectors.test.ts). Omission and `null` still mean unrestricted.
 * Fails when: the parser returns "no filter" for every non-string value, so
 * both modes run an unrestricted read for an explicit, malformed selector
 * (master: `type: ['person']`, `false` and `{}` read every referrer).
 * Seam: an engine stub that throws on any access, so a refusal is proven to
 * come before the first query.
 */
import { describe, expect, mock, test } from 'bun:test';
import { loadOperation } from '../src/core/operation-load.ts';
import { backlinkTypeFilter, parseBacklinkType, readBacklinkPage } from '../src/core/ops/backlinks-paged.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';

function stubCtx() {
  const access = mock(() => { throw new Error('unexpected engine access'); });
  const ctx = { remote: false, sourceId: 'default', engine: new Proxy({}, { get: access }) } as OperationContext;
  return { ctx, access };
}

const SLUG = 'notes/orchard-example';
const policy = { sourceId: 'default' };
const MALFORMED: Array<[string, unknown]> = [['a one-element array', ['person']], ['an empty array', []], ['false', false], ['an empty object', {}], ['a number', 7]];

describe('#12090 get_backlinks refuses a malformed type selector before reading', () => {
  for (const [label, value] of MALFORMED) {
    test(`${label}: the parser and both read modes answer invalid_params without touching the engine`, async () => {
      const { ctx, access } = stubCtx();
      expect(() => parseBacklinkType(ctx, value)).toThrow(expect.objectContaining({ code: 'invalid_params' }));
      await expect(backlinkTypeFilter(ctx, { slug: SLUG, type: value }, policy)).rejects.toMatchObject({ code: 'invalid_params' });
      await expect(readBacklinkPage(ctx, { slug: SLUG, group: 'page', type: value }, policy)).rejects.toMatchObject({ code: 'invalid_params' });
      const op = (await loadOperation('get_backlinks'))!;
      await expect(op.handler(ctx, { slug: SLUG, type: value })).rejects.toMatchObject({ code: 'invalid_params' });
      await expect(op.handler(ctx, { slug: SLUG, group: 'page', type: value })).rejects.toMatchObject({ code: 'invalid_params' });
      expect(access).not.toHaveBeenCalled();
    });
  }

  test('omission and null still select every referrer type', async () => {
    const { ctx, access } = stubCtx();
    expect(parseBacklinkType(ctx, undefined)).toBeUndefined();
    expect(parseBacklinkType(ctx, null)).toBeUndefined();
    expect(await backlinkTypeFilter(ctx, { slug: SLUG }, policy)).toBeUndefined();
    expect(await backlinkTypeFilter(ctx, { slug: SLUG, type: null }, policy)).toBeUndefined();
    expect(parseBacklinkType(ctx, 'person')).toBe('person');
    expect(access).not.toHaveBeenCalled();
  });
});
