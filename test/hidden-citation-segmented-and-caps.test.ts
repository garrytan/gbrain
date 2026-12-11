/**
 * Segmented and capped citation-scan guards, pinned end to end (PR 11321
 * findings 4, 10, 11, 12). Both engines: one shared PGLite engine created in
 * beforeAll and reset per test, and a per-test isolated PostgreSQL database
 * (test/helpers/persistence-postgres.ts). No source changes.
 *
 *  - Forced-cut tail oracle: an eof tail after a preceding forced cut never
 *    returns a hidden citation digest (the append refusal carries no
 *    current_tail_sha256).
 *  - Always-load fallback masking: the segmented splice declines an
 *    always-loaded page, so the edit takes the inline path, whose citation
 *    masking still applies — the visible edit lands, the hidden citation never
 *    matches and never appears in the diff.
 *  - Bounded long-line scan: the segmented citation scan keeps long-line scan
 *    work and transient line state bounded as pages grow (1-32 MiB, measured
 *    through a String.prototype.split counter restored in `finally`).
 *  - 512-source cap: one remote edit checks at most 512 distinct citation
 *    sources and refuses beyond the cap (proxy-counted engine reads).
 *  - 512-target bound: the bound counts every distinct link target a citation
 *    line names, inline and segmented, so one line of 513 targets is refused
 *    like 513 lines, with no database read (the stored owner speaking for
 *    itself stays exempt).
 *  - Append tail window: the inline append tail does not resolve citations
 *    outside the final 4096 bytes.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { heapStats, memoryUsage as nativeMemoryUsage } from 'bun:jsc';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { WriteAuthority, WriteRequest } from '../src/core/persistence/model.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { hiddenCitationSources, hiddenCitations, prepareSegmentedEditMutation } from '../src/core/persistence/page-edit.ts';
import { writerCannotRead } from '../src/core/persistence/page-visibility.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { initialEntryState } from '../src/core/page-body/entry-state.ts';
import { segmentString } from '../src/core/page-body/segmenter.ts';
import { prepareSegmentedBody, stringRegion } from '../src/core/page-body/ingest.ts';
import { applySegmentedBody } from '../src/core/persistence/segmented-apply.ts';
import { createSegmentedPage } from './helpers/segmented-page.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { testBackends, type TestBackend } from './helpers/test-backends.ts';

const MiB = 1024 * 1024;
const CITED = 'notes/hidden-citation';
const CITATION = `- **2025-06-18** | ${CITED} — hidden-summary`;
let engine: BrainEngine;
let pgliteEngine: PGLiteEngine;
let auth: Record<string, unknown>;
let authority: WriteAuthority;

beforeAll(async () => {
  pgliteEngine = new PGLiteEngine();
  await pgliteEngine.connect({ engine: 'pglite' } as never);
  await pgliteEngine.initSchema();
}, 180_000);

afterAll(async () => {
  if (pgliteEngine) { await disposePersistenceConsumer(pgliteEngine); await pgliteEngine.disconnect(); }
});

/** Per-test data: config, members, the unlisted token and the cited page, on the test's own engine. */
async function setup(): Promise<void> {
  await engine.setConfig('sync.write_through', 'false');
  await engine.setConfig('pages.segmented_storage', 'on');
  for (const id of ['capped-owner', 'capped-unlisted']) await addMember(engine, id);
  await setOwner(engine, 'capped-owner');
  __resetPrivateVisibilityCacheForTests();
  const token = await mintLegacyToken(engine, { name: 'segmented-caps', scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: token.id }, { member: 'capped-unlisted' });
  auth = { token: token.token, principal: { kind: 'legacy_token', id: token.id }, member: { id: 'capped-unlisted', groups: [] }, scopes: ['read', 'write'], sourceId: 'default', allowedSources: ['default'] };
  const [source] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id=$1', ['default']);
  authority = { version: 1, principal: { kind: 'legacy_token', id: token.id }, remote: true, excludePrivate: true,
    sourceId: 'default', sourceIncarnation: source!.incarnation, scopes: ['read', 'write'], operations: null, slugPrefixes: null, autoLinkTrusted: false };
  await engine.putPage(CITED, { type: 'note', title: 'Hidden', compiled_truth: 'Private synthetic content.', timeline: '', frontmatter: { readable_by: ['capped-owner'] } }, { sourceId: 'default' });
}

/**
 * Per-test fixture: fresh per-test data (resetPgliteState on the shared PGLite
 * engine; each PostgreSQL test gets its own isolated database from
 * `isolatedPersistencePostgres`), then the members/owner/pages setup.
 */
