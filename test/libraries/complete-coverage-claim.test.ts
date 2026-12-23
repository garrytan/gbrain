/**
 * A library search may say "Verified complete coverage" only when it checked for gaps. A search with no
 * dates covers the whole library, so every declared gap and every poorly scanned page counts against it.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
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

type Row = Record<string, unknown>;

/** Attach the synthetic newspapers with edited declarations and, optionally, edited rows. */
async function attachNewspapers(
  slug: string,
  edit: (declarations: LibraryCoverageDeclarations) => void,
  editRow?: (row: Row) => void,
): Promise<string> {
  const archive = mkdtempSync(join(root, 'archive-'));
  const home = mkdtempSync(join(root, 'home-'));
  writeSyntheticNewspaperCorpus(archive);
  const manifestPath = join(archive, 'library.manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as LibraryManifest;
  manifest.library_slug = slug;
  edit(manifest.coverage_declarations);
  if (editRow) {
    for (const object of manifest.objects) {
      const file = join(archive, object.key);
      const rows = readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Row);
      rows.forEach(editRow);
      const bytes = Buffer.from(rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
      writeFileSync(file, bytes);
      object.size_bytes = bytes.byteLength;
      object.content_sha256 = createHash('sha256').update(bytes).digest('hex');
    }
  }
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

const noDeclaredGaps = (d: LibraryCoverageDeclarations): void => {
  delete d.known_missing_issues;
  delete d.incomplete_ocr_issues;
  delete d.uncertain_items;
};

async function states(slug: string, home: string, window: { since?: string; until?: string } = {}, extra: Record<string, unknown> = {}) {
  const res = await searchLibrariesHost(engine, {
    query: NO_MATCH, caller: OWNER_CALLER, gbrainHome: home, requestedSlugs: [slug], explicitScope: true, ...window, ...extra,
  });
  expect(res.items).toEqual([]);
  return res.coverage.map((c) => [c.state, c.do_not_infer_silence]);
}

const APRIL_18 = { since: '1906-04-18', until: '1906-04-18' };

describe('a zero-match search claims complete coverage only when it is true', () => {
  test('an undated search reports declared gaps instead of claiming complete coverage', () => {
    const missing = classify({ known_missing_issues: [{ date_from: '1906-04-19', date_to: '1906-04-20', reason: 'Press burned.' }] });
    expect(missing.map((c) => [c.state, c.do_not_infer_silence])).toEqual([['missing_issue', true]]);

    const scans = classify({ incomplete_ocr_issues: [{ date: '1906-04-21', reason: 'Smudged.' }] });
    expect(scans.map((c) => [c.state, c.do_not_infer_silence])).toEqual([['incomplete_ocr', true]]);

    const uncertain = classify({ uncertain_items: [{ key: 'issues/1906-04-21.jsonl', reason: 'Illegible column.' }] });
    expect(uncertain.map((c) => [c.state, c.do_not_infer_silence])).toEqual([['unknown_inventory', true]]);
  });

  test('a declared gap with no usable date counts against dated and undated searches', () => {
    const gaps = { known_missing_issues: [{ issue_key: 'extra-edition', reason: 'Never scanned.' }] };
    for (const window of [{}, { since: '1906-04-18', until: '1906-04-18' }]) {
      const notices = classify(gaps, window);
      expect(notices.map((c) => c.state)).toEqual(['missing_issue']);
      expect(notices[0]!.message).toContain('extra-edition');
    }
  });

  test('a gap is ruled out only when its known bounds put it outside the window', () => {
    const state = (gap: Row, window: { since?: string; until?: string } = {}) =>
      classify({ known_missing_issues: [{ reason: 'Lost.', ...gap }] }, window).map((c) => c.state);
    expect(state({ date: '0000-00-00' })).toEqual(['missing_issue']);
    expect(state({ date: '1906-02-31' }, APRIL_18)).toEqual(['missing_issue']);
    expect(state({ date_from: '1906-04-10', date_to: 'unknown' }, APRIL_18)).toEqual(['missing_issue']);
    expect(state({ date_from: '1906-04-19', date_to: 'unknown' }, APRIL_18)).toEqual(['searched_no_match']);
    expect(state({ date_from: '1906-04-19', date_to: '1906-04-20' }, APRIL_18)).toEqual(['searched_no_match']);
  });

  test('a library with no gaps still gets the claim, and an undated search with matches gains no gap notice', () => {
    expect(classify({}).map((c) => [c.state, c.do_not_infer_silence])).toEqual([['searched_no_match', false]]);
    const hit = { ocr_status: 'complete', scan_ref: null } as LibraryEvidenceItem;
    expect(classify({ known_missing_issues: [{ date: '1906-04-19', reason: 'Press burned.' }] }, { matchedItems: [hit] })).toEqual([]);
  });

  test('an undated search finds poor scans the manifest never declared, and leaves a clean library alone', async () => {
    const poor = await attachNewspapers('undeclared-poor-scans', noDeclaredGaps);
    expect(await states('undeclared-poor-scans', poor)).toEqual([['incomplete_ocr', true]]);
    expect(await states('undeclared-poor-scans', poor, APRIL_18)).toEqual([['searched_no_match', false]]);

    const clean = await attachNewspapers('clean-library', noDeclaredGaps, (row) => { row.ocr_status = 'complete'; row.ocr_confidence = 0.99; });
    expect(await states('clean-library', clean)).toEqual([['searched_no_match', false]]);
    expect(await states('clean-library', clean, {}, { isolateSubprocess: true, timeoutMs: 30_000 })).toEqual([['searched_no_match', false]]);
  });

  test('a dated search covers pages stamped with a time on that day, and reports pages it cannot place', async () => {
    const stamped = await attachNewspapers('timestamped-pages', noDeclaredGaps, (row) => {
      if (row.issue_date === '1906-04-18') { row.issue_date = '1906-04-18T14:30:00Z'; row.ocr_status = 'partial'; }
    });
    expect(await states('timestamped-pages', stamped, APRIL_18)).toEqual([['incomplete_ocr', true]]);
    const found = await searchLibrariesHost(engine, {
      query: 'refugees', caller: OWNER_CALLER, gbrainHome: stamped, requestedSlugs: ['timestamped-pages'], explicitScope: true, ...APRIL_18,
    });
    expect(found.items.length).toBeGreaterThan(0);

    const undated = await attachNewspapers('undated-pages', noDeclaredGaps, (row) => {
      row.ocr_status = 'complete';
      row.ocr_confidence = 0.99;
      if (row.issue_date === '1906-04-22') row.issue_date = '1906-02-31';
      if (row.issue_date === '1906-04-21') row.issue_date = 'now';
    });
    expect(await states('undated-pages', undated, APRIL_18)).toEqual([['unknown_inventory', true]]);
    expect(await states('undated-pages', undated)).toEqual([['searched_no_match', false]]);
  });

  test('an uncertain item counts against a dated search only when its pages fall in the window', async () => {
    const slug = 'uncertain-item';
    const home = await attachNewspapers(slug, (d) => {
      noDeclaredGaps(d);
      d.uncertain_items = [{ key: 'issues/1906-04-18.jsonl', reason: 'Column illegible.' }];
    });
    expect(await states(slug, home, APRIL_18)).toEqual([['unknown_inventory', true]]);
    expect(await states(slug, home, { since: '1906-04-22', until: '1906-04-22' })).toEqual([['searched_no_match', false]]);
  });

  test('an index with no coverage record falls back to every uncertain item the manifest declares', async () => {
    const slug = 'no-coverage-record';
    const home = await attachNewspapers(slug, (d) => {
      noDeclaredGaps(d);
      d.uncertain_items = [{ key: 'issues/1906-04-18.jsonl', reason: 'Column illegible.' }];
    }, (row) => { row.ocr_status = 'complete'; row.ocr_confidence = 0.99; });
    expect(await states(slug, home)).toEqual([['unknown_inventory', true]]);
    const snapshots = [...new Bun.Glob('**/*').scanSync({ cwd: home, absolute: true, dot: true })].filter((f) => /snap_[^/]*$/.test(f) && !/-(wal|shm)$/.test(f));
    expect(snapshots.length).toBe(1);
    const db = new Database(snapshots[0]!);
    db.run('DELETE FROM coverage_ledger');
    db.close();
    expect(await states(slug, home)).toEqual([['unknown_inventory', true]]);
  });

  test('a follow-up scoped to one publication ignores poor scans in another', async () => {
    const slug = 'two-papers';
    const home = await attachNewspapers(slug, noDeclaredGaps, (row) => {
      if (row.issue_date === '1906-04-22') row.publication_key = 'second-paper';
    });
    const first = await searchLibrariesHost(engine, {
      query: 'camp registration', caller: OWNER_CALLER, gbrainHome: home, requestedSlugs: [slug], explicitScope: true,
      since: '1906-04-22', until: '1906-04-22',
    });
    const pin = first.pins[0]!;
    expect(pin.publication_key).toBe('second-paper');
    expect(await states(slug, home, {}, { libraryPins: [pin] })).toEqual([['searched_no_match', false]]);
    expect(await states(slug, home)).toEqual([['incomplete_ocr', true]]);
  });

  test('a follow-up pin that resolves to nothing never claims a completed search', async () => {
    const slug = 'unresolved-pin';
    const home = await attachNewspapers(slug, noDeclaredGaps);
    const first = await searchLibrariesHost(engine, {
      query: 'refugees', caller: OWNER_CALLER, gbrainHome: home, requestedSlugs: [slug], explicitScope: true,
    });
    const { citation_id: _dropped, ...pin } = first.pins[0]!;
    const unresolved = { ...pin, object_sha256: '0'.repeat(64), doc_canonical_key: 'no-such-doc', revision_id: 'no-such-revision' };
    const res = await searchLibrariesHost(engine, {
      query: NO_MATCH, caller: OWNER_CALLER, gbrainHome: home, explicitScope: true,
      libraryPins: [unresolved as (typeof first.pins)[number]],
    });
    expect(res.items).toEqual([]);
    expect(res.coverage.some((c) => c.state === 'searched_no_match')).toBe(false);
  });
});
