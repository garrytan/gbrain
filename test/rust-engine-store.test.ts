/**
 * The Rust engine on the real store (docs/designs/RUST_ENGINE.md, "PR sequence" steps 10-12): the engine opens the
 * brain directory through the napi addon, serves the members rust/README.md ("The brain store") lists, and maps the
 * store's error codes to the typed errors PGLite callers already catch.
 *
 * The addon tests need the file `bun run rust:build` writes (rust/target/addon) and skip without it;
 * GBRAIN_TEST_RUST_ADDON_REQUIRED=1 makes a missing addon an error (the Rust CI job sets it). The last describe needs
 * no addon.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadRustAddon, type RustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { openRustEngine, RustEngine } from '../src/core/rust-engine.ts';
import { RUST_ENGINE_MEMBERS } from '../src/core/rust-engine/members.ts';
import { servedCapabilities } from '../src/core/rust-engine/store-capabilities.ts';
import { STORE_MEMBERS } from '../src/core/rust-engine/store-members/index.ts';
import { labelsOf } from '../src/core/rust-engine/store-members/label-line.ts';
import { readEntityCardRows as storeReadEntityCardRows } from '../src/core/rust-engine/store-members/cli-entities.ts';
import { METADATA_LABELS } from '../src/core/conversation-parser/builtins.ts';
import { toGetPage, toListPage } from '../src/core/rust-engine/store-codec.ts';
import { PageRevisionConflictError } from '../src/core/page-state/types.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { ENGINE_CAPABILITIES } from '../src/core/engine-capabilities.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { addGroup, addMember, audienceMemberIds, bindCredential, boundCredentials, getMember, legacyTokenByName, listGroups, listMembers, memberByEmail } from '../src/core/access/members.ts';
import { memberIdentityFor, stdioMemberIdentity } from '../src/core/access/caller.ts';
import { rescopeArchiveBefore } from '../src/commands/archive-rescope.ts';
import { rescopeArchiveOnShared } from '../src/core/transcripts/archive.ts';
import { readSourceFreshness } from '../src/core/notifier/status.ts';
import { startResidentNotifier } from '../src/core/notifier/resident.ts';
import { segmentRegions } from '../src/core/search/dedup.ts';
import { OWNER_IPC_ROUTES } from '../src/core/rust-engine/owner-ipc/routes.ts';

const TARGET = detectAddonTarget();
const BUILT = process.env.GBRAIN_TEST_RUST_ENGINE_ADDON ?? join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') {
  throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${BUILT} does not exist; run bun run rust:build`);
}
const withAddon = test.skipIf(!HAVE_ADDON);

let addon: RustAddon | undefined;
const dirs: string[] = [];
const engines: RustEngine[] = [];

async function newEngine(dir?: string): Promise<{ engine: RustEngine; dir: string }> {
  addon ??= await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
  const path = dir ?? mkdtempSync(join(tmpdir(), 'gbrain-rust-store-'));
  if (!dir) dirs.push(path);
  const engine = openRustEngine({ addon, databasePath: path });
  engines.push(engine);
  return { engine, dir: path };
}

async function open(dir?: string): Promise<{ engine: RustEngine; dir: string }> {
  const made = await newEngine(dir);
  await made.engine.connect({ engine: 'pglite', database_path: made.dir } as never);
  return made;
}

async function code(fn: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await fn();
  } catch (error) {
    return (error as OperationError).code ?? (error as Error).name;
  }
  return undefined;
}

afterEach(async () => {
  for (const engine of engines.splice(0)) await engine.disconnect().catch(() => undefined);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const page = { type: 'note', title: 'A', compiled_truth: 'Body.', timeline: '' } as const;

describe('Rust engine on the store', () => {
  withAddon('readEntityCardRows rejects malformed slug lists before crossing the store bridge', async () => {
    const { engine } = await open();
    const store = engine as never;
    for (const malformed of [null, { slugs: 'x'.repeat(65_536) }]) {
      try {
        await storeReadEntityCardRows(store, 'default', malformed as never);
        throw new Error('malformed match was accepted');
      } catch (error) {
        expect(error).toMatchObject({ code: 'invalid_argument' });
      }
    }
  });

  withAddon('opens a brain, serves a page and config, closes, and finds both after reopening', async () => {
    const first = await open();
    await first.engine.putPage('notes/a', page);
    await first.engine.setConfig('k', 'v');
    expect((await first.engine.getPage('notes/a'))?.title).toBe('A');
    await first.engine.disconnect();
    const second = await open(first.dir);
    expect((await second.engine.getPage('notes/a'))?.compiled_truth).toBe('Body.');
    expect(await second.engine.getConfig('k')).toBe('v');
  });

  withAddon('embedded, one owner: a second engine on an open brain directory becomes a client of the first, and opens the store once the first closes', async () => {
    const first = await open();
    await first.engine.putPage('notes/a', page);
    expect(first.engine.ownerRole).toBe('owner');
    // Connect elects an owner: the first engine holds the brain, so the second never opens the store and asks the first.
    const second = await open(first.dir);
    expect(second.engine.ownerRole).toBe('client');
    expect((await second.engine.getPage('notes/a'))?.title).toBe('A');
    await second.engine.disconnect();
    await first.engine.disconnect();
    await second.engine.connect({ engine: 'pglite', database_path: first.dir } as never);
    expect(second.engine.ownerRole).toBe('owner');
    expect((await second.engine.getPage('notes/a'))?.compiled_truth).toBe('Body.');
  });
  test.todo('multi-writer (C17): a second engine on an open brain directory becomes a client of the server and never gets an error', () => {});

  withAddon('a served member on a closed engine refuses engine_closed', async () => {
    const made = await newEngine();
    expect(await code(() => made.engine.getPage('notes/a'))).toBe('engine_closed');
    await made.engine.connect({ engine: 'pglite', database_path: made.dir } as never);
    await made.engine.disconnect();
    expect(await code(() => made.engine.getPage('notes/a'))).toBe('engine_closed');
  });

  withAddon('the store directory is private (0700) even when the owner socket path is too long to live in it', async () => {
    if (process.platform === 'win32') return;
    const base = mkdtempSync(join(tmpdir(), 'gbrain-rust-store-long-'));
    dirs.push(base);
    // Over the unix socket byte budget, so the owner socket moves to a private fallback outside the store.
    const dir = join(base, 'x'.repeat(120), 'brain');
    const { engine } = await open(dir);
    await engine.putPage('notes/a', page);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  withAddon('pages stay in their source: the same slug in two sources is two pages', async () => {
    const { engine } = await open();
    await engine.openStore('test').brain.upsertSource({ id: 'other', name: 'other', config: {} });
    await engine.putPage('notes/a', page);
    await engine.putPage('notes/a', { ...page, title: 'Other' }, { sourceId: 'other' });
    expect((await engine.getPage('notes/a'))?.title).toBe('A');
    expect((await engine.getPage('notes/a', { sourceId: 'other' }))?.title).toBe('Other');
    expect((await engine.listAllSources()).map((s) => s.id).sort()).toEqual(['default', 'other']);
  });

  withAddon('a stale expectedRevision refuses with PageRevisionConflictError carrying the current revision', async () => {
    const { engine } = await open();
    await engine.putPage('notes/a', page);
    const first = (await engine.readPageSnapshot('notes/a'))!.revision;
    await engine.putPage('notes/a', { ...page, compiled_truth: 'Two.' }, { expectedRevision: first });
    try {
      await engine.putPage('notes/a', { ...page, compiled_truth: 'Three.' }, { expectedRevision: first });
      throw new Error('expected a revision conflict');
    } catch (error) {
      expect(error).toBeInstanceOf(PageRevisionConflictError);
      expect((error as PageRevisionConflictError).expectedRevision).toBe(first);
      expect((error as PageRevisionConflictError).currentRevision).toBe((await engine.readPageSnapshot('notes/a'))!.revision);
      expect((error as PageRevisionConflictError).currentRevision).not.toBe(first);
    }
    expect((await engine.getPage('notes/a'))?.compiled_truth).toBe('Two.');
  });

  withAddon('an option the store does not keep refuses engine_capability_missing instead of being dropped', async () => {
    const { engine } = await open();
    await engine.putPage('notes/a', page);
    // findOrphanPages takes no trust floor on Rust: no production caller sends one, so it refuses.
    const refused = await code(() => engine.findOrphanPages({ minTrust: 'agent_written' }));
    expect(refused).toBe('engine_capability_missing');
    expect(await code(() => engine.getChunks('notes/a', { notAStoreOption: true } as never))).toBe('engine_capability_missing');
  });

  withAddon('a write naming a worktree with no persistence_worktrees row refuses as the foreign key does and writes nothing', async () => {
    const { engine } = await open();
    const incarnation = (await engine.readSourceMembership('default'))!.incarnation;
    const row = {
      principalKind: 'local_cli', principalId: 'store-writer', requestId: 'b0000000-0000-4000-8000-0000000000b1', operation: 'put_page',
      sourceId: 'default', sourceIncarnation: incarnation, pageId: null, slug: 'notes/a', worktreeId: 'f0000000-0000-4000-8000-0000000000a1',
      topologyGeneration: null, digest: 'd'.repeat(64), intent: { kind: 'put_page' }, authority: {}, intentBytes: 10, terminalReservation: 4096,
      targetKind: 'page', protocolVersion: 1, admitterVersion: 'store-test', admitterHostId: null, counterKeys: [], clientRequestId: null,
      state: 'queued' as const, deferredRefreshId: null,
    };
    // The store reads the worktree row the binding wrote; with none, the insert refuses like Postgres's foreign key.
    const refusal = await engine.insertWriteRequest(row as never).then(() => null, (error: unknown) => error);
    expect(refusal).toBeInstanceOf(Error);
    expect((refusal as OperationError).code).toBe('constraint_violation');
    expect((refusal as Error).message).toContain('worktree_id f0000000-0000-4000-8000-0000000000a1 names no persistence_worktrees row');
    expect(await engine.readWriteRequest('local_cli', 'store-writer', 'b0000000-0000-4000-8000-0000000000b1')).toBeNull();
  });

  withAddon('a transaction setting the engine does not keep refuses before any work', async () => {
    const { engine } = await open();
    // gbrain.refresh_barrier is read by PGLite schema SQL the store does not run: setting it would be a check nobody
    // enforces, so both setting members refuse it (transaction-settings parity covers the kept names, and
    // gbrain.topology_change is now kept: the managed writer guard reads it).
    for (const run of [
      (tx: RustEngine): Promise<unknown> => tx.readTransactionSettings(['gbrain.refresh_barrier']),
      (tx: RustEngine): Promise<unknown> => tx.applyTransactionSettings(['gbrain.refresh_barrier'], ['true']),
    ]) {
      const refusal = await engine.transaction((tx) => run(tx as RustEngine)).then(() => null, (error: unknown) => error);
      expect(refusal).toMatchObject({ code: 'engine_capability_missing', reason: 'transactions' });
    }
  });

  withAddon('excludePrivate on the salience and anomaly reads hides a private page the plain read returns', async () => {
    const { engine } = await open();
    await engine.putPage('notes/a', page);
    for (const slug of ['notes/secret', 'notes/readers', 'atoms/bare']) {
      const frontmatter = slug === 'notes/secret' ? { visibility: 'private' } : slug === 'notes/readers' ? { readable_by: ['alice-example'] } : {};
      await engine.putPage(slug, { ...page, type: (slug.startsWith('atoms/') ? 'atom' : 'note') as never, frontmatter });
      await engine.addTag(slug, 'hidden-only');
    }
    await engine.setEmotionalWeightBatch([{ slug: 'notes/secret', source_id: 'default', weight: 1 }]);
    const slugs = (rows: Array<{ slug: string }>) => rows.map((r) => r.slug).sort();
    expect((await engine.getRecentSalience({ days: 7 }))[0]!.slug).toBe('notes/secret');
    expect(slugs(await engine.getRecentSalience({ days: 7, excludePrivate: true }))).toEqual(['notes/a']);
    const refs = ['notes/a', 'notes/secret', 'notes/readers', 'atoms/bare'].map((slug) => ({ slug, source_id: 'default' }));
    expect((await engine.getSalienceScores(refs, {})).get('default::notes/secret')).toBe(5);
    expect([...(await engine.getSalienceScores(refs, { excludePrivate: true })).keys()]).toEqual(['default::notes/a']);
    const today = new Date((await engine.getPage('notes/secret'))!.updated_at).toISOString().slice(0, 10);
    const tag = async (excludePrivate: boolean) =>
      (await engine.findAnomalies({ since: today, lookback_days: 1, excludePrivate })).find((r) => r.cohort_value === 'hidden-only');
    expect((await tag(false))?.page_slugs.sort()).toEqual(['atoms/bare', 'notes/readers', 'notes/secret']);
    expect(await tag(true)).toBeUndefined();
  });

  withAddon('excludePrivate serves a caller whose record holds a reader identity and the folder rules it satisfies, and a lineage read', async () => {
    const { engine } = await open();
    await engine.putPage('notes/a', page);
    // A reader identity, a satisfied folder rule and a lineage read are served (the callerReaders opt-in).
    const asReader = <T>(fn: () => Promise<T>) => withCallerAccess({ identity: ['member:alice-example'] }, fn);
    expect(await code(() => asReader(() => engine.getRecentSalience({ days: 7, excludePrivate: true })))).toBeUndefined();
    const member = { identity: ['member:alice-example'], satisfiedRuleIds: ['default:team-notes'] };
    const asMember = <T>(fn: () => Promise<T>) => withCallerAccess(member, fn);
    const refs = [{ slug: 'notes/a', source_id: 'default' }];
    expect((await asMember(() => engine.getRecentSalience({ days: 7, excludePrivate: true }))).map(r => r.slug)).toEqual(['notes/a']);
    expect([...(await asMember(() => engine.getSalienceScores(refs, { excludePrivate: true }))).keys()]).toEqual(['default::notes/a']);
    expect(await code(() => asMember(() => engine.findAnomalies({ since: '2026-01-02', excludePrivate: true })))).toBeUndefined();
    const asLineage = <T>(fn: () => Promise<T>) => withCallerAccess({ ...member, lineage: true }, fn);
    expect((await asLineage(() => engine.getRecentSalience({ days: 7, excludePrivate: true }))).map(r => r.slug)).toEqual(['notes/a']);
    expect([...(await asLineage(() => engine.getSalienceScores(refs, { excludePrivate: true }))).keys()]).toEqual(['default::notes/a']);
    expect(await code(() => asLineage(() => engine.findAnomalies({ since: '2026-01-02', excludePrivate: true })))).toBeUndefined();
    // Without excludePrivate the caller's record does not matter: the read applies no page policy.
    expect(await code(() => asLineage(() => engine.getRecentSalience({ days: 7 })))).toBeUndefined();
  });

  withAddon('excludePrivate on the fact reads serves a reader identity and grant, its satisfied folder rules, a labelled-only grant and a lineage read, and an audience of several identities on the list reads (the other fact reads refuse it)', async () => {
    const { engine } = await open();
    await engine.putPage('notes/a', page);
    await engine.insertFacts([{ fact: 'f', entity_slug: 'people/a-example', source_markdown_slug: 'notes/a', row_num: 1, kind: 'fact', visibility: 'world', source: 'fence' }] as never, { source_id: 'default' });
    const reads: Record<string, () => Promise<unknown>> = {
      listFactsSince: () => engine.listFactsSince('default', new Date('2020-01-01T00:00:00Z'), { excludePrivate: true }),
      countWorldFacts: () => engine.countWorldFacts({ sourceId: 'default', entitySlugs: ['people/a-example'], worldOnly: false, excludePrivate: true }),
      getOntology: () => engine.getOntology('people/a-example', { excludePrivate: true }),
    };
    const reader = { identity: ['member:alice-example'], privateReadableSources: ['default'] };
    // The reader's satisfied folder rules ride in its record (storePrivacyPolicy), and the store judges a held fact under
    // them as sharedHeldRuledSql does (test/engine-parity/held-fact-folder-rule.test.ts), so that read is served too.
    // A lineage read is served too (row 32e-b-4): the lineage case of the policy and the labelled lineage arm ride in the policy.
    const served = {
      reader, folderRule: { ...reader, satisfiedRuleIds: ['default:team-notes'] }, labelledOnly: { ...reader, labelledOnly: true },
      lineage: { ...reader, lineage: true }, labelledLineage: { ...reader, labelledOnly: true, lineage: true },
    };
    // An audience of several identities changes the fact policy text (one readers test per identity). The list reads (listFactsSince
    // here) judge it, one test per identity (PrivacyPolicy.audience); every other fact read has no form for it and refuses.
    const refused = {
      audience: { audience: ['member:alice-example', 'member:bob-example'], audienceIdentities: [['member:alice-example'], ['member:bob-example']] },
    };
    const listsAudience = new Set(['listFactsSince']);
    for (const [name, read] of Object.entries(reads)) {
      for (const [kind, access] of Object.entries(served)) {
        expect([name, kind, await code(() => withCallerAccess(access, read))]).toEqual([name, kind, undefined]);
      }
      for (const [kind, access] of Object.entries(refused)) {
        expect([name, kind, await code(() => withCallerAccess(access, read))]).toEqual([name, kind, listsAudience.has(name) ? undefined : 'engine_capability_missing']);
      }
    }
  });

  withAddon('an audience of two reads only what each of its members may read: facts on the list reads and a page snapshot, never a page or fact one member may not (no leak)', async () => {
    const { engine } = await open();
    const alice = 'member:alice-example';
    const bob = 'member:bob-example';
    const entities: Record<string, Record<string, unknown>> = {
      'people/both': { readable_by: [alice, bob] }, 'people/alice': { readable_by: [alice] }, 'people/bob': { readable_by: [bob] },
      'people/stranger': { readable_by: ['member:carol-example'] }, 'people/open': {}, 'people/private': { visibility: 'private' },
    };
    for (const [slug, frontmatter] of Object.entries(entities)) await engine.putPage(slug, { ...page, frontmatter } as never);
    await engine.putPage('notes/source', page);
    await engine.insertFacts(Object.keys(entities).map((slug, i) => ({ fact: `fact of ${slug}`, entity_slug: slug, source_markdown_slug: 'notes/source', row_num: i + 1, kind: 'fact', visibility: 'world', source: 'fence' })) as never, { source_id: 'default' });
    const member = (id: string) => ({ identity: [id] });
    const audience = { audience: [alice, bob], audienceIdentities: [[alice], [bob]] };
    const facts = (access: object) => withCallerAccess(access, async () =>
      (await engine.listFactsSince('default', new Date('2020-01-01T00:00:00Z'), { excludePrivate: true, visibility: ['world'] })).map(row => row.fact).sort());
    const snapshot = (access: object, slug: string) => withCallerAccess(access, async () =>
      (await engine.readPageSnapshot(slug, { sourceId: 'default', excludePrivate: true }))?.page.slug ?? null);
    const byAlice = await facts(member(alice));
    const byBob = await facts(member(bob));
    const byBoth = await facts(audience);
    // The audience reads what every member reads and no more; a fact only one member may read stays hidden from it.
    expect(byAlice).toEqual(['fact of people/alice', 'fact of people/both', 'fact of people/open']);
    expect(byBob).toEqual(['fact of people/bob', 'fact of people/both', 'fact of people/open']);
    expect(byBoth).toEqual(['fact of people/both', 'fact of people/open']);
    for (const fact of byBoth) expect([fact, byAlice.includes(fact), byBob.includes(fact)]).toEqual([fact, true, true]);
    // The same for a page snapshot: the audience reads a page only when both members do.
    for (const slug of Object.keys(entities)) {
      const [a, b, both] = [await snapshot(member(alice), slug), await snapshot(member(bob), slug), await snapshot(audience, slug)];
      expect([slug, both]).toEqual([slug, a !== null && b !== null ? slug : null]);
    }
    // A labelled-only audience has no member page to read a fact on: it reads none, as PGLite does.
    expect(await facts({ ...audience, labelledOnly: true })).toEqual([]);
  });

  withAddon('readRemoteForgetTier under the remote floor serves no caller record, a restricted or unrestricted brain, the owner, a labelled-only caller and folder coverage, and refuses a labelled-only audience', async () => {
    const { engine } = await open();
    await engine.putPage('notes/a', page);
    const { ids } = await engine.insertFacts([{ fact: 'f', entity_slug: 'people/a-example', source_markdown_slug: 'notes/a', row_num: 1, kind: 'fact', visibility: 'world', source: 'fence' }] as never, { source_id: 'default' });
    const read = () => engine.readRemoteForgetTier({ factId: ids[0]!, sourceId: 'default', remoteFloor: true });
    const served = { restricted: { restricted: true }, unrestricted: { restricted: false }, owner: { owner: true }, ownerUnrestricted: { owner: true, restricted: false } };
    for (const [kind, access] of Object.entries(served)) {
      expect([kind, await withCallerAccess(access, read)]).toEqual([kind, expect.any(String)]);
    }
    expect(await read()).toEqual(expect.any(String));
    // A labelled-only caller reads a fact only where it is labelled (row 32e-b-5): this fact sits on an open page, so it reads none.
    // Pending folder coverage hides a fact whose page is under the prefix, in its source only.
    expect(await withCallerAccess({ labelledOnly: true }, read)).toBeNull();
    expect(await withCallerAccess({ folderCoverage: [{ source_id: 'default', prefix: 'notes/' }] }, read)).toBeNull();
    expect(await withCallerAccess({ folderCoverage: [{ source_id: 'default', prefix: 'team/' }] }, read)).toEqual(expect.any(String));
    expect(await withCallerAccess({ folderCoverage: [{ source_id: 'other', prefix: 'notes/' }] }, read)).toEqual(expect.any(String));
    // An audience of several identities has no store form yet.
    expect(await code(() => withCallerAccess({ labelledOnly: true, audienceIdentities: [['member:a'], ['member:b']] }, read))).toBe('engine_capability_missing');
  });

  withAddon('a chunk vector of the wrong width is refused, and writes nothing', async () => {
    const { engine } = await open();
    await engine.putPage('notes/a', page);
    const before = await engine.getChunks('notes/a');
    const chunk = { chunk_index: 0, chunk_text: 'Replaced.', chunk_source: 'compiled_truth', embedding: new Float32Array(4) } as never;
    expect(await code(() => engine.upsertChunks('notes/a', [chunk]))).toBe('invalid_argument');
    expect(await engine.getChunks('notes/a')).toEqual(before);
  });

  withAddon('upsertChunks serves embeddingColumn for the store column at any descriptor width; another column or type refuses and writes nothing', async () => {
    const { engine } = await open();
    await engine.putPage('notes/a', page);
    const chunk = (text: string) => ({ chunk_index: 0, chunk_text: text, chunk_source: 'compiled_truth', embedding: new Float32Array(1536).fill(0.5), model: 'm:one' }) as never;
    const column = (over: object) => ({ name: 'embedding', type: 'vector', dimensions: 1536, embeddingModel: '', ...over }) as never;
    // upsertChunks writes unsealed chunks (a write's seal publishes them), so each read asks for them.
    await engine.upsertChunks('notes/a', [chunk('Kept.')], { embeddingColumn: column({}) });
    const kept = await engine.getChunks('notes/a', { includeEmbedding: true, includeUnsealed: true });
    expect(kept.map((c) => [c.chunk_text, c.model, c.embedding?.length])).toEqual([['Kept.', 'm:one', 1536]]);
    for (const over of [{ name: 'embedding_image', dimensions: 1024 }, { name: 'embedding_voyage', embeddingModel: 'voyage:v' }, { type: 'halfvec' }]) {
      expect(await code(() => engine.upsertChunks('notes/a', [chunk('Replaced.')], { embeddingColumn: column(over) }))).toBe('engine_capability_missing');
    }
    expect(await code(() => engine.upsertChunks('notes/a', [chunk('Replaced.')], { embeddingColumn: 'embedding_image' as never }))).toBe('engine_capability_missing');
    expect(await engine.getChunks('notes/a', { includeEmbedding: true, includeUnsealed: true })).toEqual(kept);
    // The descriptor's width is not read (PGLite's `::vector` cast never reads it); the store's width check on the
    // vector still refuses a vector of another width, and writes nothing.
    const narrow = { chunk_index: 0, chunk_text: 'Narrow.', chunk_source: 'compiled_truth', embedding: new Float32Array(768).fill(0.5), model: 'm:one' } as never;
    expect(await code(() => engine.upsertChunks('notes/a', [narrow], { embeddingColumn: column({ dimensions: 768 }) }))).toBe('invalid_argument');
    expect(await engine.getChunks('notes/a', { includeEmbedding: true, includeUnsealed: true })).toEqual(kept);
    await engine.upsertChunks('notes/a', [chunk('Wide.')], { embeddingColumn: column({ dimensions: 768 }) });
    expect((await engine.getChunks('notes/a', { includeEmbedding: true, includeUnsealed: true })).map((c) => [c.chunk_text, c.embedding?.length])).toEqual([['Wide.', 1536]]);
    // A column with a model labels a chunk that names none, as PGLite's `writeCol.embeddingModel || ...` does.
    const unlabeled = { chunk_index: 0, chunk_text: 'Labeled.', chunk_source: 'compiled_truth', embedding: new Float32Array(1536).fill(0.25) } as never;
    await engine.upsertChunks('notes/a', [unlabeled], { embeddingColumn: column({ embeddingModel: 'm:column' }) });
    expect((await engine.getChunks('notes/a', { includeUnsealed: true })).map((c) => [c.chunk_text, c.model])).toEqual([['Labeled.', 'm:column']]);
  });

  withAddon('a chunk that carries an image vector refuses chunks, and writes nothing', async () => {
    const { engine } = await open();
    await engine.putPage('notes/a', page);
    const before = await engine.getChunks('notes/a');
    const chunk = { chunk_index: 0, chunk_text: 'Replaced.', chunk_source: 'compiled_truth', embedding_image: new Float32Array(4) } as never;
    expect(await code(() => engine.upsertChunks('notes/a', [chunk]))).toBe('engine_capability_missing');
    expect(await engine.getChunks('notes/a')).toEqual(before);
  });

  withAddon('getStats and getHealth refuse a brain whose config selects another embedding column', async () => {
    const { engine } = await open();
    await engine.putPage('notes/a', page);
    expect((await engine.getStats()).page_count).toBe(1);
    await engine.setConfig('search_embedding_column', 'embedding_other');
    expect(await code(() => engine.getStats())).toBe('engine_capability_missing');
    expect(await code(() => engine.getHealth())).toBe('engine_capability_missing');
    // An image search column leaves PGLite's active column at `embedding`, so the store answers.
    await engine.setConfig('search_embedding_column', 'embedding_image');
    expect((await engine.getStats()).page_count).toBe(1);
    await engine.unsetConfig('search_embedding_column');
    expect((await engine.getHealth()).page_count).toBe(1);
  });

  withAddon('raw data and files cross the binding as PGLite returns them', async () => {
    const { engine } = await open();
    const created = await engine.putPage('notes/a', page);
    // A missing page throws PGLite's plain Error, not a typed one.
    const missing = await engine.putRawData('notes/none', 's', {}).catch((e: unknown) => e);
    expect(missing).toBeInstanceOf(Error);
    expect((missing as Error).message).toBe('putRawData failed: page "notes/none" not found');
    expect((missing as { code?: unknown }).code).toBeUndefined();
    // JSON.stringify drops undefined members and calls toJSON, as PGLite's binding does.
    await engine.putRawData('notes/a', 's', { keep: 1, drop: undefined, at: new Date(0) });
    const [row] = await engine.getRawData('notes/a');
    expect(row!.data).toEqual({ keep: 1, at: '1970-01-01T00:00:00.000Z' });
    expect(row!.fetched_at).toBeInstanceOf(Date);
    // excludePrivate applies the page policy: a public page keeps its raw data.
    expect((await engine.getRawData('notes/a', undefined, { excludePrivate: true })).map((r) => r.data)).toEqual([row!.data]);
    // A size past 2^31 crosses N-API as a double and comes back whole.
    const spec = { page_id: created.id, filename: 'a.png', storage_path: 'f/a.png', content_hash: 'h', size_bytes: 5_000_000_000 };
    expect((await engine.upsertFile(spec)).created).toBe(true);
    const [file] = await engine.listFilesForPage(created.id);
    expect(file!.size_bytes).toBe(5_000_000_000);
    expect(file!.metadata).toEqual({});
    expect(file!.created_at).toBeInstanceOf(Date);
    expect((await engine.getFile('default', 'f/a.png'))?.page_id).toBe(created.id);
  });

  withAddon('access members: a token bind and every credential binding member serve; a bind to a missing token writes nothing', async () => {
    const { engine } = await open();
    // gbrain access member add --bind-token looks the token up first. With no token of that name the command refuses
    // before it writes.
    expect(await code(() => addMember(engine, 'alice-example', { groups: ['team-a'], bindToken: 'laptop' }))).toBe('invalid_params');
    expect(await getMember(engine, 'alice-example')).toBeNull();
    expect(await engine.getConfig('access.restrictions_present')).toBeNull();
    // With the token kept, the same command writes the member and binds the token to it.
    const { id: tokenId } = await engine.insertAccessToken({ name: 'laptop', token_hash: 'hash-laptop', scopes: ['read'], permissions: {}, source_grant: null,
      source_id: null, federated_read: null, allowed_operations: null, takes_holders: null });
    expect((await addMember(engine, 'alice-example', { groups: ['team-a'], bindToken: 'laptop' })).member.id).toBe('alice-example');
    expect(await engine.listActiveAccessMembers()).toEqual(['alice-example']);
    const target = { kind: 'token' as const, id: tokenId };
    const read = () => engine.transaction(tx => tx.readCredentialBindingForUpdate(target, { readsUnscoped: false }));
    expect((await read())?.member_id).toBe('alice-example');
    // gbrain auth rescope --member none: the locked read, then the write, clear the binding.
    await bindCredential(engine, target, { member: null });
    expect((await read())?.member_id).toBeNull();
    await engine.transaction(tx => tx.writeCredentialReadsUnscoped(target, true));
    expect((await engine.transaction(tx => tx.readCredentialBindingForUpdate(target, { readsUnscoped: true })))?.reads_unscoped).not.toBeNull();
  });

  withAddon('access members: a token binds on a member insert and through the binding members, and an id no token has binds nothing', async () => {
    const { engine } = await open();
    const grant = { source_grant: 'default', source_id: null, federated_read: null, allowed_operations: null, takes_holders: null };
    const { id: tokenId } = await engine.insertAccessToken({ name: 'laptop', token_hash: 'hash-laptop', scopes: ['read'], permissions: {}, ...grant });
    const spec = { id: 'alice-example', displayName: null, email: null, kind: 'person' as const, groups: ['team-a'], bindTokenId: tokenId };
    // A bind to an id no token has writes the member and binds nothing, as the UPDATE finding no row does.
    expect(await engine.insertAccessMember({ ...spec, id: 'zed-example', bindTokenId: 'c0000000-0000-4000-8000-0000000000e9' })).toEqual({ groupsCreated: ['team-a'] });
    expect(await engine.readLiveMember('legacy_token', tokenId)).toBeNull();
    // gbrain access member add --bind-token finds the token by name and binds it in the member's own write.
    expect((await addMember(engine, 'alice-example', { groups: ['team-a'], bindToken: 'laptop' })).bound).toEqual({ kind: 'token', id: tokenId, name: 'laptop' });
    expect(await engine.readLiveMember('legacy_token', tokenId)).toEqual({ id: 'alice-example', groups: ['team-a'] });
    expect(await engine.readAccessCredentials({ memberId: 'alice-example' })).toEqual([{ kind: 'token', id: tokenId, name: 'laptop' }]);
    // The binding members lock, write and clear the token's columns, and a binding to no token finds none.
    const target = { kind: 'token' as const, id: tokenId };
    expect(await engine.transaction(tx => tx.readCredentialBindingForUpdate(target, { readsUnscoped: false }))).toMatchObject({ member_id: 'alice-example' });
    expect((await bindCredential(engine, target, { member: null })).member).toBeNull();
    expect(await engine.readLiveMember('legacy_token', tokenId)).toBeNull();
    expect(await code(() => bindCredential(engine, { kind: 'token', id: 'c0000000-0000-4000-8000-0000000000e9' }, { member: null }))).toBe('invalid_params');
    // A member that is not live ends the binding's reach, and the token keeps the binding.
    await bindCredential(engine, target, { member: 'alice-example' });
    await engine.setAccessMemberDisabled('alice-example', true);
    expect(await engine.readLiveMember('legacy_token', tokenId)).toBeNull();
    expect(await engine.transaction(tx => tx.readCredentialBindingForUpdate(target, { readsUnscoped: false }))).toMatchObject({ member_id: 'alice-example' });
  });

  withAddon('access members: gbrain access member add keeps the archive pages to the owner first, then adds the member', async () => {
    const { engine } = await open();
    // The command's beforeWrite and its follow-up read the archive audience keys through typed config reads.
    const add = (id: string) => addMember(engine, id, { groups: ['team-a'], remote: false, beforeWrite: () => rescopeArchiveBefore(engine, id, 'add') });
    expect((await add('census-owner')).member.status).toBe('enabled');
    expect(await rescopeArchiveOnShared(engine)).toEqual([]);
    await engine.setConfig('transcripts.archive.audience.default', 'shared');
    expect((await add('bob-example')).member.id).toBe('bob-example');
    expect(await rescopeArchiveOnShared(engine)).toEqual([]);
    expect((await listMembers(engine)).map(m => m.id)).toEqual(['bob-example', 'census-owner']);
    expect(await engine.getConfig('access.restrictions_present')).toBe('1');
  });

  withAddon('a brain on a partial capability set reports exactly what the store serves, plus what the open store promised', async () => {
    const { engine } = await open();
    // serialized_transactions comes from the open store (store.ts storePromisesSerializedTransactions), not the static set.
    expect([...engine.capabilities].sort()).toEqual([...servedCapabilities(), 'serialized_transactions' as const].sort());
  });

  withAddon('search on a Rust brain carries the freshness notice once the brain opts in, and none before', async () => {
    const { engine } = await open();
    const errors: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => { errors.push(args.map(String).join(' ')); };
    const unwatched = { source_id: 'default', state: 'not_monitored' as const, observed_head: null, observed_at: null, mode: null, held_count: 0 };
    try {
      expect(await readSourceFreshness(engine, { sourceIds: ['default'] })).toEqual([]);
      await engine.setConfig('sync.on_commit', 'true');
      expect(await readSourceFreshness(engine, { sourceIds: ['default'] })).toEqual([unwatched]);
      expect(await readSourceFreshness(engine, {})).toEqual([unwatched]);
    } finally { console.error = original; }
    expect(errors.filter(line => line.includes('[notifier]'))).toEqual([]);
  });

  withAddon('a resident on a Rust brain starts the commit notifier, owns the host lease and lists its sources', async () => {
    const { engine } = await open();
    const repo = mkdtempSync(join(tmpdir(), 'rust-notifier-'));
    try {
      execFileSync('git', ['init', '-q', repo]);
      await engine.openStore('test').brain.upsertSource({ id: 'watched', name: 'watched', config: {}, local_path: repo });
      const host = '00000000-0000-4000-8000-00000000b001';
      const lines: string[] = [];
      const notifier = startResidentNotifier(engine, {
        resident: 'serve', log: line => lines.push(line), hostId: host, env: { GBRAIN_NOTIFIER_CLASSIC_SOURCES: 'watched' },
        // The test drives the pass itself; no background tick, poll or watcher.
        setTimeout: () => 'timer', clearTimeout: () => {}, setInterval: () => 'interval', clearInterval: () => {}, watch: () => null,
      });
      expect(notifier).not.toBeNull();
      try {
        await notifier!.tick();
        expect(notifier!.owner).toBe(true);
        expect(notifier!.snapshot().sources.map(s => s.source_id)).toEqual(['watched']);
        // A second resident on the host sees this one's live lease.
        const other = await engine.claimNotifierLease({ hostId: host, ownerId: 'another-resident', kind: 'jobs-worker', pid: 2, leaseMs: 60_000 });
        expect(other).toMatchObject({ owner: false, holder: { fence: 1, resident_kind: 'serve', pid: process.pid, live: true } });
      } finally { await notifier!.stop(); }
      expect(lines.filter(line => line.includes(' off ('))).toEqual([]);
    } finally { rmSync(repo, { recursive: true, force: true }); }
  });

  withAddon('a withdrawal on a Rust brain moves the hot-memory withdrawal watermark of its source only', async () => {
    const { engine } = await open();
    await engine.openStore('test').brain.upsertSource({ id: 'work', name: 'work', config: {} });
    const before = await engine.readFactCacheWatermark('default');
    const otherBefore = await engine.readFactCacheWatermark('work');
    await engine.insertFactWithdrawal('default', 'private', 'claim one', 'people/x', '2026-03-09T10:00:00.000Z');
    const after = await engine.readFactCacheWatermark('default');
    // facts/meta-hook.ts keys the hot-memory cache on these fields; a watermark that stays put serves a forgotten fact.
    expect(after).not.toEqual(before);
    expect(after.withdrawals).toBe(before.withdrawals + 1);
    expect(after.latest_withdrawn_at).toBe('2026-03-09T10:00:00.000000Z');
    expect(await engine.readFactCacheWatermark('work')).toEqual(otherBefore);
  });
});

describe('Rust store take bindings', () => {
  withAddon('a take or proposal id or row number that is not a whole number refuses invalid_argument instead of wrapping', async () => {
    const { engine } = await open();
    const brain = engine.openStore('test').brain;
    const refused = async (fn: () => Promise<unknown>) => {
      try { await fn(); return 'answered'; } catch (error) { return (error as { code?: string }).code ?? 'thrown'; }
    };
    const got = {
      fraction: await refused(() => brain.readTakeProposal(1.5, null)),
      nan: await refused(() => brain.claimTakeProposal(Number.NaN, 'cli')),
      huge: await refused(() => brain.readTakeTrustRef(1e300)),
      row: await refused(() => brain.readTakeRowTrust(1, 2.5)),
      rows: await refused(() => brain.listTakeHoldersAtRows(1, [1, Number.POSITIVE_INFINITY])),
      whole: await refused(() => brain.readTakeProposal(1, null)),
    };
    expect(got).toEqual({ fraction: 'invalid_argument', nan: 'invalid_argument', huge: 'invalid_argument', row: 'invalid_argument',
      rows: 'invalid_argument', whole: 'answered' });
  });
});

describe('Rust store members', () => {
  test('every served member is a row of the member table, and a served capability needs all of its members', () => {
    for (const member of Object.keys(STORE_MEMBERS)) {
      expect(Object.hasOwn(RUST_ENGINE_MEMBERS, member)).toBe(true);
    }
    const members = RUST_ENGINE_MEMBERS as Record<string, string>;
    for (const capability of servedCapabilities()) {
      expect((ENGINE_CAPABILITIES as readonly string[]).includes(capability)).toBe(true);
      const needed = Object.keys(members).filter((m) => members[m] === capability);
      expect(needed.length).toBeGreaterThan(0);
      for (const member of needed) expect(Object.hasOwn(STORE_MEMBERS, member)).toBe(true);
    }
  });

  test('keyword date bounds reach the store as the microseconds Postgres reads for each ISO shape', async () => {
    let sent: Record<string, unknown> = {};
    const brain = { searchKeywordPages: async (_query: string, options: Record<string, unknown>) => { sent = options; return []; } };
    const search = STORE_MEMBERS.searchKeywordPages as (brain: unknown, query: string, opts: unknown, page: unknown) => Promise<unknown>;
    const micros = async (afterDate: string) => {
      await search(brain, 'nebula', { afterDate }, { limit: 1 });
      return (sent.afterDate as { micros: string }).micros;
    };
    const at = (iso: string, extra: number) => (BigInt(Date.parse(iso)) * 1000n + BigInt(extra)).toString();
    // Each expected value is what `SET TimeZone='UTC'; SELECT $1::text::timestamptz` returns on Postgres 17.
    expect({
      sixDigits: await micros('2026-01-05T10:00:00.123456Z'),
      roundsDown: await micros('2026-01-05T10:00:00.1234565Z'),
      roundsUp: await micros('2026-01-05T10:00:00.1234575Z'),
      tieToEvenZero: await micros('2026-01-05T10:00:00.0000005Z'),
      tieToEvenTwo: await micros('2026-01-05T10:00:00.0000025Z'),
      tieToEvenFour: await micros('2026-01-05T10:00:00.0000035Z'),
      carry: await micros('2026-12-31T23:59:59.9999999Z'),
      nineDigitsOffset: await micros('2026-01-05 10:00:00.123456789+05:30'),
      lowercase: await micros('2026-01-05t10:00:00.123456789z'),
      midnight: await micros('2026-05-10T24:00:00.0000005Z'),
    }).toEqual({
      sixDigits: at('2026-01-05T10:00:00Z', 123456),
      roundsDown: at('2026-01-05T10:00:00Z', 123456),
      roundsUp: at('2026-01-05T10:00:00Z', 123458),
      tieToEvenZero: at('2026-01-05T10:00:00Z', 0),
      tieToEvenTwo: at('2026-01-05T10:00:00Z', 2),
      tieToEvenFour: at('2026-01-05T10:00:00Z', 4),
      carry: at('2027-01-01T00:00:00Z', 0),
      nineDigitsOffset: at('2026-01-05T04:30:00Z', 123457),
      lowercase: at('2026-01-05T10:00:00Z', 123457),
      midnight: at('2026-05-11T00:00:00Z', 0),
    });
    // 24:00:00.0000006 rounds to one microsecond past midnight, which Postgres rejects as out of range.
    expect(await micros('2026-05-10T24:00:00.0000006Z').catch((e: unknown) => (e as { code?: string }).code)).toBe('engine_capability_missing');
  });

  test("revertToVersion turns the store's page_body_segmented refusal into PGLite's segmentedRevertRefusal", async () => {
    const refusal = Object.assign(new Error('segmented'), { code: 'page_body_segmented' });
    const brain = { revertToVersion: async () => { throw refusal; } };
    const revert = STORE_MEMBERS.revertToVersion as (brain: unknown, slug: string, versionId: number) => Promise<void>;
    const error = await revert(brain, 'notes/a', 7).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OperationError);
    expect((error as OperationError).code).toBe('page_body_segmented');
    expect((error as Error).message).toBe('Page notes/a or its version 7 is stored in segments, so revert_version cannot restore it yet; nothing was changed.');
  });

  test('countLabelFacts reads the label line into its literal labels, caps the store count, and refuses any other pattern', async () => {
    const line = (alts: string) => `(^|\\n)\\*\\*(${alts})[[:space:]]*:\\*\\*`;
    const labels = labelsOf(line(METADATA_LABELS.join('|')))!;
    expect(labels).toContain('organiser');
    expect(labels).toContain('organizer');
    expect(labels).toContain('action item');
    expect(labels).toContain('action items');
    expect(labels).not.toContain('dates');
    expect(labelsOf(line('Date|Time'))).toEqual(['date', 'time']);
    for (const bad of ['Date|', 'Dat.', 'Da+te', '[^a]te', 'd??', '(date)', 'déjà', 'x\\y']) expect(labelsOf(line(bad))).toBeNull();
    expect(labelsOf(`(^|\\n)\\*\\*(Date):\\*\\*`)).toBeNull();
    const sent: unknown[] = [];
    const brain = { countLabelFacts: async (q: unknown) => { sent.push(q); return 3; } };
    const count = STORE_MEMBERS.countLabelFacts as unknown as (brain: unknown, sourceIds: string[], cap: number, args: Record<string, string>) => Promise<unknown>;
    const args = { segmentSource: 's', contextLike: '%seg 1%', labelLine: line('Date'), terminalSource: 't', nonExtractableSource: 'n' };
    expect(await count(brain, ['default'], 2, args)).toEqual({ count: 2, capped: true });
    expect(await count(brain, ['default'], 3, args)).toEqual({ count: 3, capped: false });
    expect(sent[0]).toEqual({ sourceIds: ['default'], limit: 3, segmentSource: 's', contextContains: 'seg 1', labels: ['date'], terminalSource: 't', nonExtractableSource: 'n' });
    const code = async (run: () => Promise<unknown>) => { try { await run(); return 'ran'; } catch (e) { return (e as { code?: string }).code; } };
    expect(await code(() => count(brain, ['default'], 1.5, args))).toBe('engine_capability_missing');
    expect(await code(() => count(brain, ['default'], -2, args))).toBe('engine_capability_missing');
    expect(await code(() => count(brain, ['default'], 2, { ...args, labelLine: line('Da.e') }))).toBe('engine_capability_missing');
    for (const contextLike of ['seg%', '%se_g%', '%a%b%', '%a\\b%']) expect(await code(() => count(brain, ['default'], 2, { ...args, contextLike }))).toBe('engine_capability_missing');
    expect(sent).toHaveLength(2);
  });

  test('countPurgedPageFacts sends LIMIT cap + 1, counts the first cap rows by class, and refuses a cap that is not an integer', async () => {
    const sent: unknown[] = [];
    const brain = { countPurgedPageFacts: async (q: unknown) => { sent.push(q); return [true, false, true]; } };
    const count = STORE_MEMBERS.countPurgedPageFacts as unknown as (brain: unknown, sourceIds: string[], cap: number) => Promise<unknown>;
    expect(await count(brain, ['default'], 2)).toEqual({ evidenced: 1, ambiguous: 1, capped: true });
    expect(await count(brain, ['default'], 3)).toEqual({ evidenced: 2, ambiguous: 1, capped: false });
    expect(sent[0]).toEqual({ sourceIds: ['default'], limit: 3 });
    const code = async (run: () => Promise<unknown>) => { try { await run(); return 'ran'; } catch (e) { return (e as { code?: string }).code; } };
    expect(await code(() => count(brain, ['default'], 1.5))).toBe('engine_capability_missing');
    expect(await code(() => count(brain, ['default'], -2))).toBe('engine_capability_missing');
    expect(sent).toHaveLength(2);
  });
});

// MCP dispatch decides the caller's access before any work (access/caller.ts). On a Rust brain every read it makes must
// be a typed member: a raw read the engine refuses is swallowed as "permits nothing" and reads as a false refusal.
describe('MCP dispatch caller access on a Rust brain', () => {
  const stdio = (header?: string) => ({ remote: true, transport: 'stdio', sourceId: 'default', ...(header ? { onBehalfOf: { header } } : {}) }) as never;
  const dispatch = async (engine: RustEngine, op: string, opts: never) => {
    const out = await dispatchToolCall(engine as never, op, {}, opts);
    const text = out.content.map(c => c.text).join('\n');
    let code: unknown;
    try { code = (JSON.parse(text) as { code?: unknown }).code; } catch { /* a result, not an error */ }
    return { isError: out.isError === true, code };
  };

  withAddon('a stdio audience its config mcp.stdio_may_act_for lists passes caller access, and one it does not list is refused', async () => {
    const { engine } = await open();
    await engine.putPage('notes/a', page);
    await engine.setConfig('mcp.stdio_may_act_for', 'guest');
    expect(await dispatch(engine, 'get_stats', stdio('guest'))).toEqual({ isError: false, code: undefined });
    expect(await dispatch(engine, 'whoami', stdio('guest'))).toEqual({ isError: false, code: undefined });
    // Leak case: the list bounds the audience on Rust as on PGLite; an unlisted entry reads nothing.
    await engine.setConfig('mcp.stdio_may_act_for', 'member:alice-example');
    expect(await dispatch(engine, 'get_stats', stdio('guest'))).toEqual({ isError: true, code: 'on_behalf_of_not_permitted' });
    await engine.unsetConfig('mcp.stdio_may_act_for');
    expect(await dispatch(engine, 'get_stats', stdio('guest'))).toEqual({ isError: true, code: 'on_behalf_of_not_permitted' });
    expect(await dispatch(engine, 'get_stats', stdio())).toEqual({ isError: false, code: undefined });
  });

  withAddon('an audience of members and groups is checked with no raw read: the store has none, so each entry is unknown', async () => {
    const { engine } = await open();
    await engine.putPage('notes/a', page);
    await engine.setConfig('mcp.stdio_may_act_for', 'member:alice-example,group:team-a');
    const raw: string[] = [];
    const executeRaw = engine.executeRaw.bind(engine);
    (engine as unknown as { executeRaw: typeof executeRaw }).executeRaw = (async (sql: string, params?: unknown[]) => {
      raw.push(sql);
      return executeRaw(sql as never, params as never);
    }) as typeof executeRaw;
    for (const header of ['member:alice-example', 'group:team-a']) {
      expect(await dispatch(engine, 'get_stats', stdio(header))).toEqual({ isError: true, code: 'on_behalf_of_unknown_member' });
    }
    expect(raw).toEqual([]);
  });
});

