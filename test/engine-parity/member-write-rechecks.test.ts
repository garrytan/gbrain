/**
 * BrainEngine parity — what a member's remote extract_entities stores, read again at the write.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract (F2): the text a remote extract_entities stores (the excerpt around each name, in a new stub's body and in
 *    the timeline entry an existing page takes) passes the brain's secrets.on_write screen as put_page's text does:
 *    under block the call is refused with secret_in_write and nothing is written; under redact the stored text holds
 *    the `<REDACTED:pattern>` token and never the value. The source slug, which the stub's `source:` field, the
 *    timeline entry's source and the link context store, is screened with the text.
 *  - Regression: on a repo-less brain the stub and the timeline entry were written straight from the caller's text,
 *    so a credential in the excerpt reached the page (and, with embeddings on, the embedding provider).
 *  - Why existing coverage misses it: test/secrets-on-write.test.ts covers put_page and the page tools; the managed
 *    extract_entities path screens through submitPageMutations, so only the repo-less path skipped the screen.
 *  - Contract (B2): a member's new page (put_page, or the stub extract_entities creates) takes the readers the source's
 *    sharing gives it when it is saved. A source federated while the write runs refuses the write with
 *    revision_conflict and stores nothing, as a folder rule removed meanwhile does, so the page never lands with no
 *    reader limit on a source every credential without a grant now reads. A source made owner-only while the write runs
 *    refuses the member's write with page_not_found and stores nothing. On a federated source whose owner is the
 *    writer, an owner changed while the write runs is caught by the trunk's in-write binding read (0d354f91c2), which
 *    the write's reader decision follows: the page is planned under the writer's member identity and lands stamped to
 *    the writer alone, never with no reader limit under a no-longer-owner writer. An owner change takes every source row lock,
 *    so on Postgres it waits for a page write whose commit check already read the owner (two connections). A
 *    labelled-only grant takes the same locks, so it and an owner change for the same member never both succeed.
 *  - Regression (B2): the readers were decided only at preparation, and the stub write's commit check read the grant,
 *    the incarnation and the archive flag, none of which federation or owner_only changes.
 *  - Contract (C2): when extract_entities finds a page that already exists at an entity's slug, its timeline entry and
 *    backlink go to that page only while it is the row and revision the call found, the caller still reads it, and the
 *    caller's grant still allows the write. A page made private to another member, or a key revoked, while the call
 *    runs takes no timeline entry and no backlink, nor does one renamed after the call chose it by its title.
 *  - Contract (D2): the backlink is made only to a source page the caller reads when the link is saved. A source page
 *    that appears, hidden from the caller, while the call runs gets no link, and the reply's backlinkCreated is the one
 *    a missing source page gets, so it never tells the caller that a page it cannot read exists. A soft-deleted source
 *    page answers as a missing one.
 *  - Contract (p2#11): a stub's trust tier comes from the source page the caller named, found the way a write finds it
 *    (a mixed-case source slug finds its stored lower-case page), and from that page only while it is the row the
 *    hidden check passed: a source page replaced while the call reads it never lends the new page's tier.
 *  - Regression (p2#11): the source page was read with the caller's raw slug, so a mixed-case slug found no page and the
 *    stub took the unknown tier; and the hidden check and the tier read were two reads, so a page swapped between them
 *    gave its tier to the stub.
 *  - Contract (p2#12): on Postgres, a former owner's new page on a federated source registered while an owner change
 *    runs waits for that change, then is refused with revision_conflict; it never lands with no reader limit.
 *  - Regression (p2#12): the owner change locked only the source rows it found, and the commit check read the owner
 *    key without a lock, so the page on the new source passed against the former owner.
 *  - Contract (F1): the stored spelling extract_entities restates (the new stub's frontmatter `source` and its timeline
 *    entry's source) names only a page the caller may read and that is live. A source page hidden from the caller, or a
 *    soft-deleted one, answers as a missing one, so the stub takes the normal spelling of the caller's slug — the same
 *    spelling an empty brain would store — and no timeline entry names the page's own stored bytes. A redacted slug
 *    keeps its redacted form, and a stored spelling the caller may read is still the one used.
 *  - Regression (F1): the stored spelling was read with soft-deleted rows included and no visibility check, so a
 *    member's extract_entities whose source slug named a private page at an older spelling stored that spelling on the
 *    stub, naming a page the caller cannot read (and a soft-deleted page's spelling all the same).
 *  - Contract (F2): on Postgres, a member's new page (an extract_entities stub, or put_page) on a source registered
 *    while a change to source default's federation runs waits for that change, then is refused with revision_conflict;
 *    it never lands with no reader limit. The change (sources federate default) holds every source row its scan found
 *    and then writes default's config; the write's registered-source lock (default + its own source, FOR SHARE) is
 *    taken first, so the write waits and its fresh sharing check refuses the page unstamped.
 *  - Regression (F2): the commit check read default's config unlocked, so a page on a source the change's lock scan
 *    never saw passed against default's old sharing and landed with no reader limit once the change committed.
 *  - Contract (F3): a former owner's page on an owner-only source registered while an owner change runs waits for that
 *    change, then is refused with page_not_found; it never lands in a source that stopped taking its writes. The
 *    owner-only checks read the owner key FOR SHARE (ownerOnlyWriteStillAllowed, and authorizePageVisibility inside a
 *    publication transaction); preparation reads stay unlocked.
 *  - Regression (F3): the owner-only write check read the owner key without a lock, so the write passed against the
 *    former owner. An owner-absent brain (no owner, or one naming no member) refuses such a write with no lock to
 *    wait on, and an owner change that names the owner again never refuses the owner's page.
 *  - Contract (F8): a member a folder rule over the stub prefix does not name still creates its stub, with the rule
 *    deciding the stub's readers (a creator need not be one of its readers), on every arm.
 *  - Regression (F8): the Rust store's page read inside the caller's write transaction applied the caller's read
 *    policy, so the stub write could not read back the row it had just saved and the call failed with internal_error
 *    storing nothing, while the SQL engines read the row back unscoped-in-transaction and stored the stub.
 *  - Why existing coverage misses it: the folder-rule stub test (test/extract-entities-member-stubs.test.ts) names the
 *    member in the rule, so the read-back that hid the row never hid it there.
 *  - Seam: none for F8. A member's token through mintLegacyToken and bindCredential, the real bearer check and
 *    dispatchToolCall; the rule installs through the typed proposeRevision.
 *  - Contract (T2): the transaction that runs an existing page's later mention steps never writes the stub it runs on
 *    inside the transaction: a transaction the store runs again (a multi-user Rust attempt an OCC conflict rolled back)
 *    starts each attempt at the revision the call read, and the call reports what the attempt that committed did, on
 *    every arm.
 *  - Regression (T2): onWrittenStub wrote the stub's revision inside its transaction, so a rerun after a lost commit
 *    faced the rolled-back attempt's revision, refused the row the call had read itself and reported the entity
 *    skipped with nothing written, where every engine without such a rerun reports the mention.
 *  - Why existing coverage misses it: the rerun test that stands in for the store's rerun (below) reruns a callback
 *    whose steps never move the row the call read, so the stale revision never showed; the real conflict writes a row
 *    the check only reads.
 *  - Seam (T2): the store's own rerun stands in as an engine.transaction wrapper that loses the first attempt's commit
 *    after its callback resolved, with the first attempt's own write moving the row the call read (a tag change bumps
 *    the page's revision); the multi-user Rust case runs a real source row change that commits under the open
 *    transaction (the read its write-time check rechecks is in the read set) and lets the store run the callback again.
 *  - Seam: none for F2 (the original). A member's token through mintLegacyToken and bindCredential, the real bearer
 *    check and dispatchToolCall; the policy is the file-plane config a fresh GBRAIN_HOME holds. B2 wraps two engine
 *    reads the preparation makes (changesDuring) only to time a real source config or owner write between preparation
 *    and commit; C2 and D2 time a real page write or key revocation the same way, just before the call's first write
 *    transaction (or read) after it read the entity page (beforeWriteAfterRead); the owner race runs a real owner
 *    change on a second connection right after the commit check read the owner (afterCommitOwnerRead). The wrapped
 *    calls keep their real answers. The p2#11 race wraps readPageHiddenFromCaller to replace the named page between
 *    the hidden check and the tier read. The p2#12 race wraps setConfig to pause a real setOwner after its owner
 *    write, and registers the new source with the createSource harness fixture; pending page projections are rebuilt
 *    first, so a rebuild that waits on the owner change's source lock cannot hide the race. F1 runs the plain call: no
 *    wrap.
 *  - Seam (F2, F3): a real `sources federate default`, paused after its config write through the transaction's
 *    replaceSourceConfig; a real setOwner or clearOwner, paused after its owner write through setConfig/unsetConfig.
 *    The new source is registered with the typed insertSource while the change is paused; the write is a real
 *    extract_entities or put_page with a source-granted bound token (the real bearer check and dispatchToolCall).
 *    Pending page projections are rebuilt first, so a rebuild that waits on the change's source locks cannot hide the
 *    race. The multi-user Rust cases park the policy change after its config write and the page write after its first
 *    policy read, then release: a real new attempt sees the changed policy and the first attempt leaves no residue.
 *    The opposite commit order (the page commits first) is pinned as legal success, never a refusal.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { createSource, parityArms, resetArm, rustArmMultiuser, type ParityArm, type ParityBackend } from './harness.ts';
import { RUST_ARM_FLAG } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';
import { addMember, bindCredential, disableMember, enableMember } from '../../src/core/access/members.ts';
import { clearOwner, setOwner } from '../../src/core/access/owner.ts';
import { setMemberLabelledOnly } from '../../src/core/access/labelled-only.ts';
import { mintLegacyToken, revokeLegacyTokenById } from '../../src/core/token-mint.ts';
import { GBrainOAuthProvider } from '../../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../../src/core/sql-query.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import type { AuthInfo } from '../../src/core/ops/contract.ts';
import { normalizeSourceConfig } from '../../src/core/sources-load.ts';
import { proposeRevision } from '../../src/core/access/policy.ts';
import type { FolderRule } from '../../src/core/access/folder-rules.ts';
import { writeEntityStub } from '../../src/core/enrichment-stub-write.ts';
import * as authority from '../../src/core/persistence/authority.ts';
import { opError } from '../../src/core/ops/contract.ts';
import { deriveTrust } from '../../src/core/trust/taint.ts';
import { runSources } from '../../src/commands/sources.ts';
import { runConfig } from '../../src/commands/config.ts';
import { rebuildPendingPageProjections } from '../../src/core/page-state/projections.ts';
import { withStoredSlug } from '../../src/core/utils.ts';

const { arms } = parityArms(testBackends());
const SRC = 'work';
const SCREENED = 'ghp_' + 'Zx8Kq2Lm4Np6' + 'Rs8Tu0Vw2Xy4' + 'Za6Bc8De0Fg2';
const TEXT = `Lunch with Kim Example, key ${SCREENED} shared.`;
const STUB = 'people/kim-example';

let home: string;
beforeAll(() => { home = mkdtempSync(join(tmpdir(), 'gbrain-member-rechecks-')); });
afterAll(() => { rmSync(home, { recursive: true, force: true }); });

/** Runs `fn` with secrets.on_write set to `mode` in a fresh file-plane config. */
async function withOnWrite<T>(mode: 'block' | 'redact', fn: () => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(home, 'case-'));
  mkdirSync(join(dir, '.gbrain'), { recursive: true });
  writeFileSync(join(dir, '.gbrain', 'config.json'), JSON.stringify({ secrets: { on_write: mode } }));
  return await withEnv({ GBRAIN_HOME: dir }, fn);
}

async function seed(engine: BrainEngine, backend: ParityBackend): Promise<void> {
  await createSource(engine, backend, SRC);
  await addMember(engine, 'bob-example');
  await engine.putPage('notes/lunch', { type: 'note', title: 'Lunch', compiled_truth: 'Lunch notes.', timeline: '', frontmatter: {} } as never, { sourceId: SRC });
}

/** Sets `key` in `sourceId`'s config the way `gbrain sources federate` writes it: the source row locked, the config replaced. */
async function setSourceFlag(engine: BrainEngine, sourceId: string, key: 'federated' | 'owner_only'): Promise<void> {
  await engine.transaction(async tx => {
    const row = await tx.lockSourceRow(sourceId);
    const config = typeof row?.config === 'string' ? JSON.parse(row.config) : { ...((row?.config ?? {}) as Record<string, unknown>) };
    config[key] = true;
    await tx.replaceSourceConfig(sourceId, normalizeSourceConfig(config));
  });
}

/**
 * Runs `change` right after `after` (an engine read the write's preparation makes) first answers once `arm`, an earlier
 * preparation read, has answered: the write is then prepared before the change and committed after it.
 */
function changesDuring(engine: BrainEngine, change: () => Promise<void>, arm: string, after: string[]): { fired: () => boolean; restore: () => void } {
  const target = engine as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const originals = new Map([arm, ...after].map(name => [name, target[name]!]));
  let armed = false, fired = false;
  target[arm] = async function (this: unknown, ...args: unknown[]) {
    const result = await originals.get(arm)!.apply(this, args);
    armed = true;
    return result;
  };
  for (const name of after) {
    target[name] = async function (this: unknown, ...args: unknown[]) {
      const result = await originals.get(name)!.apply(this, args);
      if (armed && !fired) { fired = true; await change(); }
      return result;
    };
  }
  return { fired: () => fired, restore: () => { for (const [name, fn] of originals) target[name] = fn; } };
}

/** Sets `key` on SRC during the write (changesDuring). */
function sourceChangesDuring(engine: BrainEngine, key: 'federated' | 'owner_only', arm: string, after: string[]): { fired: () => boolean; restore: () => void } {
  return changesDuring(engine, () => setSourceFlag(engine, SRC, key), arm, after);
}

/** The tool call by `member`'s bound token: 'written', or the error code it was refused with. */
async function write(engine: BrainEngine, member: string, tool: 'put_page' | 'extract_entities', slug: string): Promise<string> {
  if (tool === 'extract_entities') return (await extract(engine, member, 'Lunch with Kim Example went well.', slug)).outcome;
  const minted = await mintLegacyToken(engine, { name: `k-${member}-put-${Math.random().toString(36).slice(2)}`, scopes: ['read', 'write'], takesHolders: ['world'], sourceGrant: [SRC] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member });
  const auth = await new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), engine }).verifyAccessToken(minted.token) as unknown as AuthInfo;
  return dispatchToolCall(engine, 'put_page', { slug, content: '---\ntitle: Note\n---\nHarbor notes.' }, { remote: true, transport: 'http', auth, sourceId: SRC, takesHoldersAllowList: ['world'] })
    .then(out => out.isError ? String((JSON.parse(out.content.map(c => c.text).join('')) as { code?: unknown }).code) : 'written',
      (e: { code?: string }) => String(e.code));
}

/** extract_entities by `member`'s bound token: 'written' with the reply text, or the error code it was refused with. */
async function extract(engine: BrainEngine, member: string, text: string, sourceSlug = 'notes/lunch', onToken?: (id: string) => void): Promise<{ outcome: string; reply: string }> {
  const minted = await mintLegacyToken(engine, { name: `k-${member}-extract-${Math.random().toString(36).slice(2)}`, scopes: ['read', 'write'], takesHolders: ['world'], sourceGrant: [SRC] });
  onToken?.(minted.id);
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member });
  const auth = await new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), engine }).verifyAccessToken(minted.token) as unknown as AuthInfo;
  return dispatchToolCall(engine, 'extract_entities', { text, source_slug: sourceSlug }, { remote: true, transport: 'http', auth, sourceId: SRC, takesHoldersAllowList: ['world'] })
    .then(out => {
      const reply = out.content.map(c => c.text).join('');
      return { outcome: out.isError ? String((JSON.parse(reply) as { code?: unknown }).code) : 'written', reply };
    }, (e: { code?: string; message?: string }) => ({ outcome: String(e.code), reply: String(e.message) }));
}

/** Every text the call could have stored at `slug`: body, timeline column and timeline rows. */
async function storedText(engine: BrainEngine, slug: string): Promise<string | null> {
  const page = await engine.getPage(slug, { sourceId: SRC });
  if (!page) return null;
  const rows = await engine.getTimeline(slug, { limit: 100, sourceId: SRC } as never);
  return [page.compiled_truth, page.timeline ?? '', JSON.stringify(page.frontmatter ?? {}), ...rows.map(r => `${r.summary} ${r.source ?? ''}`)].join('\n');
}

