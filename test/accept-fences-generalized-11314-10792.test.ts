/**
 * #11314 + #10792: generalized preview-first accept-fences for owner-reviewed legacy conversation pages
 * and email/non-transcript pages, strictly bound to (page_id, fingerprint, content_hash) + --expect <plan_hash>.
 *
 * 1. Protects: owner can preview and accept reviewed legacy conversation pages (#10792) and reviewed Gmail pages with
 *    email-participant links (#11314) via --include-reviewed [--type T] [--slug S] --yes --expect <plan_hash>, while
 *    default accept-fences remains imported-transcript-only and ANY change to page content_hash or indexed rows
 *    automatically re-triggers doctor outside_content_fences (zero blanket allowlist).
 * 2. Fails when: default accept-fences accepts non-importer pages, owner-reviewed acceptances survive content or row
 *    changes, a hash-less record accepts an owner-reviewed page, or a new page inherits an earlier acceptance.
 * 3. PGLite and Postgres via testBackends().
 */
import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import { outsideContentFencesEntry } from '../src/commands/doctor/checks/outside-content-fences.ts';
import { runTranscripts } from '../src/commands/transcripts.ts';
import { FENCE_ACCEPTANCE_KEY, isAccepted, listOutsideFencePages, loadFenceAcceptance, planFenceAcceptance } from '../src/core/transcripts/fence-acceptance.ts';
import { EXACT_AUTHOR_MARK } from '../src/core/persistence/content-author-schema.ts';
import { _resetCliExitVerdictForTests, currentExitCode, setStdoutCapture } from '../src/core/cli-force-exit.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import type { Check } from '../src/commands/doctor.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

setDefaultTimeout(180_000);

const CLAIM = 'Sensitive cell text never shown in preview';
const FENCE = [
  '<!--- gbrain:facts:begin -->',
  '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |',
  '|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|',
  `| 1 | ${CLAIM} | fact | 0.8 | private | medium | 2026-01-01 | | conversation | |`,
  '<!--- gbrain:facts:end -->',
].join('\n');

const LEGACY_CONV = 'conversations/sessions/2026-01-02-hermes-legacy';
const EDITED_CONV = 'conversations/sessions/2026-01-03-hermes-edited';
const EMAIL_SLUG = 'emails/2026/01/gmail-thread-1';
const EMAIL_SLUG_2 = 'emails/2026/01/gmail-thread-2';