// `gbrain access member add|list` and `access owner set` read members first (access/members.ts getMember, listMembers).
// On a Rust brain that read is a typed member, so it answers "no members" instead of stopping on raw SQL.
describe('access member reads on a Rust brain', () => {
  withAddon('getMember, memberByEmail and listMembers read no raw SQL and find no member on a brain with none', async () => {
    const { engine } = await open();
    const raw: string[] = [];
    const executeRaw = engine.executeRaw.bind(engine);
    (engine as unknown as { executeRaw: typeof executeRaw }).executeRaw = (async (sql: string, params?: unknown[]) => {
      raw.push(sql);
      return executeRaw(sql as never, params as never);
    }) as typeof executeRaw;
    expect(await getMember(engine as never, 'alice-example')).toBeNull();
    expect(await listMembers(engine as never)).toEqual([]);
    expect(await listMembers(engine as never, { includeRemoved: true })).toEqual([]);
    expect(await code(() => memberByEmail(engine as never, 'alice@example.com'))).toBe('not_found');
    expect(raw).toEqual([]);
  });

  withAddon('legacyTokenByName and boundCredentials read no raw SQL and find no credential: the fresh store has no token or client', async () => {
    const { engine } = await open();
    const raw: string[] = [];
    const executeRaw = engine.executeRaw.bind(engine);
    (engine as unknown as { executeRaw: typeof executeRaw }).executeRaw = (async (sql: string, params?: unknown[]) => {
      raw.push(sql);
      return executeRaw(sql as never, params as never);
    }) as typeof executeRaw;
    expect(await code(() => legacyTokenByName(engine as never, 'laptop'))).toBe('invalid_params');
    expect(await boundCredentials(engine as never, 'alice-example')).toEqual([]);
    expect(raw).toEqual([]);
  });

  withAddon('audienceMemberIds reads no raw SQL and finds no audience member on a brain with no members', async () => {
    const { engine } = await open();
    const raw: string[] = [];
    const executeRaw = engine.executeRaw.bind(engine);
    (engine as unknown as { executeRaw: typeof executeRaw }).executeRaw = (async (sql: string, params?: unknown[]) => {
      raw.push(sql);
      return executeRaw(sql as never, params as never);
    }) as typeof executeRaw;
    const listed: string[][] = [];
    const list = engine.listAudienceAccessMembers.bind(engine);
    (engine as unknown as { listAudienceAccessMembers: typeof list }).listAudienceAccessMembers = async () => { const ids = await list(); listed.push(ids); return ids; };
    expect(await audienceMemberIds(engine as never)).toEqual([]);
    expect({ raw, listed }).toEqual({ raw: [], listed: [[]] });
  });

  withAddon('memberIdentityFor and stdioMemberIdentity read no raw SQL and find an empty identity on a brain with no members', async () => {
    const { engine } = await open();
    const raw: string[] = [];
    const executeRaw = engine.executeRaw.bind(engine);
    (engine as unknown as { executeRaw: typeof executeRaw }).executeRaw = (async (sql: string, params?: unknown[]) => {
      raw.push(sql);
      return executeRaw(sql as never, params as never);
    }) as typeof executeRaw;
    const read: unknown[][] = [];
    const live = engine.readLiveMember.bind(engine);
    (engine as unknown as { readLiveMember: typeof live }).readLiveMember = async (via, key) => { read.push([via, key, await live(via, key)]); return live(via, key); };
    // A member named by id is read by exact id through readAccessMembers (access/caller.ts liveIdentity), not readLiveMember.
    const members = engine.readAccessMembers.bind(engine);
    (engine as unknown as { readAccessMembers: typeof members }).readAccessMembers = async (by) => { const rows = await members(by); read.push(['readAccessMembers', by, rows]); return rows; };
    const identities = {
      token: await memberIdentityFor(engine as never, { principal: { kind: 'legacy_token', id: '00000000-0000-4000-8000-0000000000c1' } }),
      client: await memberIdentityFor(engine as never, { principal: { kind: 'oauth_client', id: 'client-alice' } }),
      stdioConfig: await memberIdentityFor(engine as never, { principal: { kind: 'local_stdio', id: 'stdio' } }),
      stdioMember: await stdioMemberIdentity(engine as never, 'alice-example'),
    };
    expect(identities).toEqual({ token: [], client: [], stdioConfig: [], stdioMember: [] });
    expect({ raw, read }).toEqual({
      raw: [],
      read: [['legacy_token', '00000000-0000-4000-8000-0000000000c1', null], ['oauth_client', 'client-alice', null],
        ['stdio_config', 'mcp.stdio_member', null], ['readAccessMembers', { id: 'alice-example' }, []]],
    });
  });

  withAddon('listGroups reads no raw SQL and finds no group: the store keeps none', async () => {
    const { engine } = await open();
    const raw: string[] = [];
    const executeRaw = engine.executeRaw.bind(engine);
    (engine as unknown as { executeRaw: typeof executeRaw }).executeRaw = (async (sql: string, params?: unknown[]) => {
      raw.push(sql);
      return executeRaw(sql as never, params as never);
    }) as typeof executeRaw;
    const read: unknown[][] = [];
    const groups = engine.readAccessGroups.bind(engine);
    (engine as unknown as { readAccessGroups: typeof groups }).readAccessGroups = async (id) => { const rows = await groups(id); read.push([id, rows]); return rows; };
    const listed = { all: await listGroups(engine as never), byId: await listGroups(engine as never, 'team-a'), emptyId: await listGroups(engine as never, '') };
    expect(listed).toEqual({ all: [], byId: [], emptyId: [] });
    expect({ raw, read }).toEqual({ raw: [], read: [[null, []], ['team-a', []], [null, []]] });
  });

  withAddon('listPagesNamingReader reads the stored pages, not raw SQL: readers name the principal exactly', async () => {
    const { engine } = await open();
    const raw: string[] = [];
    const executeRaw = engine.executeRaw.bind(engine);
    (engine as unknown as { executeRaw: typeof executeRaw }).executeRaw = (async (sql: string, params?: unknown[]) => {
      raw.push(sql);
      return executeRaw(sql as never, params as never);
    }) as typeof executeRaw;
    const put = (slug: string, frontmatter: Record<string, unknown>) =>
      engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'body', frontmatter });
    await put('notes/b', { readable_by: ['alice-example', 'group:team-a'] });
    await put('notes/a', { readable_by: ' Member:Alice-Example ' });
    await put('notes/open', { owner: 'alice-example' });
    raw.length = 0;
    const answers = {
      member: await engine.listPagesNamingReader('member:alice-example'),
      group: await engine.listPagesNamingReader('group:team-a'),
      bare: await engine.listPagesNamingReader('alice-example'),
    };
    expect(answers).toEqual({
      member: [{ slug: 'notes/a', source_id: 'default' }, { slug: 'notes/b', source_id: 'default' }],
      group: [{ slug: 'notes/b', source_id: 'default' }], bare: [],
    });
    expect(raw).toEqual([]);
  });

  withAddon('forgetting a removed member writes its Wakeshift forget on the store, not through raw SQL', async () => {
    const { engine } = await open();
    const raw: string[] = [];
    const executeRaw = engine.executeRaw.bind(engine);
    (engine as unknown as { executeRaw: typeof executeRaw }).executeRaw = (async (sql: string, params?: unknown[]) => {
      raw.push(sql);
      return executeRaw(sql as never, params as never);
    }) as typeof executeRaw;
    const wakeUser = 'a'.repeat(32);
    const id = await engine.openWakeWatch({
      event: 'gbrain.job.finished', target: '1', targetRef: null, principalKind: 'oauth_client', principalId: 'client-a',
      memberId: 'alice-example', wakeUser, wsSubscriptionId: 'ws-1', expiresAt: '2099-01-01T00:00:00.000Z',
    });
    const version = 'b'.repeat(16);
    await engine.recordWakeTermsAcceptance('member:alice-example', version);
    const errors: string[] = [];
    const error = console.error;
    console.error = (...args: unknown[]) => { errors.push(args.join(' ')); };
    let result: unknown;
    try {
      const { forgetWakeMember } = await import('../src/core/wakeshift/forget.ts') as Record<string, unknown> as {
        forgetWakeMember: (e: typeof engine, memberId: string) => Promise<{ ended: number; queued: number }>;
      };
      result = await forgetWakeMember(engine, 'alice-example');
    } finally {
      console.error = error;
    }
    const [watch] = await engine.listWakeWatches({
      principalKind: 'oauth_client', principalId: 'client-a', memberId: 'alice-example', scope: 'open_or_recent', id,
    });
    expect({
      result, errors, raw,
      watch: [watch?.state, watch?.last_error],
      forgets: (await engine.claimWakeForgets({ leaseSeconds: 60, limit: 10 })).map(c => c.wake_user),
      terms: await engine.hasWakeTermsAcceptance('member:alice-example', version),
    }).toEqual({
      result: { ended: 1, queued: 1 }, errors: [], raw: [],
      watch: ['ended', 'principal_revoked'], forgets: [wakeUser], terms: false,
    });
  });

  withAddon('forgetting a revoked token or a deleted OAuth client writes its Wakeshift forget on the store, not through raw SQL', async () => {
    const { engine } = await open();
    const raw: string[] = [];
    const executeRaw = engine.executeRaw.bind(engine);
    (engine as unknown as { executeRaw: typeof executeRaw }).executeRaw = (async (sql: string, params?: unknown[]) => {
      raw.push(sql);
      return executeRaw(sql as never, params as never);
    }) as typeof executeRaw;
    const tokenId = 'abcdef01-2345-6789-abcd-ef0123456789';
    const watched = async (n: number, principalKind: 'oauth_client' | 'legacy_token', principalId: string) => engine.openWakeWatch({
      event: 'gbrain.job.finished', target: String(n), targetRef: null, principalKind, principalId,
      memberId: null, wakeUser: String(n).repeat(32), wsSubscriptionId: `ws-${n}`, expiresAt: '2099-01-01T00:00:00.000Z',
    });
    const client = await watched(1, 'oauth_client', 'client-a');
    const token = await watched(2, 'legacy_token', tokenId);
    const version = 'b'.repeat(16);
    await engine.recordWakeTermsAcceptance('oauth_client:client-a', version);
    await engine.recordWakeTermsAcceptance(`legacy_token:${tokenId}`, version);
    const errors: string[] = [];
    const error = console.error;
    console.error = (...args: unknown[]) => { errors.push(args.join(' ')); };
    const results: unknown[] = [];
    try {
      const { forgetWakePrincipal } = await import('../src/core/wakeshift/forget.ts') as Record<string, unknown> as {
        forgetWakePrincipal: (e: typeof engine, who: { kind: 'oauth_client' | 'legacy_token'; id: string }) => Promise<{ ended: number; queued: number }>;
      };
      results.push(await forgetWakePrincipal(engine, { kind: 'oauth_client', id: 'client-a' }));
      results.push(await forgetWakePrincipal(engine, { kind: 'legacy_token', id: tokenId.toUpperCase() }));
    } finally {
      console.error = error;
    }
    const stateOf = async (principalKind: 'oauth_client' | 'legacy_token', principalId: string, id: number) => {
      const [row] = await engine.listWakeWatches({ principalKind, principalId, memberId: null, scope: 'open_or_recent', id });
      return [row?.state, row?.last_error];
    };
    expect({
      results, errors, raw,
      watches: [await stateOf('oauth_client', 'client-a', client), await stateOf('legacy_token', tokenId, token)],
      forgets: (await engine.claimWakeForgets({ leaseSeconds: 60, limit: 10 })).map(c => c.wake_user),
      terms: [await engine.hasWakeTermsAcceptance('oauth_client:client-a', version), await engine.hasWakeTermsAcceptance(`legacy_token:${tokenId}`, version)],
    }).toEqual({
      results: [{ ended: 1, queued: 1 }, { ended: 1, queued: 1 }], errors: [], raw: [],
      watches: [['ended', 'principal_revoked'], ['ended', 'principal_revoked']],
      forgets: ['1'.repeat(32), '2'.repeat(32)], terms: [false, false],
    });
  });
});