describe('engine parity: F2, the excerpt a member\'s extract_entities stores passes secrets.on_write', () => {
  test('under block a member\'s extract_entities whose excerpt holds a credential is refused with secret_in_write and writes nothing, on every arm', async () => {
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      const { outcome, reply } = await withOnWrite('block', () => extract(arm.engine, 'bob-example', TEXT));
      expect({ backend: arm.backend, outcome, leaks: reply.includes(SCREENED), stub: await storedText(arm.engine, STUB) })
        .toEqual({ backend: arm.backend, outcome: 'secret_in_write', leaks: false, stub: null });
    }
    expect(arms().length).toBeGreaterThan(0);
  }, 120_000);

  test('under redact a member\'s new stub keeps the redaction token and never the credential, on every arm', async () => {
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      const { outcome, reply } = await withOnWrite('redact', () => extract(arm.engine, 'bob-example', TEXT));
      const stored = await storedText(arm.engine, STUB);
      expect({ backend: arm.backend, outcome, leaks: reply.includes(SCREENED) || (stored ?? '').includes(SCREENED), redacted: (stored ?? '').includes('<REDACTED:') })
        .toEqual({ backend: arm.backend, outcome: 'written', leaks: false, redacted: true });
    }
    expect(arms().length).toBeGreaterThan(0);
  }, 120_000);

  test('under redact the timeline entry an existing page takes keeps the redaction token and never the credential, on every arm', async () => {
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      await arm.engine.putPage(STUB, { type: 'person', title: 'Kim Example', compiled_truth: 'Kim Example notes.', timeline: '', frontmatter: {} } as never, { sourceId: SRC });
      const { outcome, reply } = await withOnWrite('redact', () => extract(arm.engine, 'bob-example', TEXT));
      const stored = await storedText(arm.engine, STUB);
      expect({ backend: arm.backend, outcome, leaks: reply.includes(SCREENED) || (stored ?? '').includes(SCREENED), redacted: (stored ?? '').includes('<REDACTED:') })
        .toEqual({ backend: arm.backend, outcome: 'written', leaks: false, redacted: true });
    }
    expect(arms().length).toBeGreaterThan(0);
  }, 120_000);

  test('a credential in source_slug is screened as the text is: refused under block, never stored under redact, on every arm', async () => {
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      const blocked = await withOnWrite('block', () => extract(arm.engine, 'bob-example', 'Lunch with Kim Example went well.', `notes/${SCREENED}`));
      expect({ backend: arm.backend, outcome: blocked.outcome, leaks: blocked.reply.includes(SCREENED), stub: await storedText(arm.engine, STUB) })
        .toEqual({ backend: arm.backend, outcome: 'secret_in_write', leaks: false, stub: null });
      // Harmless text: the only credential is in the source slug, so the stored token proves the source field was screened, not dropped.
      const { outcome, reply } = await withOnWrite('redact', () => extract(arm.engine, 'bob-example', 'Lunch with Kim Example went well.', `notes/${SCREENED}`));
      const stored = await storedText(arm.engine, STUB);
      // Each place that stores the source slug holds it redacted: the new page's `source` and its timeline entry's source.
      const source = String((await arm.engine.getPage(STUB, { sourceId: SRC }))?.frontmatter?.source ?? '');
      const entries = await arm.engine.getTimeline(STUB, { limit: 100, sourceId: SRC } as never);
      expect({ backend: arm.backend, outcome, leaks: reply.includes(SCREENED) || (stored ?? '').includes(SCREENED),
        pageSourceRedacted: source.startsWith('notes/<REDACTED:'), timelineSourceRedacted: entries.some(e => e.source === source) })
        .toEqual({ backend: arm.backend, outcome: 'written', leaks: false, pageSourceRedacted: true, timelineSourceRedacted: true });
    }
    expect(arms().length).toBeGreaterThan(0);
  }, 120_000);
});

describe('engine parity: B2, a member\'s new page takes the source\'s sharing as it is when the page is saved', () => {
  // The member-writer read (readCredentialMemberId) is followed by the federated-set read (listActiveSourceConfigs).
  const FEDERATE: [string, string[]] = ['readCredentialMemberId', ['listActiveSourceConfigs', 'listSourceRoutingRows']];
  for (const [tool, slug] of [['put_page', 'notes/by-bob'], ['extract_entities', STUB]] as const) {
    test(`a member's ${tool} on a source federated while the write runs is refused with revision_conflict and stores nothing, on every arm`, async () => {
      for (const arm of arms()) {
        await resetArm(arm);
        await seed(arm.engine, arm.backend);
        const race = sourceChangesDuring(arm.engine, 'federated', ...FEDERATE);
        let outcome: string;
        try { outcome = await write(arm.engine, 'bob-example', tool, tool === 'put_page' ? slug : 'notes/lunch'); } finally { race.restore(); }
        const page = await arm.engine.getPage(slug, { sourceId: SRC });
        expect({ backend: arm.backend, fired: race.fired(), outcome, page: page && (page.frontmatter?.readable_by ?? 'no reader limit') })
          .toEqual({ backend: arm.backend, fired: true, outcome: 'revision_conflict', page: null });
      }
      expect(arms().length).toBeGreaterThan(0);
    }, 120_000);

    test(`a member's ${tool} on a source made owner-only while the write runs is refused with page_not_found and stores nothing, on every arm`, async () => {
      for (const arm of arms()) {
        await resetArm(arm);
        await seed(arm.engine, arm.backend);
        // The same two preparation reads: the source is made owner-only after the readers were decided.
        const race = sourceChangesDuring(arm.engine, 'owner_only', ...FEDERATE);
        let outcome: string;
        try { outcome = await write(arm.engine, 'bob-example', tool, tool === 'put_page' ? slug : 'notes/lunch'); } finally { race.restore(); }
        const page = await arm.engine.getPage(slug, { sourceId: SRC });
        expect({ backend: arm.backend, fired: race.fired(), outcome, page: page?.slug ?? null })
          .toEqual({ backend: arm.backend, fired: true, outcome: 'page_not_found', page: null });
      }
      expect(arms().length).toBeGreaterThan(0);
    }, 120_000);
  }
  test('the brain owner changed while the owner\'s put_page runs on a federated source lands the page stamped to the writer alone, on every arm', async () => {
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      await setSourceFlag(arm.engine, SRC, 'federated');
      await addMember(arm.engine, 'alice-example');
      await arm.engine.setConfig('access.owner_member', 'bob-example');
      // The owner check (defaultSourceWriterIsOwner) reads the owner key, then the owner's member row. The trunk's
      // disabled-member check (0d354f91c2) reads the credential's binding and its member inside authorizeWrite too —
      // at submission, before the page's readers are decided — so the owner change the race lands there is caught
      // before the write is planned: the page is planned under the writer's member identity and takes the writer's
      // reader stamp. The page never lands with no reader limit under a no-longer-owner writer (the invariant B2
      // holds), which is what this case pins since the multi-user trunk merge (542986f6ad).
      const race = changesDuring(arm.engine, () => arm.engine.setConfig('access.owner_member', 'alice-example'), 'readCredentialMemberId', ['readLiveMember']);
      let outcome: string;
      try { outcome = await write(arm.engine, 'bob-example', 'put_page', 'notes/by-bob'); } finally { race.restore(); }
      const page = await arm.engine.getPage('notes/by-bob', { sourceId: SRC });
      expect({ backend: arm.backend, fired: race.fired(), outcome, page: page && (page.frontmatter?.readable_by ?? 'no reader limit') })
        .toEqual({ backend: arm.backend, fired: true, outcome: 'written', page: ['member:bob-example'] });
      // Without the change the owner's page lands with no reader limit, and another member's page is stamped.
      expect({ backend: arm.backend, owner: await write(arm.engine, 'alice-example', 'put_page', 'notes/by-alice') })
        .toEqual({ backend: arm.backend, owner: 'written' });
      expect({ backend: arm.backend, readers: (await arm.engine.getPage('notes/by-alice', { sourceId: SRC }))?.frontmatter?.readable_by ?? 'no reader limit' })
        .toEqual({ backend: arm.backend, readers: 'no reader limit' });
    }
    expect(arms().length).toBeGreaterThan(0);
  }, 120_000);

  // Two connections: PGLite and single-user Rust serialize writes; multi-user Rust uses OCC read-set validation and retries. This two-connection lock test runs on Postgres only; multi-user Rust is not covered.
  test.skipIf(!process.env.DATABASE_URL)('an owner change waits for a member\'s page write whose commit check already read the owner, so the page never lands with a former owner\'s readers (Postgres)', async () => {
    // testBackends selects exactly one Postgres arm when DATABASE_URL is set, and this test runs only then: the loop
    // below runs that arm, never a silent no-op with zero arms.
    const pg = arms().filter(a => a.backend === 'postgres');
    expect(pg.length).toBe(1);
    for (const arm of pg) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      await setSourceFlag(arm.engine, SRC, 'federated');
      await addMember(arm.engine, 'alice-example');
      await setOwner(arm.engine, 'bob-example');
      let change: Promise<unknown> = Promise.resolve();
      let ownerChangeWaited = false;
      const race = afterCommitOwnerRead(arm.engine, async () => {
        change = setOwner(arm.engine, 'alice-example');
        ownerChangeWaited = await waitsOnLock(arm.engine, change);
      });
      let outcome: string;
      try { outcome = await write(arm.engine, 'bob-example', 'put_page', 'notes/by-bob'); } finally { race.restore(); }
      await change;
      expect(arm.backend).toBe('postgres');
      const page = await arm.engine.getPage('notes/by-bob', { sourceId: SRC });
      expect({ fired: race.fired(), outcome, ownerChangeWaited, readers: page && (page.frontmatter?.readable_by ?? 'no reader limit'),
        owner: await arm.engine.getConfig('access.owner_member') })
        .toEqual({ fired: true, outcome: 'written', ownerChangeWaited: true, readers: 'no reader limit', owner: 'alice-example' });
    }
  }, 120_000);

  // p2#12. Two connections: PGLite and single-user Rust serialize writes; multi-user Rust uses OCC read-set validation and retries. This two-connection lock test runs on Postgres only; multi-user Rust is not covered.
  test.skipIf(!process.env.DATABASE_URL)('a former owner\'s page on a source registered while the owner change runs waits for that change and is refused, never lands with no reader limit (Postgres)', async () => {
    const pg = arms().filter(a => a.backend === 'postgres');
    expect(pg.length).toBe(1);
    for (const arm of pg) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      await addMember(arm.engine, 'alice-example');
      await setOwner(arm.engine, 'bob-example');
      // No queued projection on SRC: a rebuild of one would wait for the owner change's lock on SRC, not for the owner.
      while ((await rebuildPendingPageProjections(arm.engine, 100)).rebuilt > 0) { /* drain */ }
      // The owner change (the only owner write while this wrapper is in place) holds every source row it found and has
      // written the new owner, uncommitted, when it pauses.
      const target = arm.engine as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      const setConfig = target.setConfig!;
      let release!: () => void, paused!: () => void;
      const held = new Promise<void>(r => { release = r; }), isPaused = new Promise<void>(r => { paused = r; });
      let stopped = false;
      target.setConfig = async function (this: unknown, ...args: unknown[]) {
        const result = await setConfig.apply(this, args);
        if (!stopped && args[0] === 'access.owner_member') { stopped = true; paused(); await held; }
        return result;
      };
      let change: Promise<unknown> = Promise.resolve(), outcome = 'not run', writeWaited = false;
      try {
        change = setOwner(arm.engine, 'alice-example');
        await isPaused;
        // A federated source registered now: the owner change's lock scan never saw its row.
        await createSource(arm.engine, arm.backend, 'fresh', { federated: true });
        const minted = await mintLegacyToken(arm.engine, { name: 'k-bob-fresh', scopes: ['read', 'write'], takesHolders: ['world'], sourceGrant: ['fresh'] });
        await bindCredential(arm.engine, { kind: 'token', id: minted.id }, { member: 'bob-example' });
        const auth = await new GBrainOAuthProvider({ sql: sqlQueryForEngine(arm.engine), engine: arm.engine }).verifyAccessToken(minted.token) as unknown as AuthInfo;
        const put = dispatchToolCall(arm.engine, 'put_page', { slug: 'notes/by-bob', content: '---\ntitle: Note\n---\nHarbor notes.' }, { remote: true, transport: 'http', auth, sourceId: 'fresh', takesHoldersAllowList: ['world'] })
          .then(out => out.isError ? String((JSON.parse(out.content.map(c => c.text).join('')) as { code?: unknown }).code) : 'written', (e: { code?: string }) => String(e.code));
        writeWaited = await waitsOnLock(arm.engine, put);
        release();
        await change;
        outcome = await put;
      } finally { release(); target.setConfig = setConfig; await change.catch(() => undefined); }
      const page = await arm.engine.getPage('notes/by-bob', { sourceId: 'fresh' });
      expect({ writeWaited, outcome, page: page && (page.frontmatter?.readable_by ?? 'no reader limit'), owner: await arm.engine.getConfig('access.owner_member') })
        .toEqual({ writeWaited: true, outcome: 'revision_conflict', page: null, owner: 'alice-example' });
    }
  }, 120_000);

  for (const first of ['owner', 'grant'] as const) {
    test.skipIf(!process.env.DATABASE_URL)(`an owner change and a labelled-only grant for the same member never both succeed, ${first} first (Postgres)`, async () => {
      const pg = arms().filter(a => a.backend === 'postgres');
      expect(pg.length).toBe(1);
      for (const arm of pg) {
        await resetArm(arm);
        await seed(arm.engine, arm.backend);
        await addMember(arm.engine, 'alice-example');
        // A page write holds the source rows, so both changes queue behind it, after each looked at the other's rule.
        let release!: () => void, locked!: () => void;
        const held = new Promise<void>(r => { release = r; }), isLocked = new Promise<void>(r => { locked = r; });
        const blocker = arm.engine.transaction(async tx => { await tx.lockAllSourceRows('update'); locked(); await held; });
        await isLocked;
        const settle = (p: Promise<unknown>) => p.then(() => 'ok', (e: { code?: string }) => e?.code ?? String(e));
        const start = { owner: () => settle(setOwner(arm.engine, 'alice-example')),
          grant: () => settle(setMemberLabelledOnly(arm.engine, 'alice-example', true, { remote: false })) };
        const second = first === 'owner' ? 'grant' : 'owner';
        const one = start[first]();
        const firstWaited = await waitsOnLock(arm.engine, one);
        const two = start[second]();
        const secondWaited = await waitsOnLock(arm.engine, two, 2);
        release();
        await blocker;
        const outcomes = { [first]: await one, [second]: await two };
        const [member] = await arm.engine.readAccessMembers({ id: 'alice-example' });
        expect({ firstWaited, secondWaited, outcomes,
          ownerId: await arm.engine.getConfig('access.owner_member') ?? null, labelledOnly: member?.labelled_only === true })
          .toEqual({ firstWaited: true, secondWaited: true, outcomes: { [first]: 'ok', [second]: 'access_labelled_only_owner' },
            ownerId: first === 'owner' ? 'alice-example' : null, labelledOnly: first === 'grant' });
      }
    }, 120_000);
  }

  test('an absent owner: with no owner named, or one naming no member, a labelled-only grant succeeds and leaves the owner as it was; naming that member the owner is then refused, on every arm', async () => {
    const settle = (p: Promise<unknown>) => p.then(() => 'ok', (e: { code?: string }) => e?.code ?? String(e));
    const got: unknown[] = [], want: unknown[] = [];
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      await addMember(arm.engine, 'alice-example');
      const labelledOnly = async (id: string) => (await arm.engine.readAccessMembers({ id }))[0]?.labelled_only === true;
      const owner = async () => await arm.engine.getConfig('access.owner_member') ?? null;
      // No owner named: the strict read under the source locks reads no owner, and the grant goes through.
      const noOwner = { before: await owner(), grant: await settle(setMemberLabelledOnly(arm.engine, 'alice-example', true, { remote: false })) };
      const afterGrant = { owner: await owner(), labelledOnly: await labelledOnly('alice-example') };
      const nameOwner = await settle(setOwner(arm.engine, 'alice-example'));
      const afterOwner = { owner: await owner(), labelledOnly: await labelledOnly('alice-example') };
      // An owner key naming a member that does not exist: it is not the member the grant is for, so the grant goes through.
      await arm.engine.setConfig('access.owner_member', 'carol-example');
      const absent = { grant: await settle(setMemberLabelledOnly(arm.engine, 'bob-example', true, { remote: false })), owner: await owner(), labelledOnly: await labelledOnly('bob-example') };
      got.push({ backend: arm.backend, noOwner, afterGrant, nameOwner, afterOwner, absent });
      want.push({ backend: arm.backend, noOwner: { before: null, grant: 'ok' }, afterGrant: { owner: null, labelledOnly: true },
        nameOwner: 'access_labelled_only_owner', afterOwner: { owner: null, labelledOnly: true },
        absent: { grant: 'ok', owner: 'carol-example', labelledOnly: true } });
    }
    expect(got).toEqual(want);
    expect(arms().length).toBeGreaterThan(0);
  }, 120_000);
});

/**
 * Runs `change` once, just before the first engine.transaction (or engine `before`) the call opens after it read the page
 * at `slug`: the call has looked at the entity page (and the source page) and is about to write (or read it again).
 */
function beforeWriteAfterRead(engine: BrainEngine, slug: string, change: () => Promise<unknown>, before = 'transaction', skip = 0): { fired: () => boolean; restore: () => void } {
  const target = engine as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const getPage = target.getPage!, transaction = target[before]!;
  let armed = false, fired = false;
  target.getPage = async function (this: unknown, ...args: unknown[]) {
    const result = await getPage.apply(this, args);
    if (args[0] === slug) armed = true;
    return result;
  };
  target[before] = async function (this: unknown, ...args: unknown[]) {
    if (armed && !fired && skip-- <= 0) { fired = true; await change(); }
    return transaction.apply(this, args);
  };
  return { fired: () => fired, restore: () => { target.getPage = getPage; target[before] = transaction; } };
}

/**
 * Whether another Postgres session waits on a lock (at least `waiters` of them) before `done` settles: polls
 * pg_stat_activity for up to 10 s. A change that never waits settles first and answers false.
 */
