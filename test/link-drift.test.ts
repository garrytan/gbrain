/**
 * #8358: link drift preview and apply.
 *
 * Protects: a page whose stored derived links differ from what the current extractor derives from the same text
 * (the state an older extractor leaves behind, since inference fixes do not move the extractor watermark) is listed
 * by the read-only preview with the edge it would retype or remove; the preview writes nothing; apply re-extracts
 * exactly the listed pages only when the operator confirms the digest of the current drift, after which the
 * preview is empty; a page that already matches is never listed; a page still stale for extraction is counted as
 * pending (the stale drain owns it), not listed; the slug window continues with next_after_slug.
 * Fails when: the preview misses a retyped or stale edge, lists a page that matches, writes during a preview,
 * applies under another digest, or leaves the drift after a confirmed apply.
 * Seams: none (production entry points); the older extractor's output is written into `links` directly.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { extractManagedStaleLinks } from '../src/core/persistence/links-maintenance.ts';
import { applyLinkDrift, previewLinkDrift } from '../src/core/link-drift.ts';
import { parseLinkDriftArgs } from '../src/commands/extract-link-drift.ts';

const SOURCE = 'default';
let engine: PGLiteEngine;

async function page(slug: string, type: string, body: string) {
  await engine.putPage(slug, { type, title: slug.split('/').pop()!, compiled_truth: body, frontmatter: {} }, { sourceId: SOURCE });
}

async function edges(from: string) {
  const rows = await engine.executeRaw<{ edge: string }>(`SELECT t.slug || ' ' || l.link_type || ' ' || coalesce(l.link_source, '') AS edge
    FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id WHERE f.slug = $1`, [from]);
  return rows.map(r => r.edge).sort();
}

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await page('companies/acme-example', 'company', 'Acme Example makes harbor ledgers.');
  await page('companies/globex-example', 'company', 'Globex Example makes signals.');
  await page('people/alice-example', 'person', 'Alice Example invested in [[companies/acme-example]] in 2024.');
  await page('people/bob-example', 'person', 'Bob Example works at [[companies/acme-example]].');
  // The managed drain extracts every page and stamps it fresh, as a running brain's cycle does.
  await extractManagedStaleLinks(engine, { sourceId: SOURCE, mentions: false });
}, 60_000);

afterAll(async () => { await engine.disconnect(); });

describe('link drift (#8358)', () => {
  test('a brain the current extractor derived has no drift', async () => {
    const preview = await previewLinkDrift(engine, { sourceId: SOURCE });
    expect(preview).toMatchObject({ scanned: 4, pending: 0, skipped: 0, drifted: 0, pages: [], next_after_slug: null });
  });

  test('preview lists a retyped and a stale edge without writing; apply needs the current digest', async () => {
    const before = await edges('people/alice-example');
    expect(before).toHaveLength(1);
    const now = before[0]!.split(' ')[1]!;
    const older = now === 'mentions' ? 'works_at' : 'mentions';
    // What an older extractor left: another type on Alice's edge, and an edge from Bob that his text no longer makes.
    await engine.executeRaw(`UPDATE links SET link_type = $1 WHERE from_page_id = (SELECT id FROM pages WHERE slug = 'people/alice-example')`, [older]);
    await engine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, link_source, context)
      SELECT f.id, t.id, 'mentions', 'markdown', '' FROM pages f, pages t WHERE f.slug = 'people/bob-example' AND t.slug = 'companies/globex-example'`);
    const stored = { alice: await edges('people/alice-example'), bob: await edges('people/bob-example') };

    const preview = await previewLinkDrift(engine, { sourceId: SOURCE });
    expect(preview.drifted).toBe(2);
    expect(preview.totals).toEqual({ retyped: 1, reversed: 0, added: 0, removed: 1 });
    const alice = preview.pages.find(p => p.slug === 'people/alice-example')!;
    expect(alice.retyped).toEqual([expect.objectContaining({ from: 'people/alice-example', to: 'companies/acme-example', was: older, type: now })]);
    const bob = preview.pages.find(p => p.slug === 'people/bob-example')!;
    expect(bob.removed).toEqual([expect.objectContaining({ from: 'people/bob-example', to: 'companies/globex-example', type: 'mentions' })]);
    expect(preview.digest).toMatch(/^[0-9a-f]{64}$/);
    // Read-only.
    expect({ alice: await edges('people/alice-example'), bob: await edges('people/bob-example') }).toEqual(stored);

    const refused = await applyLinkDrift(engine, { sourceId: SOURCE, confirm: '0'.repeat(64) });
    expect(refused).toEqual({ status: 'digest_mismatch', digest: preview.digest, drifted: 2 });
    expect({ alice: await edges('people/alice-example'), bob: await edges('people/bob-example') }).toEqual(stored);

    const applied = await applyLinkDrift(engine, { sourceId: SOURCE, confirm: preview.digest });
    expect(applied).toMatchObject({ status: 'applied', drifted: 2, pages: 2 });
    expect(await edges('people/alice-example')).toEqual(before);
    expect(await edges('people/bob-example')).not.toContain('companies/globex-example mentions markdown');
    expect((await previewLinkDrift(engine, { sourceId: SOURCE })).drifted).toBe(0);
    expect(await applyLinkDrift(engine, { sourceId: SOURCE, confirm: (await previewLinkDrift(engine, { sourceId: SOURCE })).digest })).toMatchObject({ status: 'unchanged' });
  }, 60_000);

  test('a page still stale for extraction is pending, not drift', async () => {
    await page('people/carol-example', 'person', 'Carol Example works at [[companies/globex-example]].');
    const preview = await previewLinkDrift(engine, { sourceId: SOURCE });
    expect(preview).toMatchObject({ scanned: 5, pending: 1, drifted: 0 });
    await extractManagedStaleLinks(engine, { sourceId: SOURCE, mentions: false });
    expect(await previewLinkDrift(engine, { sourceId: SOURCE })).toMatchObject({ scanned: 5, pending: 0, drifted: 0 });
  }, 60_000);

  test('the slug window continues with next_after_slug', async () => {
    const first = await previewLinkDrift(engine, { sourceId: SOURCE, limit: 3 });
    expect(first).toMatchObject({ scanned: 3, next_after_slug: 'people/alice-example' });
    const rest = await previewLinkDrift(engine, { sourceId: SOURCE, limit: 3, afterSlug: first.next_after_slug! });
    expect(rest).toMatchObject({ scanned: 2, next_after_slug: null, after_slug: 'people/alice-example' });
  });
});

describe('gbrain extract --link-drift flags', () => {
  test('defaults, window flags and the apply digest', () => {
    expect(parseLinkDriftArgs(['--link-drift'])).toEqual({ sourceId: 'default', limit: 200, afterSlug: '', json: false, digest: undefined });
    expect(parseLinkDriftArgs(['--link-drift', '--source-id', 'notes', '--limit', '50', '--after-slug', 'people/a', '--json', '--apply-digest', 'a'.repeat(64)]))
      .toEqual({ sourceId: 'notes', limit: 50, afterSlug: 'people/a', json: true, digest: 'a'.repeat(64) });
  });

  test('refuses unknown flags, a limit out of range, a missing value and a malformed digest', () => {
    for (const args of [['--confirm', 'x'], ['--limit', '0'], ['--limit', '1001'], ['--source-id'], ['--apply-digest', 'abc']]) {
      expect(() => parseLinkDriftArgs(['--link-drift', ...args])).toThrow();
    }
  });
});
