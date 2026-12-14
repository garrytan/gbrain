/**
 * The local `--as <member>` preview (remote false with applyRemoteReadPolicy)
 * must answer every body surface through the same hidden-citation filter a
 * remote reader gets: the timeline filter already honored the flag, but the
 * body surfaces (get_page, get_chunks, as_of, known_as_of, get_versions)
 * and the search surfaces (search, query, recall), with a segmented page's
 * partial and as_of reads, gated on ctx.remote alone and returned the raw
 * stored text. Every caller who can read both pages keeps the exact current
 * bytes.
 *
 * Seams: the op handlers run under the same composition src/cli/main.ts builds
 * for `--as` (withCallerAccess around the handler, ctx carrying
 * accessIdentity + applyRemoteReadPolicy), PGLite always, Postgres when
 * DATABASE_URL is set, and the Rust engine (which answers only this trusted
 * local caller) when GBRAIN_TEST_RUST_ARM is set.
 */
import { beforeAll, afterAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { addMember, memberIdentity } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { operationsByName } from '../src/core/operations.ts';
import { withCallerAccess, __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { enableBeliefLedger } from '../src/core/belief/coverage.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { importSegmented } from './helpers/segmented-privacy-fixture.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { openRustEngine } from '../src/core/rust-engine.ts';
import { loadRustArmAddon, rustArmRequested } from './engine-parity/rust-arm.ts';
import { markComparisonOnlyEngine, seedInto } from './helpers/shadow-seed-fixture.ts';

const OWNER = 'owner-example';
const UNLISTED = 'unlisted-example';
const HIDDEN = 'notes/preview-private';
const PARENT = 'people/preview-citation-parent';
const CLEAN = 'notes/preview-clean';
const SECRET = 'canary-preview-secret';
const DETAIL = 'canary-preview-detail';
const CONTROL = 'canary-preview-control';
const CLEAN_TEXT = 'clean page public prose only';
const CITATION = `- **2025-06-18** | ${HIDDEN} — ${SECRET}\n  ${DETAIL}`;
const SEGMENTED = 'people/preview-segmented-parent';
const SEGMENTED_CONTENT = `---\ntitle: Preview segmented parent\ntype: person\nvalid_from: 2025-06-18\n---\n# Segmented parent\n\n${CONTROL}\n\n${CITATION}\n\n## Rest\n\n${('Segmented filler prose line. '.repeat(40) + '\n\n').repeat(1400)}`;

for (const kind of testBackends()) {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  // The Rust engine answers only the trusted local caller, so the --as preview reaches it. It is a copy seeded from the
  // PGLite primary (the shadow seed reads a PGLite primary); the Postgres arm checks the SQL half only.
  let rust: BrainEngine | undefined;
  let rustDir: string | undefined;
  /** The engines a surface test runs on: this backend, and the Rust copy where it was seeded. */
  const targets = (): Array<[string, BrainEngine]> => [[kind, engine], ...(rust ? [['rust', rust] as [string, BrainEngine]] : [])];
  let recordedAt: string;

  /** The `--as <member>` read composition: ctx carries the flag, the caller access carries the identity. */
  const asPreview = async (name: string, params: Record<string, unknown>, sourceId = 'default', on: BrainEngine = engine): Promise<unknown> => {
    const identity = (await memberIdentity(engine, UNLISTED)).identity;
    const ctx = {
      engine: on, sourceId, remote: false, dryRun: false,
      config: { engine: engine.kind, embedding_disabled: true } as never,
      logger: { info() {}, warn() {}, error() {} } as never,
      accessIdentity: identity, applyRemoteReadPolicy: true,
    } as unknown as OperationContext;
    const handler = operationsByName[name]!.handler;
    return withCallerAccess({
      identity, applyRemoteReadPolicy: true, hidePrivate: true, owner: false, lineage: false,
      ownerReadsRestricted: false, audienceKindMembers: [], labelledOnly: false, privateReadableSources: [],
    }, () => handler(ctx, params));
  };
  const localOwner = async (name: string, params: Record<string, unknown>, on: BrainEngine = engine): Promise<unknown> => {
    const ctx = {
      engine: on, sourceId: 'default', remote: false, dryRun: false,
      config: { engine: engine.kind, embedding_disabled: true } as never,
      logger: { info() {}, warn() {}, error() {} } as never,
    } as unknown as OperationContext;
    return operationsByName[name]!.handler(ctx, params);
  };
  const text = (v: unknown): string => JSON.stringify(v);
  /** The owner's answer through the same surface, or its refusal's code (the Rust engine does not serve every member). */
  const ownerOutcome = async (name: string, params: Record<string, unknown>, on: BrainEngine) => {
    try { return { code: null as string | null, text: text(await localOwner(name, params, on)) }; }
    catch (e) { return { code: (e as { code?: string }).code ?? String(e), text: '' }; }
  };
  /**
   * One engine's outcome for a surface. Where the Rust engine does not serve the surface (it refuses the owner too,
   * engine_capability_missing), the preview must be refused the same way and leak nothing; where it serves it, it must
   * answer as the SQL engines do.
   */
  const surfaceOutcome = async (on: string, target: BrainEngine, name: string, params: Record<string, unknown>, expectedCode: string | null) => {
    const preview = await previewOutcome(name, params, target);
    const owner = await ownerOutcome(name, params, target);
    const unserved = on === 'rust' && owner.code === 'engine_capability_missing';
    return { on, code: unserved ? (preview.code === 'engine_capability_missing' ? expectedCode : preview.code) : preview.code,
      leak: preview.text.includes(SECRET) || preview.text.includes(DETAIL), owner: unserved || owner.text.includes(SECRET) };
  };
  /** The preview's answer, or its refusal's code: a refusal is a correct answer, a leak never is. */
  const previewOutcome = async (name: string, params: Record<string, unknown>, on: BrainEngine = engine) => {
    try { return { code: null, text: text(await asPreview(name, params, 'default', on)) }; }
    catch (e) { return { code: (e as { code?: string }).code ?? String(e), text: String((e as Error).message ?? e) }; }
  };

  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const e = new PGLiteEngine(); await e.connect({ engine: 'pglite' } as never); await e.initSchema(); engine = e; close = () => e.disconnect(); }
    await addMember(engine, OWNER);
    await addMember(engine, UNLISTED);
    await setOwner(engine, OWNER);
    __resetPrivateVisibilityCacheForTests();

    await engine.putPage(HIDDEN, {
      type: 'note', title: 'Private citation source', compiled_truth: 'The source is private.', timeline: '',
      frontmatter: { readable_by: [OWNER, 'reader-example'] },
    }, { sourceId: 'default' });
    await engine.putPage(PARENT, {
      type: 'person', title: 'Preview citation parent',
      compiled_truth: `# Public heading\n\n${CONTROL}\n\n## Citation section\n\n${CITATION}`,
      timeline: '', frontmatter: { valid_from: '2025-06-18' }, effective_date: new Date('2025-06-18T00:00:00.000Z'), effective_date_source: 'date',
    }, { sourceId: 'default' });
    await engine.createVersion(PARENT, { sourceId: 'default' });
    // Chunk rows are installed explicitly (as the read-surfaces suite does): the projection
    // pipeline does not auto-chunk a test-seeded page.
    await installFixtureChunks(engine, PARENT, [
      { chunk_index: 0, chunk_text: `# Public heading\n\n${CONTROL}\n\n## Citation section\n\n${CITATION}`, chunk_source: 'compiled_truth', token_count: 40 },
    ]);
    const segmentedId = await importSegmented(engine, SEGMENTED, SEGMENTED_CONTENT);
    const [{ count }] = await engine.executeRaw<{ count: number }>('SELECT count(*)::int AS count FROM page_body_manifest WHERE page_id=$1 AND staging_id IS NULL', [segmentedId]);
    expect(Number(count)).toBeGreaterThan(1);
    await engine.putPage(CLEAN, {
      type: 'note', title: 'Clean page', compiled_truth: `# Clean heading\n\n${CLEAN_TEXT}`, timeline: '', frontmatter: {},
    }, { sourceId: 'default' });
    // Recorded time (known_as_of) answers from the belief ledger; enable it on the source, then
    // pin an instant after the page's baseline event for the read below.
    await enableBeliefLedger(engine, 'default');
    await new Promise(resolve => setTimeout(resolve, 50));
    const [row] = await engine.executeRaw<{ t: string }>(
      `SELECT date_trunc('milliseconds', clock_timestamp())::text AS t`);
    recordedAt = new Date(row!.t).toISOString();
    if (rustArmRequested() && kind === 'pglite') {
      const addon = await loadRustArmAddon();
      rustDir = mkdtempSync('/var/tmp/gbrain-member-preview-');
      const { storePath } = await seedInto(engine, addon, rustDir, kind);
      rust = openRustEngine({ addon, databasePath: storePath });
      await rust.connect({ engine: 'pglite', database_path: storePath } as never);
      markComparisonOnlyEngine(rust);
    }
  }, 180_000);
  afterAll(async () => { await rust?.disconnect(); await close(); if (rustDir) rmSync(rustDir, { recursive: true, force: true }); });

  test(`member preview get_page filters hidden citation text (${kind})`, async () => {
    const preview = await asPreview('get_page', { slug: PARENT, include_content: true });
    expect(text(preview)).not.toContain(SECRET);
    expect(text(preview)).not.toContain(DETAIL);
    // Trusted local keeps the exact current bytes (reads both pages).
    const owner = await localOwner('get_page', { slug: PARENT, include_content: true });
    expect(text(owner)).toContain(SECRET);
  }, 180_000);

  test(`member preview get_chunks filters hidden citation text (${kind})`, async () => {
    const preview = await asPreview('get_chunks', { slug: PARENT });
    expect(text(preview)).not.toContain(SECRET);
    expect(text(preview)).not.toContain(DETAIL);
  }, 180_000);

  test(`member preview as_of filters hidden citation text (${kind})`, async () => {
    const preview = await asPreview('get_page', { slug: PARENT, as_of: '2025-06-18' });
    expect(text(preview)).not.toContain(SECRET);
    expect(text(preview)).not.toContain(DETAIL);
  }, 180_000);

  test(`member preview get_versions include_body filters hidden citation text (${kind})`, async () => {
    const preview = await asPreview('get_versions', { slug: PARENT, include_body: true });
    expect(text(preview)).not.toContain(SECRET);
    expect(text(preview)).not.toContain(DETAIL);
  }, 180_000);

  test(`member preview known_as_of filters hidden citation text (${kind})`, async () => {
    const preview = await asPreview('get_page', { slug: PARENT, known_as_of: recordedAt });
    expect(text(preview)).not.toContain(SECRET);
    expect(text(preview)).not.toContain(DETAIL);
  }, 180_000);

  test(`member preview keeps a clean page's bytes and local owner's bytes (${kind})`, async () => {
    const preview = await asPreview('get_page', { slug: CLEAN, include_content: true });
    expect(text(preview)).toContain(CLEAN_TEXT);
    const owner = await localOwner('get_page', { slug: CLEAN, include_content: true });
    expect(text(owner)).toContain(CLEAN_TEXT);
  }, 180_000);

  for (const [name, params] of [
    ['search', { query: 'canary preview control' }],
    ['query', { query: 'canary preview control' }],
    ['recall', { query: 'canary preview control' }],
  ] as const) {
    test(`member preview ${name} filters hidden citation text (${kind})`, async () => {
      // The owner sees the citation through the same surface, so the preview's answer is a filter, not an empty miss.
      const seen = await Promise.all(targets().map(([on, target]) => surfaceOutcome(on, target, name, params, null)));
      expect(seen).toEqual(targets().map(([on]) => ({ on, code: null, leak: false, owner: true })));
    }, 180_000);
  }

  test(`member preview get_versions known_as_of diff filters hidden citation text (${kind})`, async () => {
    const params = { slug: PARENT, known_as_of: recordedAt, diff: true };
    const seen = await Promise.all(targets().map(([on, target]) => surfaceOutcome(on, target, 'get_versions', params, null)));
    expect(seen).toEqual(targets().map(([on]) => ({ on, code: null, leak: false, owner: true })));
  }, 180_000);

  for (const [label, params] of [
    ['partial read', { slug: SEGMENTED, lines: { from: 1, count: 40 } }],
    ['as_of read', { slug: SEGMENTED, as_of: '2025-06-20' }],
  ] as const) {
    test(`member preview segmented ${label} is refused, never leaked (${kind})`, async () => {
      const seen = await Promise.all(targets().map(([on, target]) => surfaceOutcome(on, target, 'get_page', params, 'segmented_page_owner_only')));
      expect(seen).toEqual(targets().map(([on]) => ({ on, code: 'segmented_page_owner_only', leak: false, owner: true })));
    }, 180_000);
  }

  // The Rust arm's proof for the rust-addon-required lane: this block runs only where the Rust copy was asked for and
  // seeded (the PGLite primary), and it fails when the copy is missing rather than passing on the SQL engine alone.
  describe.skipIf(!rustArmRequested() || kind !== 'pglite')('member preview citation gates (rust)', () => {
    test('the Rust copy is seeded and every served surface filters the hidden citation on it', async () => {
      expect(rust, 'the Rust copy was not seeded').toBeDefined();
      for (const [name, params] of [
        ['search', { query: 'canary preview control' }],
        ['query', { query: 'canary preview control' }],
        ['recall', { query: 'canary preview control' }],
        ['get_versions', { slug: PARENT, known_as_of: recordedAt, diff: true }],
      ] as const) {
        expect(await surfaceOutcome('rust', rust!, name, params, null), name).toEqual({ on: 'rust', code: null, leak: false, owner: true });
      }
    }, 180_000);
  });
}
