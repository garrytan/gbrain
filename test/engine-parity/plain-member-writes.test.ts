/**
 * BrainEngine parity — a plain member's (no labelled-only grant) writes on a brain where another member has the grant,
 * through the MCP dispatch a bound legacy token drives (put_page, capture), and the attested door's caller record
 * (access/actor.ts attestedCallerAccess).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm a plain member's put_page and capture are written and the attested door marks only the
 *    member with the grant as labelled-only. A labelled-only member's unlabelled put_page is refused with
 *    access_labelled_only_unnamed on every arm (row 32e-b-3 made the Rust create check answer as PGLite does), and so
 *    is the new stub page its extract_entities would create on a source where no reader label applies.
 *  - Regression: the write check (persistence/page-visibility.ts writerLabelledOnly) read the owner with raw SQL, which
 *    the Rust engine refuses, so every remote write on a Rust brain with a labelled-only member was refused.
 *  - Why existing coverage misses it: the write parity cases run on brains with no labelled-only member, where the
 *    check never reads the owner.
 *  - Must-fix B: the steps after a page is found (trust lowering, taint edges, timeline entry, backlink) apply to the row
 *    the call found at the revision it read, never to a page another writer saved over it at the same slug meanwhile; a new
 *    stub saves with its timeline entry and backlink in one transaction, so no save lands between them.
 *  - Seam: none. Members through addMember, tokens through mintLegacyToken and bindCredential, the real bearer check
 *    and dispatchToolCall. A refusal is returned as a value: the harness counts a thrown typed refusal as a pass.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { createSource, parityArms, resetArm, type ParityBackend } from './harness.ts';
import { servedOwnerOf } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { addMember, bindCredential } from '../../src/core/access/members.ts';
import { setMemberLabelledOnly } from '../../src/core/access/labelled-only.ts';
import { setOwner } from '../../src/core/access/owner.ts';
import { attestedCallerAccess } from '../../src/core/access/actor.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { GBrainOAuthProvider } from '../../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../../src/core/sql-query.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import type { AuthInfo } from '../../src/core/ops/contract.ts';
import { proposeRevision } from '../../src/core/access/policy.ts';
import { deriveTrust } from '../../src/core/trust/taint.ts';
import { onWrittenStub, writeEntityStub } from '../../src/core/enrichment-stub-write.ts';
import { maintenanceTransaction } from '../../src/core/persistence/attribution.ts';

const { parityTest, arms } = parityArms(testBackends());
const SRC = 'work';

/**
 * Removes the folder rule `ruleId` of `sourceId` right after `read` (an engine read the write's preparation makes) first
 * answers for `slug`: the write is then prepared under the rule and committed after it is gone. Returns whether it fired.
 *
 * The read is watched where the write runs: on the served arm that is the brain server's engine, not the client the case
 * holds (a watch on the client never fires, and the case then reports a write under a rule nobody removed). The removal
 * itself is the owner's act, so it runs outside the member's call: `removal` starts here, before the write, and only
 * waits for the signal, so it does not inherit the member's caller record (the served client would send it as the member).
 */
function removeRuleDuring(engine: BrainEngine, read: 'readSlugFolderRules' | 'listAccessRules', sourceId: string, slug: string | null, skip = 0): { fired: () => boolean; restore: () => void } {
  const target = (servedOwnerOf(engine) ?? engine) as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const original = target[read]!;
  let fired = false, reads = 0;
  let signal!: () => void;
  const signalled = new Promise<void>(resolve => { signal = resolve; });
  const removal = signalled.then(() => proposeRevision(engine, sourceId, [], { origin: 'cli', approved: true }));
  target[read] = async function (this: unknown, ...args: unknown[]) {
    const result = await original.apply(this, args);
    if (args[0] === sourceId && (slug === null || args[1] === slug) && ++reads > skip && !fired) {
      fired = true;
      signal();
      await removal;
    }
    return result;
  };
  return { fired: () => fired, restore: () => { target[read] = original; } };
}

