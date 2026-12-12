/**
 * fetch reads a page by the id a search row carries, which names the page's source. A remote member's key is refused (page_not_found)
 * for an id naming a source outside its reach; a local `--as <member>` preview runs with `remote` false and the source checks that
 * ask the bare flag. This pins that the preview is refused the same way for an id naming another member's personal source and
 * reads a shared source id the member's floor includes, and that the trusted local CLI still reads either.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { testBackends } from './helpers/test-backends.ts';
import { openMemberBrain, type MemberBrain } from './helpers/as-member-brain.ts';
import { encodeDeepResearchId } from '../src/core/deep-research-id.ts';
import { addMember } from '../src/core/access/members.ts';
import { bindMemberSource } from '../src/core/access/member-sources.ts';

const OTHER = 'carol-example';
const PERSONAL = 'dm-carol-example';
const TEAM = 'team-example';
const SECRET = 'people/zq-fetch-secret';
const SHARED = 'people/zq-fetch-shared';
const text = (out: unknown) => JSON.stringify(out);

for (const kind of testBackends()) {
  describe(`--as fetch source scope (${kind})`, () => {
    let brain: MemberBrain;
    beforeAll(async () => {
      brain = await openMemberBrain(kind, 'as-fetch-scope');
      for (const id of [TEAM, PERSONAL]) await brain.engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"federated": true}'::jsonb) ON CONFLICT (id) DO NOTHING`, [id]);
      await addMember(brain.engine, OTHER);
      await bindMemberSource(brain.engine, OTHER, PERSONAL);
      const put = (slug: string, title: string, sourceId: string) => brain.engine.putPage(slug, { type: 'person', title, compiled_truth: `${title} keeps a ledger.`, timeline: '' }, { sourceId });
      await put(SECRET, 'Zq Fetch Secret', PERSONAL);
      await put(SHARED, 'Zq Fetch Shared', TEAM);
    }, 120_000);
    afterAll(async () => { await brain?.close(); });

    test('an id naming another member\'s personal source is page_not_found under --as, as for the member\'s key and a no-grant key', async () => {
      const id = encodeDeepResearchId(PERSONAL, SECRET);
      const key = await brain.mint('as-fetch-key', { sources: ['default', TEAM] });
      const bare = await brain.mint('as-fetch-bare', { sources: [] });
      const remote = text(await brain.rawRemote('fetch', { id }, key));
      expect(remote).toContain('page_not_found');
      expect(text(await brain.rawRemote('fetch', { id }, bare))).toContain('page_not_found');
      expect(text(await brain.rawAs('fetch', { id }))).toContain('page_not_found');
      expect(text(await brain.rawLocal('fetch', { id }))).toContain('Zq Fetch Secret');
    }, 120_000);

    test('a shared source id the member reads is fetched under --as and by the member\'s key; a key not granted it is refused', async () => {
      const id = encodeDeepResearchId(TEAM, SHARED);
      const key = await brain.mint('as-fetch-team-key', { sources: ['default', TEAM] });
      const narrow = await brain.mint('as-fetch-narrow', { sources: ['default'] });
      expect(text(await brain.rawRemote('fetch', { id }, key))).toContain('Zq Fetch Shared');
      expect(text(await brain.rawAs('fetch', { id }))).toContain('Zq Fetch Shared');
      expect(text(await brain.rawRemote('fetch', { id }, narrow))).toContain('page_not_found');
      expect(text(await brain.rawLocal('fetch', { id }))).toContain('Zq Fetch Shared');
    }, 120_000);
  });
}
