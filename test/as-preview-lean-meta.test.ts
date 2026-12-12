/**
 * `entity` returns a lean card (no referenced_by previews, edge context, precedence or aka_sources) unless the caller
 * asks for the full one with include_meta. The default is decided by includeFullMeta (src/core/lean-meta.ts): full for the
 * trusted local CLI, lean for a remote key. A local `gbrain entity --as bob-example` preview ran with remote false, so it
 * defaulted to the FULL card and showed the member's preview more than the member's own key gets.
 *
 * Controls: the member's remote key (lean), the trusted local CLI (full, byte-identical to before), an explicit
 * include_meta from either (the caller's own choice), and the pure helper (a preview context, a remote context, a local
 * context, the thin client).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { includeFullMeta } from '../src/core/lean-meta.ts';
import { testBackends } from './helpers/test-backends.ts';
import { openMemberBrain, type MemberBrain } from './helpers/as-member-brain.ts';
import { payloadOf } from './helpers/as-payload.ts';

const NAME = 'Zqlean Example';
const REF = 'notes/zqlean-ref';
const CONTEXT = 'met at the market';

describe('includeFullMeta: the default follows the reader, not the transport flag', () => {
  test('a --as preview context defaults lean, like a remote one; a trusted local or thin-client context defaults full', () => {
    expect(includeFullMeta({ remote: false, applyRemoteReadPolicy: true })).toBe(false);
    expect(includeFullMeta({ remote: true })).toBe(false);
    expect(includeFullMeta({ remote: false })).toBe(true);
    expect(includeFullMeta({ remote: false, applyRemoteReadPolicy: false })).toBe(true);
    expect(includeFullMeta({ remote: true, thinClient: true })).toBe(true);
    expect(includeFullMeta({ remote: false, applyRemoteReadPolicy: true }, { include_meta: true })).toBe(true);
    expect(includeFullMeta({ remote: false, applyRemoteReadPolicy: true, includeMeta: true })).toBe(true);
    expect(includeFullMeta({ remote: false }, { include_meta: false })).toBe(false);
  });
});

for (const kind of testBackends()) {
  describe(`--as entity card default (${kind})`, () => {
    let brain: MemberBrain;
    beforeAll(async () => {
      brain = await openMemberBrain(kind, 'as-lean-meta');
      await brain.engine.putPage('people/zqlean-example', { type: 'person', title: NAME, compiled_truth: 'Zqlean Example is a beekeeper in Turin.', timeline: '' });
      await brain.engine.putPage(REF, { type: 'note', title: 'Zqlean Ref', compiled_truth: 'Met [Zqlean Example](people/zqlean-example) at the market.', timeline: '' });
      await brain.engine.addLink(REF, 'people/zqlean-example', CONTEXT, 'mentions', 'manual');
    }, 120_000);
    afterAll(async () => { await brain?.close(); });

    /** The card's shape. A reply with no card (a miss, a refusal, an error) throws: an absent card must never read as "lean". */
    const shape = (out: unknown) => {
      const payload = payloadOf(out);
      expect(payload?.found).toBe(true);
      const card = payload.card;
      expect(card?.entity?.slug).toBe('people/zqlean-example');
      expect(Array.isArray(card.edges)).toBe(true);
      expect(card.edges.length).toBeGreaterThan(0);
      const edgeContexts = card.edges.filter((e: { context?: unknown }) => e.context !== undefined).length;
      return { referencedBy: card.referenced_by !== undefined, edgeContext: edgeContexts > 0, akaSources: card.aka_sources !== undefined };
    };

    test('the default card is lean for a --as preview, as for the member\'s key; the local CLI keeps the full card', async () => {
      const params = { name: NAME };
      const seen = { remote: shape(await brain.rawRemote('entity', params)), as: shape(await brain.rawAs('entity', params)), local: shape(await brain.rawLocal('entity', params)) };
      expect(seen).toEqual({
        remote: { referencedBy: false, edgeContext: false, akaSources: false },
        as: { referencedBy: false, edgeContext: false, akaSources: false },
        local: { referencedBy: true, edgeContext: true, akaSources: true },
      });
    }, 120_000);

    test('include_meta: true gives the preview the full card the member\'s key gets by asking', async () => {
      const params = { name: NAME, include_meta: true };
      expect({ remote: shape(await brain.rawRemote('entity', params)), as: shape(await brain.rawAs('entity', params)) }).toEqual({
        remote: { referencedBy: true, edgeContext: true, akaSources: true },
        as: { referencedBy: true, edgeContext: true, akaSources: true },
      });
    }, 120_000);
  });
}