async function fixture(kind: TestBackend, run: () => Promise<void>): Promise<void> {
  if (kind === 'postgres') {
    const isolated = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
    engine = isolated.engine;
    try { await setup(); await run(); } finally { await isolated.close(); }
  } else {
    engine = pgliteEngine;
    await resetPgliteState(pgliteEngine);
    await setup();
    await run();
  }
}

async function call(name: string, params: Record<string, unknown>, target: BrainEngine = engine) {
  const out = await dispatchToolCall(target, name, params, { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] } as never);
  const text = out.content.map(part => part.text).join('\n');
  return { isError: out.isError === true, body: JSON.parse(text) as Record<string, unknown> };
}

function digest(text: string) { const bytes = Buffer.from(text); return createHash('sha256').update(bytes.subarray(-4096)).digest('hex'); }

async function request(slug: string, intent: Record<string, unknown>): Promise<WriteRequest> {
  const snapshot = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
  return { id: crypto.randomUUID(), operation: 'edit_page', source_id: 'default', source_incarnation: authority.sourceIncarnation,
    slug, page_id: snapshot.page.id, worktree_id: null, principal_kind: authority.principal.kind, principal_id: authority.principal.id,
    authority, intent: { expected_revision: snapshot.revision, ...intent } } as unknown as WriteRequest;
}