async function waitsOnLock(engine: BrainEngine, done: Promise<unknown>, waiters = 1): Promise<boolean> {
  let settled = false;
  done.then(() => { settled = true; }, () => { settled = true; });
  for (let i = 0; i < 200 && !settled; i++) {
    const [row] = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`);
    if (Number(row?.n) >= waiters) return true;
    await new Promise(r => setTimeout(r, 50));
  }
  return false;
}

/**
 * Runs `change` once, right after the commit check of a member's new page (folderReadersStillHold) read the live owner
 * (defaultSourceWriterIsOwner reads the owner key, then the owner's member row), inside the page's write transaction.
 * The commit check is the only caller that reads the owner key FOR SHARE (folderReadersStillHold passes lock: true;
 * every preparation read stays unlocked), so the seam is pinned by that locked owner-key read inside
 * defaultSourceWriterIsOwner followed by its member-row readLiveMember — never by sniffing the async
 * folderReadersStillHold frame out of `new Error().stack`: bun stitches async caller frames into stacks only since
 * 1.4, so under bun 1.3 the frame never appeared and the change never fired.
 */
function afterCommitOwnerRead(engine: BrainEngine, change: () => Promise<unknown>): { fired: () => boolean; restore: () => void } {
  const target = engine as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const readLiveMember = target.readLiveMember!;
  const getConfigValues = target.getConfigValues!;
  let ownerRowLocked = false, fired = false;
  target.getConfigValues = async function (this: unknown, ...args: unknown[]) {
    const stack = new Error().stack ?? '';
    const result = await getConfigValues.apply(this, args);
    ownerRowLocked = stack.includes('defaultSourceWriterIsOwner')
      && Array.isArray(args[0]) && (args[0] as string[]).includes('access.owner_member')
      && (args[1] as { forShare?: boolean } | undefined)?.forShare === true;
    return result;
  };
  target.readLiveMember = async function (this: unknown, ...args: unknown[]) {
    const stack = new Error().stack ?? '';
    const result = await readLiveMember.apply(this, args);
    const lockedOwnerRead = ownerRowLocked && stack.includes('defaultSourceWriterIsOwner');
    ownerRowLocked = false;
    if (!fired && lockedOwnerRead) { fired = true; await change(); }
    return result;
  };
  return { fired: () => fired, restore: () => { target.readLiveMember = readLiveMember; target.getConfigValues = getConfigValues; } };
}

/** The timeline rows and links the call left between the entity page `slug` and notes/lunch (none for a page that is absent). */
async function mentionWrites(engine: BrainEngine, slug: string): Promise<{ timeline: number; links: number }> {
  // A read that fails fails the test: it never reads as no rows.
  const rows = await engine.getTimeline(slug, { limit: 100, sourceId: SRC } as never);
  const links = await engine.getLinks(slug, { sourceId: SRC } as never);
  return { timeline: rows.filter(r => r.source === 'notes/lunch' || String(r.summary).includes('Lunch')).length,
    links: links.filter(l => l.to_slug === 'notes/lunch').length };
}

/** The entity result extract_entities' reply gives for `slug`. */
function entityResult(reply: string, slug: string): Record<string, unknown> | null {
  try {
    const body = JSON.parse(reply) as { results?: Record<string, unknown>[]; entities?: Record<string, unknown>[] };
    return (body.results ?? body.entities ?? []).find(r => r.slug === slug) ?? null;
  } catch { return null; }
}

const OTHER = 'people/lee-example';
const OWNER_PAGE = { type: 'person', title: 'Kim Example', compiled_truth: 'Kim Example works on the harbor.', timeline: '', frontmatter: {} };

describe('engine parity: C2, the timeline entry and backlink extract_entities adds to an existing page are checked at the write', () => {
  test('an existing page made private to another member while the call runs takes no timeline entry and no backlink, on every arm', async () => {
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      await addMember(arm.engine, 'alice-example');
      await arm.engine.putPage(STUB, OWNER_PAGE as never, { sourceId: SRC });
      const race = beforeWriteAfterRead(arm.engine, STUB, () => arm.engine.putPage(STUB,
        { ...OWNER_PAGE, compiled_truth: 'Private notes on Kim Example.', frontmatter: { readable_by: ['member:alice-example'] } } as never, { sourceId: SRC }));
      let outcome: string;
      try { ({ outcome } = await extract(arm.engine, 'bob-example', 'Lunch with Kim Example went well.')); } finally { race.restore(); }
      expect({ backend: arm.backend, fired: race.fired(), outcome, ...await mentionWrites(arm.engine, STUB) })
        .toEqual({ backend: arm.backend, fired: true, outcome: 'written', timeline: 0, links: 0 });
    }
    expect(arms().length).toBeGreaterThan(0);
  }, 120_000);

  test('a key revoked while the call runs adds no timeline entry and no backlink to an existing page, on every arm', async () => {
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      await arm.engine.putPage(STUB, OWNER_PAGE as never, { sourceId: SRC });
      let tokenId = '';
      const race = beforeWriteAfterRead(arm.engine, STUB, () => revokeLegacyTokenById(arm.engine, tokenId));
      try { await extract(arm.engine, 'bob-example', 'Lunch with Kim Example went well.', 'notes/lunch', id => { tokenId = id; }); } finally { race.restore(); }
      expect({ backend: arm.backend, fired: race.fired(), ...await mentionWrites(arm.engine, STUB) })
        .toEqual({ backend: arm.backend, fired: true, timeline: 0, links: 0 });
      // Without the change the same call adds both.
      await extract(arm.engine, 'bob-example', 'Lunch with Kim Example went well.');
      expect({ backend: arm.backend, ...await mentionWrites(arm.engine, STUB) }).toEqual({ backend: arm.backend, timeline: 1, links: 1 });
    }
    expect(arms().length).toBeGreaterThan(0);
  }, 120_000);

  test('an existing page renamed while the call runs takes no timeline entry and no backlink, on every arm', async () => {
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      await arm.engine.putPage(STUB, OWNER_PAGE as never, { sourceId: SRC });
      const id = async () => (await arm.engine.getPage(STUB, { sourceId: SRC }))?.id;
      const before = await id();
      // The rename lands after the call chose the page by its title and before it reads the page's revision again: the
      // revision read that ends the visibility check is skipped, so the rename lands at the read before the write.
      const race = beforeWriteAfterRead(arm.engine, STUB, () => arm.engine.putPage(STUB, { ...OWNER_PAGE, title: 'Kim Other' } as never, { sourceId: SRC }), 'readPageSnapshot', 1);
      let renamed: { outcome: string; reply: string };
      try { renamed = await extract(arm.engine, 'bob-example', 'Lunch with Kim Example went well.'); } finally { race.restore(); }
      // The rename landed and the call skipped the page for it, not for another refusal.
      const entity = entityResult(renamed.reply, STUB);
      expect({ backend: arm.backend, fired: race.fired(), sameRow: (await id()) === before, ...await mentionWrites(arm.engine, STUB),
        title: (await arm.engine.getPage(STUB, { sourceId: SRC }))?.title, outcome: renamed.outcome, action: entity?.action, reason: entity?.skipped_reason })
        .toEqual({ backend: arm.backend, fired: true, sameRow: true, timeline: 0, links: 0,
          title: 'Kim Other', outcome: 'written', action: 'skipped', reason: 'page_not_found' });
    }
    expect(arms().length).toBeGreaterThan(0);
  }, 120_000);

  test('an existing page whose write a revoked key refused is never named as written when a later name is refused, on every arm', async () => {
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      await arm.engine.putPage(STUB, OWNER_PAGE as never, { sourceId: SRC });
      let tokenId = '';
      // Revoked after Kim's page is planned and before its write: the write stores nothing, then Lee's stub is refused.
      const race = beforeWriteAfterRead(arm.engine, STUB, () => revokeLegacyTokenById(arm.engine, tokenId));
      let refused: { outcome: string; reply: string };
      try { refused = await extract(arm.engine, 'bob-example', 'Lunch with Kim Example and Lee Example went well.', 'notes/lunch', id => { tokenId = id; }); }
      finally { race.restore(); }
      expect({ backend: arm.backend, fired: race.fired(), outcome: refused.outcome, namesKim: refused.reply.includes(STUB), namesWritten: refused.reply.includes('were written before'),
        ...await mentionWrites(arm.engine, STUB), lee: (await arm.engine.getPage(OTHER, { sourceId: SRC })) !== null })
        .toEqual({ backend: arm.backend, fired: true, outcome: 'permission_denied', namesKim: false, namesWritten: false, timeline: 0, links: 0, lee: false });
    }
    expect(arms().length).toBeGreaterThan(0);
  }, 120_000);
});

describe('engine parity: D2, the backlink never tells the caller that a source page it cannot read exists', () => {
  for (const existing of [false, true]) {
    test(`a source page that appears hidden while the call runs gets no backlink and the reply a missing page gets (${existing ? 'existing' : 'new'} entity page), on every arm`, async () => {
      for (const arm of arms()) {
        await resetArm(arm);
        await createSource(arm.engine, arm.backend, SRC);
        await addMember(arm.engine, 'bob-example');
        await addMember(arm.engine, 'alice-example');
        if (existing) {
          await arm.engine.putPage(STUB, OWNER_PAGE as never, { sourceId: SRC });
          await arm.engine.putPage(OTHER, { ...OWNER_PAGE, title: 'Lee Example' } as never, { sourceId: SRC });
        }
        // Another name with a missing source page: the reply the hidden one must match.
        const missing = await extract(arm.engine, 'bob-example', 'Lunch with Lee Example went well.', 'notes/absent');
        const race = beforeWriteAfterRead(arm.engine, STUB, () => arm.engine.putPage('notes/lunch',
          { type: 'note', title: 'Lunch', compiled_truth: 'Private lunch notes.', timeline: '', frontmatter: { readable_by: ['member:alice-example'] } } as never, { sourceId: SRC }));
        let hidden: { outcome: string; reply: string };
        try { hidden = await extract(arm.engine, 'bob-example', 'Lunch with Kim Example went well.', 'notes/lunch'); } finally { race.restore(); }
        expect({ backend: arm.backend, fired: race.fired(), outcome: hidden.outcome, links: (await mentionWrites(arm.engine, STUB)).links,
          backlinkCreated: entityResult(hidden.reply, STUB)?.backlinkCreated })
          .toEqual({ backend: arm.backend, fired: true, outcome: 'written', links: 0, backlinkCreated: entityResult(missing.reply, OTHER)?.backlinkCreated });
        expect({ backend: arm.backend, missingBacklink: entityResult(missing.reply, OTHER)?.backlinkCreated, missingAction: entityResult(missing.reply, OTHER)?.action }).toEqual({ backend: arm.backend, missingBacklink: false, missingAction: existing ? 'updated' : 'created' });
      }
      expect(arms().length).toBeGreaterThan(0);
    }, 120_000);
  }

  test('a soft-deleted source page gets no backlink, and the reply matches the one a missing source page gets, on every arm', async () => {
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      await arm.engine.softDeletePage('notes/lunch', { sourceId: SRC });
      const missing = await extract(arm.engine, 'bob-example', 'Lunch with Lee Example went well.', 'notes/absent');
      const deleted = await extract(arm.engine, 'bob-example', 'Lunch with Kim Example went well.', 'notes/lunch');
      expect({ backend: arm.backend, outcome: deleted.outcome, links: (await mentionWrites(arm.engine, STUB)).links,
        backlinkCreated: entityResult(deleted.reply, STUB)?.backlinkCreated, missing: entityResult(missing.reply, OTHER)?.backlinkCreated })
        .toEqual({ backend: arm.backend, outcome: 'written', links: 0, backlinkCreated: false, missing: false });
    }
    expect(arms().length).toBeGreaterThan(0);
  }, 120_000);
});

const FIVE = ['Ann Example', 'Ben Example', 'Cy Example', 'Dee Example', 'Eve Example'];
const FIVE_TEXT = `Lunch with ${FIVE.join(', ')} went well.`;
const fiveSlug = (name: string) => `people/${name.toLowerCase().replace(' ', '-')}`;

/**
 * What each of the five entities holds, read by an independent reader: a second engine connected to the same brain
 * (Postgres, Rust), which reads only committed rows and never the call's own wrapped engine, or on PGLite (one
 * connection) the arm's engine once every wrapper is removed. A read that fails fails the test. Each entity is
 * 'whole' (its page, one timeline entry and one backlink), 'absent' (none of them) or the partial state it was left in.
 */
async function fiveState(arm: { engine: BrainEngine; sameBrain?: () => Promise<BrainEngine>; backend: ParityBackend }): Promise<Record<string, string>> {
  const reader = arm.backend === 'pglite' ? arm.engine : await arm.sameBrain!();
  try {
    const out: Record<string, string> = {};
    for (const name of FIVE) {
      const slug = fiveSlug(name);
      const page = await reader.getPage(slug, { sourceId: SRC });
      const { timeline, links } = page ? await mentionWrites(reader, slug) : { timeline: 0, links: 0 };
      out[slug] = page && timeline === 1 && links === 1 ? 'whole' : !page ? 'absent' : `page, ${timeline} timeline, ${links} links`;
    }
    return out;
  } finally { if (reader !== arm.engine) await reader.disconnect(); }
}

/** `engine.method`, replaced for the call: inherited by the transaction engines the call opens on it (PGLite, Postgres). */
function overrideMethod(engine: BrainEngine, name: string, wrap: (original: (...args: unknown[]) => Promise<unknown>) => (this: unknown, ...args: unknown[]) => Promise<unknown>): () => void {
  const target = engine as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const original = target[name]!;
  target[name] = wrap(original);
  return () => { target[name] = original; };
}

describe('engine parity: one entity commits whole or not at all (B2, C2, D2, F2 atomicity)', () => {
  test('a fault saving entity 3 of 5 refuses the call there: entities 1-2 stay whole, 3-5 are absent, the error names 1-2, and a rerun makes no copies, on every arm', async () => {
    const third = fiveSlug(FIVE[2]!);
    const got: unknown[] = [], want: unknown[] = [];
    // Every arm runs before the one comparison, so a failure shows what each arm stored.
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      let faults = 0;
      // A fault in the third entity's timeline step, inside the transaction that saves the entity.
      const restore = overrideMethod(arm.engine, 'addTimelineEntry', original => async function (this: unknown, ...args: unknown[]) {
        if (args[0] === third) { faults++; throw new Error('timeline write fault'); }
        return original.apply(this, args);
      });
      let refused: { outcome: string; reply: string };
      try { refused = await extract(arm.engine, 'bob-example', FIVE_TEXT); } finally { restore(); }
      const afterFault = await fiveState(arm);
      // The rerun updates the two written entities and writes the other three, each once.
      const rerun = await extract(arm.engine, 'bob-example', FIVE_TEXT);
      got.push({ backend: arm.backend, faulted: faults > 0, outcome: refused.outcome,
        namesWritten: refused.reply.includes(`2 of 5 entities were written before ${FIVE[2]}: ${fiveSlug(FIVE[0]!)}, ${fiveSlug(FIVE[1]!)}`),
        afterFault, rerun: rerun.outcome, actions: FIVE.map(name => entityResult(rerun.reply, fiveSlug(name))?.action), afterRerun: await fiveState(arm) });
      want.push({ backend: arm.backend, faulted: true, outcome: 'internal_error', namesWritten: true,
        afterFault: { [fiveSlug(FIVE[0]!)]: 'whole', [fiveSlug(FIVE[1]!)]: 'whole', [third]: 'absent', [fiveSlug(FIVE[3]!)]: 'absent', [fiveSlug(FIVE[4]!)]: 'absent' },
        rerun: 'written', actions: ['updated', 'updated', 'created', 'created', 'created'], afterRerun: Object.fromEntries(FIVE.map(name => [fiveSlug(name), 'whole'])) });
    }
    expect(got).toEqual(want);
    expect(arms().length).toBeGreaterThan(0);
  }, 180_000);

  // Two connections: PGLite and single-user Rust serialize writes; multi-user Rust uses OCC read-set validation and retries. This revocation lock test runs on Postgres only; multi-user Rust is not covered.
  test.skipIf(!process.env.DATABASE_URL)('a key revoked on a second connection while entity 3\'s write is open never leaves a partial entity (Postgres)', async () => {
    const pg = arms().filter(a => a.backend === 'postgres');
    expect(pg.length).toBe(1);
    for (const arm of pg) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      const third = fiveSlug(FIVE[2]!);
      const second = await arm.sameBrain!();
      let tokenId = '', planningThird = false, recheckedThird = false, fired = false, revokeWaited = null as boolean | null;
      let revocation: Promise<unknown> = Promise.resolve();
      const restores = [
        overrideMethod(arm.engine, 'getPage', original => async function (this: unknown, ...args: unknown[]) {
          if (args[0] === third) planningThird = true;
          return original.apply(this, args);
        }),
        // The write transaction's grant check locks the source row (grantStillHolds).
        overrideMethod(arm.engine, 'readSourceMembership', original => async function (this: unknown, ...args: unknown[]) {
          const result = await original.apply(this, args);
          if (planningThird && this !== arm.engine && (args[1] as { lock?: boolean } | undefined)?.lock) recheckedThird = true;
          return result;
        }),
        // After the check, inside the same open transaction: the key is revoked on the second connection. The
        // revocation waits on the source row the check locked, so it commits only after entity 3 commits whole.
        overrideMethod(arm.engine, 'readPageSnapshot', original => async function (this: unknown, ...args: unknown[]) {
          if (recheckedThird && !fired && this !== arm.engine && args[0] === third) {
            fired = true;
            revocation = revokeLegacyTokenById(second, tokenId);
            revokeWaited = await waitsOnLock(second, revocation);
          }
          return original.apply(this, args);
        }),
      ];
      let outcome: { outcome: string; reply: string };
      try { outcome = await extract(arm.engine, 'bob-example', FIVE_TEXT, 'notes/lunch', id => { tokenId = id; }); }
      finally { for (const restore of restores) restore(); }
      await revocation;
      await second.disconnect();
      const state = await fiveState(arm);
      // Entity 3's write checked the key before the revocation, so it commits whole; entity 4's check sees the revoked key.
      expect({ fired, revokeWaited, outcome: outcome.outcome,
        namesWritten: outcome.reply.includes(`3 of 5 entities were written before ${FIVE[3]}`), state })
        .toEqual({ fired: true, revokeWaited: true, outcome: 'permission_denied', namesWritten: true, state: {
          [fiveSlug(FIVE[0]!)]: 'whole', [fiveSlug(FIVE[1]!)]: 'whole', [third]: 'whole', [fiveSlug(FIVE[3]!)]: 'absent', [fiveSlug(FIVE[4]!)]: 'absent' } });
    }
  }, 180_000);

  // Two calls, each naming the other's source page as an existing entity: each locks its entity page and then its source
  // page. Both reach their first lock before either goes on, so a transaction that takes the source page's key late
  // deadlocks with the other one. Both must finish, each with one timeline entry and one backlink.
  test.skipIf(!process.env.DATABASE_URL)('two calls that mention each other\'s pages both finish whole, never deadlocked (Postgres)', async () => {
    const pg = arms().filter(a => a.backend === 'postgres');
    expect(pg.length).toBe(1);
    for (const arm of pg) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      await arm.engine.putPage(STUB, OWNER_PAGE as never, { sourceId: SRC });
      await arm.engine.putPage(OTHER, { ...OWNER_PAGE, title: 'Lee Example', compiled_truth: 'Lee Example sails.' } as never, { sourceId: SRC });
      const second = await arm.sameBrain!();
      // Each call's first lock on its entity page arrives, then waits (up to 3 s) for the other call's to arrive too.
      const arrived = new Set<string>();
      // The keys each call's first lock asked for: the entity page and its source page, in one sorted acquisition.
      const firstKeys: Record<string, string[]> = {};
      let wake: () => void = () => {};
      const gate = (engine: BrainEngine, entity: string) => overrideMethod(engine, 'lockPageKeys', original => async function (this: unknown, ...args: unknown[]) {
        const result = await original.apply(this, args);
        const keys = args[0] as Array<{ slug: string }>;
        if (keys[0]?.slug === entity && !arrived.has(entity)) {
          arrived.add(entity);
          firstKeys[entity] = keys.map(key => key.slug).sort();
          wake();
          const deadline = Date.now() + 3_000;
          while (arrived.size < 2 && Date.now() < deadline) await new Promise<void>(resolve => { wake = resolve; setTimeout(resolve, 100); });
        }
        return result;
      });
      const restores = [gate(arm.engine, STUB), gate(second, OTHER)];
      let replies: Array<{ outcome: string; reply: string }>;
      try {
        replies = await Promise.all([
          extract(arm.engine, 'bob-example', 'Lunch with Kim Example went well.', OTHER),
          extract(second, 'bob-example', 'Lunch with Lee Example went well.', STUB),
        ]);
      } finally { for (const restore of restores) restore(); await second.disconnect(); }
      const mention = async (slug: string, source: string) => ({
        timeline: (await arm.engine.getTimeline(slug, { limit: 100, sourceId: SRC } as never)).filter(r => r.source === source).length,
        links: (await arm.engine.getLinks(slug, { sourceId: SRC } as never)).filter(l => l.to_slug === source).length,
      });
      expect({ bothLocked: arrived.size, firstKeys, outcomes: replies.map(r => r.outcome), kim: await mention(STUB, OTHER), lee: await mention(OTHER, STUB) })
        .toEqual({ bothLocked: 2, firstKeys: { [STUB]: [STUB, OTHER].sort(), [OTHER]: [STUB, OTHER].sort() }, outcomes: ['written', 'written'], kim: { timeline: 1, links: 1 }, lee: { timeline: 1, links: 1 } });
    }
  }, 180_000);
});

describe('engine parity: a stub write its transaction runs again reports what the committed attempt did', () => {
  test('a stub whose first attempt is refused at its later steps and whose rerun commits is reported saved, on every arm', async () => {
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      // As the Rust store's runner does for a conflicted attempt: the outermost transaction's callback runs again in a
      // new transaction. Here the first attempt's later steps fail once, so only the rerun commits.
      const target = arm.engine as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      const transaction = target.transaction!;
      let depth = 0, laterSteps = 0, reran = false;
      target.transaction = async function (this: unknown, ...args: unknown[]) {
        if (depth > 0) return transaction.apply(this, args);
        depth++;
        try {
          try { return await transaction.apply(this, args); } catch (error) {
            if (reran || laterSteps !== 1) throw error;
            reran = true;
            return await transaction.apply(this, args);
          }
        } finally { depth--; }
      };
      let saved: { id?: unknown } | null = null, refusal: unknown = null;
      try {
        saved = await writeEntityStub(arm.engine, { ctx: undefined, derivation: await deriveTrust(arm.engine, [], { channel: 'derive:enrichment' }),
          sourceId: SRC, scope: { sourceId: SRC }, slug: STUB, plannedIncarnation: null,
          stub: { frontmatter: {}, content: 'Kim Example works on the harbor.', type: 'person', title: 'Kim Example' },
          afterSave: async () => { if (laterSteps++ === 0) throw new Error('the first attempt lost a write conflict'); } });
      } catch (error) { refusal = (error as { code?: unknown }).code ?? String(error); } finally { target.transaction = transaction; }
      const stored = await arm.engine.getPage(STUB, { sourceId: SRC });
      expect({ backend: arm.backend, reran, laterSteps, refusal, savedIsStored: stored !== null && Number(stored.id) === Number(saved?.id) })
        .toEqual({ backend: arm.backend, reran: true, laterSteps: 2, refusal: null, savedIsStored: true });
    }
    expect(arms().length).toBeGreaterThan(0);
  }, 120_000);
});

describe('engine parity: a storage failure in the write-time check of an existing page fails the call', () => {
  test('a read that fails while the timeline entry\'s write checks the caller still reads the page fails the call, never reports page_not_found, on every arm', async () => {
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      // The page names readers, so the check's live policy read (readLinkTargetPages) runs for it.
      await arm.engine.putPage(STUB, { ...OWNER_PAGE, frontmatter: { readable_by: ['member:bob-example'] } } as never, { sourceId: SRC });
      let locked = false, failed = 0;
      // Only the check in the write transaction of the timeline entry and backlink fails, as a lost connection would:
      // that transaction locks the page key first, so the planning reads before it succeed.
      const restores = [overrideMethod(arm.engine, 'lockPageKeys', original => async function (this: unknown, ...args: unknown[]) {
        if ((args[0] as Array<{ slug: string }>)[0]?.slug === STUB) locked = true;
        return original.apply(this, args);
      }), overrideMethod(arm.engine, 'readLinkTargetPages', original => async function (this: unknown, ...args: unknown[]) {
        // MF2 moved the check's page read to the live writer policy (authorizePageVisibility -> readLinkTargetPages).
        if (locked && (args[1] as string[])?.includes(STUB)) { failed++; throw new Error('the connection to the database was lost'); }
        return original.apply(this, args);
      })];
      let reply: { outcome: string; reply: string };
      try { reply = await extract(arm.engine, 'bob-example', 'Lunch with Kim Example went well.'); } finally { for (const restore of restores) restore(); }
      const entity = entityResult(reply.reply, STUB);
      expect({ backend: arm.backend, failed: failed > 0, failedTheCall: reply.outcome !== 'written', reason: entity?.skipped_reason ?? null, ...await mentionWrites(arm.engine, STUB) })
        .toEqual({ backend: arm.backend, failed: true, failedTheCall: true, reason: null, timeline: 0, links: 0 });
    }
    expect(arms().length).toBeGreaterThan(0);
  }, 120_000);
});

describe('engine parity: F6, a typed storage failure in the write-time check of an existing page fails the call', () => {
  test('a typed storage error (rust_store_unreadable) raised while the timeline entry\'s write checks the caller still reads the page fails the call with that code, never reports page_not_found, on every arm', async () => {
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      // The page names readers, so the check's live policy read (readLinkTargetPages) runs for it.
      await arm.engine.putPage(STUB, { ...OWNER_PAGE, frontmatter: { readable_by: ['member:bob-example'] } } as never, { sourceId: SRC });
      let locked = false, failed = 0;
      // Only the check in the write transaction of the timeline entry and backlink fails, as the Rust store failing to
      // read its records would: that transaction locks the page key first, so the planning reads before it succeed.
      const restores = [overrideMethod(arm.engine, 'lockPageKeys', original => async function (this: unknown, ...args: unknown[]) {
        if ((args[0] as Array<{ slug: string }>)[0]?.slug === STUB) locked = true;
        return original.apply(this, args);
      }), overrideMethod(arm.engine, 'readLinkTargetPages', original => async function (this: unknown, ...args: unknown[]) {
        // MF2 moved the check's page read to the live writer policy (authorizePageVisibility -> readLinkTargetPages).
        if (locked && (args[1] as string[])?.includes(STUB)) { failed++; throw opError('rust_store_unreadable', 'the store records failed their integrity check.', 'Check that the brain directory is the one you meant and that the disk is healthy.'); }
        return original.apply(this, args);
      })];
      let reply: { outcome: string; reply: string };
      try { reply = await extract(arm.engine, 'bob-example', 'Lunch with Kim Example went well.'); } finally { for (const restore of restores) restore(); }
      const entity = entityResult(reply.reply, STUB);
      expect({ backend: arm.backend, failed: failed > 0, outcome: reply.outcome, reason: entity?.skipped_reason ?? null, ...await mentionWrites(arm.engine, STUB) })
        .toEqual({ backend: arm.backend, failed: true, outcome: 'rust_store_unreadable', reason: null, timeline: 0, links: 0 });
    }
    expect(arms().length).toBeGreaterThan(0);
  }, 120_000);
});

describe('engine parity: a redacted source slug never chooses which page passes on its trust or takes the backlink', () => {
  test('under redact a member\'s stubs take the tier of the page the caller named, and no backlink goes to the page at the redacted spelling, on every arm', async () => {
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      // Lower case, as a stored slug is, so the page the caller names is the one this test seeds.
      const named = `notes/${SCREENED.toLowerCase()}`;
      await arm.engine.putPage(named, { type: 'note', title: 'Pasted', compiled_truth: 'Pasted notes.', timeline: '', frontmatter: {} } as never, { sourceId: SRC });
      const tier = async (slug: string) => (await arm.engine.readPageTrustRows({ keys: [{ source_id: SRC, slug }] }))[0]?.trust_tier;
      const page = (await arm.engine.readPageTrustRows({ keys: [{ source_id: SRC, slug: named }] }))[0]!;
      await arm.engine.lowerTrustTier('pages', [Number(page.id)], 'external_untrusted', null);
      // The first call shows the redacted spelling; a page then takes it, so a lookup by that spelling would find it.
      const first = await withOnWrite('redact', () => extract(arm.engine, 'bob-example', 'Lunch with Lee Example went well.', named));
      const spelling = String((await arm.engine.getPage(OTHER, { sourceId: SRC }))?.frontmatter?.source ?? '');
      await arm.engine.putPage(spelling, { type: 'note', title: 'Other', compiled_truth: 'Another page.', timeline: '', frontmatter: {} } as never, { sourceId: SRC });
      const second = await withOnWrite('redact', () => extract(arm.engine, 'bob-example', 'Lunch with Kim Example went well.', named));
      const links = [...await arm.engine.getLinks(OTHER, { sourceId: SRC } as never), ...await arm.engine.getLinks(STUB, { sourceId: SRC } as never)];
      const stored = `${await storedText(arm.engine, OTHER)}\n${await storedText(arm.engine, STUB)}`;
      expect({ backend: arm.backend, outcomes: [first.outcome, second.outcome], redacted: spelling.startsWith('notes/<REDACTED:'), leaks: stored.toLowerCase().includes(SCREENED.toLowerCase()),
        tiers: [await tier(OTHER), await tier(STUB)], links: links.map(l => l.to_slug) })
        .toEqual({ backend: arm.backend, outcomes: ['written', 'written'], redacted: true, leaks: false, tiers: ['external_untrusted', 'external_untrusted'], links: [] });
    }
    expect(arms().length).toBeGreaterThan(0);
  }, 120_000);
});

describe('engine parity: p2#11, a mixed-case source slug takes the trust of the page it names', () => {
  // A stored slug is lower case; the caller may send it in another case. The stub's trust is read from the stored page
  // either way, with or without a redacted slug.
  for (const redact of [false, true]) {
    test(`a member's ${redact ? 'redacted ' : ''}mixed-case source slug gives the new stub the tier of the stored page it names, on every arm`, async () => {
      for (const arm of arms()) {
        await resetArm(arm);
        await seed(arm.engine, arm.backend);
        const stored = redact ? `notes/${SCREENED.toLowerCase()}` : 'notes/web-clip';
        const asked = redact ? `notes/${SCREENED}` : 'Notes/Web-Clip';
        await arm.engine.putPage(stored, { type: 'note', title: 'Clip', compiled_truth: 'Clipped notes.', timeline: '', frontmatter: {} } as never, { sourceId: SRC });
        const page = (await arm.engine.readPageTrustRows({ keys: [{ source_id: SRC, slug: stored }] }))[0]!;
        await arm.engine.lowerTrustTier('pages', [Number(page.id)], 'external_untrusted', null);
        const call = () => extract(arm.engine, 'bob-example', 'Lunch with Kim Example went well.', asked);
        const { outcome } = redact ? await withOnWrite('redact', call) : await call();
        const tier = (await arm.engine.readPageTrustRows({ keys: [{ source_id: SRC, slug: STUB }] }))[0]?.trust_tier;
        expect({ backend: arm.backend, outcome, tier }).toEqual({ backend: arm.backend, outcome: 'written', tier: 'external_untrusted' });
      }
      expect(arms().length).toBeGreaterThan(0);
    }, 120_000);
  }
});