describe('access member reads on a Rust brain with members', () => {
  withAddon('the member commands and the caller identity read the members and groups the typed writes made, with no raw SQL', async () => {
    const { engine } = await open();
    const raw: string[] = [];
    const executeRaw = engine.executeRaw.bind(engine);
    (engine as unknown as { executeRaw: typeof executeRaw }).executeRaw = (async (sql: string, params?: unknown[]) => {
      raw.push(sql);
      return executeRaw(sql as never, params as never);
    }) as typeof executeRaw;
    await addMember(engine, 'zed-example', { kind: 'audience', email: 'zed@example.com', groups: ['team-b', 'team-a'], remote: false });
    await addMember(engine, 'alice-example', { kind: 'audience', groups: ['team-a'], remote: false });
    await addMember(engine, 'dave-example', { groups: ['team-c'] });
    await engine.setAccessMemberDisabled('dave-example', true);
    expect((await addGroup(engine, 'team-c', ['alice-example'])).created).toBe(false);
    await engine.setConfig('mcp.stdio_member', ' zed-example ');
    const out = {
      byEmail: (await memberByEmail(engine, 'ZED@example.com')).id,
      audience: await audienceMemberIds(engine),
      groups: await listGroups(engine),
      teamA: await listGroups(engine, 'team-a'),
      stdioConfig: await memberIdentityFor(engine, { principal: { kind: 'local_stdio', id: 'stdio' } }),
      stdioMember: await stdioMemberIdentity(engine, 'alice-example'),
      disabled: await stdioMemberIdentity(engine, 'dave-example'),
      token: await memberIdentityFor(engine, { principal: { kind: 'legacy_token', id: '00000000-0000-4000-8000-0000000000c1' } }),
    };
    expect(out).toEqual({
      byEmail: 'zed-example',
      audience: ['alice-example', 'zed-example'],
      groups: [{ id: 'team-a', members: ['alice-example', 'zed-example'] }, { id: 'team-b', members: ['zed-example'] }, { id: 'team-c', members: ['alice-example', 'dave-example'] }],
      teamA: [{ id: 'team-a', members: ['alice-example', 'zed-example'] }],
      stdioConfig: ['group:team-a', 'group:team-b', 'member:zed-example'],
      stdioMember: ['group:team-a', 'group:team-c', 'member:alice-example'],
      disabled: [],
      token: [],
    });
    expect(raw).toEqual([]);
  });
});

