/**
 * A library search may say "Verified complete coverage" only when it checked for gaps. A search with no
 * dates covers the whole library, so every declared gap and every poorly scanned page counts against it.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { classifyLibraryCoverage } from '../../src/core/libraries/coverage.ts';
import type { LibraryCallerDescriptor } from '../../src/core/libraries/grants.ts';
import type { LibraryCoverageDeclarations, LibraryEvidenceItem, LibraryManifest } from '../../src/core/libraries/types.ts';
import { attachLibraryHost, indexLibraryHost, searchLibrariesHost } from '../../src/libraries/runtime.ts';
import { writeSyntheticNewspaperCorpus } from '../fixtures/libraries/synthetic-builders.ts';

const OWNER_CALLER: LibraryCallerDescriptor = {
  isTrustedLocalCli: true,
  isUnrestrictedLocalStdio: true,
  requiredPrincipalSets: [],
  isOwner: true,
  restricted: false,
};
const NO_MATCH = 'zxqvplmkjhgf';

let engine: PGLiteEngine;
let root: string;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'gbrain-coverage-claim-'));
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  await engine?.disconnect().catch(() => {});
  rmSync(root, { recursive: true, force: true });
});

function classify(declarations: Partial<LibraryCoverageDeclarations>, extra: { since?: string; until?: string; matchedItems?: LibraryEvidenceItem[] } = {}) {
  return classifyLibraryCoverage({
    librarySlug: 'sf-1906',
    declarations: { inventory_complete: true, ...declarations },
    matchedItems: [],
    explicitScope: true,
    ...extra,
  });
}

async function attachNewspapers(slug: string, edit: (declarations: LibraryCoverageDeclarations) => void): Promise<string> {
  const archive = mkdtempSync(join(root, 'archive-'));
  const home = mkdtempSync(join(root, 'home-'));
  writeSyntheticNewspaperCorpus(archive);
  const manifestPath = join(archive, 'library.manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as LibraryManifest;
  manifest.library_slug = slug;
  edit(manifest.coverage_declarations);
  writeFileSync(manifestPath, JSON.stringify(manifest));
  await attachLibraryHost(engine, {
    librarySlug: slug,
    title: 'Synthetic newspapers',
    adapterId: 'newspaper-ocr-v1',
    backend: 'local',
    bucketUri: archive,
    configuredBackupBucket: null,
    gbrainHome: home,
  });
  await indexLibraryHost(engine, { librarySlug: slug, gbrainHome: home });
  return home;
}

describe('a zero-match search claims complete coverage only when it is true', () => {
  test('an undated search reports declared gaps instead of claiming complete coverage', () => {
    const missing = classify({ known_missing_issues: [{ date_from: '1906-04-19', date_to: '1906-04-20', reason: 'Press burned.' }] });
    expect(missing.map((c) => [c.state, c.do_not_infer_silence])).toEqual([['missing_issue', true]]);

    const scans = classify({ incomplete_ocr_issues: [{ date: '1906-04-21', reason: 'Smudged.' }] });
    expect(scans.map((c) => [c.state, c.do_not_infer_silence])).toEqual([['incomplete_ocr', true]]);

    const uncertain = classify({ uncertain_items: [{ key: 'issues/1906-04-21.jsonl', reason: 'Illegible column.' }] });
    expect(uncertain.map((c) => [c.state, c.do_not_infer_silence])).toEqual([['incomplete_ocr', true]]);
  });

  test('a declared gap with no usable date counts against dated and undated searches', () => {
    const gaps = { known_missing_issues: [{ issue_key: 'extra-edition', reason: 'Never scanned.' }] };
    for (const window of [{}, { since: '1906-04-18', until: '1906-04-18' }]) {
      const notices = classify(gaps, window);
      expect(notices.map((c) => c.state)).toEqual(['missing_issue']);
      expect(notices[0]!.message).toContain('extra-edition');
    }
  });

  test('a library with no gaps still gets the claim, and an undated search with matches gains no gap notice', () => {
    expect(classify({}).map((c) => [c.state, c.do_not_infer_silence])).toEqual([['searched_no_match', false]]);
    const hit = { ocr_status: 'complete', scan_ref: null } as LibraryEvidenceItem;
    expect(classify({ known_missing_issues: [{ date: '1906-04-19', reason: 'Press burned.' }] }, { matchedItems: [hit] })).toEqual([]);
  });

  test('an undated search of an indexed library finds poor scans the manifest never declared', async () => {
    const slug = 'undeclared-poor-scans';
    const home = await attachNewspapers(slug, (d) => {
      delete d.known_missing_issues;
      delete d.incomplete_ocr_issues;
      delete d.uncertain_items;
    });
    const res = await searchLibrariesHost(engine, {
      query: NO_MATCH, caller: OWNER_CALLER, gbrainHome: home, requestedSlugs: [slug], explicitScope: true,
    });
    expect(res.items).toEqual([]);
    expect(res.coverage.map((c) => [c.state, c.do_not_infer_silence])).toEqual([['incomplete_ocr', true]]);
  });

  test('a follow-up pin that resolves to nothing never claims a completed search', async () => {
    const slug = 'unresolved-pin';
    const home = await attachNewspapers(slug, (d) => {
      delete d.known_missing_issues;
      delete d.incomplete_ocr_issues;
      delete d.uncertain_items;
    });
    const first = await searchLibrariesHost(engine, {
      query: 'refugees', caller: OWNER_CALLER, gbrainHome: home, requestedSlugs: [slug], explicitScope: true,
    });
    const pin = first.pins[0]!;
    const res = await searchLibrariesHost(engine, {
      query: NO_MATCH, caller: OWNER_CALLER, gbrainHome: home, explicitScope: true,
      libraryPins: [{ ...pin, citation_id: undefined, object_sha256: '0'.repeat(64), doc_canonical_key: 'no-such-doc', revision_id: 'no-such-revision' }],
    });
    expect(res.items).toEqual([]);
    expect(res.coverage.some((c) => c.state === 'searched_no_match')).toBe(false);
  });
});