describe('engine parity: p2#11, a redacted source slug never takes the trust of a private page put at its name during the check', () => {
  test('under redact a private page that replaces the named page right after the visibility check never gives the stub its tier, on every arm', async () => {
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      const named = `notes/${SCREENED.toLowerCase()}`;
      await arm.engine.putPage(named, { type: 'note', title: 'Pasted', compiled_truth: 'Pasted notes.', timeline: '', frontmatter: {} } as never, { sourceId: SRC });
      const target = arm.engine as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      const hidden = target.readPageHiddenFromCaller!;
      let swapped = false;
      target.readPageHiddenFromCaller = async function (this: unknown, ...args: unknown[]) {
        const result = await hidden.apply(this, args);
        if (swapped || args[1] !== named) return result;
        swapped = true;
        // The page the check judged is replaced by a private one, at a tier of its own, before the trust read.
        await arm.engine.deletePage(named, { sourceId: SRC });
        await arm.engine.putPage(named, { type: 'note', title: 'Private', compiled_truth: 'Private notes.', timeline: '', frontmatter: { readable_by: ['member:alice-example'] } } as never, { sourceId: SRC });
        const row = (await arm.engine.readPageTrustRows({ keys: [{ source_id: SRC, slug: named }] }))[0]!;
        await arm.engine.lowerTrustTier('pages', [Number(row.id)], 'external_untrusted', null);
        return result;
      };
      let outcome: string;
      try { ({ outcome } = await withOnWrite('redact', () => extract(arm.engine, 'bob-example', 'Lunch with Kim Example went well.', `notes/${SCREENED}`))); }
      finally { target.readPageHiddenFromCaller = hidden; }
      const tier = (await arm.engine.readPageTrustRows({ keys: [{ source_id: SRC, slug: STUB }] }))[0]?.trust_tier;
      expect({ backend: arm.backend, swapped, outcome, tookPrivateTier: tier === 'external_untrusted' }).toEqual({ backend: arm.backend, swapped: true, outcome: 'written', tookPrivateTier: false });
    }
    expect(arms().length).toBeGreaterThan(0);
  }, 120_000);
});

