/**
 * extract_facts pins a turn's facts private when the turn names a source page the caller cannot see, so a hidden page and a
 * missing one look the same (an existence oracle: the visibility the reply names, or the facts it saves, would otherwise tell
 * a reader a page exists). That guard asked the bare transport flag, so a local `--as <member>` preview named
 * visibility "world" for a page that is missing, where the member's own key names "private".
 *
 * The brain has no chat model here, so extract_facts answers with the keyless self-extract instruction, which names the
 * resolved visibility. Controls: the member's key, a key with no source grant, and the trusted local CLI (world, unchanged);
 * a page that exists and is readable keeps the asked visibility for the member and the preview alike.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { testBackends } from './helpers/test-backends.ts';
import { openMemberBrain, type MemberBrain, type MemberCaller } from './helpers/as-member-brain.ts';

const PIN = (text: string) => /visibility: \\?"(world|private)\\?"/.exec(text)?.[1] ?? 'none';

for (const kind of testBackends()) {
  describe(`--as extract_facts hidden origin page (${kind})`, () => {
    let brain: MemberBrain;
    let noGrant: MemberCaller;
    beforeAll(async () => {
      brain = await openMemberBrain(kind, 'as-extract-origin');
      noGrant = await brain.mint('as-extract-origin-no-grant', { sources: [] });
      await brain.engine.putPage('notes/zqorigin-private', { type: 'note', title: 'Zqorigin Private', compiled_truth: 'A private page.', timeline: '', frontmatter: { visibility: 'private' } } as never);
      await brain.engine.putPage('notes/zqorigin-open', { type: 'note', title: 'Zqorigin Open', compiled_truth: 'An open page.', timeline: '' });
    }, 120_000);
    afterAll(async () => { await brain?.close(); });

    const params = (slug: string) => ({ turn_text: 'Zq met Ana at the market on Friday.', visibility: 'world', source_slug: slug });

    test('a source page that does not exist pins the facts private for the member and the preview; the local CLI keeps world', async () => {
      const p = params('notes/zqorigin-missing');
      const seen = {
        remote: PIN(await brain.remote('extract_facts', p)),
        noGrant: PIN(await brain.remote('extract_facts', p, noGrant)),
        as: PIN(await brain.as('extract_facts', p)),
        local: PIN(await brain.local('extract_facts', p)),
      };
      expect(seen).toEqual({ remote: 'private', noGrant: 'private', as: 'private', local: 'world' });
    }, 120_000);

    test('a private page the member cannot read looks the same as a missing one, to the member and to the preview', async () => {
      const p = params('notes/zqorigin-private');
      expect({ remote: PIN(await brain.remote('extract_facts', p)), as: PIN(await brain.as('extract_facts', p)), local: PIN(await brain.local('extract_facts', p)) })
        .toEqual({ remote: 'private', as: 'private', local: 'private' });
    }, 120_000);

    test('a source page the member can read keeps the asked visibility for the member and the preview', async () => {
      const p = params('notes/zqorigin-open');
      expect({ remote: PIN(await brain.remote('extract_facts', p)), as: PIN(await brain.as('extract_facts', p)), local: PIN(await brain.local('extract_facts', p)) })
        .toEqual({ remote: 'world', as: 'world', local: 'world' });
    }, 120_000);
  });
}
