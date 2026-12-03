/**
 * extract_entities by a member's key on a repo-less brain: the stub pages it creates.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: (1) a member whose writes must name it in readable_by (a labelled-only member) never leaves an entity
 *    stub that does not name it, as put_page refuses the same create; (2) a stub never replaces a page that appeared at
 *    its slug after extract_entities looked, so a private page the owner writes meanwhile keeps its text and its label.
 *  - Regression: the repo-less stub write goes through importFromContent with no write authority and no create-only
 *    precondition, and its catch falls back to an unconditional putPage, so neither check runs.
 *  - Why existing coverage misses it: test/access-hidden-page-writes.test.ts and
 *    test/engine-parity/member-writes-hidden-entities.test.ts cover pages that exist before the call and members that
 *    are not labelled-only; test/extract-entities-managed.test.ts covers the managed path, which checks both.
 *  - Seam: a real token bound to a member, served through the real bearer check and the tool dispatch.
 *
 * Both cases are known red until their fixes land (surfaced finding bd182cca): test.failing keeps them running and
 * fails the suite the day a fix makes them pass, so the pin is removed with the fix.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { startServeHttp } from './helpers/live-mcp-servers.ts';
import { FIXTURE_MEMBER } from './engine-parity/bound-key.ts';
import { OPEN, put, memberKey, rawCall } from './engine-parity/member-hidden-fixture.ts';

const RACED = 'people/zed-example';
const LABELLED = 'people/yan-example';
const OWNER_TEXT = 'Zed Example private notes the owner wrote';

describe('extract_entities stubs by a member key on a repo-less brain', () => {
  let engine: BrainEngine;
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite' } as never);
    await engine.initSchema();
    await put(engine, OPEN);
    await memberKey(engine);
  });
  afterAll(async () => { await engine.disconnect(); });

  // Known red, bd182cca (stub create race): the stub write replaces the owner's page, its text and its private label.
  test.failing('a private page the owner writes while the call runs keeps its text and its label', async () => {
    const original = engine.readPageHiddenFromCaller.bind(engine);
    let raced = false;
    const spy = spyOn(engine, 'readPageHiddenFromCaller').mockImplementation(async (sourceId, slug, opts) => {
      const hidden = await original(sourceId, slug, opts);
      if (!raced && slug === RACED) {
        raced = true;
        await put(engine, RACED, { visibility: 'private' }, { title: 'Zed Example', text: OWNER_TEXT });
        return false; // the probe ran before the owner's write landed
      }
      return hidden;
    });
    const live = await startServeHttp(engine, { surface: 'full' });
    try {
      await rawCall(live.base, 'extract_entities', { text: 'Lunch with Zed Example went well.', source_slug: OPEN });
      expect(raced).toBe(true);
      const page = await engine.getPage(RACED);
      expect({ text: page?.compiled_truth, visibility: page?.frontmatter?.visibility })
        .toEqual({ text: OWNER_TEXT, visibility: 'private' });
    } finally { spy.mockRestore(); await live.close(); }
  }, 120_000);

  // Known red, bd182cca (labelled-only stubs): the stub lands with no readable_by, so the member that wrote it cannot read it back.
  // Runs last: it leaves the member labelled-only.
  test.failing('a labelled-only member leaves no stub that does not name it', async () => {
    await engine.executeRaw('UPDATE access_members SET labelled_only = true WHERE id = $1', [FIXTURE_MEMBER]);
    const live = await startServeHttp(engine, { surface: 'full' });
    try {
      const reply = await rawCall(live.base, 'extract_entities', { text: 'Lunch with Yan Example went well.', source_slug: OPEN });
      const stub = await engine.getPage(LABELLED);
      const readers = (stub?.frontmatter?.readable_by ?? null) as string[] | null;
      expect({ ok: reply.ok, stub: stub === null ? null : { readers } })
        .toEqual({ ok: reply.ok, stub: stub === null ? null : { readers: expect.arrayContaining([FIXTURE_MEMBER]) } });
    } finally { await live.close(); }
  }, 120_000);
});