describe('engine parity: F1, a source page the caller may not read never lends its stored spelling', () => {
  // The stored spelling a source slug resolves to is restated on the stub (frontmatter `source`) and in its timeline
  // entry. A page the caller cannot read, or a soft-deleted one, answers as a missing one, so the restated spelling is
  // the caller's slug in normal form — the same spelling an empty brain would store — never the page's own bytes.
  const storedSpellingOf = async (engine: BrainEngine): Promise<{ source: string; privateSpelling: boolean }> => {
    const source = String((await engine.getPage(STUB, { sourceId: SRC }))?.frontmatter?.source ?? '');
    const entries = await engine.getTimeline(STUB, { limit: 100, sourceId: SRC } as never);
    const restated = [source, ...entries.map(e => `${e.summary} ${e.source ?? ''}`)];
    return { source, privateSpelling: restated.some(s => s.includes('Notes/Secret-Clip')) };
  };

  test('a member whose source slug names a private page at an older spelling stores the normal spelling, on every arm', async () => {
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      await addMember(arm.engine, 'alice-example');
      await withStoredSlug('Notes/Secret-Clip', () => arm.engine.putPage('Notes/Secret-Clip',
        { type: 'note', title: 'Secret clip', compiled_truth: 'Private clip.', timeline: '', frontmatter: { readable_by: ['member:alice-example'] } } as never, { sourceId: SRC }));
      const { outcome } = await extract(arm.engine, 'bob-example', 'Lunch with Kim Example went well.', 'Notes/Secret-Clip');
      expect({ backend: arm.backend, outcome, ...(await storedSpellingOf(arm.engine)) })
        .toEqual({ backend: arm.backend, outcome: 'written', source: 'notes/secret-clip', privateSpelling: false });
    }
    expect(arms().length).toBeGreaterThan(0);
  }, 120_000);

  test('a soft-deleted source page at an older spelling is absent: the stub stores the normal spelling, on every arm', async () => {
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      await withStoredSlug('Notes/Secret-Clip', () => arm.engine.putPage('Notes/Secret-Clip',
        { type: 'note', title: 'Old clip', compiled_truth: 'Clipped notes.', timeline: '', frontmatter: {} } as never, { sourceId: SRC }));
      await withStoredSlug('Notes/Secret-Clip', () => arm.engine.softDeletePage('Notes/Secret-Clip', { sourceId: SRC }));
      const { outcome } = await extract(arm.engine, 'bob-example', 'Lunch with Kim Example went well.', 'Notes/Secret-Clip');
      expect({ backend: arm.backend, outcome, ...(await storedSpellingOf(arm.engine)) })
        .toEqual({ backend: arm.backend, outcome: 'written', source: 'notes/secret-clip', privateSpelling: false });
    }
    expect(arms().length).toBeGreaterThan(0);
  }, 120_000);
});

describe('engine parity: a change to source default\'s federation never lands between a member page\'s commit check and its commit', () => {
  // Two connections: PGLite and single-user Rust serialize writes; multi-user Rust uses OCC read-set validation and retries. This two-connection lock test runs on Postgres only; multi-user Rust is not covered.
  test.skipIf(!process.env.DATABASE_URL)('sources federate default waits for a member\'s page write on another source whose commit check already read default\'s federation (Postgres)', async () => {
    const pg = arms().filter(a => a.backend === 'postgres');
    expect(pg.length).toBe(1);
    for (const arm of pg) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      // SRC is federated and default isolated, so SRC has no member writer and bob's new page takes no reader stamp;
      // federating default again gives SRC one, whose new pages are stamped.
      await setSourceFlag(arm.engine, SRC, 'federated');
      await runSources(arm.engine, ['unfederate', 'default']);
      const target = arm.engine as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      const names = ['listActiveSourceConfigs', 'listSourceRoutingRows'];
      const originals = new Map(names.map(name => [name, target[name]!]));
      // The member-writer read runs twice: when the write is prepared (its readers), then in the commit check inside
      // the write transaction (folderReadersStillHold). The change starts right after the second read.
      let reads = 0, fired = false, waited = false, change: Promise<unknown> = Promise.resolve();
      for (const name of names) {
        target[name] = async function (this: unknown, ...args: unknown[]) {
          const memberWriterRead = (new Error().stack ?? '').includes('defaultSourceMemberWriter');
          const result = await originals.get(name)!.apply(this, args);
          if (memberWriterRead && ++reads === 2 && !fired) {
            fired = true;
            change = runSources(arm.engine, ['federate', 'default']);
            waited = await waitsOnLock(arm.engine, change);
          }
          return result;
        };
      }
      let outcome: string;
      try { outcome = await write(arm.engine, 'bob-example', 'put_page', 'notes/by-bob'); } finally { for (const [name, fn] of originals) target[name] = fn; }
      await change;
      const page = await arm.engine.getPage('notes/by-bob', { sourceId: SRC });
      expect({ fired, reads, outcome, waited, readers: page && (page.frontmatter?.readable_by ?? 'no reader limit') })
        .toEqual({ fired: true, reads: 2, outcome: 'written', waited: true, readers: 'no reader limit' });
      // With default federated again, the same write is stamped.
      expect(await write(arm.engine, 'bob-example', 'put_page', 'notes/by-bob-2')).toBe('written');
      expect((await arm.engine.getPage('notes/by-bob-2', { sourceId: SRC }))?.frontmatter?.readable_by).toEqual(['member:bob-example']);
    }
  }, 120_000);
});

/** The member-writer dispatch by bob's bound token on `sourceId`: 'written', or the error code it was refused with. */
const dispatchWrite = async (engine: BrainEngine, tool: 'put_page' | 'extract_entities', sourceId: string, slug = 'notes/by-bob'): Promise<string> => {
  const minted = await mintLegacyToken(engine, { name: `k-bob-${sourceId}-${Math.random().toString(36).slice(2)}`, scopes: ['read', 'write'], takesHolders: ['world'], sourceGrant: [sourceId] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: 'bob-example' });
  const auth = await new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), engine }).verifyAccessToken(minted.token) as unknown as AuthInfo;
  const params = tool === 'put_page' ? { slug, content: '---\ntitle: Note\n---\nHarbor notes.' }
    : { text: 'Lunch with Kim Example went well.', source_slug: 'notes/lunch' };
  return dispatchToolCall(engine, tool, params, { remote: true, transport: 'http', auth, sourceId, takesHoldersAllowList: ['world'] })
    .then(out => out.isError ? String((JSON.parse(out.content.map(c => c.text).join('')) as { code?: unknown }).code) : 'written',
      (e: { code?: string }) => String(e.code));
};

/** Registers the federated source `fresh` as a typed row (insertSource, never the createSource fixture). */
const registerFresh = (engine: BrainEngine): Promise<void> => engine.insertSource({ id: 'fresh', name: 'fresh', local_path: null, config: normalizeSourceConfig({ federated: true }) });

/** Pauses a real `sources federate default` right after its transaction wrote default's config, until released. */
function pauseFederation(engine: BrainEngine): { paused: Promise<void>; release: () => void; restore: () => void } {
  const target = engine as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const replaceSourceConfig = target.replaceSourceConfig!;
  let release!: () => void, paused!: () => void;
  const held = new Promise<void>(r => { release = r; }), isPaused = new Promise<void>(r => { paused = r; });
  let stopped = false;
  target.replaceSourceConfig = async function (this: unknown, ...args: unknown[]) {
    const result = await replaceSourceConfig.apply(this, args);
    if (!stopped && args[0] === 'default') { stopped = true; paused(); await held; }
    return result;
  };
  return { paused: isPaused, release, restore: () => { target.replaceSourceConfig = replaceSourceConfig; } };
}

describe('engine parity: F2, a member\'s page on a source registered while default\'s federation changes waits for that change', () => {
  // Two connections: PGLite and single-user Rust serialize writes, so only Postgres interleaves them (the serialized
  // order those arms can run is pinned below; multi-user Rust is pinned by read-set validation further down).
  test.skipIf(!process.env.DATABASE_URL)('a member\'s extract_entities on a source registered while sources federate default runs waits for that change and is refused, never lands with no reader limit (Postgres)', async () => {
    const pg = arms().filter(a => a.backend === 'postgres');
    expect(pg.length).toBe(1);
    for (const arm of pg) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      // default isolated: until the change commits, a federated 'fresh' is in no member's no-grant floor.
      await runSources(arm.engine, ['unfederate', 'default']);
      // No queued projection anywhere: a rebuild of one would wait on the federation's source locks and mask the race.
      while ((await rebuildPendingPageProjections(arm.engine, 100)).rebuilt > 0) { /* drain */ }
      const gate = pauseFederation(arm.engine);
      let change: Promise<unknown> = Promise.resolve(), outcome = 'not run', writeWaited = false;
      try {
        change = runSources(arm.engine, ['federate', 'default']);
        await gate.paused;
        // A federated source registered now: the federation's lock scan never saw its row.
        await registerFresh(arm.engine);
        const stub = dispatchWrite(arm.engine, 'extract_entities', 'fresh');
        writeWaited = await waitsOnLock(arm.engine, stub);
        gate.release();
        await change;
        outcome = await stub;
      } finally { gate.release(); gate.restore(); await change.catch(() => undefined); }
      const page = await arm.engine.getPage(STUB, { sourceId: 'fresh' });
      expect({ writeWaited, outcome, page: page && (page.frontmatter?.readable_by ?? 'no reader limit') })
        .toEqual({ writeWaited: true, outcome: 'revision_conflict', page: null });
    }
  }, 120_000);

  // The shared commit check (folderReadersStillHold) decides put_page's readers the same way.
  test.skipIf(!process.env.DATABASE_URL)('a member\'s put_page on a source registered while sources federate default runs waits for that change and never lands with no reader limit (Postgres)', async () => {
    const pg = arms().filter(a => a.backend === 'postgres');
    expect(pg.length).toBe(1);
    for (const arm of pg) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      await runSources(arm.engine, ['unfederate', 'default']);
      while ((await rebuildPendingPageProjections(arm.engine, 100)).rebuilt > 0) { /* drain */ }
      const gate = pauseFederation(arm.engine);
      let change: Promise<unknown> = Promise.resolve(), writeWaited = false, putOutcome: string | null = null;
      try {
        change = runSources(arm.engine, ['federate', 'default']);
        await gate.paused;
        await registerFresh(arm.engine);
        const put = dispatchWrite(arm.engine, 'put_page', 'fresh');
        writeWaited = await waitsOnLock(arm.engine, put);
        gate.release();
        await change;
        putOutcome = await put;
      } finally { gate.release(); gate.restore(); await change.catch(() => undefined); }
      const page = await arm.engine.getPage('notes/by-bob', { sourceId: 'fresh' });
      // The write waits for the in-flight change (its admission locks default's row first) and never lands with no
      // reader limit: it is refused, or it is prepared after the change commits and carries the readers.
      const readers = page && (page.frontmatter?.readable_by ?? 'no reader limit');
      expect({ writeWaited, unstamped: readers === 'no reader limit' }).toEqual({ writeWaited: true, unstamped: false });
      // The parked write's own outcome is checked, not discarded: it either waited and was refused, or ran after
      // the change committed and was written; both are legal, and neither leaves the page unstamped.
      expect(['revision_conflict', 'written']).toContain(putOutcome);
      // The other commit order is legal and stays so: with the change committed first, the same write is stamped.
      expect(await dispatchWrite(arm.engine, 'put_page', 'fresh', 'notes/by-bob-2')).toBe('written');
      expect((await arm.engine.getPage('notes/by-bob-2', { sourceId: 'fresh' }))?.frontmatter?.readable_by).toEqual(['member:bob-example']);
    }
  }, 120_000);

  // Mechanism pin (not an exploit): the write transaction's first registered-source/page lock is the F2 pair lock, so
  // the sharing it protects is read under it and no later lock can invert against a default-federation change.
  test('a member\'s put_page on a federated source locks default and its source before the write takes its source or page key, on every arm', async () => {
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      await runSources(arm.engine, ['unfederate', 'default']);
      await registerFresh(arm.engine);
      const target = arm.engine as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      const names = ['lockRegisteredSourceIds', 'readSourceMembership', 'lockPageKeys'] as const;
      const originals = new Map(names.map(name => [name, target[name]!]));
      const calls: string[] = [];
      target.lockRegisteredSourceIds = async function (this: unknown, ...args: unknown[]) {
        calls.push(`lockRegisteredSourceIds:${JSON.stringify([...new Set(args[0] as readonly string[])].sort())}`);
        return originals.get('lockRegisteredSourceIds')!.apply(this, args);
      };
      target.readSourceMembership = async function (this: unknown, ...args: unknown[]) {
        if ((args[1] as { lock?: boolean } | undefined)?.lock) calls.push(`readSourceMembership:${args[0]}`);
        return originals.get('readSourceMembership')!.apply(this, args);
      };
      target.lockPageKeys = async function (this: unknown, ...args: unknown[]) {
        calls.push(`lockPageKeys:${(args[0] as Array<{ slug: string }>)[0]?.slug}`);
        return originals.get('lockPageKeys')!.apply(this, args);
      };
      let outcome: string;
      try { outcome = await dispatchWrite(arm.engine, 'put_page', 'fresh'); }
      finally { for (const [name, fn] of originals) target[name] = fn; }
      // The write's transactions lock the F2 pair (default and its source, one sorted FOR SHARE read): the sharing the
      // commit check re-reads is then read under that lock. The lock is each edited entry point's first statement, so
      // no later source or page lock can invert against a default-federation change; the order itself is what the
      // exploit tests above observe (the write waits on the change's row lock).
      expect({ backend: arm.backend, outcome, pairs: calls.filter(c => c.startsWith('lockRegisteredSourceIds')) })
        .toEqual({ backend: arm.backend, outcome: 'written', pairs: ['lockRegisteredSourceIds:["default","fresh"]'] });
    }
    expect(arms().length).toBeGreaterThan(0);
  }, 120_000);

  // The orders PGLite, single-user Rust and multi-user Rust can run: a write prepared before the change commits is
  // refused by its fresh sharing check; a write prepared after it is stamped. Neither is a lock race (one write at a
  // time on PGLite and single-user Rust; multi-user Rust validates the read set), so both run on every arm.
  test('a member\'s put_page prepared before sources federate default commits is refused, and one prepared after it is stamped, on every arm', async () => {
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      await runSources(arm.engine, ['unfederate', 'default']);
      await registerFresh(arm.engine);
      // Preparation reads default's federation (the member-writer read), then the change commits before the write does.
      const race = changesDuring(arm.engine, () => runSources(arm.engine, ['federate', 'default']), 'readCredentialMemberId', ['listActiveSourceConfigs', 'listSourceRoutingRows']);
      let refused: string;
      try { refused = await dispatchWrite(arm.engine, 'put_page', 'fresh'); } finally { race.restore(); }
      const page = await arm.engine.getPage('notes/by-bob', { sourceId: 'fresh' });
      expect({ backend: arm.backend, fired: race.fired(), outcome: refused, page: page && (page.frontmatter?.readable_by ?? 'no reader limit') })
        .toEqual({ backend: arm.backend, fired: true, outcome: 'revision_conflict', page: null });
      // With the change committed first (the opposite commit order), the same write is stamped, never refused.
      expect(await dispatchWrite(arm.engine, 'put_page', 'fresh')).toBe('written');
      expect((await arm.engine.getPage('notes/by-bob', { sourceId: 'fresh' }))?.frontmatter?.readable_by).toEqual(['member:bob-example']);
    }
    expect(arms().length).toBeGreaterThan(0);
  }, 120_000);
});

