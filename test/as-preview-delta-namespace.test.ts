/**
 * `delta` keeps a cursor per (source, caller, session id). The trusted local CLI's cursor lives under the reserved
 * 'local' name; the member's key has its own. A local `gbrain delta --as bob-example` preview ran with remote false, so it
 * read and moved the OPERATOR's local cursor instead of a member namespace: a session id the operator had used showed
 * the preview everything since the operator's last wake, and the preview then moved the operator's cursor.
 *
 * Each case: the operator establishes session `s` locally, a page changes, then the member's key, the --as preview and the
 * trusted local CLI each call `delta` with that session id. The member and the preview start their own cursor (nothing to
 * report), and the preview leaves the operator's cursor where it was, so the
 * operator's next call still reports the change.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { testBackends } from './helpers/test-backends.ts';
import { openMemberBrain, type MemberBrain } from './helpers/as-member-brain.ts';
import { addMember } from '../src/core/access/members.ts';
import { asCliCall, asText } from './helpers/as-cli.ts';
import { withEnv } from './helpers/with-env.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';

const PAGE = 'notes/zqdeltans-example';
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const shows = (text: string) => text.includes(PAGE);
/** A first wake reports an empty delta and sets the cursor at now (the notice about it rides dispatch only, not the CLI preview). */
const firstWake = (text: string) => text.includes('"pages":[]');

for (const kind of testBackends()) {
  describe(`--as delta session namespace (${kind})`, () => {
    let brain: MemberBrain;
    beforeAll(async () => { brain = await openMemberBrain(kind, 'as-delta-ns'); }, 120_000);
    afterAll(async () => { await brain?.close(); });

    test('a --as preview starts its own delta cursor, as the member\'s key does, and leaves the operator\'s cursor alone', async () => {
      const session = `zq-session-${kind}`;
      const first = await brain.local('delta', { session_id: session });
      expect(firstWake(first)).toBe(true);
      await delay(20);
      await brain.engine.putPage(PAGE, { type: 'note', title: 'Zqdeltans Example', compiled_truth: 'A note written after the wake.', timeline: '' });
      await delay(20);

      const remote = await brain.remote('delta', { session_id: session });
      const as = await brain.as('delta', { session_id: session });
      // The member and the preview both start a cursor now: nothing before it is reported.
      expect({ remote: { shows: shows(remote), first: firstWake(remote) }, as: { shows: shows(as), first: firstWake(as) } })
        .toEqual({ remote: { shows: false, first: true }, as: { shows: false, first: true } });

      // The operator's own cursor did not move: the local CLI still sees the page the preview must not have consumed.
      const local = await brain.local('delta', { session_id: session });
      expect({ shows: shows(local), first: firstWake(local) }).toEqual({ shows: true, first: false });
    }, 120_000);

    test('a --as preview keeps its own session row: the local CLI\'s row and the member\'s row are three distinct namespaces', async () => {
      const session = `zq-session-rows-${kind}`;
      await brain.local('delta', { session_id: session });
      const rows = async () => (await brain.engine.executeRaw<{ client_id: string }>(
        `SELECT client_id FROM session_context_state WHERE session_id = $1 ORDER BY client_id`, [session])).map(r => r.client_id);
      expect(await rows()).toEqual(['local']);
      await brain.remote('delta', { session_id: session });
      expect(await rows()).toEqual(['as-member-brain-token', 'local']);
      await brain.as('delta', { session_id: session });
      const after = await rows();
      // The preview's namespace is neither the operator's 'local' nor the member's key: it is a third row, keyed by the previewed member.
      expect(after).toHaveLength(3);
      expect(after).toContain('local');
      expect(after).toContain('as-member-brain-token');
      const previewRows = after.filter(id => id !== 'local' && id !== 'as-member-brain-token');
      expect(previewRows).toHaveLength(1);
      expect(previewRows[0]).toMatch(/^as:bob-example(#id:[0-9a-f]{16})?$/);
    }, 120_000);

    test('two previewed members keep separate cursors: the second member\'s first wake is its own, not a continuation of the first member\'s', async () => {
      const second = 'carol-example';
      const session = `zq-session-two-${kind}`;
      const later = 'notes/zqdeltans-two-example';
      await withEnv({ GBRAIN_HOME: brain.home }, () => addMember(brain.engine, second));
      const preview = (member: string) => withEnv({ GBRAIN_HOME: brain.home }, async () => {
        __resetPrivateVisibilityCacheForTests();
        return asText(await asCliCall(brain.engine, member, 'delta', { session_id: session }));
      });
      expect(firstWake(await preview('bob-example'))).toBe(true);
      await delay(20);
      await brain.engine.putPage(later, { type: 'note', title: 'Zqdeltans Two Example', compiled_truth: 'A note written after the first member woke.', timeline: '' });
      await delay(20);
      // The second member starts its own cursor now. A cursor shared with the first member would report the page written since its wake.
      const other = await preview(second);
      expect({ shows: other.includes(later), first: firstWake(other) }).toEqual({ shows: false, first: true });
      // The first member's cursor is untouched by the second member's wake: it still reports the page.
      const again = await preview('bob-example');
      expect({ shows: again.includes(later), first: firstWake(again) }).toEqual({ shows: true, first: false });
      const rows = (await brain.engine.executeRaw<{ client_id: string }>(
        `SELECT client_id FROM session_context_state WHERE session_id = $1 ORDER BY client_id`, [session])).map(r => r.client_id);
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatch(/^as:bob-example(#id:[0-9a-f]{16})?$/);
      expect(rows[1]).toMatch(/^as:carol-example(#id:[0-9a-f]{16})?$/);
    }, 120_000);
  });
}