describe('Rust store page codec', () => {
  const stored = {
    id: 1, slug: 'big', source_id: 'default', type: 'note', page_kind: 'markdown', title: 'Big', frontmatter: {},
    compiled_truth: null, timeline: null, content_hash: null, created_at: '2026-01-01T00:00:00.000000Z',
    updated_at: '2026-01-01T00:00:00.000000Z', updated_at_iso: '2026-01-01T00:00:00.000000Z',
  };

  test('a segmented shell page keeps a null content_hash and guards its body like PGLite rowToPage', () => {
    for (const page of [toGetPage(stored), toListPage(stored)] as Record<string, unknown>[]) {
      expect(page.content_hash).toBeNull();
      expect(Object.keys(page)).toContain('compiled_truth');
      expect(() => page.compiled_truth).toThrow(expect.objectContaining({ code: 'page_body_segmented' }));
      expect(() => page.timeline).toThrow(expect.objectContaining({ code: 'page_body_segmented' }));
    }
  });

  test('an inline page reads its body and content_hash unchanged', () => {
    const page = toGetPage({ ...stored, compiled_truth: 'body', timeline: '', content_hash: 'abc' }) as Record<string, unknown>;
    expect(page.compiled_truth).toBe('body');
    expect(page.timeline).toBe('');
    expect(page.content_hash).toBe('abc');
  });
});