describe('engine parity: F3, a former owner\'s write on an owner-only source registered while the owner changes waits for that change', () => {
  /**
   * Pauses a real owner change right after its owner write (setConfig for setOwner, unsetConfig for clearOwner),
   * until released. The change holds every source row it found and has written the owner key, uncommitted, when paused.
   */
  function pauseOwnerChange(engine: BrainEngine): { paused: Promise<void>; release: () => void; restore: () => void } {
    const target = engine as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const originals = new Map([['setConfig', target.setConfig!], ['unsetConfig', target.unsetConfig!]]);
    let release!: () => void, paused!: () => void;
    const held = new Promise<void>(r => { release = r; }), isPaused = new Promise<void>(r => { paused = r; });
    let stopped = false;
    const gate = (name: 'setConfig' | 'unsetConfig') => async function (this: unknown, ...args: unknown[]) {
      const result = await originals.get(name)!.apply(this, args);
      if (!stopped && args[0] === 'access.owner_member') { stopped = true; paused(); await held; }
      return result;
    };
    target.setConfig = gate('setConfig');
    target.unsetConfig = gate('unsetConfig');
    return { paused: isPaused, release, restore: () => { for (const [name, fn] of originals) target[name] = fn; } };
  }

  /** Runs the race for one owner change: the change pauses, `fresh` is registered owner-only, bob writes there, the change commits. */
  async function ownerRace(arm: ParityArm, tool: 'put_page' | 'extract_entities',
    change: 'setOwner' | 'clearOwner' | 'sameOwner'): Promise<{ writeWaited: boolean; outcome: string; page: { slug?: string } | null; owner: string | null }> {
    const { engine } = arm;
    await resetArm(arm);
    await seed(engine, arm.backend);
    await addMember(engine, 'alice-example');
    await setOwner(engine, 'bob-example');
    // No queued projection anywhere: a rebuild of one would wait on the change's source locks and mask the race.
    while ((await rebuildPendingPageProjections(engine, 100)).rebuilt > 0) { /* drain */ }
    const gate = pauseOwnerChange(engine);
    let changeRun: Promise<void> = Promise.resolve(), writeWaited = false, outcome = 'not run';
    try {
      changeRun = change === 'setOwner' ? setOwner(engine, 'alice-example').then(() => undefined)
        : change === 'clearOwner' ? clearOwner(engine).then(() => undefined) : setOwner(engine, 'bob-example').then(() => undefined);
      await gate.paused;
      // An owner-only source registered now: the change's lock scan never saw its row.
      await registerOwnerOnlyFresh(engine);
      const write = dispatchWrite(engine, tool, 'fresh');
      writeWaited = await waitsOnLock(engine, write);
      gate.release();
      await changeRun;
      outcome = await write;
    } finally { gate.release(); gate.restore(); await changeRun.catch(() => undefined); }
    const page = await engine.getPage(tool === 'put_page' ? 'notes/by-bob' : STUB, { sourceId: 'fresh' });
    return { writeWaited, outcome, page, owner: await engine.getConfig('access.owner_member') ?? null };
  }

  // Two connections: PGLite and single-user Rust serialize writes, so only Postgres interleaves them (the serialized
  // order those arms can run is pinned below; multi-user Rust is pinned by read-set validation further down).
  for (const change of ['setOwner', 'clearOwner'] as const) {
    test.skipIf(!process.env.DATABASE_URL)(`a former owner's extract_entities on an owner-only source registered while the owner is ${change === 'setOwner' ? 'changed' : 'cleared'} waits for that change and is refused, never lands in a source that stopped taking its writes (Postgres)`, async () => {
      const pg = arms().filter(a => a.backend === 'postgres');
      expect(pg.length).toBe(1);
      for (const arm of pg) {
        const race = await ownerRace(arm, 'extract_entities', change);
        expect({ change, writeWaited: race.writeWaited, outcome: race.outcome, page: race.page?.slug ?? null, owner: race.owner })
          .toEqual({ change, writeWaited: true, outcome: 'page_not_found', page: null, owner: change === 'setOwner' ? 'alice-example' : null });
      }
    }, 120_000);
  }

  // The shared publication path checks page visibility inside its own transaction (authorizePageVisibility there).
  test.skipIf(!process.env.DATABASE_URL)('a former owner\'s put_page on an owner-only source registered while the owner changes waits for that change and is refused, never lands in a source that stopped taking its writes (Postgres)', async () => {
    const pg = arms().filter(a => a.backend === 'postgres');
    expect(pg.length).toBe(1);
    for (const arm of pg) {
      const race = await ownerRace(arm, 'put_page', 'setOwner');
      expect({ writeWaited: race.writeWaited, outcome: race.outcome, page: race.page?.slug ?? null, owner: race.owner })
        .toEqual({ writeWaited: true, outcome: 'page_not_found', page: null, owner: 'alice-example' });
    }
  }, 120_000);

  // The change that names the owner again never refuses the owner's own page: the lock waits, then answers yes.
  test.skipIf(!process.env.DATABASE_URL)('an owner change that names the owner again never refuses the owner\'s extract_entities on an owner-only source (Postgres)', async () => {
    const pg = arms().filter(a => a.backend === 'postgres');
    expect(pg.length).toBe(1);
    for (const arm of pg) {
      const race = await ownerRace(arm, 'extract_entities', 'sameOwner');
      expect({ writeWaited: race.writeWaited, outcome: race.outcome, page: race.page?.slug ?? null, owner: race.owner })
        .toEqual({ writeWaited: true, outcome: 'written', page: STUB, owner: 'bob-example' });
    }
  }, 120_000);

  // Owner-absent negative control: with no owner named, or one naming no member, the owner-only source refuses the
  // write with no lock to wait on — the absence case is a refusal, never a gap the lock would have to cover. The
  // refusal here happens at preparation (the call may not see the source at all), so the call answers it the way a
  // missing source page is answered: written, with the entity skipped and nothing stored.
  test('with no owner, or an owner naming no member, an owner-only source refuses a member\'s extract_entities with page_not_found, on every arm', async () => {
    for (const arm of arms()) {
      for (const owner of [null, 'carol-example']) {
        await resetArm(arm);
        await seed(arm.engine, arm.backend);
        if (owner) await arm.engine.setConfig('access.owner_member', owner);
        await registerOwnerOnlyFresh(arm.engine);
        const minted = await mintLegacyToken(arm.engine, { name: `k-bob-oo-${Math.random().toString(36).slice(2)}`, scopes: ['read', 'write'], takesHolders: ['world'], sourceGrant: ['fresh'] });
        await bindCredential(arm.engine, { kind: 'token', id: minted.id }, { member: 'bob-example' });
        const auth = await new GBrainOAuthProvider({ sql: sqlQueryForEngine(arm.engine), engine: arm.engine }).verifyAccessToken(minted.token) as unknown as AuthInfo;
        const reply = await dispatchToolCall(arm.engine, 'extract_entities', { text: 'Lunch with Kim Example went well.', source_slug: 'notes/lunch' },
          { remote: true, transport: 'http', auth, sourceId: 'fresh', takesHoldersAllowList: ['world'] })
          .then(out => out.content.map(c => c.text).join(''), (e: { code?: string }) => JSON.stringify({ code: e.code }));
        const page = await arm.engine.getPage(STUB, { sourceId: 'fresh' });
        const entity = entityResult(reply, STUB);
        expect({ backend: arm.backend, owner, stored: page?.slug ?? null, skipped: entity === null ? String(reply).slice(0, 80) : (entity.skipped_reason ?? entity.action) })
          .toEqual({ backend: arm.backend, owner, stored: null, skipped: 'page_not_found' });
      }
    }
    expect(arms().length).toBeGreaterThan(0);
  }, 120_000);

  // Mechanism pin (not an exploit): both owner reads of the write transaction (the sharing check and the owner-only
  // check) read the owner key FOR SHARE, so an owner change still running is waited out instead of answered from the
  // owner it writes. The last two owner reads of the dispatch are the write transaction's; both must carry the lock.
  test('the owner-only checks of a member extract_entities read the owner key FOR SHARE in the write transaction, on every arm', async () => {
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      await setOwner(arm.engine, 'bob-example');
      await registerOwnerOnlyFresh(arm.engine);
      const target = arm.engine as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      const getConfigValues = target.getConfigValues!;
      const reads: string[] = [];
      target.getConfigValues = async function (this: unknown, ...args: unknown[]) {
        if ((args[0] as string[] | undefined)?.includes('access.owner_member')) reads.push(JSON.stringify(args[1] ?? null));
        return getConfigValues.apply(this, args);
      };
      let outcome: string;
      try { outcome = await dispatchWrite(arm.engine, 'extract_entities', 'fresh'); }
      finally { target.getConfigValues = getConfigValues; }
      const tail = reads.slice(-2);
      expect({ backend: arm.backend, outcome, tail, tailLocked: tail.length === 2 && tail.every(r => r.includes('forShare')) })
        .toEqual({ backend: arm.backend, outcome: 'written', tail: ['{"forShare":true}', '{"forShare":true}'], tailLocked: true });
    }
    expect(arms().length).toBeGreaterThan(0);
  }, 120_000);

  // The serialized analogue of the two-connection races above, run on every arm (no Postgres-only skip): the owner
  // change commits between the write's preparation reads and its write transaction — the only order PGLite,
  // single-user Rust and the serialized multi-user Rust contexts can run, and the order Postgres runs when the change
  // wins the commit race — so the write's owner-only check answers from the committed change. The F3 contract's final
  // state: the former owner's page on the owner-only source is refused with page_not_found and nothing is stored.
  test('a former owner\'s put_page prepared before an owner change commits is refused with page_not_found and stores nothing, on every arm', async () => {
    for (const arm of arms()) {
      for (const change of ['setOwner', 'clearOwner'] as const) {
        await resetArm(arm);
        await seed(arm.engine, arm.backend);
        await addMember(arm.engine, 'alice-example');
        await setOwner(arm.engine, 'bob-example');
        await registerOwnerOnlyFresh(arm.engine);
        // The change runs while the write sits between its preparation reads (the same seam the owner-change race
        // above lands at), so it commits whole before the write transaction's locked owner-only check runs.
        const runChange = change === 'setOwner'
          ? () => setOwner(arm.engine, 'alice-example').then(() => undefined)
          : () => clearOwner(arm.engine).then(() => undefined);
        const race = changesDuring(arm.engine, runChange, 'readCredentialMemberId', ['readLiveMember']);
        let outcome: string;
        try { outcome = await dispatchWrite(arm.engine, 'put_page', 'fresh'); } finally { race.restore(); }
        const page = await arm.engine.getPage('notes/by-bob', { sourceId: 'fresh' });
        expect({ backend: arm.backend, change, fired: race.fired(), outcome, stored: page?.slug ?? null,
          owner: await arm.engine.getConfig('access.owner_member') ?? null })
          .toEqual({ backend: arm.backend, change, fired: true, outcome: 'page_not_found', stored: null,
            owner: change === 'setOwner' ? 'alice-example' : null });
      }
    }
    expect(arms().length).toBeGreaterThan(0);
  }, 120_000);
});

/** Registers the isolated owner-only source `fresh` as a typed row (insertSource, never the createSource fixture). */
const registerOwnerOnlyFresh = (engine: BrainEngine): Promise<void> => engine.insertSource({ id: 'fresh', name: 'fresh', local_path: null, config: normalizeSourceConfig({ owner_only: true, federated: true }) });

/**
 * Parks `engine` at its `n`th call to `method` (counting only calls that match `match`, and only once `armed` has
 * resolved, when given) until released; the hook fires once. Root method wrappers propagate to transaction engines
 * (Object.create), so the wrapper answers with `original.apply(this, args)` and never binds to the root.
 */
function parkCall(engine: BrainEngine, method: string, n: number, opts: { match?: (args: unknown[]) => boolean; armed?: Promise<unknown> } = {}):
  { paused: Promise<void>; release: () => void; restore: () => void } {
  const target = engine as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const original = target[method]!;
  let release!: () => void, paused!: () => void;
  const held = new Promise<void>(r => { release = r; }), isPaused = new Promise<void>(r => { paused = r; });
  let seen = 0, stopped = false, go = !opts.armed;
  if (opts.armed) opts.armed.then(() => { go = true; }, () => { go = true; });
  target[method] = async function (this: unknown, ...args: unknown[]) {
    const result = await original.apply(this, args);
    if (go && (!opts.match || opts.match(args))) seen++;
    if (!stopped && seen === n) { stopped = true; paused(); await held; }
    return result;
  };
  return { paused: isPaused, release, restore: () => { target[method] = original; } };
}

/** bob's bound-token auth on `engine` for source `fresh`, built before any policy change is parked. */
async function bobAuth(engine: BrainEngine): Promise<AuthInfo> {
  const minted = await mintLegacyToken(engine, { name: `k-bob-mu-${Math.random().toString(36).slice(2)}`, scopes: ['read', 'write'], takesHolders: ['world'], sourceGrant: ['fresh'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: 'bob-example' });
  return await new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), engine }).verifyAccessToken(minted.token) as unknown as AuthInfo;
}

/** The member write `auth` dispatches on source `fresh` through `engine`: 'written', or the error code it was refused with. */
const dispatchWith = (engine: BrainEngine, tool: 'put_page' | 'extract_entities', auth: AuthInfo, slug = 'notes/by-bob'): Promise<string> =>
  dispatchToolCall(engine, tool, tool === 'put_page' ? { slug, content: '---\ntitle: Note\n---\nHarbor notes.' } : { text: 'Lunch with Kim Example went well.', source_slug: 'notes/lunch' },
    { remote: true, transport: 'http', auth, sourceId: 'fresh', takesHoldersAllowList: ['world'] })
    .then(out => out.isError ? String((JSON.parse(out.content.map(c => c.text).join('')) as { code?: unknown }).code) : 'written',
      (e: { code?: string }) => String(e.code));

