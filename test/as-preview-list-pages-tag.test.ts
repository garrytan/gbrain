/**
 * A tag read from a quoted agent-written page comes back fenced for a remote reader, and list_pages unquotes a fenced tag
 * filter so the copied-back tag finds the page. A local `--as <member>` preview is handed the fenced tag (get_tags follows the
 * member's read policy) but list_pages left the filter fenced because `remote` is false, so the preview's own tag never matched.
 * Under --as list_pages unquotes the filter as the member's key does. Controls: the member's key, the trusted local CLI (stored
 * tag, unfenced), and a remote key with no source grant (it reads the default source, where the page lives).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { testBackends } from './helpers/test-backends.ts';
import { openMemberBrain, type MemberBrain } from './helpers/as-member-brain.ts';
import { payloadOf } from './helpers/as-payload.ts';

const TAG = 'zqlisttag-willow';
const SLUG = 'notes/zq-list-tag-example';
const slugsOf = (out: unknown): string[] => {
  const body = payloadOf(out);
  const listed = body?.response_meta !== undefined ? body.result : body;
  const rows = Array.isArray(listed) ? listed : listed?.pages ?? listed?.results ?? [];
  return rows.map((r: { slug: string }) => r.slug);
};

for (const kind of testBackends()) {
  describe(`--as list_pages tag filter (${kind})`, () => {
    let brain: MemberBrain;
    beforeAll(async () => {
      brain = await openMemberBrain(kind, 'as-list-tag');
      const out = await brain.rawRemote('put_page', { slug: SLUG, content: `---\ntype: note\ntitle: Zq List Tag\ntags: ["${TAG}"]\n---\n\nA note by the member's agent.`, request_id: randomUUID() });
      expect((out as { isError?: boolean }).isError).not.toBe(true);
    }, 120_000);
    afterAll(async () => { await brain?.close(); });

    test('a fenced tag copied from get_tags finds the page under --as, as under the member\'s key', async () => {
      const remoteTags = payloadOf(await brain.rawRemote('get_tags', { slug: SLUG })) as string[];
      expect(remoteTags).toHaveLength(1);
      expect(remoteTags[0]).not.toBe(TAG);
      const asTags = payloadOf(await brain.rawAs('get_tags', { slug: SLUG })) as string[];
      expect(asTags).toEqual(remoteTags);
      const remote = slugsOf(await brain.rawRemote('list_pages', { tag: remoteTags[0] }));
      const as = slugsOf(await brain.rawAs('list_pages', { tag: asTags[0] }));
      expect({ remote, as }).toEqual({ remote: [SLUG], as: [SLUG] });
    }, 120_000);

    test('the trusted local CLI filters by the stored tag', async () => {
      expect(slugsOf(await brain.rawLocal('list_pages', { tag: TAG }))).toEqual([SLUG]);
    }, 120_000);

    test('a remote key with no source grant reads the default source and unquotes the same fenced tag', async () => {
      const bare = await brain.mint('as-list-tag-bare', { sources: [] });
      const tags = payloadOf(await brain.rawRemote('get_tags', { slug: SLUG })) as string[];
      expect(slugsOf(await brain.rawRemote('list_pages', { tag: tags[0] }, bare))).toEqual([SLUG]);
    }, 120_000);
  });
}