for (const kind of testBackends()) {
  test(`a citation revoked between segmented edit preparation and publication refuses the edit (${kind})`, async () => {
    await fixture(kind, async () => {
      // A second member can read the cited page when the edit is prepared, then loses it.
      await addMember(engine, 'capped-reader');
      const readerToken = await mintLegacyToken(engine, { name: 'segmented-revoked-reader', scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: readerToken.id }, { member: 'capped-reader' });
      const revision = (await engine.readPageSnapshot(CITED, { sourceId: 'default' }))!.revision;
      await engine.putPage(CITED, { type: 'note', title: 'Hidden', compiled_truth: 'Private synthetic content.', timeline: '', frontmatter: { readable_by: ['capped-owner', 'capped-reader'] } }, { sourceId: 'default', expectedRevision: revision });
      const readerAuthority = { ...authority, principal: { kind: 'legacy_token', id: readerToken.id } } as WriteAuthority;
      const slug = 'notes/segmented-revoked-cited';
      const truth = `Intro line\n${'filler line\n'.repeat(120_000)}${CITATION}\n`;
      // Use the actual ingest, not the naive segmented-page helper (its rows carry no entry state, so the splice declines).
      const meta = { type: 'note', title: slug, frontmatter: {} };
      const staged = await prepareSegmentedBody(engine, { slug, sourceId: 'default', live: null, ...meta, tags: [],
        truth: stringRegion(truth), timeline: stringRegion(''), hasTimeline: false, flags: { fence_trust: 'trusted', timeline_fence_trust: 'trusted' },
        declaredBytes: Buffer.byteLength(truth), owner: { kind: 'import', principalKind: 'test', principalId: 'test', baseRevision: null },
        chunking: { quarantined: false, corpusGeneration: null, tier: 'none' } });
      const { pageId: id } = await engine.transaction(tx => applySegmentedBody(tx, { slug, sourceId: 'default', pageId: null, prepared: staged, meta, promotion: false, retireMaxRows: 10_000 }));
      void id;
      const snapshot = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      const row = { ...await (async () => { const r = { id: crypto.randomUUID(), operation: 'edit_page', source_id: 'default',
        source_incarnation: readerAuthority.sourceIncarnation, slug, page_id: snapshot.page.id, worktree_id: null,
        principal_kind: readerAuthority.principal.kind, principal_id: readerAuthority.principal.id, authority: readerAuthority,
        intent: { expected_revision: snapshot.revision, edits: [{ old_text: 'Intro line', new_text: 'Intro edited' }], within: { byte_start: 0, byte_end: 32 } } } as unknown as WriteRequest; return r; })() };
      // Preparation accepts the edit: the writer reads the cited page.
      const prepared = await prepareSegmentedEditMutation(engine, row, snapshot);
      expect(prepared).not.toBeNull();
      expect(prepared!.validate).toBeDefined();
      // The cited page is revoked while the request waits.
      const revoked = (await engine.readPageSnapshot(CITED, { sourceId: 'default' }))!.revision;
      await engine.putPage(CITED, { type: 'note', title: 'Hidden', compiled_truth: 'Private synthetic content.', timeline: '', frontmatter: { readable_by: ['capped-owner'] } }, { sourceId: 'default', expectedRevision: revoked });
      // Publication (validate on the locked snapshot) refuses the edit whole.
      let refusal: string | null = null;
      try { await prepared!.validate!(engine); } catch (error) { refusal = (error as { code?: string }).code ?? String(error); }
      console.log(`SEGMENTED_REVOKED_VALIDATE_${kind}`, JSON.stringify({ refusal }));
      expect(refusal).toBe('edit_protected_span');
      await disposePersistenceConsumer(engine);
    });
  }, 300_000);


  test(`eof tail after a preceding forced cut never returns a hidden citation digest (${kind})`, async () => {
    await fixture(kind, async () => {
      const slug = 'notes/forced-cut-tail';
      const truth = CITATION + 'q'.repeat(MiB + 8192 - Buffer.byteLength(CITATION));
      // Use the actual ingest, not the intentionally naive generic segmented-page helper.
      const actual = segmentString(truth, initialEntryState({ region: 'truth' }), { byteStart: 0, lineStart: 0, fenceTrust: 'trusted', end: 'eof' });
      expect(actual.map(row => [row.bytes.length, row.cutKind])).toEqual([[MiB, 'forced'], [8192, 'eof']]);
      const meta = { type: 'note', title: slug, frontmatter: {} };
      const prepared = await prepareSegmentedBody(engine, { slug, sourceId: 'default', live: null, ...meta, tags: [],
        truth: stringRegion(truth), timeline: stringRegion(''), hasTimeline: false, flags: { fence_trust: 'trusted', timeline_fence_trust: 'trusted' },
        declaredBytes: Buffer.byteLength(truth), owner: { kind: 'import', principalKind: 'test', principalId: 'test', baseRevision: null },
        chunking: { quarantined: false, corpusGeneration: null, tier: 'none' } });
      const { pageId: id } = await engine.transaction(tx => applySegmentedBody(tx, { slug, sourceId: 'default', pageId: null, prepared, meta, promotion: false, retireMaxRows: 10_000 }));
      const rows = await engine.readManifest(id);
      expect(rows.map(row => [row.byteLen, row.cutKind, row.entryState.at])).toEqual([[MiB, 'forced', 'lf'], [8192, 'eof', 'mid']]);
      const out = await call('append_page', { slug, text: 'next', expected_tail_sha256: 'a'.repeat(64), request_id: crypto.randomUUID() });
      await disposePersistenceConsumer(engine);
      expect(out.body.code).toBe('tail_changed');
      expect(JSON.parse(String(out.body.detail)).current_tail_sha256).toBeNull();
    });
  }, 180_000);

  test(`a final line spanning several segment rows after an edit still grades the tail for a reader who can read the citation (${kind})`, async () => {
    await fixture(kind, async () => {
      // A caller whose credential can read the cited page is owed the tail digest; the unlisted caller is not.
      await addMember(engine, 'capped-reader');
      const readerToken = await mintLegacyToken(engine, { name: 'segmented-caps-reader', scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: readerToken.id }, { member: 'capped-reader' });
      const readerAuth = { token: readerToken.token, principal: { kind: 'legacy_token', id: readerToken.id }, member: { id: 'capped-reader', groups: [] }, scopes: ['read', 'write'], sourceId: 'default', allowedSources: ['default'] };
      const revision = (await engine.readPageSnapshot(CITED, { sourceId: 'default' }))!.revision;
      await engine.putPage(CITED, { type: 'note', title: 'Hidden', compiled_truth: 'Private synthetic content.', timeline: '', frontmatter: { readable_by: ['capped-owner', 'capped-reader'] } }, { sourceId: 'default', expectedRevision: revision });
      // The page ends in one giant continuation line under the citation block; an edit splices a new generation whose
      // last rows re-cut that line, so the tail's earliest rows begin mid-line and the row before them is mid-line too.
      const citation = `- **2025-06-18** | ${CITED} — hiddenword\n  private-detail`;
      const slug = 'notes/three-row-tail';
      await createSegmentedPage(engine, { slug, truth: `# Parent\n\npublicword xy\n\n## Citation\n\n${citation}\n  ${'continuationword '.repeat(200_000)}`, meta: { type: 'person', title: 'Three-row tail', frontmatter: { valid_from: '2025-01-01' } } });
      const readerCall = async (name: string, params: Record<string, unknown>) => {
        const out = await dispatchToolCall(engine, name, params, { remote: true, transport: 'http', auth: readerAuth, sourceId: 'default', takesHoldersAllowList: ['world'] } as never);
        return { isError: out.isError === true, body: JSON.parse(out.content.map(part => part.text).join('\n')) as Record<string, unknown> };
      };
      const before = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
      const edit = await readerCall('edit_page', { slug, expected_revision: before, edits: [{ old_text: 'publicword', new_text: 'publicword-reader' }], request_id: crypto.randomUUID() });
      expect(edit.isError).toBe(false);
      // The spliced generation's tail rows begin mid-line, two or more in a row.
      const snapshot = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      const rows = await engine.readManifest(Number(snapshot.page.id));
      console.log('TAIL_ROWS_DEBUG', JSON.stringify(rows.slice(-5).map(row => [row.byteLen, row.cutKind, row.entryState?.at ?? null])));
      // The tail's earliest row begins mid-line and the row before it is mid-line too: the giant line spans three rows.
      expect(rows.at(-1)?.entryState?.at).toBe('mid');
      expect(rows.at(-2)?.entryState?.at).toBe('mid');
      // The reader's wrong-guess append is refused tail_changed WITH the digest (the whole giant line classifies).
      const readerOut = await readerCall('append_page', { slug, text: 'next', expected_tail_sha256: 'a'.repeat(64), request_id: crypto.randomUUID() });
      await disposePersistenceConsumer(engine);
      expect(readerOut.body.code).toBe('tail_changed');
      expect(JSON.parse(String(readerOut.body.detail)).current_tail_sha256).toEqual(expect.stringMatching(/^[0-9a-f]{64}$/));
      // The unlisted caller's wrong-guess append stays fail-closed: no digest.
      const unlisted = await call('append_page', { slug, text: 'next', expected_tail_sha256: 'a'.repeat(64), request_id: crypto.randomUUID() });
      expect(unlisted.body.code).toBe('tail_changed');
      expect(JSON.parse(String(unlisted.body.detail)).current_tail_sha256).toBeNull();
    });
  }, 180_000);

  test(`the always-loaded segmented fallback still masks a hidden citation (${kind})`, async () => {
    await fixture(kind, async () => {
      const slug = 'notes/always-load-fallback';
      const truth = `Visible intro\n${'filler line\n'.repeat(100_000)}${CITATION}\n`;
      await createSegmentedPage(engine, { slug, truth, meta: { frontmatter: { always_load: true } } });
      const before = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      const out = await call('edit_page', { slug, expected_revision: before.revision, edits: [{ old_text: 'Visible intro', new_text: 'Changed intro' }], request_id: crypto.randomUUID() });
      const after = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      // The segmented splice declines an always-loaded page, so the edit takes the inline path, whose citation masking
      // still applies: the visible edit lands, the hidden citation never matches and never appears in the diff.
      expect([out.isError, out.body.code]).toEqual([false, undefined]);
      expect(after.revision).not.toBe(before.revision);
      const quote = await call('edit_page', { slug, expected_revision: after.revision, edits: [{ old_text: 'hidden-summary', new_text: 'x' }], request_id: crypto.randomUUID() });
      expect([quote.isError, quote.body.code]).toEqual([true, 'edit_no_match']);
      expect(JSON.stringify(out.body)).not.toContain('hidden-summary');
      expect(JSON.stringify(out.body)).not.toContain(String(CITATION));
      await disposePersistenceConsumer(engine);
    });
  }, 180_000);

  test(`segmented citation scan keeps long-line scan work and transient line state bounded (${kind})`, async () => {
    await fixture(kind, async () => {
      const measured: Array<Record<string, number>> = [];
      const stop = new Error('stop after citation scanner, before edit matching');
      for (const mib of [1, 2, 4, 8, 16, 32]) {
        const slug = `notes/long-line-${mib}`;
        const truth = `long-line-probe:${'q'.repeat(mib * MiB - 17)}\n- **2025-06-18** | notes/scan-stop — stop`;
        await createSegmentedPage(engine, { slug, truth });
        const row = await request(slug, { edits: [{ old_text: 'long', new_text: 'LONG' }], within: { byte_start: 0, byte_end: 32 } });
        const snapshot = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
        Bun.gc(true);
        const startMemory = heapStats().extraMemorySize, startRss = nativeMemoryUsage().current;
        let maxMemory = startMemory, maxRss = startRss, splitChars = 0, maxLineChars = 0, segmentBytes = 0;
        const sampleMemory = () => { maxMemory = Math.max(maxMemory, heapStats().extraMemorySize); maxRss = Math.max(maxRss, nativeMemoryUsage().current); };
        const original = String.prototype.split;
        String.prototype.split = function (this: string, separator: string | RegExp, limit?: number) {
          const text = String(this);
          if (separator === '\n' && text.startsWith('long-line-probe:')) {
            splitChars += text.length;
            maxLineChars = Math.max(maxLineChars, text.length);
            sampleMemory();
          }
          return (original as unknown as { call: (thisArg: string, sep: string | RegExp, limit?: number) => string[] }).call(text, separator, limit);
        } as typeof original;
        const target = new Proxy(engine, { get(db, key) {
          if (key === 'resolveSlugWithAlias') return async () => { sampleMemory(); throw stop; };
          if (key === 'readSegmentTexts') return async (...args: Parameters<BrainEngine['readSegmentTexts']>) => {
            const result = await db.readSegmentTexts(...args);
            for (const text of result.values()) segmentBytes += text.length;
            return result;
          };
          const value = Reflect.get(db, key, db); return typeof value === 'function' ? value.bind(db) : value;
        } });
        const start = performance.now();
        let stopped = false;
        try { await prepareSegmentedEditMutation(target, row, snapshot); } catch (error) { if (error !== stop) throw error; stopped = true; }
        finally { String.prototype.split = original; }
        expect(stopped).toBe(true);
        const sample = { mib, ms: performance.now() - start, splitChars, maxLineChars, segmentBytes, externalMemoryGrowth: maxMemory - startMemory, rssGrowth: maxRss - startRss };
        measured.push(sample);
        console.log('LONG_LINE_SAMPLE', JSON.stringify(sample));
      }
      // A streaming scanner should not rescan a page-sized unfinished line once per row.
      const largest = measured.at(-1)!;
      expect(largest.splitChars).toBeLessThanOrEqual(largest.mib! * MiB * 4);
      expect(largest.maxLineChars).toBeLessThanOrEqual(2 * MiB);
    });
  }, 240_000);

  test(`one remote edit checks at most 512 distinct citation sources, refusing beyond the cap (${kind})`, async () => {
    await fixture(kind, async () => {
      const results: Array<Record<string, number | string>> = [];
      for (const count of [100, 512, 513]) {
        const body = Array.from({ length: count }, (_, i) => `- **2025-06-18** | notes/synthetic-${i} — summary`).join('\n');
        let aliases = 0, visibility = 0, active = 0, maxActive = 0;
        const target = new Proxy(engine, { get(db, key) {
          if (key === 'resolveSlugWithAlias' || key === 'readWriteVisibilityProbe') return async (...args: unknown[]) => {
            if (key === 'resolveSlugWithAlias') aliases++; else visibility++;
            active++; maxActive = Math.max(maxActive, active);
            try { return await (db[key] as (...args: unknown[]) => Promise<unknown>).apply(db, args); } finally { active--; }
          };
          const value = Reflect.get(db, key, db); return typeof value === 'function' ? value.bind(db) : value;
        } });
        let refusal: string | null = null;
        try { await hiddenCitationSources(target, authority, body, 'notes/parent-cap'); }
        catch (error) { refusal = (error as { code?: string }).code ?? String(error); }
        const sample = { count, aliases, visibility, maxActive, refusal: refusal ?? 'none' };
        results.push(sample); console.log('CITATION_CAP_SAMPLE', JSON.stringify(sample));
        if (count <= 512) {
          expect(refusal).toBeNull();
          // The carbon fix batch moved writerCannotRead from the write-visibility probe to the writer's own read
          // policy (page-edit.ts), so a citation resolves through resolveSlugWithAlias alone: aliases still run
          // once per distinct source and never concurrently, and the probe no longer runs at all.
          expect([aliases, visibility, maxActive]).toEqual([count, 0, 1]);
        } else {
          expect(refusal).toBe('edit_citation_limit');
          expect(aliases).toBe(0);
        }
      }
    });
  }, 240_000);

  test(`the 512 bound counts every link a citation names, inline and segmented, one line or many (${kind})`, async () => {
    await fixture(kind, async () => {
      // /ship r3 (EMBER-11321-ship3 A1): one citation line can name many pages, so the bound counts links, not lines.
      const ownerToken = await mintLegacyToken(engine, { name: 'capped-owner-self', scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: ownerToken.id }, { member: 'capped-owner' });
      const owner = { ...authority, principal: { kind: 'legacy_token', id: ownerToken.id } } as WriteAuthority;
      const lines = (links: number, perLine: number) => Array.from({ length: Math.ceil(links / perLine) }, (_, line) =>
        `- **2025-06-18** | ${Array.from({ length: Math.min(perLine, links - line * perLine) }, (_, i) => `[[c/${line * perLine + i}]]`).join(' ')} — summary`).join('\n');
      const { splicePage } = await import('../src/core/page-body/splice.ts');
      const { assertSegmentedCitationsReadable } = await import('../src/core/persistence/page-edit.ts');
      const cases: Array<[string, number, number, WriteAuthority, boolean]> = [
        ['one line of 513', 513, 513, authority, true], ['one line of 2048', 2048, 2048, authority, true], ['513 over 171 lines', 513, 3, authority, true],
        ['one line of 512', 512, 512, authority, false], ['512 over 128 lines', 512, 4, authority, false],
        ['owner, one line of 513', 513, 513, owner, false], ['owner, 513 over 171 lines', 513, 3, owner, false],
      ];
      // Readable cited pages: a missing one reads as unreadable, which would refuse the segmented edit before the bound.
      for (let i = 0; i < 513; i++) await engine.putPage(`c/${i}`, { type: 'note', title: `c ${i}`, compiled_truth: 'Public.', timeline: '', frontmatter: {} }, { sourceId: 'default' });
      let n = 0;
      const got: unknown[] = [], want: unknown[] = [], reads: Array<{ name: string; path: string; raw: number; refused: boolean }> = [];
      for (const [name, links, perLine, writer, refused] of cases) for (const path of ['inline', 'segmented'] as const) {
        const body = `Cap probe intro\n${lines(links, perLine)}\n`;
        let aliases = 0, raw = 0;
        const target = new Proxy(engine, { get(db, key) {
          if (key === 'resolveSlugWithAlias') return async (...args: unknown[]) => { aliases++; return (db.resolveSlugWithAlias as (...a: unknown[]) => Promise<string>).apply(db, args); };
          if (key === 'executeRaw') return async (...args: unknown[]) => { raw++; return (db.executeRaw as (...a: unknown[]) => Promise<unknown>).apply(db, args); };
          const value = Reflect.get(db, key, db); return typeof value === 'function' ? value.bind(db) : value;
        } });
        let refusal: string | null = null;
        try {
          if (path === 'inline') await hiddenCitationSources(target, writer, body, 'notes/parent-cap');
          else {
            const slug = `notes/cap-segmented-${n++}`;
            await createSegmentedPage(engine, { slug, truth: body });
            const page = await splicePage(engine, (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.page.id!);
            await assertSegmentedCitationsReadable(target, writer, page!, slug);
          }
        } catch (error) { refusal = (error as { code?: string }).code ?? String(error); }
        console.log('CITATION_LINK_CAP_SAMPLE', JSON.stringify({ name, path, aliases, raw, refusal: refusal ?? 'none' }));
        // Refused cases spend at most 512 alias lookups before the refusal; a passing case resolves each link once.
        // Carbon r16 NOTE 2: a refused single line is charged before any lookup, so it reads nothing at all.
        const singleLine = name === 'one line of 513' || name === 'one line of 2048';
        got.push({ name, path, refusal: refusal ?? 'none', lookupsWithinBound: aliases <= (refused ? 512 : links), ...(singleLine ? { aliases, raw } : {}) });
        want.push({ name, path, refusal: refused ? 'edit_citation_limit' : 'none', lookupsWithinBound: true, ...(singleLine ? { aliases: 0, raw: 0 } : {}) });
        reads.push({ name, path, raw, refused });
      }
      // A refused scan reads the database no more than the full 512-link scan on its path: no link past the bound is looked up.
      const full = (path: string) => reads.find(r => r.name === 'one line of 512' && r.path === path)!.raw;
      expect(reads.filter(r => r.refused && r.raw > full(r.path))).toEqual([]);
      expect(got).toEqual(want);
    });
  }, 240_000);

  test(`a segmented region join separates a timeline bullet from an unterminated truth line (${kind})`, async () => {
    await fixture(kind, async () => {
      // The truth's last row has no trailing newline; without a separator the timeline's first bullet merges into
      // that line and the hidden block is never recognized.
      const slug = 'notes/region-join';
      await createSegmentedPage(engine, { slug, truth: 'Trailing truth with no newline', timeline: `${CITATION}\n` });
      const { segmentedHiddenCitationLineTexts } = await import('../src/core/persistence/segmented-citation-lines.ts');
      const lines = await segmentedHiddenCitationLineTexts(engine, 'default',
        { id: (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.page.id!, generation: 1 }, async () => true);
      console.log(`REGION_JOIN_${kind}`, JSON.stringify({ recognized: lines.size > 0 }));
      expect(lines.size).toBeGreaterThan(0);
      expect([...lines].some(line => line.includes('hidden-summary'))).toBe(true);
    });
  }, 180_000);

  test(`a segmented scan still classifies a citation bullet cut at the carry boundary (${kind})`, async () => {
    await fixture(kind, async () => {
      // One physical line: filler, then a dated bullet whose header the 4096-char carry head cuts mid-date, then
      // a MiB tail. The bullet's source must still be resolved, so a writer who cannot read the cited page is
      // refused whole and a writer who can still edits.
      await addMember(engine, 'capped-reader');
      const readerToken = await mintLegacyToken(engine, { name: 'boundary-reader', scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: readerToken.id }, { member: 'capped-reader' });
      const revision = (await engine.readPageSnapshot(CITED, { sourceId: 'default' }))!.revision;
      await engine.putPage(CITED, { type: 'note', title: 'Hidden', compiled_truth: 'Private synthetic content.', timeline: '', frontmatter: { readable_by: ['capped-owner', 'capped-reader'] } }, { sourceId: 'default', expectedRevision: revision });
      const slug = 'notes/carry-boundary';
      const line = 'a'.repeat(4085) + `${CITATION} — boundary-summary ` + 'x'.repeat(MiB);
      const truth = `Intro line\n${line}`;
      const meta = { type: 'note', title: slug, frontmatter: {} };
      const staged = await prepareSegmentedBody(engine, { slug, sourceId: 'default', live: null, ...meta, tags: [],
        truth: stringRegion(truth), timeline: stringRegion(''), hasTimeline: false, flags: { fence_trust: 'trusted', timeline_fence_trust: 'trusted' },
        declaredBytes: Buffer.byteLength(truth), owner: { kind: 'import', principalKind: 'test', principalId: 'test', baseRevision: null },
        chunking: { quarantined: false, corpusGeneration: null, tier: 'none' } });
      await engine.transaction(tx => applySegmentedBody(tx, { slug, sourceId: 'default', pageId: null, prepared: staged, meta, promotion: false, retireMaxRows: 10_000 }));
      const remote = (a: Record<string, unknown>) => ({ remote: true, transport: 'http', auth: a, sourceId: 'default', takesHoldersAllowList: ['world'] }) as never;
      const call = async (a: Record<string, unknown>) => {
        const out = await dispatchToolCall(engine, 'edit_page', { slug, expected_revision: (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision, edits: [{ old_text: 'Intro line', new_text: 'Intro edited' }], within: { byte_start: 0, byte_end: 32 }, request_id: crypto.randomUUID() }, remote(a));
        return { isError: out.isError === true, body: JSON.parse(out.content.map(part => part.text).join('\n')) as Record<string, unknown> };
      };
      const readerAuth = { token: readerToken.token, principal: { kind: 'legacy_token', id: readerToken.id }, member: { id: 'capped-reader', groups: [] }, scopes: ['read', 'write'], sourceId: 'default', allowedSources: ['default'] };
      const refused = await call(auth);
      console.log(`CARRY_BOUNDARY_${kind}`, JSON.stringify({ refused: [refused.isError, refused.body.code] }));
      expect([refused.isError, refused.body.code]).toEqual([true, 'edit_protected_span']);
      const allowed = await call(readerAuth);
      expect([allowed.isError, allowed.body.code]).toEqual([false, undefined]);
    });
  }, 300_000);

  test(`inline append tail does not resolve citations outside the final 4096 bytes (${kind})`, async () => {
    await fixture(kind, async () => {
      const slug = 'notes/tail-scope';
      const body = Array.from({ length: 100 }, (_, i) => `- **2025-06-18** | notes/far-${i} — summary`).join('\n') + '\n' + 'Visible tail.\n'.repeat(400);
      await engine.putPage(slug, { type: 'note', title: 'Tail scope', compiled_truth: body, timeline: '', frontmatter: {} }, { sourceId: 'default' });
      let aliases = 0;
      const target = new Proxy(engine, { get(db, key) {
        if (key === 'resolveSlugWithAlias') return async (...args: Parameters<BrainEngine['resolveSlugWithAlias']>) => { if (args[0].startsWith('notes/far-')) aliases++; return db.resolveSlugWithAlias(...args); };
        const value = Reflect.get(db, key, db); return typeof value === 'function' ? value.bind(db) : value;
      } });
      const start = performance.now();
      const out = await call('append_page', { slug, text: 'next', expected_tail_sha256: 'a'.repeat(64), request_id: crypto.randomUUID() }, target);
      await disposePersistenceConsumer(target);
      expect(out.body.code).toBe('tail_changed');
      expect(aliases).toBe(0);
    });
  }, 180_000);

  test(`a segmented scan still classifies a citation bullet cut exactly after its pipe (${kind})`, async () => {
    await fixture(kind, async () => {
      // The 4096-char carry head ends right after the bullet's pipe: the full line regex needs a character past
      // the separator and the mid-header opener needs a pipe-free line, so only a separator-cut branch keeps the
      // remainder (the source's bytes) attached. Without it the whole-page citation guard never fires and a
      // writer who cannot read the cited page edits (and probes) the hidden bytes. The bullet sits at a line
      // start (leading spaces, as the full-line regex anchors it): a bullet mid-line is not a citation there,
      // so it opens no cut here either.
      await addMember(engine, 'capped-reader');
      const readerToken = await mintLegacyToken(engine, { name: 'pipe-cut-reader', scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: readerToken.id }, { member: 'capped-reader' });
      const revision = (await engine.readPageSnapshot(CITED, { sourceId: 'default' }))!.revision;
      await engine.putPage(CITED, { type: 'note', title: 'Hidden', compiled_truth: 'Private synthetic content.', timeline: '', frontmatter: { readable_by: ['capped-owner', 'capped-reader'] } }, { sourceId: 'default', expectedRevision: revision });
      const slug = 'notes/pipe-cut-boundary';
      const line = ' '.repeat(4078) + '- **2024-01-01** |' + ` ${CITED} — hidden-summary ` + 'x'.repeat(MiB);
      const truth = `Intro line\n${line}`;
      const meta = { type: 'note', title: slug, frontmatter: {} };
      const staged = await prepareSegmentedBody(engine, { slug, sourceId: 'default', live: null, ...meta, tags: [],
        truth: stringRegion(truth), timeline: stringRegion(''), hasTimeline: false, flags: { fence_trust: 'trusted', timeline_fence_trust: 'trusted' },
        declaredBytes: Buffer.byteLength(truth), owner: { kind: 'import', principalKind: 'test', principalId: 'test', baseRevision: null },
        chunking: { quarantined: false, corpusGeneration: null, tier: 'none' } });
      await engine.transaction(tx => applySegmentedBody(tx, { slug, sourceId: 'default', pageId: null, prepared: staged, meta, promotion: false, retireMaxRows: 10_000 }));
      const remote = (a: Record<string, unknown>) => ({ remote: true, transport: 'http', auth: a, sourceId: 'default', takesHoldersAllowList: ['world'] }) as never;
      const editCall = async (a: Record<string, unknown>) => {
        const out = await dispatchToolCall(engine, 'edit_page', { slug, expected_revision: (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision, edits: [{ old_text: 'Intro line', new_text: 'Intro edited' }], within: { byte_start: 0, byte_end: 32 }, request_id: crypto.randomUUID() }, remote(a));
        return { isError: out.isError === true, body: JSON.parse(out.content.map(part => part.text).join('\n')) as Record<string, unknown> };
      };
      const readerAuth = { token: readerToken.token, principal: { kind: 'legacy_token', id: readerToken.id }, member: { id: 'capped-reader', groups: [] }, scopes: ['read', 'write'], sourceId: 'default', allowedSources: ['default'] };
      const refused = await editCall(auth);
      console.log(`PIPE_CUT_${kind}`, JSON.stringify({ refused: [refused.isError, refused.body.code] }));
      expect([refused.isError, refused.body.code]).toEqual([true, 'edit_protected_span']);
      const allowed = await editCall(readerAuth);
      expect([allowed.isError, allowed.body.code]).toEqual([false, undefined]);
    });
  }, 300_000);

  test(`get_page body:'none' withholds a segmented tail digest its hidden citation guards (${kind})`, async () => {
    await fixture(kind, async () => {
      // The segmented digest path carries the same withholding rule as the inline one: the tail cites a page the
      // unlisted caller cannot read, so its hash is a guessing oracle there too. A reader who can read the cited
      // page keeps the digest.
      const slug = 'notes/segmented-tail-hidden';
      const truth = `Intro.\n${'filler line\n'.repeat(120_000)}**2026-12-01** | ${CITED} — hidden-summary\n  tail-continuation`;
      await createSegmentedPage(engine, { slug, truth, meta: { type: 'note', title: 'Segmented tail', frontmatter: {} } });
      const out = await dispatchToolCall(engine, 'get_page', { slug, body: 'none' }, { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] } as never);
      expect(out.isError === true).toBe(false);
      const body = JSON.parse(String(out.content[0]!.text)) as Record<string, unknown>;
      expect((body.size as Record<string, unknown> | undefined)?.tail_sha256).toBeUndefined();
      const readerToken = await mintLegacyToken(engine, { name: 'segmented-tail-reader', scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: readerToken.id }, { member: 'capped-owner' });
      const readerAuth = { token: readerToken.token, principal: { kind: 'legacy_token', id: readerToken.id }, member: { id: 'capped-owner', groups: [] }, scopes: ['read', 'write'], sourceId: 'default', allowedSources: ['default'] };
      const readerOut = await dispatchToolCall(engine, 'get_page', { slug, body: 'none' }, { remote: true, transport: 'http', auth: readerAuth, sourceId: 'default', takesHoldersAllowList: ['world'] } as never);
      const readerBody = JSON.parse(String(readerOut.content[0]!.text)) as Record<string, unknown>;
      expect(String((readerBody.size as Record<string, unknown> | undefined)?.tail_sha256)).toMatch(/^[0-9a-f]{64}$/);
    });
  }, 180_000);
}