describe('engine parity: multi-user Rust, a policy change and a member page write validate each other', () => {
  // The rust arm of this process with the multi-user switch resolved on: the cases below are OCC races (two writers,
  // one brain), which only that arm runs. The page write is parked after the read its commit check just made, the
  // policy change commits under it, and the write's first attempt is refused at validation and run again: the new
  // attempt sees the changed policy and refuses, and the first attempt leaves no residue. The opposite commit order
  // (the page commits first) is pinned as legal success, never a refusal.
  const muArms = () => arms().filter(arm => arm.backend === 'rust' && rustArmMultiuser() !== 'off');
  const runsMuRust = process.env[RUST_ARM_FLAG] === '1' && rustArmMultiuser() !== 'off';

  // ov#5 (F2): a change to default's federation against a member page write on a federated source.
  test.skipIf(!runsMuRust)('a member put_page parked after its federated-set read waits out a default federation change that committed under it, and stores nothing (multi-user Rust)', async () => {
    // The OCC races below need the multi-user Rust arm: arms() carries exactly one rust arm and this test runs only
    // when the multi-user switch is on, so the filtered list is that one arm — never a silent no-op with zero arms.
    expect(muArms().length).toBe(1);
    for (const arm of muArms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      await runSources(arm.engine, ['unfederate', 'default']);
      await registerFresh(arm.engine);
        const auth = await bobAuth(arm.engine);
        // The change and the write both run on the owner engine, as two of its transactions: the write's reads are
        // answered from committed rows, never from the change's uncommitted ones, and its commit is validated against
        // whatever committed under it.
        const gate = parkCall(arm.engine, 'replaceSourceConfig', 1, { match: args => args[0] === 'default' });
        let change: Promise<unknown> = Promise.resolve(), outcome = 'not run';
        try {
          change = runSources(arm.engine, ['federate', 'default']);
          const writeGate = parkCall(arm.engine, 'listActiveSourceConfigs', 2, { armed: gate.paused });
          try {
            const put = dispatchWith(arm.engine, 'put_page', auth);
            await writeGate.paused;
            gate.release();
            await change;
            writeGate.release();
            outcome = await put;
          } finally { writeGate.release(); writeGate.restore(); }
        } finally { gate.release(); gate.restore(); await change.catch(() => undefined); }
        const page = await arm.engine.getPage('notes/by-bob', { sourceId: 'fresh' });
        expect({ outcome, page: page?.slug ?? null }).toEqual({ outcome: 'revision_conflict', page: null });
        // The opposite commit order is legal: with the change committed first, the same write is stamped.
        expect(await dispatchWith(arm.engine, 'put_page', await bobAuth(arm.engine), 'notes/by-bob-2')).toBe('written');
        expect((await arm.engine.getPage('notes/by-bob-2', { sourceId: 'fresh' }))?.frontmatter?.readable_by).toEqual(['member:bob-example']);
    }
  }, 120_000);

  // p2#12: an owner change against a member page write on a federated source.
  test.skipIf(!runsMuRust)('a member put_page parked after its owner read waits out an owner change that committed under it, and stores nothing (multi-user Rust)', async () => {
    // One multi-user Rust arm (see the race above), never a silent no-op with zero arms.
    expect(muArms().length).toBe(1);
    for (const arm of muArms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      await addMember(arm.engine, 'alice-example');
      await setOwner(arm.engine, 'bob-example');
      await registerFresh(arm.engine);
        const auth = await bobAuth(arm.engine);
        const gate = parkCall(arm.engine, 'setConfig', 1, { match: args => args[0] === 'access.owner_member' });
        let change: Promise<unknown> = Promise.resolve(), outcome = 'not run';
        try {
          change = setOwner(arm.engine, 'alice-example');
          await gate.paused;
          const writeGate = parkCall(arm.engine, 'getConfigValues', 1, { match: args => (args[0] as string[]).includes('access.owner_member') && (args[1] as { forShare?: boolean } | undefined)?.forShare === true, armed: gate.paused });
          try {
            const put = dispatchWith(arm.engine, 'put_page', auth);
            await writeGate.paused;
            gate.release();
            await change;
            writeGate.release();
            outcome = await put;
          } finally { writeGate.release(); writeGate.restore(); }
        } finally { gate.release(); gate.restore(); await change.catch(() => undefined); }
        const page = await arm.engine.getPage('notes/by-bob', { sourceId: 'fresh' });
        expect({ outcome, page: page?.slug ?? null, owner: await arm.engine.getConfig('access.owner_member') })
          .toEqual({ outcome: 'revision_conflict', page: null, owner: 'alice-example' });
        // The opposite commit order raced for real: the page write opens and parks after its locked owner read, the
        // owner change opens under it and parks after its owner write, and the page commits first. The stored page
        // keeps the readers the policy that governed its commit gave it — no reader limit under the owner writer —
        // and the change, committing after it, never restamps the page (the loser's reader stamp is absent); the
        // owner key the change wrote is the one that stays. Had the change won the commit order instead, the write's
        // rerun would have refused with revision_conflict and this expectation would fail.
        await setOwner(arm.engine, 'bob-example');
        const oppositeAuth = await bobAuth(arm.engine);
        const oppositeWriteGate = parkCall(arm.engine, 'getConfigValues', 1, { match: args => (args[0] as string[]).includes('access.owner_member') && (args[1] as { forShare?: boolean } | undefined)?.forShare === true });
        const oppositeOwnerGate = parkCall(arm.engine, 'setConfig', 1, { match: args => args[0] === 'access.owner_member' });
        let oppositeChange: Promise<unknown> = Promise.resolve(), oppositeOutcome = 'not run';
        try {
          const oppositePut = dispatchWith(arm.engine, 'put_page', oppositeAuth, 'notes/by-bob-2');
          await oppositeWriteGate.paused;
          oppositeChange = setOwner(arm.engine, 'alice-example');
          await oppositeOwnerGate.paused;
          oppositeWriteGate.release();
          oppositeOutcome = await oppositePut;
          oppositeOwnerGate.release();
          await oppositeChange;
        } finally {
          oppositeWriteGate.release(); oppositeWriteGate.restore();
          oppositeOwnerGate.release(); oppositeOwnerGate.restore();
          await oppositeChange.catch(() => undefined);
        }
        const oppositePage = await arm.engine.getPage('notes/by-bob-2', { sourceId: 'fresh' });
        expect({ outcome: oppositeOutcome, readers: oppositePage && (oppositePage.frontmatter?.readable_by ?? 'no reader limit'),
          owner: await arm.engine.getConfig('access.owner_member') })
          .toEqual({ outcome: 'written', readers: 'no reader limit', owner: 'alice-example' });
    }
  }, 120_000);

  // F3: an owner change against a former owner's write on an owner-only source.
  test.skipIf(!runsMuRust)('a former owner\'s extract_entities parked after its owner read waits out an owner change that committed under it, and stores nothing (multi-user Rust)', async () => {
    // One multi-user Rust arm (see the races above), never a silent no-op with zero arms.
    expect(muArms().length).toBe(1);
    for (const arm of muArms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      await addMember(arm.engine, 'alice-example');
      await setOwner(arm.engine, 'bob-example');
      await registerOwnerOnlyFresh(arm.engine);
      // The opposite commit order is legal and runs first: the owner's own write that commits before the change lands.
      expect(await dispatchWith(arm.engine, 'put_page', await bobAuth(arm.engine), 'notes/by-owner')).toBe('written');
      const auth = await bobAuth(arm.engine);
      const gate = parkCall(arm.engine, 'setConfig', 1, { match: args => args[0] === 'access.owner_member' });
      let change: Promise<unknown> = Promise.resolve(), outcome = 'not run';
      try {
        change = setOwner(arm.engine, 'alice-example');
        await gate.paused;
        const writeGate = parkCall(arm.engine, 'getConfigValues', 1, { match: args => (args[0] as string[]).includes('access.owner_member') && (args[1] as { forShare?: boolean } | undefined)?.forShare === true, armed: gate.paused });
        try {
          const stub = dispatchWith(arm.engine, 'extract_entities', auth);
          await writeGate.paused;
          gate.release();
          await change;
          writeGate.release();
          outcome = await stub;
        } finally { writeGate.release(); writeGate.restore(); }
      } finally { gate.release(); gate.restore(); await change.catch(() => undefined); }
      const page = await arm.engine.getPage(STUB, { sourceId: 'fresh' });
      expect({ outcome, page: page?.slug ?? null, owner: await arm.engine.getConfig('access.owner_member') })
        .toEqual({ outcome: 'page_not_found', page: null, owner: 'alice-example' });
    }
  }, 120_000);

  // ov#4: gbrain config set and unset of access.owner_member (the real command routing) against a member page write,
  // in both commit orders; and an owner change against a labelled-only grant for the same member, where the rerun
  // refuses the second change so the two never both succeed.
  test.skipIf(!runsMuRust)('gbrain config set and unset of access.owner_member parked after their write wait out a member page write parked after its owner read, both commit orders legal (multi-user Rust)', async () => {
    // One multi-user Rust arm (see the races above), never a silent no-op with zero arms.
    expect(muArms().length).toBe(1);
    for (const arm of muArms()) {
      for (const args of [['set', 'access.owner_member', 'alice-example'], ['unset', 'access.owner_member']] as const) {
        await resetArm(arm);
        await seed(arm.engine, arm.backend);
        await addMember(arm.engine, 'alice-example');
        await setOwner(arm.engine, 'bob-example');
        await registerFresh(arm.engine);
        const auth = await bobAuth(arm.engine);
        const gate = parkCall(arm.engine, 'setConfig', 1, { match: a => a[0] === 'access.owner_member' });
        const unsetGate = parkCall(arm.engine, 'unsetConfig', 1, { match: a => a[0] === 'access.owner_member' });
        let change: Promise<unknown> = Promise.resolve(), outcome = 'not run';
        try {
          change = runConfig(arm.engine, [...args]).then(() => 'ok', (e: { code?: string }) => String(e.code));
          await Promise.race([gate.paused, unsetGate.paused]);
          const writeGate = parkCall(arm.engine, 'getConfigValues', 1, { match: a => (a[0] as string[]).includes('access.owner_member') && (a[1] as { forShare?: boolean } | undefined)?.forShare === true, armed: Promise.race([gate.paused, unsetGate.paused]) });
          try {
            const put = dispatchWith(arm.engine, 'put_page', auth);
            await writeGate.paused;
            gate.release();
            unsetGate.release();
            await change;
            writeGate.release();
            outcome = await put;
          } finally { writeGate.release(); writeGate.restore(); }
          const page = await arm.engine.getPage('notes/by-bob', { sourceId: 'fresh' });
          expect({ args: args[0], outcome, page: page?.slug ?? null, owner: await arm.engine.getConfig('access.owner_member') ?? null })
            .toEqual({ args: args[0], outcome: 'revision_conflict', page: null, owner: args[0] === 'set' ? 'alice-example' : null });
          // The opposite commit order is legal: the page that commits first keeps the readers it was given.
          expect(await dispatchWith(arm.engine, 'put_page', await bobAuth(arm.engine), 'notes/by-bob-2')).toBe('written');
        } finally { gate.release(); unsetGate.release(); gate.restore(); unsetGate.restore(); await change.catch(() => undefined); }
      }
    }
  }, 180_000);

  // The two changes conflict through each other's read set: whichever commits second is rerun against the committed
  // first and refuses, so the two never both succeed, whichever order they start in.
  test.skipIf(!runsMuRust)('an owner change and a labelled-only grant for the same member never both succeed, whichever commits first (multi-user Rust)', async () => {
    // One multi-user Rust arm (see the races above), never a silent no-op with zero arms.
    expect(muArms().length).toBe(1);
    for (const arm of muArms()) {
      for (const first of ['owner', 'grant'] as const) {
        await resetArm(arm);
        await seed(arm.engine, arm.backend);
        await addMember(arm.engine, 'alice-example');
        await setOwner(arm.engine, 'bob-example');
        const settle = (p: Promise<unknown>) => p.then(() => 'ok', (e: { code?: string }) => e?.code ?? String(e));
        if (first === 'owner') {
          const gate = parkCall(arm.engine, 'setConfig', 1, { match: a => a[0] === 'access.owner_member' });
          let owner: Promise<string> = Promise.resolve('not run'), grant: Promise<string> = Promise.resolve('not run');
          try {
            owner = settle(setOwner(arm.engine, 'alice-example'));
            await gate.paused;
            grant = settle(setMemberLabelledOnly(arm.engine, 'alice-example', true, { remote: false }));
            const grantOutcome = await grant;
            gate.release();
            const ownerOutcome = await owner;
            const [member] = await arm.engine.readAccessMembers({ id: 'alice-example' });
            expect({ first, ownerOutcome, grantOutcome, owner: await arm.engine.getConfig('access.owner_member') ?? null, labelledOnly: member?.labelled_only === true })
              .toEqual({ first, ownerOutcome: 'access_labelled_only_owner', grantOutcome: 'ok', owner: 'bob-example', labelledOnly: true });
          } finally { gate.release(); gate.restore(); await owner.catch(() => undefined); await grant.catch(() => undefined); }
        } else {
          const gate = parkCall(arm.engine, 'setAccessMemberLabelledOnly', 1);
          let owner: Promise<string> = Promise.resolve('not run'), grant: Promise<string> = Promise.resolve('not run');
          try {
            grant = settle(setMemberLabelledOnly(arm.engine, 'alice-example', true, { remote: false }));
            await gate.paused;
            owner = settle(setOwner(arm.engine, 'alice-example'));
            const ownerOutcome = await owner;
            gate.release();
            const grantOutcome = await grant;
            const [member] = await arm.engine.readAccessMembers({ id: 'alice-example' });
            expect({ first, ownerOutcome, grantOutcome, owner: await arm.engine.getConfig('access.owner_member') ?? null, labelledOnly: member?.labelled_only === true })
              .toEqual({ first, ownerOutcome: 'ok', grantOutcome: 'access_labelled_only_owner', owner: 'alice-example', labelledOnly: false });
          } finally { gate.release(); gate.restore(); await owner.catch(() => undefined); await grant.catch(() => undefined); }
        }
      }
    }
  }, 180_000);
});

describe('engine parity: gbrain config names or clears the brain owner only as gbrain access owner does', () => {
  const settle = (p: Promise<unknown>) => p.then(() => 'ok', (e: { code?: string }) => e?.code ?? String(e));

  test('config set access.owner_member refuses a labelled-only member and leaves the owner as it was, on every arm', async () => {
    const got: unknown[] = [], want: unknown[] = [];
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      await addMember(arm.engine, 'alice-example');
      await setOwner(arm.engine, 'bob-example');
      await setMemberLabelledOnly(arm.engine, 'alice-example', true, { remote: false });
      const outcome = await settle(runConfig(arm.engine, ['set', 'access.owner_member', 'alice-example']));
      got.push({ backend: arm.backend, outcome, owner: await arm.engine.getConfig('access.owner_member') });
      want.push({ backend: arm.backend, outcome: 'access_labelled_only_owner', owner: 'bob-example' });
    }
    expect(got).toEqual(want);
  }, 120_000);

  // Two connections: PGLite and single-user Rust serialize writes; multi-user Rust uses OCC read-set validation and retries. This wait test runs on Postgres only; multi-user Rust is not covered.
  test.skipIf(!process.env.DATABASE_URL)('config set and config unset of access.owner_member wait for a page write that holds the source rows (Postgres)', async () => {
    const pg = arms().filter(a => a.backend === 'postgres');
    expect(pg.length).toBe(1);
    for (const arm of pg) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      await addMember(arm.engine, 'alice-example');
      await setOwner(arm.engine, 'bob-example');
      const waits: Record<string, unknown> = {};
      for (const args of [['set', 'access.owner_member', 'alice-example'], ['unset', 'access.owner_member']]) {
        let release!: () => void, locked!: () => void;
        const held = new Promise<void>(r => { release = r; }), isLocked = new Promise<void>(r => { locked = r; });
        const blocker = arm.engine.transaction(async tx => { await tx.lockAllSourceRows('update'); locked(); await held; });
        await isLocked;
        const change = settle(runConfig(arm.engine, args));
        const waited = await waitsOnLock(arm.engine, change);
        release();
        await blocker;
        waits[args[0]!] = { waited, outcome: await change, owner: await arm.engine.getConfig('access.owner_member') ?? null };
      }
      expect(waits).toEqual({ set: { waited: true, outcome: 'ok', owner: 'alice-example' }, unset: { waited: true, outcome: 'ok', owner: null } });
    }
  }, 120_000);
});

describe('engine parity: F8, a member a folder rule does not name still writes its stub', () => {
  /** The entity result extract_entities' reply gives for `slug`. */
  const entityResult = (reply: string, slug: string): Record<string, unknown> | null => {
    try {
      const body = JSON.parse(reply) as { results?: Record<string, unknown>[]; entities?: Record<string, unknown>[] };
      return (body.results ?? body.entities ?? []).find(r => r.slug === slug) ?? null;
    } catch { return null; }
  };

  // The stub write reads its own saved row back inside its write transaction (or nothing is stored), which the SQL
  // engines answer unscoped-in-transaction. On the Rust store the page read inside the caller's write transaction
  // applied the caller's read policy, so a member the stub's folder rule does not name could not read back the row it
  // had just saved and the call failed with internal_error instead of storing the stub.
  test('a member excluded by a folder rule over the stub prefix creates its stub, with the rule deciding its readers, on every arm', async () => {
    const rule = (id: string, prefix: string, readers: string[]): FolderRule => ({ id, prefix, readable_by: readers.map(r => `member:${r}`).sort() });
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      await addMember(arm.engine, 'alice-example');
      // A folder rule over every person stub that names alice and not bob: the rule decides the stub's readers, and
      // put_page lets a member it does not name create the page (a creator need not be one of its readers).
      await proposeRevision(arm.engine, SRC, [rule('people', 'people/', ['alice-example'])], { origin: 'cli', store: 'database' });
      const reply = await extract(arm.engine, 'bob-example', 'Lunch with Kim Example went well.');
      const page = await arm.engine.getPage(STUB, { sourceId: SRC } as never);
      const kim = entityResult(reply.reply, STUB);
      expect({ backend: arm.backend, outcome: reply.outcome,
        entity: kim && { action: kim.action, timelineAdded: kim.timelineAdded, backlinkCreated: kim.backlinkCreated },
        stored: page && { title: page.title, readers: (page.frontmatter as Record<string, unknown> | undefined)?.readable_by ?? null,
          context: String(page.compiled_truth).includes('Lunch with Kim Example went well.') } })
        .toEqual({ backend: arm.backend, outcome: 'written',
          entity: { action: 'created', timelineAdded: true, backlinkCreated: true },
          stored: { title: 'Kim Example', readers: null, context: true } });
    }
    expect(arms().length).toBeGreaterThan(0);
  }, 120_000);
});

describe('engine parity: T2, a transaction the store runs again reports the mention it committed', () => {
  /** The entity result extract_entities' reply gives for `slug`. */
  const entityResult = (reply: string, slug: string): Record<string, unknown> | null => {
    try {
      const body = JSON.parse(reply) as { results?: Record<string, unknown>[]; entities?: Record<string, unknown>[] };
      return (body.results ?? body.entities ?? []).find(r => r.slug === slug) ?? null;
    } catch { return null; }
  };
  /** The timeline entries and backlinks the call could have saved at `slug` for notes/lunch. */
  async function mentionWrites(engine: BrainEngine, slug: string): Promise<{ timeline: number; links: number }> {
    const rows = await engine.getTimeline(slug, { limit: 100, sourceId: SRC } as never);
    const links = await engine.getLinks(slug, { sourceId: SRC } as never);
    return { timeline: rows.filter(r => r.source === 'notes/lunch').length, links: links.filter(l => l.to_slug === 'notes/lunch').length };
  }

  // The later steps' transaction must not write the shared stub it runs on: a multi-user Rust attempt an OCC conflict
  // rolled back would leave its revision in the stub, and the run again would then refuse the row it saved itself and
  // report the name skipped. The store's own rerun of a conflicted attempt is the real case; the first test stands in
  // for it on every arm by losing the first attempt's commit after the callback resolved.
  test('an existing page whose timeline step\'s transaction loses its first commit is updated once, never skipped, on every arm', async () => {
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      await arm.engine.putPage(STUB, OWNER_PAGE as never, { sourceId: SRC });
      const target = arm.engine as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      const transaction = target.transaction!;
      const timelineOriginal = target.addTimelineEntry!;
      let depth = 0, stepped = 0, sabotaged = false, reran = false, injected = 0;
      target.addTimelineEntry = async function (this: unknown, ...args: unknown[]) {
        const result = await timelineOriginal.apply(this, args);
        if ((args[0] as string) === STUB) {
          stepped++;
          // The first attempt's own write moves the row that attempt reads back (a tag change bumps the page's
          // revision), so its read-back sees a revision its rollback undoes — the stale revision a run again must not
          // be refused by.
          if (stepped === 1) { injected++; await (this as BrainEngine).addTag(STUB, 't2-probe', { sourceId: SRC }); }
        }
        return result;
      };
      target.transaction = async function (this: unknown, ...args: unknown[]) {
        const fn = args[0] as (tx: unknown) => Promise<unknown>;
        if (depth > 0) return transaction.apply(this, args);
        depth++;
        try {
          const wrapped = async (tx: unknown) => {
            const value = await fn(tx);
            // The commit the store refuses: the attempt ran whole, then its commit was rejected.
            if (stepped > 0 && !sabotaged) { sabotaged = true; throw new Error('write conflict on key 00'); }
            return value;
          };
          try { return await transaction.apply(this, [wrapped, ...args.slice(1)]); }
          catch (error) {
            if (!sabotaged) throw error;
            reran = true;
            return await transaction.apply(this, args);
          }
        } finally { depth--; }
      };
      let reply: { outcome: string; reply: string };
      try { reply = await extract(arm.engine, 'bob-example', 'Lunch with Kim Example went well.'); }
      finally { target.transaction = transaction; target.addTimelineEntry = timelineOriginal; }
      const kim = entityResult(reply.reply, STUB);
      const stored = await arm.engine.getPage(STUB, { sourceId: SRC } as never);
      expect({ backend: arm.backend, reran, stepped: stepped > 1, injected: injected > 0, outcome: reply.outcome,
        entity: kim && { action: kim.action, timelineAdded: kim.timelineAdded, backlinkCreated: kim.backlinkCreated },
        tagged: (stored?.frontmatter as Record<string, unknown> | undefined)?.tags ?? null,
        ...await mentionWrites(arm.engine, STUB) })
        .toEqual({ backend: arm.backend, reran: true, stepped: true, injected: true, outcome: 'written',
          entity: { action: 'updated', timelineAdded: true, backlinkCreated: true }, tagged: null, timeline: 1, links: 1 });
    }
    expect(arms().length).toBeGreaterThan(0);
  }, 120_000);

  // The real case on multi-user Rust: a source row change commits while the timeline step's transaction is open (the
  // source membership its write-time check re-read is in its read set), the store refuses its commit, and the callback
  // runs again against the committed change.
  const muArms = () => arms().filter(arm => arm.backend === 'rust' && rustArmMultiuser() !== 'off');
  const runsMuRust = process.env[RUST_ARM_FLAG] === '1' && rustArmMultiuser() !== 'off';
  test.skipIf(!runsMuRust)('a source row change that commits under the timeline step\'s open transaction reruns it, and the call still reports the mention (multi-user Rust)', async () => {
    for (const arm of muArms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      await arm.engine.putPage(STUB, OWNER_PAGE as never, { sourceId: SRC });
      // A source's config column reads as a JSON string on the SQL engines and as an object on the Rust store.
      const parseConfig = (raw: unknown): Record<string, unknown> =>
        typeof raw === 'string' ? JSON.parse(raw) as Record<string, unknown> : ((raw ?? {}) as Record<string, unknown>);
      const config = parseConfig((await arm.engine.lockSourceRow(SRC))?.config);
      const target = arm.engine as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      const lockOriginal = target.lockPageKeys!, sourceOriginal = target.readSourceMembership!;
      let locked = false, parked = false, reads = 0;
      let release!: () => void, signalPark!: () => void;
      const parkedSignal = new Promise<void>(r => { signalPark = r; });
      const held = new Promise<void>(r => { release = r; });
      target.lockPageKeys = async function (this: unknown, ...args: unknown[]) {
        const result = await lockOriginal.apply(this, args);
        if ((args[0] as Array<{ slug: string }>)[0]?.slug === STUB) locked = true;
        return result;
      };
      target.readSourceMembership = async function (this: unknown, ...args: unknown[]) {
        const result = await sourceOriginal.apply(this, args);
        if (locked) {
          reads++;
          if (!parked) { parked = true; signalPark(); await held; }
        }
        return result;
      };
      let reply: { outcome: string; reply: string };
      try {
        const call = extract(arm.engine, 'bob-example', 'Lunch with Kim Example went well.');
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline) {
          await Promise.race([parkedSignal, new Promise<void>(r => setTimeout(r, 20))]);
          if (parked) break;
        }
        // A real write to the source row the open transaction read, committed under it: an inert config key changes.
        // The change runs from this test's own context, never from inside the parked transaction.
        await arm.engine.transaction(async tx => {
          await tx.lockSourceRow(SRC);
          await tx.replaceSourceConfig(SRC, normalizeSourceConfig({ ...config, rehearsal: 't2' }));
        });
        release();
        reply = await call;
      } finally {
        release();
        target.lockPageKeys = lockOriginal;
        target.readSourceMembership = sourceOriginal;
      }
      const stored = parseConfig((await arm.engine.lockSourceRow(SRC))?.config);
      const kim = entityResult(reply.reply, STUB);
      expect({ backend: arm.backend, parked, reran: reads > 1, outcome: reply.outcome,
        entity: kim && { action: kim.action, timelineAdded: kim.timelineAdded, backlinkCreated: kim.backlinkCreated },
        rehearsal: stored.rehearsal ?? null, ...await mentionWrites(arm.engine, STUB) })
        .toEqual({ backend: arm.backend, parked: true, reran: true, outcome: 'written',
          entity: { action: 'updated', timelineAdded: true, backlinkCreated: true }, rehearsal: 't2', timeline: 1, links: 1 });
    }
  }, 180_000);
});

