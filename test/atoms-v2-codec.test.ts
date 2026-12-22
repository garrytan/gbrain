import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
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
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends, type TestBackend } from './helpers/test-backends.ts';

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
    // Lineage mirroring populates derived_from and source_slug from sources[].asset_page_slug
    expect(reparsed.rawFrontmatter.derived_from).toEqual(['media/demo-1968-cut-a', 'notes/design-memo']);
    expect(reparsed.rawFrontmatter.source_slug).toBe('media/demo-1968-cut-a');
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
      range_ms: [3661500, 3665000],
      channel: 'caption',
    }, { scopeSlug: 'default' });
    expect(locUri).toBe(`cit:v1:default:${FP16_A}:media-v1:media/demo-cut-a#t=3661500-3665000;ed=cut-a;ch=caption`);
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
          expect((badErr as OperationError).reason).toBe('nested_acl_forbidden');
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
        expect(stored!.frontmatter.source_slug).toBe('media/demo-talk-cut-a');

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
      }), 60_000);
    });
  }
});
