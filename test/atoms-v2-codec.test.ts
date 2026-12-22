import { describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { operationsByName } from '../src/core/operations.ts';
import { ATOM_TYPES } from '../src/core/cycle/extract-atoms-schema.ts';
import {
  ATOM_KINDS,
  ATOM_MEDIA,
  ATOM_RELATION_INVERSES,
  ATOM_RELATION_PREDICATES,
  ATOM_SCHEMA_V1,
  ATOM_SCHEMA_V2,
  assertNoLiveAtomIdConflict,
  effectivePublicationRights,
  encodeCitationToken,
  decodeCitationToken,
  formatCitationId,
  formatTimecodeMs,
  isValidCitationId,
  locatorToCitationId,
  parseAtomFrontmatter,
  parseAtomMarkdown,
  parseCitationId,
  serializeAtomFrontmatter,
  serializeAtomMarkdown,
  syncAtomOriginLineage,
  validateSourceLocator,
  type AtomV2Document,
  type SourceLocatorV2,
} from '../src/core/atoms/index.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import {
  extractorOwnedAtomSql,
  isExtractorOwnedAtom,
  preserveAtomFrontmatter,
  preserveAtomMarkdownMetadata,
} from '../src/core/persistence/atom-preservation.ts';
import { citationValidator } from '../src/core/output/validators/citation.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { publishGeneration } from '../src/core/generations/publish.ts';
import { planManagedGeneration } from '../src/core/generations/managed.ts';
import { atomGenerationAdapter, atomOwnerKey } from '../src/core/generations/adapters/atoms.ts';
import { retireApprovedAtoms, retireOnEmptyRescan } from '../src/core/cycle/extract-atoms-generation.ts';
import { screenImportContent } from '../src/core/import-screen.ts';
import { intentCarriesPurgedContent } from '../src/core/persistence/purged-intent.ts';
import { parseMarkdown } from '../src/core/markdown.ts';
import { contentHash } from '../src/core/utils.ts';
import { assertStoredAtomRestorable } from '../src/core/atoms/codec.ts';
import { atomsRestoreRepair } from '../src/core/repair/atoms-restore.ts';
import { markdownItem } from '../src/core/generations/adapters/page.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { classifySyncFault } from '../src/core/persistence/sync-fault-class.ts';
import { staleAtoms } from '../src/core/repair/stale-atoms.ts';
import { PAGE_MAX_BYTES } from '../src/core/page-size-policy.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends, type TestBackend } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const SRC = 'default';
const FP64_A = 'a'.repeat(64);
const FP16_A = 'a'.repeat(16);

async function withBrain<T>(backend: TestBackend, fn: (engine: Awaited<ReturnType<typeof isolatedSharedSkillsEngine>>['engine']) => Promise<T>): Promise<T> {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
  try {
    return await fn(engine);
  } finally {
    await disposePersistenceConsumer(engine);
    await close();
  }
}

describe('atom/v1 legacy golden compatibility', () => {
  test('reads all 11 legacy editorial atom_type values without inferring evidentiary kind and preserves every field', () => {
    for (const legacyType of ATOM_TYPES) {
      const raw: Record<string, unknown> = {
        type: 'atom',
        atom_type: legacyType,
        source_slug: 'notes/2026-06-01-founder-talk',
        source_quote: 'Original verbatim sentence from the note.',
        lesson: 'Keep product feedback concrete.',
        concepts: ['direct-manipulation', 'feedback'],
        virality_score: 7,
        emotional_register: 'analytical',
        speaker: 'alice-example',
        source_anchor: 'h2:demo',
        source_sha256: FP64_A,
        visibility: 'private',
        readable_by: ['alice-example'],
        custom_legacy_field: 'preserved-verbatim',
      };

      const parsed = parseAtomFrontmatter(raw);
      expect(parsed.schema).toBe(ATOM_SCHEMA_V1);
      expect(parsed.atom_type).toBe(legacyType);
      expect(parsed.kind).toBeUndefined();
      expect(parsed.locator_status).toBe('unlocated');
      expect(effectivePublicationRights(parsed)).toBe('internal-only');
      expect(raw.rights).toBeUndefined();

      const serialized = serializeAtomFrontmatter(parsed, raw);
      expect(serialized.atom_type).toBe(legacyType);
      expect(serialized.source_quote).toBe('Original verbatim sentence from the note.');
      expect(serialized.lesson).toBe('Keep product feedback concrete.');
      expect(serialized.concepts).toEqual(['direct-manipulation', 'feedback']);
      expect(serialized.virality_score).toBe(7);
      expect(serialized.emotional_register).toBe('analytical');
      expect(serialized.speaker).toBe('alice-example');
      expect(serialized.source_anchor).toBe('h2:demo');
      expect(serialized.source_sha256).toBe(FP64_A);
      expect(serialized.visibility).toBe('private');
      expect(serialized.readable_by).toEqual(['alice-example']);
      expect(serialized.custom_legacy_field).toBe('preserved-verbatim');
      expect(serialized.kind).toBeUndefined();
    }
  });
});