describe('engine parity: MF3, a member disabled between the stub write\'s first checks and its write transaction', () => {
  // The stub write checks the caller twice: once outside any transaction (stubWriterReaders, whose submissionAuthority
  // call reads the caller's write grant), and again inside the write transaction (authorityStillHolds -> grantStillHolds,
  // authorizeWrite under lock). The trunk's disabled-member check (0d354f91c2) runs inside authorizeWrite, so a member
  // disabled after the first check is refused by the second, on the default source and on a non-federated one alike.
  // On the default source the readers stamp's live identity check (remoteReadersChecked) sees the disabled writer
  // first and refuses with readable_by_invalid (the stamp would leave the page unreadable by this connection); on a
  // source that takes no reader stamp, the write-time grant check refuses with permission_denied. Both store nothing.
  for (const sourceId of ['default', SRC]) {
    test(`a member disabled while its new stub is imported on ${sourceId === 'default' ? 'the default source' : `the ${sourceId} source`} is refused and no stub is stored, on every arm`, async () => {
      for (const arm of arms()) {
        await resetArm(arm);
        await seed(arm.engine, arm.backend);
        if (sourceId === 'default') await arm.engine.putPage('notes/lunch', { type: 'note', title: 'Lunch', compiled_truth: 'Lunch notes.', timeline: '', frontmatter: {} } as never, { sourceId: 'default' });
        const admit = authority.submissionAuthority;
        let checked = false;
        const spy = spyOn(authority, 'submissionAuthority').mockImplementation(async (ctx, operation, sourceId, sourceIncarnation, slug) => {
          const out = await admit(ctx, operation, sourceId, sourceIncarnation, slug);
          if (operation === 'extract_entities' && !checked) { checked = true; await disableMember(arm.engine, 'bob-example'); }
          return out;
        });
        let outcome: string;
        try {
          const minted = await mintLegacyToken(arm.engine, { name: `k-bob-mf3-${sourceId}-${Math.random().toString(36).slice(2)}`, scopes: ['read', 'write'], takesHolders: ['world'], sourceGrant: [sourceId] });
          await bindCredential(arm.engine, { kind: 'token', id: minted.id }, { member: 'bob-example' });
          const auth = await new GBrainOAuthProvider({ sql: sqlQueryForEngine(arm.engine), engine: arm.engine }).verifyAccessToken(minted.token) as unknown as AuthInfo;
          outcome = await dispatchToolCall(arm.engine, 'extract_entities', { text: 'Lunch with Kim Example went well.', source_slug: 'notes/lunch' },
            { remote: true, transport: 'http', auth, sourceId, takesHoldersAllowList: ['world'] })
            .then(out => out.isError ? String((JSON.parse(out.content.map(c => c.text).join('')) as { code?: unknown }).code) : 'written',
              (e: { code?: string }) => String(e.code));
        } finally { spy.mockRestore(); await enableMember(arm.engine, 'bob-example').catch(() => undefined); }
        expect({ backend: arm.backend, checked, outcome, stub: await arm.engine.getPage(STUB, { sourceId } as never),
          ...await mentionWrites(arm.engine, STUB) })
          .toEqual({ backend: arm.backend, checked: true, outcome: sourceId === 'default' ? 'readable_by_invalid' : 'permission_denied', stub: null, timeline: 0, links: 0 });
      }
      expect(arms().length).toBeGreaterThan(0);
    }, 120_000);
  }
});

/** Disables, relabels, rebinds or demotes the caller right after the mention's plan read its write authority
 * (existingEntityTarget's submissionAuthority call) and before the write transaction rechecks it. */
function afterPlanAuthorityRead(engine: BrainEngine, change: () => Promise<unknown>): { fired: () => boolean; restore: () => void } {
  const admit = authority.submissionAuthority;
  let fired = false;
  const spy = spyOn(authority, 'submissionAuthority').mockImplementation(async (ctx, operation, sourceId, sourceIncarnation, slug) => {
    const out = await admit(ctx, operation, sourceId, sourceIncarnation, slug);
    if (operation === 'extract_entities' && !fired) { fired = true; await change(); }
    return out;
  });
  return { fired: () => fired, restore: () => spy.mockRestore() };
}

describe('engine parity: MF2, the existing page\'s write-time recheck judges the caller live, from its write authority', () => {
  // The recheck (onWrittenStub) judged the caller's read of the page with the request-start caller-access record
  // (remoteTargetHidden), which a mid-call change to the caller's own access never reaches. It now runs the same
  // live check put_page's publication runs (authorizePageVisibility), which re-resolves the member the authority is
  // bound to and that member's labelled-only flag from the row, under the page's lock.
  test('a member made labelled-only while the call runs takes no timeline entry and no backlink on the unlabelled page it could read, on every arm', async () => {
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      await arm.engine.putPage(STUB, OWNER_PAGE as never, { sourceId: SRC });
      const race = afterPlanAuthorityRead(arm.engine, () => setMemberLabelledOnly(arm.engine, 'bob-example', true, { remote: false }));
      let reply: { outcome: string; reply: string };
      try { reply = await extract(arm.engine, 'bob-example', 'Lunch with Kim Example went well.'); } finally { race.restore(); await setMemberLabelledOnly(arm.engine, 'bob-example', false, { remote: false }); }
      const entity = entityResult(reply.reply, STUB);
      expect({ backend: arm.backend, fired: race.fired(), outcome: reply.outcome, reason: entity?.skipped_reason ?? null, ...await mentionWrites(arm.engine, STUB) })
        .toEqual({ backend: arm.backend, fired: true, outcome: 'written', reason: 'page_not_found', timeline: 0, links: 0 });
      // Without the change the same call writes both.
      await extract(arm.engine, 'bob-example', 'Lunch with Kim Example went well.');
      expect({ backend: arm.backend, ...await mentionWrites(arm.engine, STUB) }).toEqual({ backend: arm.backend, timeline: 1, links: 1 });
    }
    expect(arms().length).toBeGreaterThan(0);
  }, 120_000);

  test('a credential rebound to a member who cannot read the page while the call runs takes no timeline entry and no backlink, on every arm', async () => {
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      await addMember(arm.engine, 'alice-example');
      // The page reads as bob's alone at plan time; the token moves to alice before the write's recheck.
      await arm.engine.putPage(STUB, { ...OWNER_PAGE, frontmatter: { readable_by: ['member:bob-example'] } } as never, { sourceId: SRC });
      let tokenId = '';
      const race = afterPlanAuthorityRead(arm.engine, () =>
        bindCredential(arm.engine, { kind: 'token', id: tokenId }, { member: 'alice-example' }));
      let reply: { outcome: string; reply: string };
      try { reply = await extract(arm.engine, 'bob-example', 'Lunch with Kim Example went well.', 'notes/lunch', id => { tokenId = id; }); }
      finally { race.restore(); }
      const entity = entityResult(reply.reply, STUB);
      expect({ backend: arm.backend, fired: race.fired(), outcome: reply.outcome, reason: entity?.skipped_reason ?? null, ...await mentionWrites(arm.engine, STUB) })
        .toEqual({ backend: arm.backend, fired: true, outcome: 'written', reason: 'page_not_found', timeline: 0, links: 0 });
    }
    expect(arms().length).toBeGreaterThan(0);
  }, 120_000);

  test('a member disabled while the call runs takes no timeline entry and no backlink on an existing page, on every arm', async () => {
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      await arm.engine.putPage(STUB, OWNER_PAGE as never, { sourceId: SRC });
      const race = afterPlanAuthorityRead(arm.engine, () => disableMember(arm.engine, 'bob-example'));
      let reply: { outcome: string; reply: string };
      try { reply = await extract(arm.engine, 'bob-example', 'Lunch with Kim Example went well.'); } finally { race.restore(); await enableMember(arm.engine, 'bob-example').catch(() => undefined); }
      const entity = entityResult(reply.reply, STUB);
      expect({ backend: arm.backend, fired: race.fired(), outcome: reply.outcome, reason: entity?.skipped_reason ?? null, ...await mentionWrites(arm.engine, STUB) })
        .toEqual({ backend: arm.backend, fired: true, outcome: 'written', reason: 'page_not_found', timeline: 0, links: 0 });
    }
    expect(arms().length).toBeGreaterThan(0);
  }, 120_000);

  test('an owner demoted while its mention write runs on its owner-only source takes no timeline entry and no backlink, on every arm', async () => {
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      await addMember(arm.engine, 'alice-example');
      await arm.engine.putPage(STUB, OWNER_PAGE as never, { sourceId: SRC });
      await setOwner(arm.engine, 'bob-example');
      await setSourceFlag(arm.engine, SRC, 'owner_only');
      const race = afterPlanAuthorityRead(arm.engine, () => setOwner(arm.engine, 'alice-example'));
      let reply: { outcome: string; reply: string };
      try { reply = await extract(arm.engine, 'bob-example', 'Lunch with Kim Example went well.'); } finally { race.restore(); await setOwner(arm.engine, 'bob-example'); }
      const entity = entityResult(reply.reply, STUB);
      expect({ backend: arm.backend, fired: race.fired(), outcome: reply.outcome, reason: entity?.skipped_reason ?? null, ...await mentionWrites(arm.engine, STUB) })
        .toEqual({ backend: arm.backend, fired: true, outcome: 'written', reason: 'page_not_found', timeline: 0, links: 0 });
    }
    expect(arms().length).toBeGreaterThan(0);
  }, 120_000);
});

describe('engine parity: should-fix, a rerun of the mention transaction starts its recheck state over', () => {
  // onWrittenStub's `refused` flag (and the revision its attempt leaves) are set per attempt but never reset, so a
  // rerun inherits the first attempt's refusal: a second attempt that then fails for real is swallowed as a skipped
  // name, and the call never reports the real failure.
  test('a first attempt refused at its recheck and a rerun that then fails for real fails the call, never skips the name, on every arm', async () => {
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      // The page names readers, so the recheck's live policy read (readLinkTargetPages) runs for it.
      await arm.engine.putPage(STUB, { ...OWNER_PAGE, frontmatter: { readable_by: ['member:bob-example'] } } as never, { sourceId: SRC });
      const target = arm.engine as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      const transaction = target.transaction!, addEntry = target.addTimelineEntry!;
      let reran = false, disabled = false, depth = 0;
      // The store's runner runs the mention transaction again: the first attempt's commit is refused and lost.
      target.transaction = async function (this: unknown, ...args: unknown[]) {
        if (depth > 0) return transaction.apply(this, args);
        depth++;
        try {
          try { return await transaction.apply(this, args); }
          catch (error) {
            if (reran) throw error;
            reran = true;
            await enableMember(arm.engine, 'bob-example').catch(() => undefined); // the rerun runs as a live member
            return await transaction.apply(this, args);
          }
        } finally { depth--; }
      };
      // The member is disabled between the plan and the write transaction, so the first attempt's recheck refuses.
      const race = beforeWriteAfterRead(arm.engine, STUB, async () => { disabled = true; await disableMember(arm.engine, 'bob-example'); });
      // The rerun then fails for real, in the mention step that runs after the recheck passed: an error the recheck's
      // own catch never reclassifies.
      target.addTimelineEntry = async function (this: unknown, ...args: unknown[]) {
        if (reran && (args[0] as string) === STUB) throw new Error('the store could not write its records mid-rerun');
        return addEntry.apply(this, args);
      };
      let reply: { outcome: string; reply: string };
      try { reply = await extract(arm.engine, 'bob-example', 'Lunch with Kim Example went well.'); }
      finally {
        race.restore();
        target.transaction = transaction; target.addTimelineEntry = addEntry;
        await enableMember(arm.engine, 'bob-example').catch(() => undefined);
      }
      expect({ backend: arm.backend, disabled, reran, outcome: reply.outcome, ...await mentionWrites(arm.engine, STUB) })
        .toEqual({ backend: arm.backend, disabled: true, reran: true, outcome: 'internal_error', timeline: 0, links: 0 });
    }
    expect(arms().length).toBeGreaterThan(0);
  }, 120_000);
});
describe('engine parity: MF7, the stub write takes its source rows in the order the coordinator and a policy change take them', () => {
  // Two connections: the stub write parked inside its write transaction right after its page key (holding its own
  // source's row FOR SHARE), then `sources federate default`, which takes every source row FOR UPDATE in plain id
  // order (default first). Without the fix the stub write took default's row only later, in its commit check: it held
  // 'work' and waited for 'default' while the federation held 'default' and waited for 'work' (Postgres 40P01). The
  // write now locks default and its source, in that order, before its page keys.
  test.skipIf(!process.env.DATABASE_URL)('a member\'s stub write parked at its page key never deadlocks with sources federate default (Postgres)', async () => {
    const pg = arms().filter(a => a.backend === 'postgres');
    expect(pg.length).toBe(1);
    for (const arm of pg) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      await runSources(arm.engine, ['unfederate', 'default']);
      // No queued projection anywhere: a rebuild of one would wait on the federation's source locks and mask the race.
      while ((await rebuildPendingPageProjections(arm.engine, 100)).rebuilt > 0) { /* drain */ }
      const target = arm.engine as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      const lockKeys = target.lockPageKeys!;
      let parked = 0;
      let release!: () => void, parkedSignal!: () => void;
      const held = new Promise<void>(r => { release = r; }), isParked = new Promise<void>(r => { parkedSignal = r; });
      target.lockPageKeys = async function (this: unknown, ...args: unknown[]) {
        const out = await lockKeys.apply(this, args);
        if (parked === 0 && (args[0] as Array<{ slug: string }>)[0]?.slug === STUB) {
          parked++;
          parkedSignal();
          await held;
        }
        return out;
      };
      let federate: Promise<unknown> = Promise.resolve(), federateError: unknown, outcome = 'not run';
      try {
        const stub = dispatchWrite(arm.engine, 'extract_entities', SRC, 'notes/lunch');
        await isParked;
        federate = runSources(arm.engine, ['federate', 'default']);
        // The federation waits for the parked write's source row instead of deadlocking with it.
        expect(await waitsOnLock(arm.engine, federate)).toBe(true);
        release();
        federateError = await federate.then(() => undefined, (e: unknown) => e);
        outcome = await stub;
      } finally { release(); target.lockPageKeys = lockKeys; await federate.catch(() => undefined); }
      const deadlocked = [federateError, outcome].map(v => String((v as { message?: string } | null)?.message ?? '')).some(m => m.includes('deadlock') || m.includes('40P01'));
      expect({ parked: parked > 0, federateSettled: federateError === undefined, deadlocked, outcome })
        .toEqual({ parked: true, federateSettled: true, deadlocked: false, outcome: 'written' });
    }
  }, 180_000);
});
