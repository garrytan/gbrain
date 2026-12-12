/**
 * learned_keep / learned_undo answer an id the caller cannot read as "not found". A decided item whose target is gone from
 * the caller's view (here a private fact the member cannot read) reads as `already` (state kept) only to a caller that reads
 * the whole ledger. That decision was taken on the bare transport flag, so a local `--as <member>` preview told the
 * operator the hidden item's state where the member's own key gets not_found.
 *
 * Controls: the member's key (not_found), a key with no source grant (refused or not_found, never the state), the trusted
 * local CLI (already, the same bytes as before), and the member's own readable item (still decided for both).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { testBackends } from './helpers/test-backends.ts';
import { openMemberBrain, type MemberBrain, type MemberCaller } from './helpers/as-member-brain.ts';
import { payloadOf } from './helpers/as-payload.ts';

const ENTITY = 'people/zqdecide-example';

for (const kind of testBackends()) {
  describe(`--as learned decide (${kind})`, () => {
    let brain: MemberBrain;
    let noGrant: MemberCaller;
    let hiddenId: string;
    let openId: string;
    beforeAll(async () => {
      brain = await openMemberBrain(kind, 'as-learned-decide');
      noGrant = await brain.mint('as-learned-no-grant', { sources: [] });
      const { engine } = brain;
      await engine.putPage(ENTITY, { type: 'person', title: 'Zqdecide Example', compiled_truth: 'Zqdecide Example.', timeline: '' });
      const fact = async (text: string, visibility: string) => Number((await engine.executeRaw<{ id: number | string }>(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source) VALUES ('default', $1, $2, 'fact', $3, 'fixture') RETURNING id`, [ENTITY, text, visibility]))[0]!.id);
      const decided = async (factId: number) => String((await engine.executeRaw<{ id: number | string }>(
        `INSERT INTO learning_items (run_id, source_id, kind, target_table, target_id, subject_slug, state) VALUES ($1::uuid, 'default', 'fact_added', 'facts', $2, NULL, 'kept') RETURNING id`, [randomUUID(), factId]))[0]!.id);
      hiddenId = await decided(await fact('zqdecide private claim', 'private'));
      openId = await decided(await fact('zqdecide world claim', 'world'));
    }, 120_000);
    afterAll(async () => { await brain?.close(); });

    const results = (out: unknown) => (payloadOf(out)?.results ?? []) as Array<{ id: string; status: string; reason?: string }>;
    const statusOf = (out: unknown, id: string) => results(out).find(r => r.id === id)?.status ?? 'absent';

    // The trusted local undo acts on the item (undone); only the keep answers `already`. The undo runs last so its write cannot colour a read.
    for (const [op, localStatus] of [['learned_keep', 'already'], ['learned_undo', 'undone']] as const) {
      test(`${op}: a hidden decided item is not_found to the preview, as to the member's key; the local CLI reads its state`, async () => {
        const params = { ids: hiddenId };
        const seen = {
          remote: statusOf(await brain.rawRemote(op, params), hiddenId),
          as: statusOf(await brain.rawAs(op, params), hiddenId),
          local: statusOf(await brain.rawLocal(op, params), hiddenId),
        };
        expect(seen).toEqual({ remote: 'not_found', as: 'not_found', local: localStatus });
      }, 120_000);

      test(`${op}: a key with no source grant never learns the hidden item's state (${kind})`, async () => {
        const out = await brain.rawRemote(op, { ids: hiddenId }, noGrant).catch((e: unknown) => ({ refused: String(e) }));
        expect(statusOf(out, hiddenId)).not.toBe('already');
      }, 120_000);

      if (op === 'learned_keep') test(`${op}: the member's own readable decided item answers the same for the member and the preview`, async () => {
        const params = { ids: openId };
        expect({ remote: statusOf(await brain.rawRemote(op, params), openId), as: statusOf(await brain.rawAs(op, params), openId) }).toEqual({ remote: 'already', as: 'already' });
      }, 120_000);
    }
  });
}