async function seed(engine: BrainEngine, backend: ParityBackend): Promise<void> {
  await createSource(engine, backend, SRC);
  for (const id of ['alice-example', 'bob-example', 'carol-example']) await addMember(engine, id);
  await setMemberLabelledOnly(engine, 'carol-example', true, { remote: false });
}

/** The outcome of one tool call by `member`'s bound token: 'written', or the error code it was refused with. */
async function write(engine: BrainEngine, member: string, tool: 'put_page' | 'capture' | 'extract_entities', slug: string, src = SRC): Promise<string> {
  const minted = await mintLegacyToken(engine, { name: `k-${member}-${tool}`, scopes: ['read', 'write'], takesHolders: ['world'], sourceGrant: [src] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member });
  const auth = await new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), engine }).verifyAccessToken(minted.token) as unknown as AuthInfo;
  const params = tool === 'put_page' ? { slug, content: '---\ntitle: Note\n---\nHarbor notes.' }
    : tool === 'extract_entities' ? { text: 'Lunch with Kim Example went well.', source_slug: slug } : { slug, content: 'Harbor notes.' };
  return dispatchToolCall(engine, tool, params, { remote: true, transport: 'http', auth, sourceId: src, takesHoldersAllowList: ['world'] })
    .then(out => out.isError ? String((JSON.parse(out.content.map(c => c.text).join('')) as { code?: unknown }).code) : 'written',
      (e: { code?: string }) => String(e.code));
}