// Raw SQL by design (D18): the session and migration seams refuse raw_sql before they run anything, and no
// agent-facing path silently falls back on the refusal. test/rust-raw-sql-inventory.test.ts pins the call sites.
describe('raw SQL by design on a Rust brain', () => {
  withAddon('each raw seam refuses raw_sql before its callback or statement runs', async () => {
    const { engine } = await open();
    let ran = 0;
    const calls: Array<[string, () => Promise<unknown>]> = [
      ['executeRaw', () => engine.executeRaw('SELECT 1')],
      ['executeRawDirect', () => engine.executeRawDirect('SELECT 1')],
      ['runMigration', () => engine.runMigration(0, 'SELECT 1')],
      ['withReservedConnection', () => engine.withReservedConnection(async () => { ran++; })],
      ['keywordBoundedRead', () => engine.keywordBoundedRead(async () => { ran++; })],
    ];
    for (const [member, call] of calls) {
      const refusal = await call().then(() => null, (error: unknown) => error);
      expect({ member, refusal }).toMatchObject({ member, refusal: { code: 'engine_capability_missing', reason: 'raw_sql' } });
    }
    expect(ran).toBe(0);
    // A client engine never forwards the reserved-session seams to the owner: it refuses them locally.
    expect({ withReservedConnection: OWNER_IPC_ROUTES.withReservedConnection, keywordBoundedRead: OWNER_IPC_ROUTES.keywordBoundedRead })
      .toEqual({ withReservedConnection: 'refuse', keywordBoundedRead: 'refuse' });
  });

  withAddon('search dedup reads segment regions through the typed member, never the keyword-bounded read', async () => {
    const { engine } = await open();
    await engine.putPage('notes/a', page);
    const pageId = Number((await engine.getPage('notes/a') as { id: number }).id);
    const seen: string[] = [];
    const spy = new Proxy(engine, {
      get(target, key, receiver) {
        const value = Reflect.get(target, key, receiver);
        if ((key === 'readSegmentRegions' || key === 'keywordBoundedRead' || key === 'executeRaw') && typeof value === 'function') {
          return (...args: unknown[]) => { seen.push(String(key)); return (value as (...a: unknown[]) => unknown).apply(target, args); };
        }
        return value;
      },
    });
    // Three hits on one page pass MAX_PER_PAGE, so dedup asks for regions. An inline page and a page id the brain
    // does not hold have none: the answer is an empty map, not a refusal swallowed into one.
    const hit = (page_id: number, chunk_id: number) => ({ slug: 'notes/a', source_id: 'default', page_id, chunk_id }) as never;
    const chunkId = 1;
    expect(await segmentRegions(spy, [hit(pageId, chunkId), hit(pageId, chunkId + 1), hit(pageId + 99, chunkId + 2)])).toEqual(new Map());
    expect(seen).toEqual(['readSegmentRegions']);
  });
});