for (const backend of testBackends()) describe(`[${backend}] #11314 + #10792 generalized accept-fences`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;

  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const pg = new PGLiteEngine(); await pg.connect({ engine: 'pglite' } as never); await pg.initSchema(); engine = pg; close = () => pg.disconnect(); }
    await engine.executeRaw("INSERT INTO sources (id, name, local_path, config) VALUES ('google-example', 'google-example', NULL, '{\"kind\":\"google\"}'::jsonb) ON CONFLICT (id) DO NOTHING");
    await importFromContent(engine, 'people/alice-example', '---\ntype: person\ntitle: Alice Example\n---\n\n# Alice Example\n', { sourceId: 'google-example', noEmbed: true });
  }, 180_000);

  afterAll(async () => { await close?.(); }, 120_000);

  async function seedAll() {
    await engine.unsetConfig(FENCE_ACCEPTANCE_KEY);
    await engine.executeRaw('DELETE FROM links');
    await engine.executeRaw('DELETE FROM takes');
    await engine.executeRaw('DELETE FROM facts');
    await engine.executeRaw("DELETE FROM pages WHERE slug <> 'people/alice-example'");

    // #10792: legacy backfilled conversation + locally-edited conversation (both have transcript_import, neither is live importer)
    const convMd = (title: string, body = 'Session body.') =>
      `---\ntype: conversation\ntitle: ${title}\ningested_via: cli:transcripts-ingest\ntranscript_import:\n  harness: hermes\n  session_id: s1\n---\n\n# ${title}\n\n${body}\n\n${FENCE}\n`;
    await importFromContent(engine, LEGACY_CONV, convMd('Legacy Session'), { sourceId: 'default', noEmbed: true, ingested_via: 'cli:transcripts-ingest' });
    await engine.executeRaw("UPDATE pages SET content_author = 'legacy:cli:transcripts-ingest', content_author_hash = $2 WHERE source_id = 'default' AND slug = $1", [LEGACY_CONV, EXACT_AUTHOR_MARK]);
    await importFromContent(engine, EDITED_CONV, convMd('Edited Session'), { sourceId: 'default', noEmbed: true });
    await runExtractFacts(engine, { sourceId: 'default' });

    // #11314: Gmail email page with gbrain's email-participant link in links_fence
    await importFromContent(engine, EMAIL_SLUG, '---\ntype: email\ntitle: Gmail Thread 1\n---\n\n# Gmail Thread 1\n\nBody text.\n', { sourceId: 'google-example', noEmbed: true });
    const [emailPage] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE source_id = 'google-example' AND slug = $1", [EMAIL_SLUG]);
    const [personPage] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE source_id = 'google-example' AND slug = 'people/alice-example'");
    await engine.executeRaw(
      `INSERT INTO links (from_page_id, to_page_id, link_type, link_source, origin_page_id, origin_field)
       VALUES ($1, $2, 'mentions', 'email-participant', $1, 'links_fence')`,
      [emailPage!.id, personPage!.id],
    );
  }

  beforeEach(async () => { await seedAll(); });

  async function check(): Promise<Check> {
    const checks = await outsideContentFencesEntry.run({ engine } as unknown as DoctorContext) as Check[];
    return checks[0]!;
  }
  const listed = async () => ((await check()).details as { items: Array<{ slug: string }> }).items.map(i => i.slug).sort();

  async function cli(args: string[]): Promise<{ doc: Record<string, unknown>; exit: number }> {
    const out: string[] = [];
    _resetCliExitVerdictForTests();
    const log = spyOn(console, 'log').mockImplementation((...parts: unknown[]) => { out.push(parts.map(String).join(' ')); });
    const err = spyOn(process.stderr, 'write').mockImplementation((() => true) as never);
    setStdoutCapture(text => { out.push(text); });
    try { await runTranscripts(engine, ['accept-fences', ...args, '--json']); } finally { setStdoutCapture(null); log.mockRestore(); err.mockRestore(); }
    const exit = currentExitCode();
    _resetCliExitVerdictForTests();
    process.exitCode = 0;
    return { doc: JSON.parse(out.join('')) as Record<string, unknown>, exit };
  }

  test('default accept-fences keeps legacy conversations and email pages in not_eligible; --include-reviewed scopes by --type and --slug with --expect', async () => {
    expect(await listed()).toEqual([LEGACY_CONV, EDITED_CONV, EMAIL_SLUG].sort());

    // Default remains strictly imported_transcript only
    const defPreview = await cli([]);
    expect(defPreview.exit).toBe(0);
    expect(defPreview.doc.pages).toEqual([]);
    expect((defPreview.doc.not_eligible as Array<{ slug: string }>).map(p => p.slug).sort()).toEqual([LEGACY_CONV, EDITED_CONV, EMAIL_SLUG].sort());

    // #10792: --include-reviewed --type conversation previews and accepts only the 2 conversation pages
    const convPreview = await cli(['--include-reviewed', '--type', 'conversation']);
    expect(convPreview.exit).toBe(0);
    expect(JSON.stringify(convPreview.doc)).not.toContain(CLAIM);
    expect((convPreview.doc.pages as Array<{ slug: string }>).map(p => p.slug).sort()).toEqual([LEGACY_CONV, EDITED_CONV].sort());
    const convApplied = await cli(['--include-reviewed', '--type', 'conversation', '--yes', '--expect', String(convPreview.doc.plan_hash)]);
    expect(convApplied.exit).toBe(0);
    expect(convApplied.doc).toMatchObject({ dry_run: false, accepted: 2 });
    expect(await listed()).toEqual([EMAIL_SLUG]);

    // #11314: --include-reviewed --source-id google-example --slug EMAIL_SLUG accepts the Gmail page while preserving the link
    const emailPreview = await cli(['--include-reviewed', '--source-id', 'google-example', '--slug', EMAIL_SLUG]);
    expect(emailPreview.exit).toBe(0);
    expect((emailPreview.doc.pages as Array<{ slug: string }>).map(p => p.slug)).toEqual([EMAIL_SLUG]);
    const emailApplied = await cli(['--include-reviewed', '--source-id', 'google-example', '--slug', EMAIL_SLUG, '--yes', '--expect', String(emailPreview.doc.plan_hash)]);
    expect(emailApplied.exit).toBe(0);
    expect(emailApplied.doc).toMatchObject({ dry_run: false, accepted: 1 });

    // Doctor is now ok, and the email-participant link is still intact
    const after = await check();
    expect(after.status).toBe('ok');
    expect((after.details as { accepted_reviewed?: number }).accepted_reviewed).toBe(3);
    const [linkCount] = await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM links WHERE link_source = 'email-participant'");
    expect(linkCount!.n).toBe(1);
  });

  test('security: any content_hash change, new/edited row, new page, or missing content_hash re-triggers outside_content_fences', async () => {
    const preview = await cli(['--include-reviewed']);
    expect((preview.doc.pages as unknown[]).length).toBe(3);
    expect((await cli(['--include-reviewed', '--yes', '--expect', String(preview.doc.plan_hash)])).exit).toBe(0);
    expect((await check()).status).toBe('ok');

    // 1. Editing email body (changes content_hash, links untouched) IMMEDIATELY re-triggers warning
    await importFromContent(engine, EMAIL_SLUG, '---\ntype: email\ntitle: Gmail Thread 1\n---\n\n# Gmail Thread 1\n\nNew reply arrived.\n', { sourceId: 'google-example', noEmbed: true });
    expect(await listed()).toContain(EMAIL_SLUG);

    // 2. Editing a fact on an accepted legacy conversation re-triggers warning
    await engine.executeRaw("UPDATE facts SET visibility = 'world' WHERE source_markdown_slug = $1", [LEGACY_CONV]);
    expect(await listed()).toContain(LEGACY_CONV);

    // 3. Adding a new link/take on an accepted edited conversation re-triggers warning
    const [edPage] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE source_id = 'default' AND slug = $1", [EDITED_CONV]);
    await engine.executeRaw("INSERT INTO takes (page_id, row_num, claim, kind, holder, weight) VALUES ($1, 1, 'New take', 'take', 'owner', 0.5)", [edPage!.id]);
    expect(await listed()).toContain(EDITED_CONV);

    // 4. Re-accept all, then verify a brand-new Gmail page still warns (no blanket allowlist)
    const p2 = await cli(['--include-reviewed']);
    expect((await cli(['--include-reviewed', '--yes', '--expect', String(p2.doc.plan_hash)])).exit).toBe(0);
    expect((await check()).status).toBe('ok');

    await importFromContent(engine, EMAIL_SLUG_2, '---\ntype: email\ntitle: Gmail Thread 2\n---\n\n# Gmail Thread 2\n\nAnother thread.\n', { sourceId: 'google-example', noEmbed: true });
    const [e2] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE source_id = 'google-example' AND slug = $1", [EMAIL_SLUG_2]);
    const [person] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE source_id = 'google-example' AND slug = 'people/alice-example'");
    await engine.executeRaw("INSERT INTO links (from_page_id, to_page_id, link_type, link_source, origin_page_id, origin_field) VALUES ($1, $2, 'mentions', 'email-participant', $1, 'links_fence')", [e2!.id, person!.id]);
    expect(await listed()).toEqual([EMAIL_SLUG_2]);

    // 5. Stripping content_hash from stored owner_reviewed entry fails closed
    const stored = JSON.parse((await engine.getConfig(FENCE_ACCEPTANCE_KEY))!) as Array<Record<string, unknown>>;
    await engine.setConfig(FENCE_ACCEPTANCE_KEY, JSON.stringify(stored.map(({ content_hash: _h, ...rest }) => rest)));
    const pages = await listOutsideFencePages(engine);
    const acc = await loadFenceAcceptance(engine);
    expect(isAccepted(pages.find(p => p.slug === EMAIL_SLUG)!, acc)).toBe(false);
    expect(isAccepted(pages.find(p => p.slug === EDITED_CONV)!, acc)).toBe(false);
  });

  test('validation: whitespace-only --type or --slug refuses invalid_params instead of silently widening scope', async () => {
    await expect(planFenceAcceptance(engine, { includeReviewed: true, types: ['   '] }))
      .rejects.toMatchObject({ code: 'invalid_params' });
    await expect(planFenceAcceptance(engine, { includeReviewed: true, slugs: ['   '] }))
      .rejects.toMatchObject({ code: 'invalid_params' });
  });
});