describe('engine parity: a plain member writes on a brain with a labelled-only member', () => {
  parityTest('put_page and capture by a plain member are written; the attested door marks only the member with the grant', {
    methods: ['putPage', 'readAccessMembers', 'getConfig', 'readWriteVisibilityProbe'],
  }, async (engine, backend) => {
    await seed(engine, backend);
    const attested = async (member: string) =>
      (await attestedCallerAccess(engine, { system: 'qm', external_id: `ext-${member}`, member }, [`member:${member}`])).labelledOnly;
    await setOwner(engine, 'alice-example'); // an owner is named, so the write check reads it and leaves bob in
    const out = {
      bobPut: await write(engine, 'bob-example', 'put_page', 'notes/by-bob'),
      bobCapture: await write(engine, 'bob-example', 'capture', 'inbox/by-bob'),
      attested: { bob: await attested('bob-example'), carol: await attested('carol-example') },
    };
    expect(out).toEqual({ bobPut: 'written', bobCapture: 'written', attested: { bob: false, carol: true } });
    return out;
  });

  // Row 32e-d-1, closed on main by 9a4a03bd36 (the owner's own write reads the stored page's privacy through typed
  // reads): the owner's own remote put_page is written, and leaves the same page row and version, on every engine.
  test('the owner\'s own remote put_page is written on every engine, with the same stored page and version', async () => {
    const seen: { backend: string; outcome: string; stored: unknown }[] = [];
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      await setOwner(arm.engine, 'alice-example');
      const outcome = await write(arm.engine, 'alice-example', 'put_page', 'notes/by-alice');
      const page = await arm.engine.getPage('notes/by-alice', { sourceId: SRC });
      const stored = { page: page && [page.title, page.type, page.compiled_truth, page.deleted_at], versions: (await arm.engine.getVersions('notes/by-alice', { sourceId: SRC })).length };
      seen.push({ backend: arm.backend, outcome, stored });
    }
    expect(arms().length).toBeGreaterThan(0);
    for (const s of seen) expect(s).toEqual({ backend: s.backend, outcome: 'written', stored: seen[0]!.stored });
    expect(seen[0]!.stored).toEqual({ page: ['Note', 'note', 'Harbor notes.', null], versions: 0 });
  }, 120_000);

  test('a labelled-only member\'s unlabelled put_page is refused with access_labelled_only_unnamed on every arm (row 32e-b-3)', async () => {
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      const outcome = await write(arm.engine, 'carol-example', 'put_page', 'notes/by-carol');
      expect({ backend: arm.backend, outcome }).toEqual({ backend: arm.backend, outcome: 'access_labelled_only_unnamed' });
    }
    expect(arms().length).toBeGreaterThan(0);
  }, 120_000);

  test('a labelled-only member\'s extract_entities stub on a source where no reader label applies is refused as put_page refuses it, on every arm', async () => {
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      await arm.engine.putPage('notes/lunch', { type: 'note', title: 'Lunch', compiled_truth: 'Lunch notes.', timeline: '', frontmatter: {} } as never, { sourceId: SRC });
      const outcome = await write(arm.engine, 'carol-example', 'extract_entities', 'notes/lunch');
      const stub = await arm.engine.getPage('people/kim-example', { sourceId: SRC });
      expect({ backend: arm.backend, outcome, stub }).toEqual({ backend: arm.backend, outcome: 'access_labelled_only_unnamed', stub: null });
    }
    expect(arms().length).toBeGreaterThan(0);
  }, 120_000);

  // put_page refuses a remote write that removes a page's readable_by line (remoteReadersChecked); reviving the page
  // needs its revision there. On the default source the member's own stamp would supply a line instead.
  test('a member\'s extract_entities stub over a soft-deleted page whose readers name it keeps that page and is refused as put_page refuses dropping readers, on every arm', async () => {
    const slug = 'people/kim-example';
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      await arm.engine.putPage('notes/lunch', { type: 'note', title: 'Lunch', compiled_truth: 'Lunch notes.', timeline: '', frontmatter: {} } as never, { sourceId: SRC });
      await arm.engine.putPage(slug, { type: 'person', title: 'Kim Example', compiled_truth: 'Kim Example notes for alice and bob.', timeline: '',
        frontmatter: { readable_by: ['member:alice-example', 'member:bob-example'] } } as never, { sourceId: SRC });
      await arm.engine.softDeletePage(slug, { sourceId: SRC });
      const extract = await write(arm.engine, 'bob-example', 'extract_entities', 'notes/lunch');
      const page = await arm.engine.getPage(slug, { sourceId: SRC, includeDeleted: true } as never);
      expect({ backend: arm.backend, extract, deleted: page?.deleted_at != null, readers: page?.frontmatter?.readable_by ?? null, text: page?.compiled_truth })
        .toEqual({ backend: arm.backend, extract: 'readable_by_invalid', deleted: true, readers: ['member:alice-example', 'member:bob-example'], text: 'Kim Example notes for alice and bob.' });
    }
    expect(arms().length).toBeGreaterThan(0);
  }, 120_000);
  // Must-fix A: the folder rules a remote write's readers rested on at preparation are read again inside the write. A
  // rule removed while the call ran used to leave the new page with no reader limit: a labelled-only member's page it
  // could not read back, or a default-source member's page every reader of the source reads.
  test('a labelled-only member\'s put_page under a folder rule that names it, with the rule removed while the write runs, is refused and stores nothing, on every arm', async () => {
    const slug = 'notes/by-carol';
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      await proposeRevision(arm.engine, SRC, [{ id: 'carol-notes', prefix: 'notes/', readable_by: ['member:carol-example'] }], { origin: 'cli', store: 'database' });
      const race = removeRuleDuring(arm.engine, 'readSlugFolderRules', SRC, slug);
      let outcome: string;
      try { outcome = await write(arm.engine, 'carol-example', 'put_page', slug); } finally { race.restore(); }
      const page = await arm.engine.getPage(slug, { sourceId: SRC });
      expect({ backend: arm.backend, fired: race.fired(), rules: await arm.engine.readSlugFolderRules(SRC, slug), outcome, page })
        .toEqual({ backend: arm.backend, fired: true, rules: null, outcome: 'access_labelled_only_unnamed', page: null });
    }
    expect(arms().length).toBeGreaterThan(0);
  }, 120_000);

  test('a labelled-only member\'s extract_entities stub under a folder rule that names it, with the rule removed while the write runs, is refused and stores nothing, on every arm', async () => {
    const slug = 'people/kim-example';
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      await proposeRevision(arm.engine, SRC, [{ id: 'carol-people', prefix: 'people/', readable_by: ['member:carol-example'] }], { origin: 'cli', store: 'database' });
      await arm.engine.putPage('notes/lunch', { type: 'note', title: 'Lunch', compiled_truth: 'Lunch notes.', timeline: '', frontmatter: {} } as never, { sourceId: SRC });
      const race = removeRuleDuring(arm.engine, 'readSlugFolderRules', SRC, slug);
      let outcome: string;
      try { outcome = await write(arm.engine, 'carol-example', 'extract_entities', 'notes/lunch'); } finally { race.restore(); }
      const stub = await arm.engine.getPage(slug, { sourceId: SRC });
      expect({ backend: arm.backend, fired: race.fired(), outcome, stub })
        .toEqual({ backend: arm.backend, fired: true, outcome: 'access_labelled_only_unnamed', stub: null });
    }
    expect(arms().length).toBeGreaterThan(0);
  }, 120_000);

  test('a default-source member\'s put_page left unstamped because a folder rule lists it, with the rule removed while the write runs, is refused and stores nothing, on every arm', async () => {
    const slug = 'notes/by-bob';
    for (const arm of arms()) {
      // default's rules are read once by the admission check, then by preparation. No phase marker exists, so the pair pins
      // it: removed at the first read the write is stored stamped; removed at the second it is refused and stores nothing.
      const seen: unknown[] = [];
      for (const skip of [0, 1]) {
        await resetArm(arm);
        await seed(arm.engine, arm.backend);
        await proposeRevision(arm.engine, 'default', [{ id: 'bob-notes', prefix: 'notes/', readable_by: ['member:bob-example'] }], { origin: 'cli', store: 'database' });
        const race = removeRuleDuring(arm.engine, 'listAccessRules', 'default', null, skip);
        let outcome: string;
        try { outcome = await write(arm.engine, 'bob-example', 'put_page', slug, 'default'); } finally { race.restore(); }
        const page = await arm.engine.getPage(slug, { sourceId: 'default' });
        seen.push({ fired: race.fired(), outcome, page: page && (page.frontmatter?.readable_by ?? 'no reader limit') });
      }
      expect({ backend: arm.backend, seen }).toEqual({ backend: arm.backend, seen: [{ fired: true, outcome: 'written', page: ['member:bob-example'] },
        { fired: true, outcome: 'revision_conflict', page: null }] });
    }
    expect(arms().length).toBeGreaterThan(0);
  }, 120_000);
  // Must-fix B: the steps after a page is found used to find it again by its slug. A page the owner saved over it meanwhile
  // (same row, new revision) then took the derived trust tier, the timeline entry and the backlink. A new stub now saves
  // with its timeline entry and backlink in one transaction, so no save can land between them; the guard that remains is
  // the existing page's later steps, which run at the revision the call read, so that is the path this test races.
  test('a page the owner saves over a member\'s existing extract_entities target before its later steps run keeps its tier and takes no timeline entry or backlink, on every arm', async () => {
    const slug = 'people/kim-example';
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      await arm.engine.putPage('notes/lunch', { type: 'note', title: 'Lunch', compiled_truth: 'Lunch notes.', timeline: '', frontmatter: {} } as never, { sourceId: SRC });
      await arm.engine.putPage(slug, { type: 'person', title: 'Kim Example', compiled_truth: 'Kim Example works on the harbor.', timeline: '', frontmatter: {} } as never, { sourceId: SRC });
      const executionEngine = (servedOwnerOf(arm.engine) ?? arm.engine) as BrainEngine;
      const target = executionEngine as unknown as { transaction: (fn: unknown) => Promise<unknown>; getPage: (...args: unknown[]) => Promise<unknown> };
      const { transaction: original, getPage: originalGetPage } = target;
      const owner: { saved: { id: number; tier: string | undefined } | null } = { saved: null };
      let save!: () => void;
      const saving = new Promise<void>(resolve => { save = resolve; }).then(async () => {
        const page = await maintenanceTransaction(executionEngine, tx => tx.putPage(slug, { type: 'person', title: 'Kim Example', compiled_truth: 'Private notes the owner keeps.',
          timeline: '', frontmatter: {} } as never, { sourceId: SRC }), { tier: 'operator_curated', origin: { channel: 'cli' } });
        const [row] = await executionEngine.readPageTrustRows({ ids: [Number(page.id)] });
        owner.saved = { id: Number(page.id), tier: row?.trust_tier };
      });
      let read = false;
      target.getPage = async function (this: unknown, ...args: unknown[]) {
        const found = await originalGetPage.apply(this, args);
        if (args[0] === slug) read = true;
        return found;
      };
      // The owner's save lands at the first transaction the call opens after it read the page: its id-and-revision-guarded
      // later step.
      target.transaction = async function (this: unknown, fn: unknown) {
        if (read && !owner.saved) {
          owner.saved = { id: 0, tier: undefined };
          save();
          await saving;
        }
        return original.call(this, fn);
      };
      let outcome: string;
      try { outcome = await write(arm.engine, 'bob-example', 'extract_entities', 'notes/lunch'); } finally { target.transaction = original; target.getPage = originalGetPage; }
      const page = await arm.engine.getPage(slug, { sourceId: SRC });
      const [row] = page ? await arm.engine.readPageTrustRows({ ids: [Number(page.id)] }) : [];
      const seen = {
        backend: arm.backend, outcome, replacedSameRow: owner.saved !== null && page !== null && Number(page.id) === owner.saved.id,
        text: page?.compiled_truth, tierKept: row?.trust_tier === owner.saved?.tier,
        timeline: (await arm.engine.getTimeline(slug, { limit: 100, sourceId: SRC } as never)).length,
        links: (await arm.engine.getLinks(slug, { sourceId: SRC } as never)).map(l => l.to_slug),
      };
      expect(seen).toEqual({ backend: arm.backend, outcome: 'written', replacedSameRow: true, text: 'Private notes the owner keeps.', tierKept: true, timeline: 0, links: [] });
    }
    expect(arms().length).toBeGreaterThan(0);
  }, 120_000);
  test('A proof: removed preparation rules never publish an unrestricted page', async () => {
    const seen: unknown[] = [];
    for (const arm of arms()) {
      for (const tool of ['put_page', 'extract_entities'] as const) {
        await resetArm(arm);
        await seed(arm.engine, arm.backend);
        const slug = tool === 'put_page' ? 'notes/by-carol' : 'people/kim-example';
        if (tool === 'extract_entities') await arm.engine.putPage('notes/lunch', {
          type: 'note', title: 'Lunch', compiled_truth: 'Lunch notes.', timeline: '', frontmatter: {},
        }, { sourceId: SRC });
        await proposeRevision(arm.engine, SRC, [{ id: 'private-folder', prefix: tool === 'put_page' ? 'notes/' : 'people/',
          readable_by: ['member:carol-example'] }], { origin: 'cli', store: 'database' });
        const race = removeRuleDuring(arm.engine, 'readSlugFolderRules', SRC, slug);
        let outcome: string;
        try { outcome = await write(arm.engine, 'carol-example', tool, tool === 'put_page' ? slug : 'notes/lunch'); }
        finally { race.restore(); }
        const page = await arm.engine.getPage(slug, { sourceId: SRC });
        seen.push({ backend: arm.backend, tool, fired: race.fired(), outcome, page: page === null ? null : page.frontmatter?.readable_by ?? 'unrestricted' });
      }
    }
    expect(seen.length).toBeGreaterThan(0);
    expect(seen).toEqual(seen.map(value => ({ ...(value as object), fired: true, outcome: 'access_labelled_only_unnamed', page: null })));
  }, 120_000);

  test('B proof: later steps require both the saved row id and its current revision', async () => {
    const seen: unknown[] = [];
    for (const arm of arms()) {
      await resetArm(arm);
      const slug = 'people/row-proof';
      const page = await arm.engine.putPage(slug, { type: 'person', title: 'Row Proof', compiled_truth: 'Original body.', timeline: '', frontmatter: {} });
      const first = (await arm.engine.readPageSnapshot(slug))!;
      const target = { sourceId: 'default', slug, id: Number(page.id), revision: first.revision };
      const attempt = async (saved: typeof target) => {
        let called = false;
        const result = await onWrittenStub(arm.engine, saved, async tx => {
          called = true;
          await tx.addTimelineEntry(slug, { date: '2025-06-18', summary: 'step', source: 'manual' });
          return 'written';
        });
        return { called, value: result?.value ?? null };
      };
      const wrongId = await attempt({ ...target, id: target.id + 1000 });
      await arm.engine.putPage(slug, { type: 'person', title: 'Row Proof', compiled_truth: 'Replacement body.', timeline: '', frontmatter: {} });
      const staleRevision = await attempt({ ...target });
      const current = (await arm.engine.readPageSnapshot(slug))!;
      const valid = await attempt({ ...target, revision: current.revision });
      const timeline = await arm.engine.getTimeline(slug);
      seen.push({ backend: arm.backend, wrongId, staleRevision, valid, rows: timeline.length,
        text: (await arm.engine.getPage(slug))!.compiled_truth });
    }
    expect(seen.length).toBeGreaterThan(0);
    expect(seen).toEqual(seen.map(value => ({ ...(value as object), wrongId: { called: false, value: null },
      staleRevision: { called: false, value: null }, valid: { called: true, value: 'written' }, rows: 1, text: 'Replacement body.' })));
  }, 120_000);

  test('B proof: a new stub commits its tier and mention step together, or rolls both back', async () => {
    const seen: unknown[] = [];
    for (const arm of arms()) {
      await resetArm(arm);
      for (const fail of [false, true]) {
        const slug = fail ? 'people/atomic-failure' : 'people/atomic-success';
        let sameRow = false;
        const derivation = await deriveTrust(arm.engine, [], { channel: 'derive:test', lowerTo: ['agent_written'] });
        let code = 'written';
        try {
          await writeEntityStub(arm.engine, { ctx: undefined, derivation, sourceId: 'default', scope: undefined, slug,
            plannedIncarnation: null, stub: { type: 'person', title: 'Atomic Example', content: 'Synthetic body.', frontmatter: {} },
            afterSave: async tx => {
              const page = (await tx.readPageSnapshot(slug))!.page;
              const [trust] = await tx.readPageTrustRows({ ids: [Number(page.id)] });
              sameRow = trust?.trust_tier === derivation.trust.tier;
              await tx.addTimelineEntry(slug, { date: '2025-06-18', source: 'manual', summary: 'atomic mention' });
              if (fail) throw new Error('synthetic mention failure');
            } });
        } catch (error) { code = String((error as { code?: string }).code); }
        const page = await arm.engine.getPage(slug);
        seen.push({ backend: arm.backend, fail, code, sameRow, exists: page !== null,
          rows: (await arm.engine.getTimeline(slug)).length });
      }
    }
    expect(seen.length).toBeGreaterThan(0);
    expect(seen).toEqual(seen.map(value => {
      const row = value as { fail: boolean };
      return { ...(value as object), code: row.fail ? 'internal_error' : 'written', sameRow: true, exists: !row.fail, rows: row.fail ? 0 : 1 };
    }));
  }, 120_000);

});