/**
 * The addon's `searchKeyword` (store format 14) answers exactly as `searchKeywordArm(query, query, opts)`, the keyword arm
 * the TypeScript member runs: the legacy BM25 postings it once read are gone. Checked on a seeded corpus of notes,
 * people and hidden-prefix pages in two sources, over plain words, OR, quoted phrases, negation, stopwords and
 * filters.
 */
describe('the addon searchKeyword on a Rust brain', () => {
  withAddon('answers byte-identically to searchKeywordArm with the query as match and rank query', async () => {
    const { importFromContent } = await import('../src/core/import-file.ts');
    const { engine } = await open();
    const brain = engine.openStore('test').brain as unknown as {
      upsertSource(s: unknown): Promise<unknown>;
      searchKeyword(q: string, o?: unknown): Promise<unknown[]>;
      searchKeywordArm(m: string, r: string, o?: unknown): Promise<unknown[]>;
    };
    await brain.upsertSource({ id: 'work', name: 'work', config: {} });
    const words = ['launch', 'pricing', 'roadmap', 'hiring', 'widget', 'budget', 'design', 'security'];
    for (let i = 0; i < 40; i++) {
      const w = (k: number) => words[(i * 3 + k) % words.length];
      const slug = i % 10 === 0 ? `test/fixture-${i}` : i % 3 === 0 ? `people/p-${i}` : `notes/n-${i}`;
      const body = `---\ntype: ${i % 3 === 0 ? 'person' : 'note'}\ntitle: ${w(0)} ${w(1)} ${i}\n---\n\n`
        + `The ${w(0)} review covered ${w(1)} and ${w(2)}. Again the ${w(0)} plan, with ${w(3)} for widget-co.\n`;
      await importFromContent(engine as never, slug, body, i % 4 === 0 ? { sourceId: 'work' } : {});
    }
    const queries = ['launch', 'pricing roadmap', 'widget or budget', '"launch plan"', 'design -security', 'again', 'the', 'nothing-here'];
    const options = [undefined, { limit: 3 }, { limit: 5, offset: 2 }, { type: 'person' }, { sources: ['work'] },
      { hardExcludes: ['test/'] }, { excludeSlugs: ['notes/n-1'], innerLimit: 4 }];
    let compared = 0;
    let nonEmpty = 0;
    for (const q of queries) {
      for (const o of options) {
        const got = await brain.searchKeyword(q, o);
        expect(JSON.stringify(got)).toBe(JSON.stringify(await brain.searchKeywordArm(q, q, o)));
        compared += 1;
        if (got.length) nonEmpty += 1;
      }
    }
    expect(compared).toBe(queries.length * options.length);
    expect(nonEmpty).toBeGreaterThan(20);
  });
});

