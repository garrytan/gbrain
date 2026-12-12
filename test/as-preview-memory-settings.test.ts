/**
 * get_memory_settings tells each caller the writeback rule to follow. A team member's rule says its saves stay private to it
 * ("Omit visibility: your saves stay private to you"); the brain owner speaking for itself gets the shared-brain rule. The
 * member form was chosen on the bare transport flag, so a local `--as <member>` preview got the owner's rule where the
 * member's own key gets the member rule.
 *
 * Controls: the member's key (member rule), the trusted local CLI (no member form, byte-identical), the owner's own key and
 * `--as <owner>` (no member form: the owner speaks for itself), and a key with no source grant (the same member rule).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { testBackends } from './helpers/test-backends.ts';
import { openMemberBrain, OWNER, type MemberBrain, type MemberCaller } from './helpers/as-member-brain.ts';
import { asCliCall, asText } from './helpers/as-cli.ts';
import { withEnv } from './helpers/with-env.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';

const MEMBER_RULE = 'your saves stay private to you';

for (const kind of testBackends()) {
  describe(`--as get_memory_settings member rule (${kind})`, () => {
    let brain: MemberBrain;
    let owner: MemberCaller;
    let noGrant: MemberCaller;
    beforeAll(async () => {
      brain = await openMemberBrain(kind, 'as-memory-settings');
      owner = await brain.mint('as-memory-settings-owner', { member: OWNER });
      noGrant = await brain.mint('as-memory-settings-no-grant', { sources: [] });
    }, 120_000);
    afterAll(async () => { await brain?.close(); });

    const asOwner = () => withEnv({ GBRAIN_HOME: brain.home }, async () => { __resetPrivateVisibilityCacheForTests(); return asText(await asCliCall(brain.engine, OWNER, 'get_memory_settings', {})); });
    const has = (text: string) => text.includes(MEMBER_RULE);

    test('the member rule reaches the member\'s key and the --as preview of that member; the local CLI keeps the shared rule', async () => {
      const seen = {
        remote: has(await brain.remote('get_memory_settings', {})),
        noGrant: has(await brain.remote('get_memory_settings', {}, noGrant)),
        as: has(await brain.as('get_memory_settings', {})),
        local: has(await brain.local('get_memory_settings', {})),
      };
      expect(seen).toEqual({ remote: true, noGrant: true, as: true, local: false });
    }, 120_000);

    test('the owner speaks for itself on its own key and under --as <owner>: no member rule either way', async () => {
      expect({ remote: has(await brain.remote('get_memory_settings', {}, owner)), as: has(await asOwner()) }).toEqual({ remote: false, as: false });
    }, 120_000);
  });
}