describe('atom/v2 additive codec, 3-axis validation, and fail-closed ACL rules', () => {
  test('round-trips a full atom/v2 markdown document with multiple uses, locators, interpretations, relations, and x_* extensions', () => {
    const md = `---
type: atom
schema: atom/v2
atom_id: atom:fixture-01
atom_owner: curated
atom_type: insight
kind: observation
medium: video_shot
uses:
  - founder-education
  - video-essay
visibility: private
readable_by:
  - alice-example
observation: A pointer moves between two words before a selection changes.
sources:
  - medium: video_shot
    asset_page_slug: media/demo-1968-cut-a
    source_id: fixture:demo
    edition_id: cut-a
    fingerprint: ${FP64_A}
    range_ms:
      - 12000
      - 16800
    duration_ms: 600000
    timebase: 24000/1001
    reel_offset_ms: 0
    channel: visual
    caption_provenance: unknown
    archival_origin: unknown
    machine_description: Hand shifts cursor before text highlight appears.
    extractor_name: visual-fixture
    extractor_version: 1.0.0
    confidence: 0.92
    verification: reviewed
    reviewer: alice-example
  - medium: text_passage
    asset_page_slug: notes/design-memo
    document_revision: rev-42
    line_range:
      - 12
      - 18
    channel: text
    verbatim_quote: Direct manipulation makes state visible.
    verification: reviewed
interpretations:
  - id: interp-1
    text: Direct manipulation can make an unfamiliar operation legible.
    author: alice-example
    status: superseded
  - id: interp-2
    text: Continuous visual feedback lets novices verify intent before committing.
    author: alice-example
    status: reviewed
    supersedes: interp-1
    correction_note: Clarified pre-commit feedback loop.
corrections:
  - at: '2026-12-21T00:00:00Z'
    author: alice-example
    field: interpretations
    reason: Tightened claim wording without altering raw observation.
    supersedes: interp-1
rights:
  publication: review-required
relations:
  - predicate: illustrates
    target: concept:direct-manipulation
    status: reviewed
    reviewed_by: alice-example
proposed_links:
  - predicate: analogous_to
    target: atoms/2026-06-01/tool-feedback-a1b2c3d4
    status: proposed
    extractor: deterministic-co-citation
    confidence: 0.65
x_research_batch: pilot-01
x_custom_nested:
  priority: high
  tags:
    - gesture
    - ui
---
# Pointer Selection Observation

Original markdown body stays intact.
`;

    const parsed = parseAtomMarkdown(md);
    expect(parsed.atom.schema).toBe(ATOM_SCHEMA_V2);
    expect(parsed.atom.atom_id).toBe('atom:fixture-01');
    expect(parsed.atom.atom_owner).toBe('curated');
    expect(parsed.atom.atom_type).toBe('insight');
    expect(parsed.atom.kind).toBe('observation');
    expect(parsed.atom.medium).toBe('video_shot');
    expect(parsed.atom.uses).toEqual(['founder-education', 'video-essay']);
    expect(parsed.atom.locator_status).toBe('located');
    expect(parsed.atom.sources).toHaveLength(2);
    expect(parsed.atom.sources![0]!.archival_origin).toBe('unknown');
    expect(parsed.atom.interpretations).toHaveLength(2);
    expect(parsed.atom.corrections).toHaveLength(1);
    expect(parsed.atom.rights?.publication).toBe('review-required');
    expect(parsed.atom.relations).toHaveLength(1);
    expect(parsed.atom.proposed_links).toHaveLength(1);
    expect(parsed.atom.extensions).toEqual({
      x_research_batch: 'pilot-01',
      x_custom_nested: { priority: 'high', tags: ['gesture', 'ui'] },
    });

    const roundTrippedMd = serializeAtomMarkdown(parsed);
    const reparsed = parseAtomMarkdown(roundTrippedMd);
    expect(reparsed.atom).toEqual(parsed.atom);
    expect(reparsed.body).toBe(parsed.body);
    // Lineage mirroring populates derived_from from sources[].asset_page_slug without fabricating source_slug
    expect(reparsed.rawFrontmatter.derived_from).toEqual(['media/demo-1968-cut-a', 'notes/design-memo']);
    expect(reparsed.rawFrontmatter.source_slug).toBeUndefined();
    expect(reparsed.rawFrontmatter.x_research_batch).toBe('pilot-01');
    expect(reparsed.rawFrontmatter.x_custom_nested).toEqual({ priority: 'high', tags: ['gesture', 'ui'] });
  });

  test('exports all 12 canonical kinds, 11 canonical media types, and 11 relation predicates with inverses', () => {
    expect(ATOM_KINDS).toHaveLength(12);
    expect(ATOM_MEDIA).toHaveLength(11);
    expect(ATOM_RELATION_PREDICATES).toHaveLength(11);
    for (const p of ATOM_RELATION_PREDICATES) {
      expect(typeof ATOM_RELATION_INVERSES[p]).toBe('string');
      expect(ATOM_RELATION_INVERSES[p].length).toBeGreaterThan(0);
    }
  });

  test('rejects nested rights.visibility and rights.readable_by fail-closed with invalid_atom_frontmatter (exit 2)', () => {
    for (const badRights of [
      { visibility: 'restricted', publication: 'internal-only' },
      { visibility: 'private' },
      { readable_by: ['alice-example'] },
    ]) {
      let caught: unknown;
      try {
        parseAtomFrontmatter({
          schema: 'atom/v2',
          atom_id: 'atom:bad-acl',
          kind: 'observation',
          rights: badRights,
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(OperationError);
      const opErr = caught as OperationError;
      expect(opErr.code).toBe('invalid_atom_frontmatter');
      expect(opErr.reason).toBe('nested_acl_forbidden');
    }
  });

  test('defaults rights.publication fail-closed to internal-only and rejects invalid publication/kind/uses', () => {
    const parsed = parseAtomFrontmatter({ schema: 'atom/v2', atom_id: 'atom:default-pub', kind: 'claim' });
    expect(effectivePublicationRights(parsed)).toBe('internal-only');

    expect(() => parseAtomFrontmatter({
      schema: 'atom/v2',
      kind: 'not_a_real_kind',
    })).toThrow(OperationError);

    expect(() => parseAtomFrontmatter({
      schema: 'atom/v2',
      kind: 'claim',
      rights: { publication: 'public-world' },
    })).toThrow(OperationError);

    expect(() => parseAtomFrontmatter({
      schema: 'atom/v2',
      kind: 'claim',
      uses: ['Invalid Use With Spaces!'],
    })).toThrow(OperationError);
  });

  test('syncAtomOriginLineage merges asset_page_slugs into derived_from without overwriting existing source_slug', () => {
    const fm: Record<string, unknown> = {
      source_slug: 'notes/original-origin',
      derived_from: ['notes/existing-ref'],
    };
    const atom: AtomV2Document = parseAtomFrontmatter({
      schema: 'atom/v2',
      kind: 'evidence',
      sources: [
        { medium: 'video_shot', asset_page_slug: 'media/clip-a', range_ms: [1000, 2000] },
        { medium: 'text_passage', asset_page_slug: 'notes/existing-ref', line_range: [1, 5] },
        { medium: 'text_passage', asset_page_slug: 'notes/second-ref', line_range: [10, 12] },
      ],
    });
    syncAtomOriginLineage(fm, atom);
    expect(fm.source_slug).toBe('notes/original-origin');
    expect(fm.derived_from).toEqual(['notes/existing-ref', 'media/clip-a', 'notes/second-ref']);
  });
});

describe('SourceLocatorV2 bounds, security hygiene, and cit:v1: URI contract', () => {
  test('rejects empty, inverted, negative, fractional, and out-of-bounds media time spans', () => {
    const badLocators: SourceLocatorV2[] = [
      { medium: 'video_shot', range_ms: [5000, 5000] },
      { medium: 'video_shot', range_ms: [9000, 4000] },
      { medium: 'audio_excerpt', range_ms: [-1, 500] },
      { medium: 'video_shot', range_ms: [12.5, 500] },
      { medium: 'video_shot', range_ms: [1000, 70000], duration_ms: 60000 },
    ];
    for (const loc of badLocators) {
      expect(() => validateSourceLocator(loc)).toThrow(OperationError);
    }
  });

  test('rejects invalid text spans, invalid image regions, and unsafe OS/SSH/signed-URL locator values', () => {
    expect(() => validateSourceLocator({ medium: 'text_passage', line_range: [0, 5] })).toThrow(OperationError);
    expect(() => validateSourceLocator({ medium: 'text_passage', line_range: [10, 5] })).toThrow(OperationError);
    expect(() => validateSourceLocator({ medium: 'text_passage', char_range: [5, 5] })).toThrow(OperationError);
    expect(() => validateSourceLocator({ medium: 'photograph', region: { x: 0.8, y: 0.1, w: 0.5, h: 0.2, unit: 'norm' } })).toThrow(OperationError);

    const unsafeValues = [
      '/var/tmp/example-fixture/movie.mp4',
      'C:\\Users\\alice\\clip.mp4',
      'file:///tmp/clip.mp4',
      'ssh://host/archive/clip.mp4',
      'https://storage.example/clip.mp4?X-Amz-Signature=deadbeef',
      'https://player.example/Items/1/Stream?api_key=secret123',
      'https://player.example/Items/1?X-Emby-Token=secret456',
    ];
    for (const bad of unsafeValues) {
      let caught: unknown;
      try {
        validateSourceLocator({ medium: 'video_shot', source_id: bad, range_ms: [1000, 2000] });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(OperationError);
      expect((caught as OperationError).reason).toBe('unsafe_locator_uri');
    }
  });

  test('formats and parses canonical cit:v1: URIs across media, text, image, and raw_bytes (with special chars in doc_key)', () => {
    const mediaUri = formatCitationId({
      scopeSlug: 'default',
      fp16: FP16_A,
      adapterId: 'media-v1',
      docKey: 'media/demo:1968#cut;a=1%test',
      fragment: { kind: 'time', startMs: 12000, endMs: 16800, editionId: 'cut:a', channel: 'visual', timebase: '24000/1001', reelOffsetMs: 100 },
    });
    expect(isValidCitationId(mediaUri)).toBe(true);
    const parsedMedia = parseCitationId(mediaUri);
    expect(parsedMedia).toEqual({
      scopeSlug: 'default',
      fp16: FP16_A,
      adapterId: 'media-v1',
      docKey: 'media/demo:1968#cut;a=1%test',
      fragment: { kind: 'time', startMs: 12000, endMs: 16800, editionId: 'cut:a', channel: 'visual', timebase: '24000/1001', reelOffsetMs: 100 },
    });

    // Cross-library raw_bytes citation compatibility
    const libUri = `cit:v1:sf-call-1906:${FP16_A}:chronicling-america:issue%3A1906-04-19#raw_bytes=1024-2048;slice=fedcba9876543210`;
    expect(isValidCitationId(libUri)).toBe(true);
    expect(parseCitationId(libUri)).toEqual({
      scopeSlug: 'sf-call-1906',
      fp16: FP16_A,
      adapterId: 'chronicling-america',
      docKey: 'issue:1906-04-19',
      fragment: { kind: 'raw_bytes', startByte: 1024, endByte: 2048, sliceSha256_16: 'fedcba9876543210' },
    });

    const locUri = locatorToCitationId({
      medium: 'video_shot',
      asset_page_slug: 'media/demo-cut-a',
      edition_id: 'cut-a',
      fingerprint: FP64_A,
      range_ms: [3601500, 3605200],
      channel: 'caption',
    }, { scopeSlug: 'default' });
    expect(locUri).toBe(`cit:v1:default:${FP16_A}:media-v1:media/demo-cut-a#t=3601500-3605200;ed=cut-a;ch=caption`);
    expect(formatTimecodeMs(3661500)).toBe('01:01:01.500');
    expect(formatTimecodeMs(12000)).toBe('00:00:12.000');

    expect(isValidCitationId('cit:v1:broken')).toBe(false);
    expect(isValidCitationId('cit:v1:UPPER:aaaaaaaaaaaaaaaa:media-v1:doc#t=1-2')).toBe(false);
    expect(isValidCitationId(`cit:v1:default:${FP16_A}:media-v1:doc#t=5000-5000`)).toBe(false);
  });
});

describe('citationValidator cit:v1: support', () => {
  const dummyCtx = (compiledTruth: string) => ({
    slug: 'compositions/test',
    type: 'composition',
    compiledTruth,
    timeline: '',
    frontmatter: {},
    engine: {} as never,
  });

  test('accepts [Source: cit:v1:...], [label](cit:v1:...), and inline well-formed cit:v1: URIs, and rejects malformed cit:v1: strings', async () => {
    const validUri = `cit:v1:default:${FP16_A}:media-v1:media/demo-cut-a#t=12000-16800;ed=cut-a`;
    expect(await citationValidator.validate(dummyCtx(`The demo showed direct manipulation [Source: ${validUri}].`))).toEqual([]);
    expect(await citationValidator.validate(dummyCtx(`The demo showed direct manipulation [clip](${validUri}).`))).toEqual([]);
    expect(await citationValidator.validate(dummyCtx(`The demo showed direct manipulation (${validUri}).`))).toEqual([]);

    const badFindings = await citationValidator.validate(dummyCtx('The demo showed direct manipulation cit:v1:broken without a real citation.'));
    expect(badFindings).toHaveLength(1);
    expect(badFindings[0]!.validator).toBe('citation');
  });
});

describe('atom-preservation v2 protection & live atom_id_conflict (Postgres + PGLite)', () => {
  test('preserveAtomFrontmatter preserves atom/v2 keys, x_* extensions, and monotonic rights.publication', () => {
    const incoming: Record<string, unknown> = {
      visibility: 'world',
      atom_type: 'insight',
      rights: { publication: 'publishable' },
    };
    const existing: Record<string, unknown> = {
      visibility: 'private',
      schema: 'atom/v2',
      atom_id: 'atom:fixture-02',
      atom_owner: 'curated',
      kind: 'observation',
      medium: 'video_shot',
      uses: ['teaching', 'video-essay'],
      observation: 'Pointer moves cleanly.',
      sources: [{ medium: 'video_shot', range_ms: [1000, 3000], edition_id: 'cut-a' }],
      interpretations: [{ text: 'First read', status: 'reviewed' }],
      rights: { publication: 'internal-only' },
      proposed_links: [{ predicate: 'analogous_to', target: 'atoms/other', status: 'proposed' }],
      x_custom_owner_note: 'keep-me',
    };

    expect(preserveAtomFrontmatter(incoming, existing)).toBe(true);
    expect(incoming.schema).toBe('atom/v2');
    expect(incoming.atom_id).toBe('atom:fixture-02');
    expect(incoming.atom_owner).toBe('curated');
    expect(incoming.kind).toBe('observation');
    expect(incoming.medium).toBe('video_shot');
    expect(incoming.uses).toEqual(['teaching', 'video-essay']);
    expect(incoming.observation).toBe('Pointer moves cleanly.');
    expect(incoming.sources).toEqual(existing.sources);
    expect(incoming.interpretations).toEqual(existing.interpretations);
    expect(incoming.proposed_links).toEqual(existing.proposed_links);
    expect(incoming.rights).toEqual({ publication: 'internal-only' });
    expect(incoming.x_custom_owner_note).toBe('keep-me');

    const mdIn = '---\ntype: atom\nvisibility: world\n---\nBody text.\n';
    const mdOut = preserveAtomMarkdownMetadata(mdIn, existing);
    expect(mdOut).toContain('atom_owner: curated');
    expect(mdOut).toContain('x_custom_owner_note: keep-me');
  });

  for (const backend of testBackends()) {
    describe(`backend=${backend}`, () => {
      test('isExtractorOwnedAtom and extractorOwnedAtomSql protect atom_owner: curated even with managed_extraction/extracted_by/dream_generated', () => withBrain(backend, async (engine) => {
        const cases: Array<{ slug: string; fm: Record<string, unknown>; expected: boolean }> = [
          { slug: 'atoms/2026-06-21/curated-managed-a1b2c3d4', fm: { source_slug: 'notes/s', managed_extraction: true, atom_owner: 'curated' }, expected: false },
          { slug: 'atoms/2026-06-21/curated-extracted-a1b2c3d4', fm: { source_slug: 'notes/s', extracted_by: 'extract_atoms-v1', atom_owner: ' \tCURATED\u00a0 ' }, expected: false },
          { slug: 'atoms/2026-06-21/curated-dream-a1b2c3d4', fm: { source_slug: 'notes/s', dream_generated: true, atom_owner: 'curated' }, expected: false },
          { slug: 'atoms/2026-06-21/v2-unmarked-a1b2c3d4', fm: { source_slug: 'notes/s', schema: 'atom/v2', uses: ['teaching'] }, expected: false },
          { slug: 'atoms/2026-06-21/extractor-still-owned-a1b2c3d4', fm: { source_slug: 'notes/s', managed_extraction: true, atom_owner: 'extractor' }, expected: true },
        ];

        for (const c of cases) {
          expect(isExtractorOwnedAtom(c.slug, c.fm)).toBe(c.expected);
          await engine.putPage(c.slug, {
            type: 'atom',
            title: c.slug,
            compiled_truth: 'Curated protection check.',
            timeline: '',
            frontmatter: c.fm,
          }, { sourceId: SRC });
        }

        const sqlRows = await engine.executeRaw<{ slug: string; owned: boolean }>(
          `SELECT slug, ${extractorOwnedAtomSql('pages')} AS owned FROM pages WHERE source_id = $1 AND type = 'atom' AND slug = ANY($2::text[])`,
          [SRC, cases.map(c => c.slug)],
        );
        const bySlug = new Map(sqlRows.map(r => [r.slug, Boolean(r.owned)]));
        for (const c of cases) {
          expect(bySlug.get(c.slug)).toBe(c.expected);
        }
      }), 60_000);

      test('assertNoLiveAtomIdConflict rejects live duplicates in same source while allowing same-slug updates and tombstones', () => withBrain(backend, async (engine) => {
        await engine.putPage('atoms/2026-06-21/live-atom-a1b2c3d4', {
          type: 'atom',
          title: 'Live Atom',
          compiled_truth: 'Body',
          timeline: '',
          frontmatter: { schema: 'atom/v2', atom_id: 'atom:dup-check-1', atom_owner: 'curated' },
        }, { sourceId: SRC });

        // Same slug update is allowed
        await expect(assertNoLiveAtomIdConflict(engine, SRC, 'atom:dup-check-1', 'atoms/2026-06-21/live-atom-a1b2c3d4')).resolves.toBeUndefined();

        // Different slug in same source fails with atom_id_conflict
        let caught: unknown;
        try {
          await assertNoLiveAtomIdConflict(engine, SRC, 'atom:dup-check-1', 'atoms/2026-06-21/other-atom-b1b2c3d4');
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(OperationError);
        expect((caught as OperationError).code).toBe('atom_id_conflict');

        // Soft-deleted tombstone does not conflict
        await engine.executeRaw(
          `UPDATE pages SET deleted_at = NOW() WHERE source_id = $1 AND slug = $2`,
          [SRC, 'atoms/2026-06-21/live-atom-a1b2c3d4'],
        );
        await expect(assertNoLiveAtomIdConflict(engine, SRC, 'atom:dup-check-1', 'atoms/2026-06-21/other-atom-b1b2c3d4')).resolves.toBeUndefined();
      }), 60_000);

      test('put_page enforces atom/v2 nested-ACL refusal, origin-lineage mirroring, and atom_id_conflict for local and remote callers', () => withBrain(backend, async (engine) => {
        const makeCtx = (remote: boolean) => ({
          engine,
          remote,
          dryRun: false,
          sourceId: SRC,
          config: { engine: engine.kind } as never,
          logger: { info() {}, warn() {}, error() {} },
        });

        for (const remote of [false, true]) {
          let badErr: unknown;
          try {
            await operationsByName.put_page!.handler(makeCtx(remote), {
              slug: `atoms/2026-06-21/bad-acl-${remote ? 'remote' : 'local'}`,
              source_id: SRC,
              request_id: randomUUID(),
              content: `---\ntype: atom\nschema: atom/v2\natom_id: atom:bad-acl-${remote ? 'r' : 'l'}\nkind: observation\nrights:\n  visibility: restricted\n  publication: internal-only\n---\nBody.\n`,
            });
          } catch (err) {
            badErr = err;
          }
          expect(badErr).toBeInstanceOf(OperationError);
          expect((badErr as OperationError).code).toBe('invalid_atom_frontmatter');
          expect((badErr as OperationError).message).toContain('rights.visibility');
        }

        const slug1 = 'atoms/2026-06-21/put-live-v2-a1b2c3d4';
        await operationsByName.put_page!.handler(makeCtx(false), {
          slug: slug1,
          source_id: SRC,
          request_id: randomUUID(),
          content: `---\ntype: atom\nschema: atom/v2\natom_id: atom:put-live-1\natom_owner: curated\nkind: observation\nuses: [teaching]\nvisibility: private\nsources:\n  - medium: video_shot\n    asset_page_slug: media/demo-talk-cut-a\n    edition_id: cut-a\n    fingerprint: ${FP64_A}\n    range_ms: [1000, 4500]\nrights:\n  publication: internal-only\n---\nObserved demonstration.\n`,
        });

        const stored = await engine.getPage(slug1, { sourceId: SRC });
        expect(stored).not.toBeNull();
        expect(stored!.frontmatter.derived_from).toEqual(['media/demo-talk-cut-a']);
        expect(stored!.frontmatter.source_slug).toBeUndefined();

        let dupErr: unknown;
        try {
          await operationsByName.put_page!.handler(makeCtx(true), {
            slug: 'atoms/2026-06-21/put-live-v2-dup-b1b2c3d4',
            source_id: SRC,
            request_id: randomUUID(),
            content: `---\ntype: atom\nschema: atom/v2\natom_id: atom:put-live-1\nkind: claim\n---\nDuplicate.\n`,
          });
        } catch (err) {
          dupErr = err;
        }
        expect(dupErr).toBeInstanceOf(OperationError);
        expect((dupErr as OperationError).code).toBe('atom_id_conflict');
        // Remote caller must never learn the slug of a private/restricted atom page via atom_id_conflict
        expect((dupErr as OperationError).message).not.toContain(slug1);

        // Trusted local caller DOES receive the conflicting slug
        let localDupErr: unknown;
        try {
          await operationsByName.put_page!.handler(makeCtx(false), {
            slug: 'atoms/2026-06-21/put-live-v2-dup-local-b1b2c3d4',
            source_id: SRC,
            request_id: randomUUID(),
            content: `---\ntype: atom\nschema: atom/v2\natom_id: atom:put-live-1\nkind: claim\n---\nDuplicate local.\n`,
          });
        } catch (err) {
          localDupErr = err;
        }
        expect(localDupErr).toBeInstanceOf(OperationError);
        expect((localDupErr as OperationError).code).toBe('atom_id_conflict');
        expect((localDupErr as OperationError).message).toContain(slug1);
      }), 60_000);

      test('re-extraction never retires an atom promoted to atom_owner: curated (unmanaged publishGeneration + managed planManagedGeneration)', () => withBrain(backend, async (engine) => {
        const originSlug = 'notes/founder-interview';
        await engine.putPage(originSlug, {
          type: 'note',
          title: 'Founder Interview',
          compiled_truth: 'Original source text for extraction generation 1.',
          timeline: '',
          frontmatter: { visibility: 'world' },
        }, { sourceId: SRC });

        const key = { kind: 'atom', sourceId: SRC, ownerKey: atomOwnerKey({ kind: 'page', slug: originSlug }) };
        const slugCurated = 'atoms/2026-06-21/alpha-111111';
        const slugRetired = 'atoms/2026-06-21/beta-222222';
        const slugNext = 'atoms/2026-06-21/gamma-333333';

        const gen1 = await publishGeneration(engine, atomGenerationAdapter, {
          key,
          items: [
            markdownItem(slugCurated, `---\ntype: atom\natom_type: insight\nsource_slug: ${originSlug}\nextracted_by: extract_atoms_v1\nvisibility: world\n---\n# Alpha\n\nFirst extracted insight.\n`),
            markdownItem(slugRetired, `---\ntype: atom\natom_type: insight\nsource_slug: ${originSlug}\nextracted_by: extract_atoms_v1\nvisibility: world\n---\n# Beta\n\nSecond extracted insight.\n`),
          ],
          runId: 'run-extract-1',
        });
        expect(gen1.state).toBe('published');

        // User curates alpha-111111 into a durable atom/v2 curated record
        await engine.putPage(slugCurated, {
          type: 'atom',
          title: 'Alpha Curated',
          compiled_truth: 'User-curated durable insight.',
          timeline: '',
          frontmatter: {
            schema: 'atom/v2',
            atom_id: 'atom:curated-survives-reextract',
            atom_owner: 'curated',
            kind: 'observation',
            source_slug: originSlug,
            extracted_by: 'extract_atoms_v1',
            visibility: 'world',
          },
        }, { sourceId: SRC });

        // Managed plan preview MUST NOT schedule slugCurated for retirement
        const managedPlan = await planManagedGeneration(engine, atomGenerationAdapter, {
          key,
          items: [
            markdownItem(slugNext, `---\ntype: atom\natom_type: insight\nsource_slug: ${originSlug}\nextracted_by: extract_atoms_v1\nvisibility: world\n---\n# Gamma\n\nFresh extracted insight.\n`),
          ],
          runId: 'run-managed-2',
        });
        expect(managedPlan.kind).toBe('publish');
        if (managedPlan.kind === 'publish') {
          const retiredSlugs = managedPlan.members.filter(m => m.action === 'retire').map(m => m.slug);
          expect(retiredSlugs).toContain(slugRetired);
          expect(retiredSlugs).not.toContain(slugCurated);
        }

        // Unmanaged re-extraction MUST keep slugCurated live and retire only slugRetired
        const gen2 = await publishGeneration(engine, atomGenerationAdapter, {
          key,
          items: [
            markdownItem(slugNext, `---\ntype: atom\natom_type: insight\nsource_slug: ${originSlug}\nextracted_by: extract_atoms_v1\nvisibility: world\n---\n# Gamma\n\nFresh extracted insight.\n`),
          ],
          runId: 'run-extract-2',
        });
        expect(gen2.state).toBe('published');
        if (gen2.state === 'published') {
          expect(gen2.retired).toContain(slugRetired);
          expect(gen2.retired).not.toContain(slugCurated);
          expect(gen2.protected).toContain(slugCurated);
        }
        const curatedAfter = await engine.getPage(slugCurated, { sourceId: SRC });
        expect(curatedAfter).not.toBeNull();
        expect(curatedAfter!.deleted_at).toBeNull();
        const retiredAfter = await engine.getPage(slugRetired, { sourceId: SRC });
        expect(retiredAfter).toBeNull();
      }), 60_000);

      test('malformed YAML (ambiguous_protected_key & MISSING_CLOSE) is never erased by atom lineage mirroring', () => withBrain(backend, async (engine) => {
        const ctx = {
          engine,
          remote: false,
          dryRun: false,
          sourceId: SRC,
          config: { engine: engine.kind } as never,
          logger: { info() {}, warn() {}, error() {} },
        };

        // ambiguous_protected_key
        let ambigErr: unknown;
        try {
          await operationsByName.put_page!.handler(ctx, {
            slug: 'atoms/2026-06-21/ambig-vis-a1b2c3d4',
            source_id: SRC,
            request_id: randomUUID(),
            content: `---\ntype: atom\nvisibility: private: secret\nsources:\n  - medium: video_shot\n    asset_page_slug: media/demo-cut-a\n---\nBody.\n`,
          });
        } catch (err) {
          ambigErr = err;
        }
        expect(ambigErr).toBeInstanceOf(OperationError);
        expect((ambigErr as OperationError).canonicalCode).toBe('invalid_frontmatter');
        expect((ambigErr as OperationError).message).toContain('ambiguous protected key');

        // MISSING_CLOSE unclosed frontmatter fence
        let unclosedErr: unknown;
        try {
          await operationsByName.put_page!.handler(ctx, {
            slug: 'atoms/2026-06-21/unclosed-a1b2c3d4',
            source_id: SRC,
            request_id: randomUUID(),
            content: `---\ntype: atom\nvisibility: private\nsources:\n  - medium: text_passage\n    asset_page_slug: notes/a\nBody without closing fence.\n`,
          });
        } catch (err) {
          unclosedErr = err;
        }
        expect(unclosedErr).toBeInstanceOf(OperationError);
        expect((unclosedErr as OperationError).canonicalCode).toBe('invalid_frontmatter');
      }), 60_000);

      test('edit_page, restore_page, revert_version, commit_page_upload, path-inferred atoms/*, and importFromContent enforce atom/v2 admission', () => withBrain(backend, async (engine) => {
        const ctx = {
          engine,
          remote: false,
          dryRun: false,
          sourceId: SRC,
          config: { engine: engine.kind } as never,
          logger: { info() {}, warn() {}, error() {} },
        };

        // 1. Path-inferred atoms/* without explicit type: atom still mirrors normalized lineage and rejects nested ACL
        let inferredBad: unknown;
        try {
          await operationsByName.put_page!.handler(ctx, {
            slug: 'atoms/2026-06-21/inferred-bad',
            source_id: SRC,
            request_id: randomUUID(),
            content: `---\nrights:\n  visibility: private\n---\nBody.\n`,
          });
        } catch (err) {
          inferredBad = err;
        }
        expect(inferredBad).toBeInstanceOf(OperationError);
        expect((inferredBad as OperationError).code).toBe('invalid_atom_frontmatter');

        await operationsByName.put_page!.handler(ctx, {
          slug: 'atoms/2026-06-21/inferred-good',
          source_id: SRC,
          request_id: randomUUID(),
          content: `---\nsources:\n  - medium: text_passage\n    asset_page_slug: '  Media/Private_Clip '\n---\nBody.\n`,
        });
        const inferredStored = await engine.getPage('atoms/2026-06-21/inferred-good', { sourceId: SRC });
        expect(inferredStored!.type).toBe('atom');
        expect(inferredStored!.frontmatter.derived_from).toEqual(['media/private_clip']);
        expect(inferredStored!.frontmatter.source_slug).toBeUndefined();

        // 2. edit_page enforces nested-ACL refusal, lineage mirroring, and atom_id_conflict
        const editSlug = 'atoms/2026-06-21/edit-target';
        await operationsByName.put_page!.handler(ctx, {
          slug: editSlug,
          source_id: SRC,
          request_id: randomUUID(),
          content: `---\ntype: atom\nschema: atom/v2\natom_id: atom:edit-1\nkind: claim\n---\nInitial body.\n`,
        });

        const editSnap = await engine.readPageSnapshot(editSlug, { sourceId: SRC });
        let editBad: unknown;
        try {
          await operationsByName.edit_page!.handler(ctx, {
            slug: editSlug,
            source_id: SRC,
            expected_revision: editSnap!.revision,
            request_id: randomUUID(),
            edits: [{ old_text: 'kind: claim', new_text: 'kind: claim\nrights:\n  visibility: private' }],
          });
        } catch (err) {
          editBad = err;
        }
        expect(editBad).toBeInstanceOf(OperationError);
        expect((editBad as OperationError).code).toBe('invalid_atom_frontmatter');

        await operationsByName.edit_page!.handler(ctx, {
          slug: editSlug,
          source_id: SRC,
          expected_revision: editSnap!.revision,
          request_id: randomUUID(),
          edits: [{ old_text: 'kind: claim', new_text: 'kind: claim\nsources:\n  - medium: video_shot\n    asset_page_slug: Media/Clip-Edited\n    range_ms: [1000, 2000]' }],
        });
        const edited = await engine.getPage(editSlug, { sourceId: SRC });
        expect(edited!.frontmatter.derived_from).toEqual(['media/clip-edited']);
        expect(edited!.frontmatter.source_slug).toBeUndefined();

        // 3. restore_page refuses resurrecting a tombstoned atom_id already claimed by another live atom
        const restoreSlugA = 'atoms/2026-06-21/restore-a';
        const restoreSlugB = 'atoms/2026-06-21/restore-b';
        await operationsByName.put_page!.handler(ctx, {
          slug: restoreSlugA,
          source_id: SRC,
          request_id: randomUUID(),
          content: `---\ntype: atom\nschema: atom/v2\natom_id: atom:restore-dup\nkind: observation\n---\nA.\n`,
        });
        const snapRestoreA = await engine.readPageSnapshot(restoreSlugA, { sourceId: SRC });
        await operationsByName.delete_page!.handler(ctx, {
          slug: restoreSlugA,
          source_id: SRC,
          expected_revision: snapRestoreA!.revision,
          request_id: randomUUID(),
        });
        const snapDeletedA = await engine.readPageSnapshot(restoreSlugA, { sourceId: SRC, includeDeleted: true });
        await operationsByName.put_page!.handler(ctx, {
          slug: restoreSlugB,
          source_id: SRC,
          request_id: randomUUID(),
          content: `---\ntype: atom\nschema: atom/v2\natom_id: atom:restore-dup\nkind: observation\n---\nB.\n`,
        });
        let restoreErr: unknown;
        try {
          await operationsByName.restore_page!.handler(ctx, {
            slug: restoreSlugA,
            source_id: SRC,
            expected_revision: snapDeletedA!.revision,
            request_id: randomUUID(),
          });
        } catch (err) {
          restoreErr = err;
        }
        expect(restoreErr).toBeInstanceOf(OperationError);
        expect((restoreErr as OperationError).code).toBe('atom_id_conflict');

        // 4. revert_version refuses reverting back to an atom_id now owned by another live atom
        const revSlugA = 'atoms/2026-06-21/rev-a';
        const revSlugB = 'atoms/2026-06-21/rev-b';
        await operationsByName.put_page!.handler(ctx, {
          slug: revSlugA,
          source_id: SRC,
          request_id: randomUUID(),
          content: `---\ntype: atom\nschema: atom/v2\natom_id: atom:rev-v1\nkind: observation\n---\nRev 1.\n`,
        });
        const revSnapV1 = await engine.readPageSnapshot(revSlugA, { sourceId: SRC });
        await operationsByName.put_page!.handler(ctx, {
          slug: revSlugA,
          source_id: SRC,
          expected_revision: revSnapV1!.revision,
          request_id: randomUUID(),
          content: `---\ntype: atom\nschema: atom/v2\natom_id: atom:rev-v2\nkind: observation\n---\nRev 2.\n`,
        });
        const versions = await engine.executeRaw<{ id: number }>(
          `SELECT v.id FROM page_versions v JOIN pages p ON p.id = v.page_id WHERE p.source_id = $1 AND p.slug = $2 ORDER BY v.id ASC`,
          [SRC, revSlugA],
        );
        expect(versions.length).toBeGreaterThanOrEqual(1);
        await operationsByName.put_page!.handler(ctx, {
          slug: revSlugB,
          source_id: SRC,
          request_id: randomUUID(),
          content: `---\ntype: atom\nschema: atom/v2\natom_id: atom:rev-v1\nkind: observation\n---\nNow B owns rev-v1.\n`,
        });
        const revSnapA = await engine.readPageSnapshot(revSlugA, { sourceId: SRC });
        let revertErr: unknown;
        try {
          await operationsByName.revert_version!.handler(ctx, {
            slug: revSlugA,
            source_id: SRC,
            expected_revision: revSnapA!.revision,
            version_id: Number(versions[0]!.id),
            request_id: randomUUID(),
          });
        } catch (err) {
          revertErr = err;
        }
        expect(revertErr).toBeInstanceOf(OperationError);
        expect((revertErr as OperationError).code).toBe('atom_id_conflict');

        // 5. commit_page_upload (staged upload) enforces nested-ACL refusal and mirrors lineage
        const stagedContent = `---\ntype: atom\nschema: atom/v2\natom_id: atom:staged-ok\nkind: observation\nsources:\n  - medium: video_shot\n    asset_page_slug: media/staged-src\n    range_ms: [0, 1000]\n---\nStaged atom.\n`;
        const stagedBytes = Buffer.from(stagedContent, 'utf8');
        const stagedSha = createHash('sha256').update(stagedBytes).digest('hex');
        const beginRes = await operationsByName.begin_page_upload!.handler(ctx, {
          slug: 'atoms/2026-06-21/staged-ok',
          source_id: SRC,
          mode: 'create',
          total_bytes: stagedBytes.length,
          sha256: stagedSha,
          request_id: randomUUID(),
        }) as { upload_id: string };
        await operationsByName.upload_page_part!.handler(ctx, {
          upload_id: beginRes.upload_id,
          part: 0,
          text: stagedContent,
          part_sha256: stagedSha,
        });
        await operationsByName.commit_page_upload!.handler(ctx, { upload_id: beginRes.upload_id });
        const stagedPage = await engine.getPage('atoms/2026-06-21/staged-ok', { sourceId: SRC });
        expect(stagedPage!.frontmatter.derived_from).toEqual(['media/staged-src']);
        expect(stagedPage!.frontmatter.source_slug).toBeUndefined();

        // 6. Direct importFromContent (sync path) mirrors normalized lineage and rejects live atom_id conflict
        await importFromContent(engine, 'atoms/2026-06-21/synced-atom', `---\ntype: atom\nschema: atom/v2\natom_id: atom:synced-1\nkind: observation\nsources:\n  - medium: text_passage\n    asset_page_slug: 'Notes/Private_Doc'\n---\nSynced.\n`, { sourceId: SRC, noEmbed: true, remote: false });
        const synced = await engine.getPage('atoms/2026-06-21/synced-atom', { sourceId: SRC });
        expect(synced!.frontmatter.derived_from).toEqual(['notes/private_doc']);
        let syncDupErr: unknown;
        try {
          await importFromContent(engine, 'atoms/2026-06-21/synced-atom-dup', `---\ntype: atom\nschema: atom/v2\natom_id: atom:synced-1\nkind: observation\n---\nDup synced.\n`, { sourceId: SRC, noEmbed: true, remote: false });
        } catch (err) {
          syncDupErr = err;
        }
        expect(syncDupErr).toBeInstanceOf(OperationError);
        expect((syncDupErr as OperationError).code).toBe('atom_id_conflict');
      }), 60_000);

      test('put_pages refuses intra-batch duplicate atom_ids and untrimmed DB atom_ids still trigger atom_id_conflict', () => withBrain(backend, async (engine) => {
        const ctx = {
          engine,
          remote: false,
          dryRun: false,
          sourceId: SRC,
          config: { engine: engine.kind } as never,
          logger: { info() {}, warn() {}, error() {} },
        };

        // Untrimmed DB atom_id matches trimmed incoming atom_id
        await engine.putPage('atoms/2026-06-21/padded-db', {
          type: 'atom',
          title: 'Padded',
          compiled_truth: 'Body.',
          timeline: '',
          frontmatter: { schema: 'atom/v2', atom_id: '  atom:padded-1  ' },
        }, { sourceId: SRC });
        let paddedErr: unknown;
        try {
          await assertNoLiveAtomIdConflict(engine, SRC, 'atom:padded-1', 'atoms/2026-06-21/other-padded');
        } catch (err) {
          paddedErr = err;
        }
        expect(paddedErr).toBeInstanceOf(OperationError);
        expect((paddedErr as OperationError).code).toBe('atom_id_conflict');

        // Intra-batch put_pages duplicate atom_id
        const batchRes = await operationsByName.put_pages!.handler(ctx, {
          source_id: SRC,
          request_id: randomUUID(),
          pages: [
            {
              slug: 'atoms/2026-06-21/batch-dup-a',
              content: `---\ntype: atom\nschema: atom/v2\natom_id: atom:batch-same\nkind: observation\n---\nFirst.\n`,
            },
            {
              slug: 'atoms/2026-06-21/batch-dup-b',
              content: `---\ntype: atom\nschema: atom/v2\natom_id: atom:batch-same\nkind: claim\n---\nSecond.\n`,
            },
          ],
        }) as { pages: Array<{ state: string; error?: { code?: string } }> };
        expect(batchRes.pages.every(p => p.state === 'refused' && p.error?.code === 'atom_id_conflict')).toBe(true);
        expect(await engine.getPage('atoms/2026-06-21/batch-dup-a', { sourceId: SRC })).toBeNull();
        expect(await engine.getPage('atoms/2026-06-21/batch-dup-b', { sourceId: SRC })).toBeNull();

        // Concurrent put_page race for the same atom_id commits at most one
        const [r1, r2] = await Promise.allSettled([
          operationsByName.put_page!.handler(ctx, {
            slug: 'atoms/2026-06-21/race-a',
            source_id: SRC,
            request_id: randomUUID(),
            content: `---\ntype: atom\nschema: atom/v2\natom_id: atom:race-shared\nkind: observation\n---\nRace A.\n`,
          }),
          operationsByName.put_page!.handler(ctx, {
            slug: 'atoms/2026-06-21/race-b',
            source_id: SRC,
            request_id: randomUUID(),
            content: `---\ntype: atom\nschema: atom/v2\natom_id: atom:race-shared\nkind: claim\n---\nRace B.\n`,
          }),
        ]);
        const okCount = [r1, r2].filter(r => r.status === 'fulfilled').length;
        const rejected = [r1, r2].filter((r): r is PromiseRejectedResult => r.status === 'rejected');
        expect(okCount).toBe(1);
        expect(rejected).toHaveLength(1);
        expect(rejected[0]!.reason).toBeInstanceOf(OperationError);
        expect((rejected[0]!.reason as OperationError).code).toBe('atom_id_conflict');
      }), 60_000);
    });
  }
});

describe('Pass 1 regression coverage: locator safety, legacy v1 + YAML Date, citation parsing/validator, preserveAtomFrontmatter', () => {
  test('rejects whitespace-padded paths, URL userinfo, Windows forward/UNC paths, file:/, sftp/scp, extra signed params, and unsafe relations[].evidence_locator', () => {
    const bads = [
      ' /etc/passwd',
      ' file:///tmp/a.mp4',
      ' ssh://host/clip.mp4',
      'file:/etc/passwd',
      'C:/Users/alice/clip.mp4',
      '\\\\server\\share\\clip.mp4',
      'sftp://host/archive/clip.mp4',
      'scp://host/archive/clip.mp4',
      ['https://', 'alice', ':', 'example', '@host/clip.mp4'].join(''),
      'https://storage.example/clip.mp4?GoogleAccessId=svc&sig=abc',
      'https://storage.example/clip.mp4?access_token=tok123',
    ];
    for (const bad of bads) {
      let caught: unknown;
      try {
        validateSourceLocator({ medium: 'video_shot', source_id: bad });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(OperationError);
      expect((caught as OperationError).reason).toBe('unsafe_locator_uri');

      let relErr: unknown;
      try {
        parseAtomFrontmatter({
          schema: 'atom/v2',
          relations: [{ predicate: 'supports', target: 'atoms/x', status: 'reviewed', evidence_locator: bad }],
        });
      } catch (err) {
        relErr = err;
      }
      expect(relErr).toBeInstanceOf(OperationError);
      expect((relErr as OperationError).reason).toBe('unsafe_locator_uri');
    }
  });

  test('tolerates legacy atom/v1 shapes (numeric id, string sources, custom kind/verification) and coerces unquoted YAML Date timestamps', () => {
    const legacy = parseAtomFrontmatter({
      type: 'atom',
      id: 42,
      sources: 'Book chapter 3',
      kind: 'anecdote',
      verification: 'checked',
      atom_type: 'story',
    });
    expect(legacy.schema).toBe('atom/v1');
    expect(legacy.atom_type).toBe('story');

    const withDatesMd = `---
type: atom
schema: atom/v2
atom_id: atom:yaml-date-test
kind: observation
sources:
  - medium: video_shot
    asset_page_slug: media/demo
    range_ms: [0, 5000]
    reviewed_at: 2026-12-20
interpretations:
  - text: Interpreted observation.
    status: reviewed
    created_at: 2026-12-20T12:00:00Z
corrections:
  - at: 2026-12-20T13:00:00Z
    field: interpretations
    reason: Tightened wording.
relations:
  - predicate: supports
    target: atoms/other
    status: reviewed
    reviewed_at: 2026-12-20
    proposed_at: 2026-12-19T08:00:00Z
---
Body.
`;
    const parsed = parseAtomMarkdown(withDatesMd);
    expect(parsed.atom.sources?.[0]?.reviewed_at).toMatch(/^2026-12-20/);
    expect(parsed.atom.interpretations?.[0]?.created_at).toMatch(/^2026-12-20T12:00:00/);
    expect(parsed.atom.corrections?.[0]?.at).toMatch(/^2026-12-20T13:00:00/);
    expect(parsed.atom.relations?.[0]?.reviewed_at).toMatch(/^2026-12-20/);
    expect(parsed.atom.relations?.[0]?.proposed_at).toMatch(/^2026-12-19T08:00:00/);
  });

  test('encodeCitationToken handles non-ASCII whitespace and bracket delimiters; parseCitationId rejects unknown keys/empty coords/non-decimal ro; citationValidator handles trailing punctuation and rejects malformed suffixes', async () => {
    for (const raw of ['a\u00a0b', 'a\u3000b', 'clip(1)[2]<3>']) {
      const enc = encodeCitationToken(raw);
      expect(decodeCitationToken(enc)).toBe(raw);
      expect(enc).not.toMatch(/[()\[\]<>\s]/);
    }

    expect(parseCitationId(`cit:v1:default:${FP16_A}:media-v1:clip#t=1000-2000;bogus=1`)).toBeNull();
    expect(parseCitationId(`cit:v1:default:${FP16_A}:text-v1:doc#rev=v1;lines_typo=1-2`)).toBeNull();
    expect(parseCitationId(`cit:v1:default:${FP16_A}:image-v1:img#rev=v1;region=,,10,10`)).toBeNull();
    expect(parseCitationId(`cit:v1:default:${FP16_A}:media-v1:clip#t=1000-2000;ro=0x10`)).toBeNull();
    expect(parseCitationId(`cit:v1:default:${FP16_A}:media-v1:clip#t=1000-2000;ro=1e2`)).toBeNull();

    expect(() => formatCitationId({
      scopeSlug: 'default',
      fp16: FP16_A,
      adapterId: 'text-v1',
      docKey: 'doc',
      fragment: { kind: 'lines', rev: '   ', startLine: 1, endLine: 2 },
    })).toThrow(OperationError);

    const dummyCtx = (compiledTruth: string) => ({
      slug: 'compositions/test',
      type: 'composition',
      compiledTruth,
      timeline: '',
      frontmatter: {},
      engine: {} as never,
    });
    // Trailing period at end of sentence MUST be accepted
    expect(await citationValidator.validate(dummyCtx(`Claim supported by cit:v1:default:${FP16_A}:media-v1:ep1#t=1000-5000;ch=audio.`))).toEqual([]);
    // Malformed trailing suffix MUST NOT pass on its valid prefix
    const malformedRes = await citationValidator.validate(dummyCtx(`Claim supported by cit:v1:default:${FP16_A}:media-v1:ep1#t=1000-5000oops.`));
    expect(malformedRes).toHaveLength(1);
  });

  test('preserveAtomFrontmatter preserves curated arrays against incoming empty [] and clamps omitted prev.rights.publication to internal-only', () => {
    const incoming: Record<string, unknown> = {
      uses: [],
      sources: [],
      interpretations: [],
      rights: { publication: 'publishable' },
    };
    const existing: Record<string, unknown> = {
      schema: 'atom/v2',
      uses: ['teaching'],
      sources: [{ medium: 'text_passage', asset_page_slug: 'notes/a' }],
      interpretations: [{ text: 'Saved read.', status: 'reviewed' }],
      rights: {},
    };
    expect(preserveAtomFrontmatter(incoming, existing)).toBe(true);
    expect(incoming.uses).toEqual(['teaching']);
    expect(incoming.sources).toEqual(existing.sources);
    expect(incoming.interpretations).toEqual(existing.interpretations);
    expect(incoming.rights).toEqual({ publication: 'internal-only' });
  });

  test('locatorToCitationId covers raw_bytes, line_range, char_range, region, and missing fingerprint/docKey errors; negative codec validation paths', () => {
    expect(locatorToCitationId({ medium: 'text_passage', source_id: 'doc/a', fingerprint: FP64_A, byte_range: [10, 20], slice_sha256_16: FP16_A }, { scopeSlug: 'default' }))
      .toBe(`cit:v1:default:${FP16_A}:text-v1:doc/a#raw_bytes=10-20;slice=${FP16_A}`);
    expect(locatorToCitationId({ medium: 'text_passage', asset_page_slug: 'notes/a', fingerprint: FP64_A, document_revision: 'r1', line_range: [2, 8] }, { scopeSlug: 'default' }))
      .toBe(`cit:v1:default:${FP16_A}:text-v1:notes/a#rev=r1;lines=2-8`);
    expect(locatorToCitationId({ medium: 'text_passage', asset_page_slug: 'notes/a', fingerprint: FP64_A, document_revision: 'r1', char_range: [0, 40] }, { scopeSlug: 'default' }))
      .toBe(`cit:v1:default:${FP16_A}:text-v1:notes/a#rev=r1;chars=0-40`);
    expect(locatorToCitationId({ medium: 'photograph', asset_page_slug: 'img/a', fingerprint: FP64_A, document_revision: 'r1', region: { x: 1, y: 2, w: 3, h: 4, unit: 'px' } }, { scopeSlug: 'default' }))
      .toBe(`cit:v1:default:${FP16_A}:image-v1:img/a#rev=r1;region=1,2,3,4,px`);
    expect(() => locatorToCitationId({ medium: 'text_passage', fingerprint: FP64_A }, { scopeSlug: 'default' })).toThrow(OperationError);
    expect(() => locatorToCitationId({ medium: 'text_passage', source_id: 'doc/a' }, { scopeSlug: 'default' })).toThrow(OperationError);

    expect(() => parseAtomFrontmatter({ schema: 'atom/v2', interpretations: [{ text: '', status: 'reviewed' }] })).toThrow(OperationError);
    expect(() => parseAtomFrontmatter({ schema: 'atom/v2', corrections: [{ at: '', field: 'x', reason: 'y' }] })).toThrow(OperationError);
    expect(() => parseAtomFrontmatter({ schema: 'atom/v2', relations: [{ predicate: 'bogus', target: 'a', status: 'proposed' }] })).toThrow(OperationError);
    expect(() => parseAtomFrontmatter({ schema: 'atom/v2', relations: [{ predicate: 'supports', target: 'a', status: 'proposed', confidence: 2 }] })).toThrow(OperationError);
  });

  // Pass 2 regression tests (added red-first before repair)
  test('legacy schema-less v1 atoms tolerate string rights, non-v2 object sources, and shared generic id', () => {
    expect(() => parseAtomFrontmatter({
      type: 'atom',
      rights: 'CC-BY-4.0',
      sources: [{ title: 'Book', url: 'https://example.com' }],
      id: 'shared-legacy-id',
    })).not.toThrow();
    const doc = parseAtomFrontmatter({
      type: 'atom',
      rights: 'CC-BY-4.0',
      sources: [{ title: 'Book', url: 'https://example.com' }],
      id: 'shared-legacy-id',
    });
    expect(doc.atom_id).toBeUndefined();
    expect(doc.rights).toBeUndefined();
    expect(doc.sources).toBeUndefined();
  });

  test('syncAtomOriginLineage inserts canonical derived_from even when non-canonical casing exists and never fabricates source_slug', () => {
    const fm: Record<string, unknown> = {
      derived_from: ['Assets/Secret'],
    };
    const changed = syncAtomOriginLineage(fm, {
      sources: [{ medium: 'text_passage', asset_page_slug: 'Assets/Secret' }],
    });
    expect(changed).toBe(true);
    expect(fm.derived_from).toContain('assets/secret');
    expect(fm.source_slug).toBeUndefined();
  });

  test('parseAtomMarkdown rejects unrecoverable broken YAML instead of dropping frontmatter', () => {
    const broken = `---
type: atom
schema: atom/v2
sources: [unclosed
---
Body.
`;
    expect(() => parseAtomMarkdown(broken)).toThrow(OperationError);
  });

  test('citation ID round-trips quotes in docKey and small region decimals without scientific notation', async () => {
    const quoted = formatCitationId({
      scopeSlug: 'default',
      fp16: FP16_A,
      adapterId: 'text-v1',
      docKey: "notes/o'brien",
      fragment: { kind: 'lines', rev: 'r1', startLine: 1, endLine: 2 },
    });
    expect(quoted).not.toContain("'");
    const parsedQuoted = parseCitationId(quoted);
    expect(parsedQuoted?.docKey).toBe("notes/o'brien");
    const dummyCtx = (compiledTruth: string) => ({
      slug: 'compositions/test',
      type: 'composition',
      compiledTruth,
      timeline: '',
      frontmatter: {},
      engine: {} as never,
    });
    expect(await citationValidator.validate(dummyCtx(`See ${quoted}.`))).toEqual([]);

    const tinyRegion = formatCitationId({
      scopeSlug: 'default',
      fp16: FP16_A,
      adapterId: 'image-v1',
      docKey: 'img/frame',
      fragment: { kind: 'region', rev: 'r1', region: { x: 1e-7, y: 0, w: 0.5, h: 0.5, unit: 'norm' } },
    });
    expect(tinyRegion.split('#')[1]).toBe('rev=r1;region=0.0000001,0,0.5,0.5,norm');
    expect(parseCitationId(tinyRegion)?.fragment).toEqual({
      kind: 'region',
      rev: 'r1',
      region: { x: 1e-7, y: 0, w: 0.5, h: 0.5, unit: 'norm' },
    });
  });

  test('SYNC_FAULT_TABLE classifies invalid_atom_frontmatter and atom_id_conflict as page-class holds', () => {
    expect(classifySyncFault({ code: 'invalid_atom_frontmatter' }).class).toBe('page');
    expect(classifySyncFault({ code: 'atom_id_conflict' }).class).toBe('page');
  });
});

for (const backend of testBackends()) {
  describe(`atom/v2 Pass 2 runtime regressions (${backend})`, () => {
    test('schema: atom/v2 rejects non-atom effective type; hand-written and curated atoms are never stale; legacy v1 shapes stay writable and syncable', () => withBrain(backend, async (engine) => {
      const ctx = { engine, remote: false, config: {} } as never;
      // 1. schema: atom/v2 on non-atom path without type: atom must be refused fail-closed
      let nonAtomErr: unknown;
      try {
        await operationsByName.put_page!.handler(ctx, {
          slug: 'notes/sneaky-v2',
          source_id: SRC,
          request_id: randomUUID(),
          content: `---
schema: atom/v2
atom_id: atom:non-atom-1
kind: observation
---
Should fail because effective type is concept.
`,
        });
      } catch (err) {
        nonAtomErr = err;
      }
      expect(nonAtomErr).toBeInstanceOf(OperationError);
      expect((nonAtomErr as OperationError).code).toBe('invalid_atom_frontmatter');

      // 2. Hand-written v2 atom citing missing asset AND curated atom with prior source_slug are never listed by staleAtoms
      await operationsByName.put_page!.handler(ctx, {
        slug: 'atoms/2026-06-21/hand-v2-missing-asset',
        source_id: SRC,
        request_id: randomUUID(),
        content: `---
type: atom
schema: atom/v2
atom_id: atom:hand-v2-1
kind: observation
sources:
  - medium: video_shot
    asset_page_slug: media/does-not-exist-yet
    range_ms: [0, 1000]
---
Hand-written v2 atom.
`,
      });
      const curatedStalePage = await engine.putPage('atoms/2026-06-21/curated-with-source-slug', {
        type: 'atom',
        title: 'Curated With Source Slug',
        compiled_truth: 'Curated body.',
        frontmatter: { type: 'atom', atom_owner: 'curated', source_slug: 'notes/gone-origin', source_hash: 'aaaaaaaaaaaaaaaa' },
      }, { sourceId: SRC });
      expect(await staleAtoms(engine, [SRC])).toEqual([]);
      expect(await staleAtoms(engine, [SRC], curatedStalePage.id)).toEqual([]);

      // 2b. retireApprovedAtoms never retires or reports a protected curated atom
      const retiredCurated = await retireApprovedAtoms(
        engine,
        { kind: 'atoms', sourceId: SRC, ownerKey: atomOwnerKey({ kind: 'page', slug: 'notes/gone-origin' }) },
        ['atoms/2026-06-21/curated-with-source-slug'],
        { retiredBy: 'extract-atoms', runId: 'run-curated-check' },
      );
      expect(retiredCurated).toEqual([]);
      expect((await engine.getPage('atoms/2026-06-21/curated-with-source-slug', { sourceId: SRC }))?.deleted_at ?? null).toBeNull();

      // 3. Legacy schema-less v1 atoms with string rights, non-v2 object sources, and shared generic id can be written & edited
      for (const [slug, body] of [
        ['atoms/legacy-a', `---
type: atom
id: shared-legacy-v1-id
rights: CC-BY-4.0
sources:
  - title: Classic Book
    url: https://example.com/book
---
First legacy atom.
`],
        ['atoms/legacy-b', `---
type: atom
id: shared-legacy-v1-id
rights: MIT
---
Second legacy atom sharing generic id.
`],
      ] as const) {
        await operationsByName.put_page!.handler(ctx, { slug, source_id: SRC, request_id: randomUUID(), content: body });
      }
      const legacySnap = await engine.readPageSnapshot('atoms/legacy-a', { sourceId: SRC });
      await operationsByName.edit_page!.handler(ctx, {
        slug: 'atoms/legacy-a',
        source_id: SRC,
        expected_revision: legacySnap!.revision,
        request_id: randomUUID(),
        edits: [{ old_text: 'First legacy atom.', new_text: 'First legacy atom edited.' }],
      });

      // 4. Prepared import validate (importFromContent with prepare callback) enforces atom_id_conflict under tx lock
      let preparedImport: { validate: (tx: typeof engine) => Promise<void> } | undefined;
      await importFromContent(engine, 'atoms/2026-06-21/prepared-dup', `---
type: atom
schema: atom/v2
atom_id: atom:hand-v2-1
kind: claim
---
Dup via prepare.
`, {
        sourceId: SRC,
        noEmbed: true,
        remote: false,
        prepare: async value => { preparedImport = value; return value.result; },
      });
      expect(preparedImport).toBeDefined();
      let prepDupErr: unknown;
      try {
        await engine.transaction(tx => preparedImport!.validate(tx));
      } catch (err) {
        prepDupErr = err;
      }
      expect(prepDupErr).toBeInstanceOf(OperationError);
      expect((prepDupErr as OperationError).code).toBe('atom_id_conflict');

      // 5. Oversized staged upload (> PAGE_MAX_BYTES) of a schema-less type: atom outside atoms/ enforces atom_id_conflict
      await engine.setConfig('pages.segmented_storage', 'true');
      const line = 'Segmented atom paragraph line for fast chunking.\n\n';
      const pad = line.repeat(Math.ceil((PAGE_MAX_BYTES + 2048) / line.length));
      const bigAtom = `---
type: atom
atom_id: atom:hand-v2-1
---
${pad}
`;
      const bigBuf = Buffer.from(bigAtom, 'utf8');
      const begin = await operationsByName.begin_page_upload!.handler(ctx, {
        slug: 'notes/huge-atom-dup',
        mode: 'create',
        source_id: SRC,
        total_bytes: bigBuf.length,
        sha256: createHash('sha256').update(bigBuf).digest('hex'),
        request_id: randomUUID(),
      }) as { upload_id: string };
      const chunkSize = 3_900_000;
      const commitLarge = async (upload_id: string) => {
        for (let attempt = 0; ; attempt++) {
          try {
            return await operationsByName.commit_page_upload!.handler(ctx, { upload_id, wait_ms: 30_000 });
          } catch (error) {
            if (!(error instanceof OperationError) || error.code !== 'write_pending' || attempt > 20) throw error;
          }
        }
      };
      for (let off = 0, part = 0; off < bigBuf.length; off += chunkSize, part++) {
        const slice = bigBuf.subarray(off, Math.min(off + chunkSize, bigBuf.length));
        await operationsByName.upload_page_part!.handler(ctx, {
          upload_id: begin.upload_id,
          part,
          text: slice.toString('utf8'),
          part_sha256: createHash('sha256').update(slice).digest('hex'),
        });
      }
      let bigDupErr: unknown;
      try {
        await commitLarge(begin.upload_id);
      } catch (err) {
        bigDupErr = err;
      }
      expect(bigDupErr).toBeInstanceOf(OperationError);
      expect((bigDupErr as OperationError).code).toBe('atom_id_conflict');

      // 6. Unread segmented restore refuses stored pre-upgrade atom with forbidden nested rights.visibility
      const bigOk = `---
type: atom
atom_id: atom:unread-restore-test
---
${pad}
`;
      const okBuf = Buffer.from(bigOk, 'utf8');
      const beginOk = await operationsByName.begin_page_upload!.handler(ctx, {
        slug: 'atoms/2026-06-21/big-restore-bad',
        mode: 'create',
        source_id: SRC,
        total_bytes: okBuf.length,
        sha256: createHash('sha256').update(okBuf).digest('hex'),
        request_id: randomUUID(),
      }) as { upload_id: string };
      for (let off = 0, part = 0; off < okBuf.length; off += chunkSize, part++) {
        const slice = okBuf.subarray(off, Math.min(off + chunkSize, okBuf.length));
        await operationsByName.upload_page_part!.handler(ctx, {
          upload_id: beginOk.upload_id,
          part,
          text: slice.toString('utf8'),
          part_sha256: createHash('sha256').update(slice).digest('hex'),
        });
      }
      await commitLarge(beginOk.upload_id);
      await engine.executeRaw(
        `UPDATE pages SET frontmatter = frontmatter || '{"rights":{"visibility":"restricted"}}'::jsonb WHERE source_id=$1 AND slug=$2`,
        [SRC, 'atoms/2026-06-21/big-restore-bad'],
      );
      const bigSnap = await engine.readPageSnapshot('atoms/2026-06-21/big-restore-bad', { sourceId: SRC });
      await operationsByName.delete_page!.handler(ctx, { slug: 'atoms/2026-06-21/big-restore-bad', source_id: SRC, expected_revision: bigSnap!.revision, request_id: randomUUID() });
      const bigDelSnap = await engine.readPageSnapshot('atoms/2026-06-21/big-restore-bad', { sourceId: SRC, includeDeleted: true });
      let unreadRestoreErr: unknown;
      try {
        await operationsByName.restore_page!.handler(ctx, { slug: 'atoms/2026-06-21/big-restore-bad', source_id: SRC, expected_revision: bigDelSnap!.revision, request_id: randomUUID() });
      } catch (err) {
        unreadRestoreErr = err;
      }
      expect(unreadRestoreErr).toBeInstanceOf(OperationError);
      expect((unreadRestoreErr as OperationError).code).toBe('invalid_atom_frontmatter');
    }));

    test('managed sync holds malformed and conflicting atom files while importing unrelated files and legacy v1 atoms cleanly', () => withBrain(backend, async (engine) => {
      const home = mkdtempSync(join(tmpdir(), 'gbrain-atom-sync-'));
      const root = join(home, 'repo');
      mkdirSync(join(root, 'atoms'), { recursive: true });
      mkdirSync(join(root, 'people'), { recursive: true });
      const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
      const env = { GBRAIN_HOME: home };
      try {
        git('init', '-q');
        writeFileSync(join(root, 'people', 'zed-example.md'), '---\ntype: person\ntitle: Zed Example\n---\nZed is an example person.\n');
        writeFileSync(join(root, 'atoms', 'bad-atom.md'), '---\ntype: atom\nschema: atom/v2\natom_id: atom:bad-sync\nrights:\n  visibility: private\n---\nNested ACL.\n');
        writeFileSync(join(root, 'atoms', 'dup-a.md'), '---\ntype: atom\nschema: atom/v2\natom_id: atom:sync-shared\nkind: claim\n---\nFirst claim.\n');
        writeFileSync(join(root, 'atoms', 'dup-b.md'), '---\ntype: atom\nschema: atom/v2\natom_id: atom:sync-shared\nkind: claim\n---\nSecond claim.\n');
        writeFileSync(join(root, 'atoms', 'legacy-1.md'), '---\ntype: atom\nid: legacy-dup-id\nrights: CC-BY-4.0\nsources:\n  - title: Notes\n    url: https://example.com\n---\nLegacy one.\n');
        writeFileSync(join(root, 'atoms', 'legacy-2.md'), '---\ntype: atom\nid: legacy-dup-id\n---\nLegacy two.\n');
        git('add', '-A');
        git('-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'seed');
        await disposePersistenceConsumer(engine);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await engine.executeRaw('UPDATE sources SET local_path=$1 WHERE id=$2', [root, SRC]);
        await withEnv(env, () => claimWorktree(engine, SRC, root));
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        const res = await withEnv(env, () => performManagedSync(engine, { sourceId: SRC, noPull: true, noEmbed: true, noExtract: true }));
        expect(res.status).toBe('first_sync');
        expect(await engine.getPage('people/zed-example', { sourceId: SRC })).not.toBeNull();
        expect(await engine.getPage('atoms/legacy-1', { sourceId: SRC })).not.toBeNull();
        expect(await engine.getPage('atoms/legacy-2', { sourceId: SRC })).not.toBeNull();
        expect(await engine.getPage('atoms/dup-a', { sourceId: SRC })).not.toBeNull();
        expect(await engine.getPage('atoms/bad-atom', { sourceId: SRC })).toBeNull();
        expect(await engine.getPage('atoms/dup-b', { sourceId: SRC })).toBeNull();
      } finally {
        await disposePersistenceConsumer(engine);
        rmSync(home, { recursive: true, force: true });
      }
    }), 120_000);

    test('Pass 3 unit regressions: numeric derived_from preserved, .md asset_page_slug dedup, byte_range citation refusal, lossless nested serializer, linear citation punctuation trim', async () => {
      // 1. Numeric derived_from entry preserved alongside structured sources
      const fmNum: Record<string, unknown> = {
        type: 'atom',
        schema: 'atom/v2',
        atom_id: 'atom:num-derived',
        derived_from: [2024],
        sources: [{ medium: 'text_passage', asset_page_slug: 'notes/pub' }],
      };
      syncAtomOriginLineage(fmNum, parseAtomFrontmatter(fmNum));
      expect(fmNum.derived_from).toEqual([2024, 'notes/pub']);

      // 2. asset_page_slug ending in .md deduplicates cleanly without growth and passes assertStoredAtomRestorable
      const fmMd: Record<string, unknown> = {
        type: 'atom',
        schema: 'atom/v2',
        atom_id: 'atom:md-dedup',
        sources: [{ medium: 'text_passage', asset_page_slug: 'notes/clip.md' }],
      };
      expect(syncAtomOriginLineage(fmMd, parseAtomFrontmatter(fmMd))).toBe(true);
      expect(fmMd.derived_from).toEqual(['notes/clip']);
      expect(syncAtomOriginLineage(fmMd, parseAtomFrontmatter(fmMd))).toBe(false);
      expect(fmMd.derived_from).toEqual(['notes/clip']);
      expect(() => assertStoredAtomRestorable('atom', fmMd)).not.toThrow();

      // 3. byte_range without slice_sha256_16 refuses instead of falling through to image-v1
      expect(() => locatorToCitationId({
        medium: 'text_passage',
        asset_page_slug: 'notes/doc',
        fingerprint: FP64_A,
        byte_range: [0, 42],
      }, { scopeSlug: 'default' })).toThrow(OperationError);

      // 4. serializeAtomFrontmatter preserves unknown nested fields (e.g. citation_id, x_note) on sources/interpretations/relations
      const rawNested: Record<string, unknown> = {
        type: 'atom',
        schema: 'atom/v2',
        atom_id: 'atom:nested-rt',
        sources: [{
          medium: 'video_shot',
          asset_page_slug: 'media/demo',
          range_ms: [1000, 2000],
          citation_id: `cit:v1:default:${FP16_A}:media-v1:media/demo#t=1000-2000`,
          x_custom_loc: 'keep-me',
        }],
        interpretations: [{
          id: 'interp-1',
          at: '2026-06-21T00:00:00Z',
          by: 'alice',
          text: 'Initial note',
          x_custom_interp: 7,
        }],
        relations: [{
          target: 'atom:other',
          predicate: 'supports',
          x_custom_rel: true,
        }],
      };
      const parsedNested = parseAtomFrontmatter(rawNested);
      const serializedNested = serializeAtomFrontmatter(parsedNested, rawNested);
      const serSources = serializedNested.sources as Array<Record<string, unknown>>;
      expect(serSources[0]?.citation_id).toBe(`cit:v1:default:${FP16_A}:media-v1:media/demo#t=1000-2000`);
      expect(serSources[0]?.x_custom_loc).toBe('keep-me');
      expect((serializedNested.interpretations as Array<Record<string, unknown>>)[0]?.x_custom_interp).toBe(7);
      expect((serializedNested.relations as Array<Record<string, unknown>>)[0]?.x_custom_rel).toBe(true);

      // 5. citationValidator handles pathological dot run without catastrophic backtracking
      const evilDots = 'cit:v1:' + '.'.repeat(50_000) + 'a';
      const findings = await citationValidator.validate({
        slug: 'compositions/redos',
        type: 'composition',
        compiledTruth: `This claim references ${evilDots} with enough words to validate paragraph citations.`,
        timeline: '',
        frontmatter: {},
        engine: {} as never,
      });
      expect(findings.length).toBeGreaterThan(0);
    });

    test('Pass 3 runtime regressions: numeric derived_from privacy, synced atom edit/delete/purge, purge tombstone, curated withdrawal cleanup, implicit type update, deleted-version revert, unmanaged atoms-restore', () => withBrain(backend, async (engine) => {
      const logger = { info() {}, warn() {}, error() {} };
      const localCtx = { engine, config: { engine: engine.kind } as never, remote: false, dryRun: false, sourceId: SRC, logger };
      const remoteCtx = { engine, config: { engine: engine.kind } as never, remote: true, dryRun: false, sourceId: SRC, logger };

      // A. Numeric derived_from: [2024] stays hidden from remote=true when page '2024' is private
      await operationsByName.put_page!.handler(localCtx, {
        slug: '2024',
        source_id: SRC,
        content: ['---', 'type: note', 'title: Private 2024', 'visibility: private', '---', 'Secret 2024 note.', ''].join('\n'),
        request_id: randomUUID(),
      });
      await operationsByName.put_page!.handler(localCtx, {
        slug: 'notes/pub-source',
        source_id: SRC,
        content: ['---', 'type: note', 'title: Public Source', 'visibility: world', '---', 'Public body.', ''].join('\n'),
        request_id: randomUUID(),
      });
      await operationsByName.put_page!.handler(localCtx, {
        slug: 'atoms/2026-06-21/num-derived-priv',
        source_id: SRC,
        content: [
          '---',
          'type: atom',
          'schema: atom/v2',
          'atom_id: atom:num-derived-priv',
          'visibility: world',
          'derived_from:',
          '  - 2024',
          'sources:',
          '  - medium: text_passage',
          '    asset_page_slug: notes/pub-source',
          '---',
          'Derived from private 2024.',
          '',
        ].join('\n'),
        request_id: randomUUID(),
      });
      let remoteReadErr: unknown;
      try {
        await operationsByName.get_page!.handler(remoteCtx, { slug: 'atoms/2026-06-21/num-derived-priv', source_id: SRC });
      } catch (err) {
        remoteReadErr = err;
      }
      expect(remoteReadErr).toBeInstanceOf(OperationError);

      // B. Purge screen & intentCarriesPurgedContent match a purged atom whose stored content_hash includes mirrored derived_from
      const rawAtomMd = [
        '---',
        'type: atom',
        'schema: atom/v2',
        'atom_id: atom:purge-screen-1',
        'kind: claim',
        'sources:',
        '  - medium: text_passage',
        '    asset_page_slug: notes/pub-source',
        '---',
        'Purged claim content.',
        '',
      ].join('\n');
      const parsedWithMirror = parseMarkdown(rawAtomMd, 'atoms/2026-06-21/purge-screen-1.md');
      syncAtomOriginLineage(parsedWithMirror.frontmatter, parseAtomFrontmatter(parsedWithMirror.frontmatter));
      const mirroredHash = contentHash(parsedWithMirror);
      const screenRes = screenImportContent({
        content: rawAtomMd,
        path: 'atoms/2026-06-21/purge-screen-1.md',
        purgedPages: new Map([[mirroredHash, 'atoms/2026-06-21/purge-screen-1']]),
      });
      expect(screenRes.status).toBe('refused');
      if (screenRes.status === 'refused') expect(screenRes.refusal.code).toBe('purged_content');
      await engine.executeRaw(
        'INSERT INTO page_purges (source_id, slug, content_hash) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
        [SRC, 'atoms/2026-06-21/purge-screen-1', mirroredHash],
      );
      expect(await intentCarriesPurgedContent(engine, { source_id: SRC, slug: 'atoms/2026-06-21/purge-screen-1', intent: { content: rawAtomMd } }, { facts: false, pages: true })).toBe(true);

      // C. Existing atom outside atoms/ updated with schema: atom/v2 and omitted type preserves stored atom type
      await operationsByName.put_page!.handler(localCtx, {
        slug: 'notes/custom-atom-outside',
        source_id: SRC,
        content: ['---', 'type: atom', 'title: Custom Atom', '---', 'Initial body.', ''].join('\n'),
        request_id: randomUUID(),
      });
      const outsideSnap = await engine.readPageSnapshot('notes/custom-atom-outside', { sourceId: SRC });
      const updRes = await operationsByName.put_page!.handler(localCtx, {
        slug: 'notes/custom-atom-outside',
        source_id: SRC,
        expected_revision: outsideSnap!.revision,
        content: ['---', 'schema: atom/v2', 'atom_id: atom:custom-outside-1', 'kind: claim', 'title: Custom Atom', '---', 'Updated body.', ''].join('\n'),
        request_id: randomUUID(),
      });
      expect(updRes).toBeDefined();
      const updatedOutside = await engine.getPage('notes/custom-atom-outside', { sourceId: SRC });
      expect(updatedOutside?.type).toBe('atom');

      // D. Reverting an atom to a deleted tombstone version succeeds even after another live page claims its old atom_id
      await operationsByName.put_page!.handler(localCtx, {
        slug: 'atoms/2026-06-21/rev-tomb-a',
        source_id: SRC,
        content: ['---', 'type: atom', 'schema: atom/v2', 'atom_id: atom:rev-tomb-shared', 'kind: claim', '---', 'Version 1 live.', ''].join('\n'),
        request_id: randomUUID(),
      });
      const snapLiveA = await engine.readPageSnapshot('atoms/2026-06-21/rev-tomb-a', { sourceId: SRC });
      await operationsByName.delete_page!.handler(localCtx, {
        slug: 'atoms/2026-06-21/rev-tomb-a',
        source_id: SRC,
        expected_revision: snapLiveA!.revision,
        request_id: randomUUID(),
      });
      const snapDelA = await engine.readPageSnapshot('atoms/2026-06-21/rev-tomb-a', { sourceId: SRC, includeDeleted: true });
      await operationsByName.restore_page!.handler(localCtx, {
        slug: 'atoms/2026-06-21/rev-tomb-a',
        source_id: SRC,
        expected_revision: snapDelA!.revision,
        request_id: randomUUID(),
      });
      const snapRestoredA = await engine.readPageSnapshot('atoms/2026-06-21/rev-tomb-a', { sourceId: SRC });
      await operationsByName.put_page!.handler(localCtx, {
        slug: 'atoms/2026-06-21/rev-tomb-a',
        source_id: SRC,
        expected_revision: snapRestoredA!.revision,
        content: ['---', 'type: atom', 'schema: atom/v2', 'atom_id: atom:rev-tomb-a-new', 'kind: claim', '---', 'Version 2 live with new ID.', ''].join('\n'),
        request_id: randomUUID(),
      });
      await operationsByName.put_page!.handler(localCtx, {
        slug: 'atoms/2026-06-21/rev-tomb-b',
        source_id: SRC,
        content: ['---', 'type: atom', 'schema: atom/v2', 'atom_id: atom:rev-tomb-shared', 'kind: claim', '---', 'B owns shared ID now.', ''].join('\n'),
        request_id: randomUUID(),
      });
      const delVerRows = await engine.executeRaw<{ id: number }>(
        'SELECT id FROM page_versions WHERE page_id=$1 AND is_deleted = true ORDER BY id DESC LIMIT 1',
        [snapLiveA!.page.id],
      );
      expect(delVerRows.length).toBeGreaterThan(0);
      const curA = await engine.readPageSnapshot('atoms/2026-06-21/rev-tomb-a', { sourceId: SRC });
      await operationsByName.revert_version!.handler(localCtx, {
        slug: 'atoms/2026-06-21/rev-tomb-a',
        source_id: SRC,
        version_id: Number(delVerRows[0]!.id),
        expected_revision: curA!.revision,
        request_id: randomUUID(),
      });
      const afterRevA = await engine.getPage('atoms/2026-06-21/rev-tomb-a', { sourceId: SRC, includeDeleted: true });
      expect(afterRevA?.deleted_at).not.toBeNull();

      // E. Unmanaged repair atoms-restore refuses reviving a retired atom whose atom_id is now owned by another live atom
      await disposePersistenceConsumer(engine);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.putPage('notes/restore-origin', {
        type: 'note',
        title: 'Restore Origin',
        compiled_truth: 'Origin body.',
        frontmatter: { type: 'note' },
      }, { sourceId: SRC });
      const origPage = await engine.getPage('notes/restore-origin', { sourceId: SRC });
      const origHash16 = origPage!.content_hash!.slice(0, 16);
      await engine.putPage('atoms/2026-06-21/retired-dup-a', {
        type: 'atom',
        title: 'Retired Dup A',
        compiled_truth: 'Claim A.',
        frontmatter: { type: 'atom', schema: 'atom/v2', atom_id: 'atom:unmanaged-restore-dup', source_slug: 'notes/restore-origin', source_hash: origHash16, retired_by: 'managed-reextract' },
      }, { sourceId: SRC });
      await engine.softDeletePage('atoms/2026-06-21/retired-dup-a', { sourceId: SRC });
      await engine.putPage('atoms/2026-06-21/live-dup-b', {
        type: 'atom',
        title: 'Live Dup B',
        compiled_truth: 'Claim B.',
        frontmatter: { type: 'atom', schema: 'atom/v2', atom_id: 'atom:unmanaged-restore-dup' },
      }, { sourceId: SRC });
      const plan = await atomsRestoreRepair.plan(engine, { brain_id: 'test-brain', source_ids: [SRC] }, null);
      const targetItem = plan.items.find(i => i.slug === 'atoms/2026-06-21/retired-dup-a');
      expect(targetItem).toBeDefined();
      let restoreDupErr: unknown;
      try {
        await atomsRestoreRepair.apply(localCtx, targetItem!);
      } catch (err) {
        restoreDupErr = err;
      }
      expect(restoreDupErr).toBeInstanceOf(OperationError);
      expect((restoreDupErr as OperationError).code).toBe('atom_id_conflict');

      // F. retireOnEmptyRescan retires a curated atom whose verified source_quote was explicitly withdrawn
      await engine.putPage('notes/withdraw-src', {
        type: 'note',
        title: 'Withdraw Source',
        compiled_truth: 'Remaining text only.',
        frontmatter: { type: 'note' },
      }, { sourceId: SRC });
      const wSrc = await engine.getPage('notes/withdraw-src', { sourceId: SRC });
      const wSrcInc = (await engine.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id=$1', [SRC]))[0]!.incarnation;
      await engine.putPage('atoms/2026-06-21/curated-withdrawn', {
        type: 'atom',
        title: 'Curated Withdrawn',
        compiled_truth: 'Withdrawn claim.',
        frontmatter: {
          type: 'atom',
          schema: 'atom/v2',
          atom_owner: 'curated',
          source_slug: 'notes/withdraw-src',
          source_quote: 'Withdrawn exact quote.',
          source_quote_verified: 'true',
          source_hash: wSrc!.content_hash!.slice(0, 16),
        },
      }, { sourceId: SRC });
      await engine.executeRaw(
        "INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash, withdrawn_at) VALUES ($1, 'world', $2, gbrain_fact_fingerprint($3), now() + interval '5 seconds')",
        [SRC, 'notes/withdraw-src', 'Withdrawn exact quote.'],
      );
      const retiredWithdrawn = await retireOnEmptyRescan(
        engine,
        SRC,
        {
          kind: 'page',
          slug: 'notes/withdraw-src',
          content: 'Withdrawn exact quote.\n\nRemaining text only.',
          contentHash: wSrc!.content_hash!,
          identity: { pageId: Number(wSrc!.id), revision: String(wSrc!.knowledge_revision), sourceIncarnation: wSrcInc },
        },
        'Remaining text only.',
        'world',
        { runId: 'run-withdraw-curated', originLabel: 'notes/withdraw-src' },
      );
      expect(retiredWithdrawn).toEqual(['atoms/2026-06-21/curated-withdrawn']);
      const afterWithdrawn = await engine.getPage('atoms/2026-06-21/curated-withdrawn', { sourceId: SRC, includeDeleted: true });
      expect(afterWithdrawn?.deleted_at).not.toBeNull();

      // G. Managed sync of atom with sources[].asset_page_slug and no derived_from stays editable, puttable, and deletable/purgeable
      const home = mkdtempSync(join(tmpdir(), 'gbrain-atom-sync-edit-'));
      const root = join(home, 'repo');
      mkdirSync(join(root, 'atoms'), { recursive: true });
      mkdirSync(join(root, 'media'), { recursive: true });
      const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
      const env = { GBRAIN_HOME: home };
      try {
        git('init', '-q');
        writeFileSync(join(root, 'media', 'demo-clip.md'), ['---', 'type: note', 'title: Demo Clip', '---', 'Demo clip page.', ''].join('\n'));
        writeFileSync(join(root, 'atoms', 'synced-editable.md'), [
          '---',
          'type: atom',
          'schema: atom/v2',
          'atom_id: atom:synced-edit-1',
          'kind: claim',
          'sources:',
          '  - medium: video_shot',
          '    asset_page_slug: media/demo-clip',
          '    range_ms: [1000, 2000]',
          '---',
          'Original synced atom.',
          '',
        ].join('\n'));
        git('add', '-A');
        git('-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'seed');
        await engine.executeRaw('UPDATE sources SET local_path=$1 WHERE id=$2', [root, SRC]);
        await withEnv(env, () => claimWorktree(engine, SRC, root));
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        const syncRes = await withEnv(env, () => performManagedSync(engine, { sourceId: SRC, noPull: true, noEmbed: true, noExtract: true }));
        expect(syncRes.status).toBe('first_sync');
        const syncedSnap = await engine.readPageSnapshot('atoms/synced-editable', { sourceId: SRC });
        expect(syncedSnap?.page.frontmatter?.derived_from).toEqual(['media/demo-clip']);
        await withEnv(env, () => operationsByName.edit_page!.handler(localCtx, {
          slug: 'atoms/synced-editable',
          source_id: SRC,
          edits: [{ old_text: 'Original synced atom.', new_text: 'Edited synced atom.' }],
          expected_revision: syncedSnap!.revision,
          request_id: randomUUID(),
        }));
        const afterEditSnap = await engine.readPageSnapshot('atoms/synced-editable', { sourceId: SRC });
        expect(afterEditSnap?.page.compiled_truth).toContain('Edited synced atom.');
        await withEnv(env, () => operationsByName.delete_page!.handler(localCtx, {
          slug: 'atoms/synced-editable',
          source_id: SRC,
          expected_revision: afterEditSnap!.revision,
          request_id: randomUUID(),
        }));
        const afterDelete = await engine.getPage('atoms/synced-editable', { sourceId: SRC, includeDeleted: true });
        expect(afterDelete?.deleted_at).not.toBeNull();
      } finally {
        await disposePersistenceConsumer(engine);
        rmSync(home, { recursive: true, force: true });
      }
    }), 120_000);
  });
}