/**
 * Derived link batches (store-members/link-queries.ts `replaceDerivedLinksBatch`): a batch of origins runs in one store
 * transaction, so it commits once (one durable sync); a failure anywhere in it rolls the whole batch back and the
 * caller's page-by-page replay ends with the rows a clean run writes; and a batch the call acknowledged survives a
 * SIGKILL of the process and a reopen.
 */
describe('Derived link batches on a Rust brain', () => {
  const ORIGINS = ['people/p0', 'people/p1', 'people/p2'];
  const TARGETS = ['companies/c0', 'companies/c1', 'companies/c2'];

  async function seed(engine: RustEngine): Promise<void> {
    for (const slug of TARGETS) await engine.putPage(slug, { type: 'company', title: slug, compiled_truth: `${slug} body`, timeline: '' });
    for (const [i, slug] of ORIGINS.entries()) {
      const body = `Works at [[${TARGETS[i]}]] and advises [[${TARGETS[(i + 1) % 3]}]].\n\n- works_at [[${TARGETS[i]}]] (since 2019)`;
      await engine.putPage(slug, { type: 'person', title: slug, compiled_truth: body, timeline: `- **2021-01-01** | Joined [[${TARGETS[i]}]]` });
    }
  }

  async function batch(engine: RustEngine) {
    const items = [];
    for (const [i, slug] of ORIGINS.entries()) {
      const snap = await engine.readPageSnapshot(slug, { sourceId: 'default' });
      items.push({
        origin: { slug, sourceId: 'default', expectedRevision: snap!.revision, sourceIncarnation: snap!.sourceIncarnation },
        links: [
          { from_slug: slug, to_slug: TARGETS[i]!, link_type: 'works_at', link_source: 'markdown' },
          { from_slug: slug, to_slug: TARGETS[(i + 1) % 3]!, link_type: 'advises', link_source: 'markdown' },
        ],
      });
    }
    return items;
  }

  /** Every link of every origin and the relationship keys of their pages, without ids or times. */
  async function rows(engine: RustEngine) {
    const out: unknown[] = [];
    const ids: number[] = [];
    for (const slug of ORIGINS) {
      const links = await engine.getLinks(slug);
      out.push(links.map(l => `${l.from_slug}>${l.to_slug}:${l.link_type}:${l.link_source ?? ''}`).sort());
      ids.push(Number((await engine.getPage(slug) as { id: number }).id));
    }
    const keys = await engine.linkRelationshipKeysForPages(ids);
    return { links: out, keys: keys.map(k => JSON.stringify(k)).sort() };
  }

  withAddon('a batch commits once, and a failure inside it rolls the whole batch back before the page-by-page replay', async () => {
    const { replaceDerivedLinksBatchOrReplay } = await import('../src/core/derived-links.ts');
    const clean = (await open()).engine;
    const failing = (await open()).engine;
    await seed(clean);
    await seed(failing);
    const profile = (addon as unknown as { commitProfile(reset?: boolean): { commits: number } }).commitProfile;
    profile(true);
    await clean.replaceDerivedLinksBatch(await batch(clean));
    expect(profile(true).commits).toBe(1);
    const want = await rows(clean);
    expect(want.links).toEqual([
      ['people/p0>companies/c0:works_at:markdown', 'people/p0>companies/c1:advises:markdown'].sort(),
      ['people/p1>companies/c1:works_at:markdown', 'people/p1>companies/c2:advises:markdown'].sort(),
      ['people/p2>companies/c0:advises:markdown', 'people/p2>companies/c2:works_at:markdown'].sort(),
    ]);

    // The second origin's temporal write fails once: the store call for every origin's links and the first origin's
    // temporal rows already ran inside the transaction, and all of it rolls back.
    const proto = (addon as unknown as { Brain: { prototype: Record<string, (...a: unknown[]) => Promise<unknown>> } }).Brain.prototype;
    const real = proto.applyLinkTemporalRows!;
    let calls = 0;
    let failAt = 2;
    proto.applyLinkTemporalRows = function (this: unknown, ...args: unknown[]) {
      calls += 1;
      if (calls === failAt) return Promise.reject(Object.assign(new Error('injected disk failure'), { code: 'store_io' }));
      return real.apply(this, args);
    };
    try {
      const before = await rows(failing);
      const refused = await failing.replaceDerivedLinksBatch(await batch(failing)).then(() => null, (e: unknown) => e);
      expect(refused).toBeInstanceOf(Error);
      expect(calls).toBe(2);
      expect(await rows(failing)).toEqual(before);

      // Through the extract helper: the batch fails the same way, then each origin is replayed on its own.
      calls = 0;
      failAt = 2;
      const replayed: string[] = [];
      const spy = new Proxy(failing, {
        get(target, key, receiver) {
          const value = Reflect.get(target, key, receiver);
          if (key === 'replaceDerivedLinks' && typeof value === 'function') {
            return (...args: unknown[]) => { replayed.push((args[0] as { slug: string }).slug); return (value as (...a: unknown[]) => unknown).apply(target, args); };
          }
          return value;
        },
      });
      const outcomes = await replaceDerivedLinksBatchOrReplay(spy as never, await batch(failing));
      expect(replayed).toEqual(ORIGINS);
      expect(outcomes).toHaveLength(3);
    } finally {
      proto.applyLinkTemporalRows = real;
    }
    expect(await rows(failing)).toEqual(want);
  });

  withAddon('a batch the call acknowledged is still there after the process is killed and the brain reopens', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-rust-store-'));
    dirs.push(dir);
    const root = join(import.meta.dir, '..');
    // The child writes one batch at a time and prints ACK <n> only after the call resolved, then starts the next.
    const child = `
      const { loadRustAddon } = await import(${JSON.stringify(join(root, 'src/core/rust-engine/addon-loader.ts'))});
      const { openRustEngine } = await import(${JSON.stringify(join(root, 'src/core/rust-engine.ts'))});
      const addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: ${JSON.stringify(BUILT)} } });
      const engine = openRustEngine({ addon, databasePath: ${JSON.stringify(dir)} });
      await engine.connect({ engine: 'pglite', database_path: ${JSON.stringify(dir)} });
      await engine.putPage('companies/t', { type: 'company', title: 't', compiled_truth: 't', timeline: '' });
      for (let n = 0; ; n++) {
        const slug = 'people/p' + n;
        await engine.putPage(slug, { type: 'person', title: slug, compiled_truth: 'Works at [[companies/t]].', timeline: '' });
        const snap = await engine.readPageSnapshot(slug, { sourceId: 'default' });
        await engine.replaceDerivedLinksBatch([{ origin: { slug, sourceId: 'default', expectedRevision: snap.revision,
          sourceIncarnation: snap.sourceIncarnation }, links: [{ from_slug: slug, to_slug: 'companies/t', link_type: 'works_at', link_source: 'markdown' }] }]);
        process.stdout.write('ACK ' + n + '\\n');
      }`;
    const proc = Bun.spawn([process.execPath, '-e', child], { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, GBRAIN_SWEEP: '0' } });
    const reader = proc.stdout.getReader();
    let text = '';
    let acked = -1;
    while (acked < 3) {
      const { value, done } = await reader.read();
      if (done) throw new Error(`child ended before ACK 3: ${await new Response(proc.stderr).text()}`);
      text += new TextDecoder().decode(value);
      const seen = [...text.matchAll(/ACK (\d+)\n/g)].map(m => Number(m[1]));
      if (seen.length) acked = Math.max(...seen);
    }
    proc.kill('SIGKILL');
    await proc.exited;
    const { engine } = await open(dir);
    for (let n = 0; n <= acked; n++) {
      const links = await engine.getLinks(`people/p${n}`);
      expect(links.map(l => `${l.from_slug}>${l.to_slug}:${l.link_type}`)).toEqual([`people/p${n}>companies/t:works_at`]);
    }
  });
});
