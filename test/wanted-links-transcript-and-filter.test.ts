/**
 * #12830 (Parts 1, 2, 3) on PGLite + pure unit tests for shell/asset filtering.
 * Postgres PG16 arm: test/e2e/wanted-links-transcript-and-filter-postgres.test.ts.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import {
  isAllowedWantedTarget,
  isNonNoteAssetTarget,
  isShellExpressionTarget,
  isTranscriptOriginForWantedLinks,
} from '../src/core/wanted-links-filter.ts';
import { extractPageLinks } from '../src/core/link-extraction.ts';
import { collectWantedLinks, possibleWantedRows } from '../src/core/wanted-links.ts';
import {
  part1And3TranscriptIngestEndToEnd,
  part2ShellAssetRejectionAndLegitimateHandwrittenWikilinks,
  writer1LinksPreparationSuppressesTranscripts,
  writer2EffectLinksEnforcesAuthoredRefAndTranscriptSuppression,
  writers345AndExistingDerivedCleanupPreserveTranscripts,
} from './helpers/wanted-links-12830-scenarios.ts';

describe('#12830 pure predicates', () => {
  test('isTranscriptOriginForWantedLinks checks both source_kind and frontmatter.transcript_import', () => {
    expect(isTranscriptOriginForWantedLinks({ source_kind: 'transcript:codex', frontmatter: {} })).toBe(true);
    expect(isTranscriptOriginForWantedLinks({ source_kind: 'TRANSCRIPT:claude-code', frontmatter: null })).toBe(true);
    expect(isTranscriptOriginForWantedLinks({ source_kind: null, frontmatter: { source_kind: 'transcript:openclaw' } })).toBe(true);
    expect(isTranscriptOriginForWantedLinks({ source_kind: null, frontmatter: { transcript_import: { harness: 'codex', session_id: 's1' } } })).toBe(true);
    expect(isTranscriptOriginForWantedLinks({ source_kind: null, frontmatter: { transcript_import: true } })).toBe(true);

    expect(isTranscriptOriginForWantedLinks({ source_kind: 'put_page', frontmatter: {} })).toBe(false);
    expect(isTranscriptOriginForWantedLinks({ source_kind: 'mcp:put_page', frontmatter: { transcript_import: false } })).toBe(false);
    expect(isTranscriptOriginForWantedLinks({ source_kind: null, frontmatter: { transcript_import: null } })).toBe(false);
    expect(isTranscriptOriginForWantedLinks({ source_kind: 'code', frontmatter: {} })).toBe(false);
  });

  test('isShellExpressionTarget rejects bash/shell expressions while keeping legitimate note titles', () => {
    for (const bad of [
      '"$x" == "foo"',
      '$VAR =~ ^[0-9]+$',
      '-f "$FILE" && -r "$FILE"',
      '-z "${FOO:-}"',
      '$a -eq $b || $c != "d"',
      '! -d /tmp/foo',
      '$(git status) == ""',
      "'foo' = 'bar'",
      'foo || bar',
      'foo && bar',
      '$1',
      '$?',
      'count -gt 0',
      'a != b',
      'echo hi; ls',
      '`uname`',
    ]) {
      expect(isShellExpressionTarget(bad)).toBe(true);
    }

    for (const good of [
      'Alice Example',
      'people/alice-example',
      'companies/acme.io',
      'companies/scale.ai',
      'companies/notion.so',
      'requests/x/template-1.0.0-alignment',
      'ops/services/pointer-agent',
      'R&D Strategy',
      "Ben & Jerry's",
      "O'Reilly Media",
      "Founder's Guide",
      'Project (2026)',
      '$10M Plan',
      '$5 Coffee',
      'Dr. Jane Smith',
      'Ship It!',
      'Fast-Weigh',
      '2026-05-07-cost-plan',
      'Đức Example',
      '日本語ノート',
    ]) {
      expect(isShellExpressionTarget(good)).toBe(false);
    }
  });

  test('isNonNoteAssetTarget rejects non-note assets while keeping TLDs, versions, and code slugs', () => {
    for (const asset of [
      'mockups/settings.png',
      'diagram.SVG',
      'files/q4-deck.pdf',
      'photo.HEIC',
      'archive/backup.tar.gz',
      'font.woff2',
      'clip.mp4',
      'audio.mp3',
      'data/export.csv',
      'sheet.xlsx',
      'app.wasm',
      'bundle.js.map',
      'debug.log',
      'images/arch.svg?v=2',
      'docs/report.pdf?download=1#page=3',
    ]) {
      expect(isNonNoteAssetTarget(asset)).toBe(true);
    }

    for (const note of [
      'companies/acme.io',
      'companies/scale.ai',
      'companies/notion.so',
      'requests/x/template-1.0.0-alignment',
      'llm-wiki/entities/AI 3.0',
      'src/core/sync.ts',
      'notes/v2.0',
      'Dr. Jane Smith',
      'people/alice-example',
    ]) {
      expect(isNonNoteAssetTarget(note)).toBe(false);
    }
  });

  describe('possibleWantedRows filtering', () => {
    let engine: PGLiteEngine;
    beforeAll(async () => {
      engine = new PGLiteEngine();
      await engine.connect({});
      await engine.initSchema();
    }, 60_000);
    afterAll(async () => {
      await engine.disconnect();
    }, 60_000);

    test('filters shell expressions and non-note assets on both slug and name rows', async () => {
      const row = (ref_kind: 'slug' | 'name', target_ref: string) => ({ ref_kind, target_source_id: 'default', target_ref });
      const kept = await possibleWantedRows(engine, 'default', [
        row('name', '"$x" == "foo"'),
        row('name', '$VAR =~ ^re$'),
        row('name', 'foo && bar'),
        row('name', 'settings.png'),
        row('slug', 'mockups/settings.png'),
        row('slug', 'files/q4-deck.pdf'),
        row('slug', 'people/carol-example'),
        row('slug', 'companies/acme.io'),
        row('name', 'alice-example'),
        row('name', 'rd-strategy'),
      ]);
      expect(kept).toEqual([
        row('slug', 'people/carol-example'),
        row('slug', 'companies/acme.io'),
        row('name', 'alice-example'),
        row('name', 'rd-strategy'),
      ]);
      expect(isAllowedWantedTarget('name', 'a/b')).toBe(false);
    });
  });

  test('shell/asset filters only suppress wanted_links, never resolved link candidates to existing pages', async () => {
    const body = [
      'See [[$AAPL]], [[The "Best" Plan]], [[A > B]], and [[companies/acme-example|Acme || Co]].',
      'Unresolved noise: [[ -f "$FILE" ]], [[foo || bar]], [[images/arch.svg?v=2]], [spec](docs/report.pdf?download=1).',
    ].join('\n');
    const resolver = { resolve: async () => null, resolveBasenameMatches: async () => [] };
    const { candidates } = await extractPageLinks('notes/sample', body, {}, 'note', resolver, { globalBasename: true });
    const targetSlugs = candidates.map(c => c.targetSlug);
    expect(targetSlugs).toContain('aapl');
    expect(targetSlugs).toContain('the-best-plan');
    expect(targetSlugs).toContain('a-b');
    expect(targetSlugs).toContain('companies/acme-example');

    const wanted = collectWantedLinks({
      originSourceId: 'default',
      crossSourceAllowed: false,
      candidates,
      frontmatterUnresolved: [
        { field: 'related', name: '[[foo || bar]]' },
        { field: 'related', name: '[[images/arch.svg?v=2]]' },
        { field: 'related', name: '[[people/carol-example]]' },
      ],
      resolve: () => ({ ok: false, reason: 'missing_target' }),
    });
    expect(wanted.map(w => w.producer + ':' + w.target_ref).sort()).toEqual([
      'body:companies/acme-example',
      'frontmatter:people/carol-example',
    ]);
  });
});

describe('#12830 PGLite integration (all 5 writers, cleanup, handwritten wikilinks, codex ingest)', () => {
  test('Writer 1 (links-preparation): suppresses transcript wanted_links via source_kind and transcript_import', () =>
    writer1LinksPreparationSuppressesTranscripts(), 120_000);
  test('Writer 2 (effect-links): suppresses transcript wanted_links and requires authoredRef', () =>
    writer2EffectLinksEnforcesAuthoredRefAndTranscriptSuppression(), 120_000);
  test('Writers 3a/3b/4/5 + existing-brain cleanup prune stale transcript wanted_links without touching transcripts', () =>
    writers345AndExistingDerivedCleanupPreserveTranscripts(), 120_000);
  test('Part 2: rejects shell/asset targets while legitimate handwritten wikilinks populate and heal', () =>
    part2ShellAssetRejectionAndLegitimateHandwrittenWikilinks(), 120_000);
  test('Parts 1 + 3 end-to-end: Codex ingest skips guardian by default, imports subagent + ordinary, zero wanted_links', () =>
    part1And3TranscriptIngestEndToEnd(), 120_000);
});
