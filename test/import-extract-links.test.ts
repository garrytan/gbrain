/**
 * GST-4895 (Prompt 1 A1): `gbrain import <dir> --no-embed` extracts wikilink and
 * frontmatter graph edges by default on both keyless/classic and managed brains,
 * and stamps `links_extracted_at` so `gbrain doctor` stops reporting imported
 * pages as pending link extraction.
 *
 * Protects:
 *  - Classic (unmanaged) and managed `gbrain import <dir> --no-embed` produce
 *    typed wikilink + frontmatter edges visible via `backlinks` and `graph`,
 *    with zero LLM/embedding keys.
 *  - `doctor` (`links_extraction_lag`) reports 0 pages pending link extraction
 *    after import completes (including on small brains and after two-step imports
 *    whose earlier `wanted_links` targets arrive in a later import).
 *  - Internal `noExtract: true` (used by `performFullSync` and plain-directory
 *    `sync --no-extract`) still skips inline extraction.
 *  - Small-brain `links_extraction_lag` uses `readExtractionLag`'s actionable
 *    count so attendance-blocked meetings are not misreported as pending.
 *
 * Fails when: `runImport` skips link/timeline extraction or leaves
 * `links_extracted_at` NULL after import, or omits frontmatter links.
 *
 * Hermetic in-memory PGLite + isolated temp-HOME CLI spawn; no API keys needed.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { runImport } from '../src/commands/import.ts';
import { checkLinksExtractionLag } from '../src/commands/doctor.ts';
import { extractImportLinks, importLinksJsonFields, importLinksSummaryLines } from '../src/commands/import-links.ts';
import { extractStaleFromDB } from '../src/commands/extract.ts';
import { extractManagedStaleLinks } from '../src/core/persistence/links-maintenance.ts';
import { PersistenceConsumer } from '../src/core/persistence/consumer.ts';
import { effectiveLinkExtractorWatermark } from '../src/core/link-extraction-watermark.ts';
import { capabilityMissing } from '../src/core/rust-engine/errors.ts';

const REPO = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');

const ACME_MD = [
  '---',
  'type: company',
  'title: Acme Example',
  '---',
  '# Acme Example',
  '',
  'Acme Example is a Series B fintech company.',
  '',
].join('\n');

const ALICE_MD = [
  '---',
  'type: person',
  'title: Alice Example',
  'company: "[[companies/acme-example]]"',
  '---',
  '# Alice Example',
  '',
  'Alice leads engineering at [[companies/acme-example]].',
  '',
].join('\n');

const MEETING_MD = [
  '---',
  'type: meeting',
  'title: Pricing Review',
  'attendees:',
  '  - "[[people/alice-example]]"',
  'company: "[[companies/acme-example]]"',
  '---',
  '# Pricing Review',
  '',
  'Met with [[people/alice-example]] from [[companies/acme-example]] on the enterprise tier.',
  '',
].join('\n');

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function seedFixtureNotes(root: string): void {
  mkdirSync(join(root, 'companies'), { recursive: true });
  mkdirSync(join(root, 'people'), { recursive: true });
  mkdirSync(join(root, 'meetings'), { recursive: true });
  writeFileSync(join(root, 'companies', 'acme-example.md'), ACME_MD);
  writeFileSync(join(root, 'people', 'alice-example.md'), ALICE_MD);
  writeFileSync(join(root, 'meetings', '2026-04-22-pricing.md'), MEETING_MD);
}

async function runCli(
  args: string[],
  env: Record<string, string>,
  timeoutMs = 120_000,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(
      ([k]) =>
        !k.startsWith('GBRAIN_')
        && !k.startsWith('PG')
        && ![
          'DATABASE_URL',
          'SUPABASE_DB_URL',
          'DIRECT_DATABASE_URL',
          'DATABASE_DIRECT_URL',
          'OPENAI_API_KEY',
          'ANTHROPIC_API_KEY',
          'GEMINI_API_KEY',
          'VOYAGE_API_KEY',
          'JEV_TYPESAFE_API_KEY',
        ].includes(k),
    ),
  ) as Record<string, string>;
  const proc = Bun.spawn(['bun', 'run', `${REPO}/src/cli.ts`, ...args], {
    cwd: REPO,
    env: { ...base, ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const killer = setTimeout(() => {
    try { proc.kill('SIGKILL'); } catch { /* already dead */ }
  }, timeoutMs);
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { exitCode, stdout, stderr };
  } finally {
    clearTimeout(killer);
  }
}

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);

afterAll(async () => {
  if (engine) await engine.disconnect();
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
}, 60_000);

beforeEach(async () => {
  await resetPgliteState(engine);
});

describe('gbrain import extracts wikilink and frontmatter graph edges by default', () => {
  test('classic keyless brain: import extracts wikilink + frontmatter edges and clears doctor pending lag', async () => {
    const notes = makeTempDir('gbrain-imp-links-notes-');
    const home = makeTempDir('gbrain-imp-links-home-');
    seedFixtureNotes(notes);

    const result = await withEnv({ GBRAIN_HOME: home }, () =>
      runImport(engine, [notes, '--no-embed', '--json']),
    );
    expect(result.imported).toBe(3);
    expect(result.errors).toBe(0);
    expect(result.linksCreated).toBeGreaterThanOrEqual(4);

    const acmeBacklinks = await engine.getBacklinks('companies/acme-example');
    expect(acmeBacklinks.some(l => l.from_slug === 'people/alice-example' && l.link_source === 'markdown' && l.link_type === 'works_at')).toBe(true);
    expect(acmeBacklinks.some(l => l.from_slug === 'people/alice-example' && l.link_source === 'frontmatter' && l.origin_field === 'company')).toBe(true);
    expect(acmeBacklinks.some(l => l.from_slug === 'meetings/2026-04-22-pricing' && l.link_source === 'markdown')).toBe(true);

    const meetingBacklinks = await engine.getBacklinks('meetings/2026-04-22-pricing');
    expect(meetingBacklinks.some(l => l.from_slug === 'people/alice-example' && l.link_type === 'attended' && l.link_source === 'frontmatter')).toBe(true);

    const graph = await engine.traverseGraph('people/alice-example', 1);
    const aliceNode = graph.find(n => n.slug === 'people/alice-example');
    expect(aliceNode?.links.some(l => l.to_slug === 'companies/acme-example' && l.link_type === 'works_at')).toBe(true);
    expect(aliceNode?.links.some(l => l.to_slug === 'meetings/2026-04-22-pricing' && l.link_type === 'attended')).toBe(true);
    expect(graph.some(n => n.slug === 'companies/acme-example')).toBe(true);

    const stamps = await engine.executeRaw<{ slug: string; links_extracted_at: string | null }>(
      'SELECT slug, links_extracted_at FROM pages ORDER BY slug',
    );
    expect(stamps).toHaveLength(3);
    for (const row of stamps) expect(row.links_extracted_at).not.toBeNull();

    const smallCheck = await checkLinksExtractionLag(engine);
    expect(smallCheck.status).toBe('ok');
    expect(smallCheck.message).not.toContain('pending link extraction');

    const scopedCheck = await checkLinksExtractionLag(engine, { sourceId: 'default' });
    expect(scopedCheck.status).toBe('ok');
    expect((scopedCheck.details as { stale: number }).stale).toBe(0);
  }, 60_000);

  test('internal noExtract option skips inline link extraction and leaves links_extracted_at NULL', async () => {
    const notes = makeTempDir('gbrain-imp-noext-notes-');
    const home = makeTempDir('gbrain-imp-noext-home-');
    seedFixtureNotes(notes);

    const result = await withEnv({ GBRAIN_HOME: home }, () =>
      runImport(engine, [notes, '--no-embed', '--json'], { noExtract: true }),
    );
    expect(result.imported).toBe(3);
    expect(result.errors).toBe(0);
    expect(await engine.getBacklinks('companies/acme-example')).toHaveLength(0);

    const stamps = await engine.executeRaw<{ links_extracted_at: string | null }>(
      'SELECT links_extracted_at FROM pages',
    );
    expect(stamps.every(row => row.links_extracted_at === null)).toBe(true);
  }, 60_000);

  test('small-brain doctor links_extraction_lag does not report attendance-blocked meetings as pending', async () => {
    const notes = makeTempDir('gbrain-imp-att-notes-');
    const home = makeTempDir('gbrain-imp-att-home-');
    mkdirSync(join(notes, 'meetings'), { recursive: true });
    writeFileSync(
      join(notes, 'meetings', '2026-04-23-sync.md'),
      [
        '---',
        'type: meeting',
        'title: Weekly Sync',
        'attendees:',
        '  - "[[people/missing-example]]"',
        '---',
        '# Weekly Sync',
        '',
        'Waiting on [[people/missing-example]] page.',
        '',
      ].join('\n'),
    );

    await withEnv({ GBRAIN_HOME: home }, () => runImport(engine, [notes, '--no-embed', '--json']));

    const smallCheck = await checkLinksExtractionLag(engine);
    expect(smallCheck.status).toBe('ok');
    expect(smallCheck.message).not.toContain('pending link extraction');
  }, 60_000);

  test('managed brain: single and two-step cross-folder imports resolve wikilinks, frontmatter, and wanted_links with 0 doctor lag', () =>
    managedBrain(async ({ engine: managed }) => {
      const batch1 = makeTempDir('gbrain-managed-b1-');
      const batch2 = makeTempDir('gbrain-managed-b2-');
      mkdirSync(join(batch1, 'people'), { recursive: true });
      mkdirSync(join(batch2, 'companies'), { recursive: true });
      writeFileSync(join(batch1, 'people', 'alice-example.md'), ALICE_MD);
      writeFileSync(join(batch2, 'companies', 'acme-example.md'), ACME_MD);

      // Step 1: Alice references Acme before Acme exists -> wanted_links recorded, 0 lag.
      const r1 = await runImport(managed, [batch1, '--no-embed', '--json']);
      expect(r1.imported).toBe(1);
      expect(r1.errors).toBe(0);
      expect((await checkLinksExtractionLag(managed)).message).not.toContain('pending link extraction');
      expect((await checkLinksExtractionLag(managed, { sourceId: 'default' })).details).toMatchObject({ stale: 0 });

      // Step 2: Acme arrives -> Alice's wanted_links re-extract automatically -> backlinks populated, 0 lag.
      const r2 = await runImport(managed, [batch2, '--no-embed', '--json']);
      expect(r2.imported).toBe(1);
      expect(r2.errors).toBe(0);

      const backlinks = await managed.getBacklinks('companies/acme-example', { sourceId: 'default' });
      expect(backlinks.some(l => l.from_slug === 'people/alice-example' && l.link_source === 'markdown' && l.link_type === 'works_at')).toBe(true);
      expect(backlinks.some(l => l.from_slug === 'people/alice-example' && l.link_source === 'frontmatter' && l.origin_field === 'company')).toBe(true);

      expect((await checkLinksExtractionLag(managed)).message).not.toContain('pending link extraction');
      expect((await checkLinksExtractionLag(managed, { sourceId: 'default' })).details).toMatchObject({ stale: 0 });
    }), 120_000);

  test('fresh HOME CLI quickstart: init --pglite --no-embedding + import --no-embed populates backlinks, graph, and clears doctor lag', async () => {
    const home = makeTempDir('gbrain-cli-quickstart-home-');
    const notes = makeTempDir('gbrain-cli-quickstart-notes-');
    seedFixtureNotes(notes);
    const env = { HOME: home, GBRAIN_HOME: join(home, '.gbrain') };

    const init = await runCli(['init', '--pglite', '--no-embedding'], env, 120_000);
    expect(init.exitCode, init.stderr).toBe(0);

    const imp = await runCli(['import', notes, '--no-embed'], env, 120_000);
    expect(imp.exitCode, imp.stderr).toBe(0);

    const backlinks = await runCli(['backlinks', 'companies/acme-example', '--json'], env, 60_000);
    expect(backlinks.exitCode, backlinks.stderr).toBe(0);
    const backlinkRows = JSON.parse(backlinks.stdout) as Array<{ from_slug: string; link_type: string; link_source: string; origin_field: string | null }>;
    expect(backlinkRows.some(l => l.from_slug === 'people/alice-example' && l.link_source === 'markdown' && l.link_type === 'works_at')).toBe(true);
    expect(backlinkRows.some(l => l.from_slug === 'people/alice-example' && l.link_source === 'frontmatter' && l.origin_field === 'company')).toBe(true);

    const graph = await runCli(['graph', 'people/alice-example', '--json'], env, 60_000);
    expect(graph.exitCode, graph.stderr).toBe(0);
    const graphNodes = JSON.parse(graph.stdout) as Array<{ slug: string; links: Array<{ to_slug: string; link_type: string }> }>;
    const aliceNode = graphNodes.find(n => n.slug === 'people/alice-example');
    expect(aliceNode?.links.some(l => l.to_slug === 'companies/acme-example' && l.link_type === 'works_at')).toBe(true);
    expect(aliceNode?.links.some(l => l.to_slug === 'meetings/2026-04-22-pricing' && l.link_type === 'attended')).toBe(true);

    const doctor = await runCli(['doctor', '--only', 'links_extraction_lag', '--json'], env, 60_000);
    expect(doctor.exitCode, doctor.stderr).toBe(0);
    const doctorData = JSON.parse(doctor.stdout) as { checks: Array<{ name: string; status: string; message: string }> };
    const lagCheck = doctorData.checks.find(c => c.name === 'links_extraction_lag');
    expect(lagCheck).toBeDefined();
    expect(lagCheck!.status).toBe('ok');
    expect(lagCheck!.message).not.toContain('pending link extraction');

    // Idempotent re-import under --json stays clean single-line JSON on stdout.
    const rerun = await runCli(['import', notes, '--no-embed', '--json'], env, 60_000);
    expect(rerun.exitCode, rerun.stderr).toBe(0);
    expect(rerun.stdout.trim().split('\n')).toHaveLength(1);
    const rerunData = JSON.parse(rerun.stdout) as { status: string; imported: number; skipped: number; errors: number };
    expect(rerunData).toMatchObject({ status: 'success', imported: 0, skipped: 3, errors: 0 });
  }, 180_000);

  test('managed git-source CLI import extracts links and keeps queued git effects intact for doctor foreign_writers', async () => {
    const home = makeTempDir('gbrain-cli-git-clean-home-');
    const repo = makeTempDir('gbrain-cli-git-clean-repo-');
    seedFixtureNotes(repo);
    const { execFileSync } = await import('node:child_process');
    const gEnv = { ...process.env, GIT_AUTHOR_DATE: '2024-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2024-01-01T00:00:00Z', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
    const git = (...a: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', ...a], { env: gEnv, encoding: 'utf8' });
    git('init', '-q', '-b', 'main');
    git('add', '-A');
    git('commit', '-q', '-m', 'fixture');

    const env = { HOME: home, GBRAIN_HOME: join(home, '.gbrain') };
    expect((await runCli(['init', '--pglite', '--no-embedding'], env, 120_000)).exitCode).toBe(0);
    expect((await runCli(['sources', 'add', 'notes', '--path', repo, '--federated', '--force'], env, 60_000)).exitCode).toBe(0);

    const imp = await runCli(['import', repo, '--no-embed', '--source-id', 'notes'], env, 120_000);
    expect(imp.exitCode, imp.stderr).toBe(0);

    const fw = await runCli(['doctor', '--only', 'foreign_writers', '--json'], env, 60_000);
    expect(fw.exitCode, fw.stderr).toBe(0);
    const fwData = JSON.parse(fw.stdout) as { checks: Array<{ name: string; details?: { dirty_count?: number } }> };
    const fwCheck = fwData.checks.find(c => c.name === 'foreign_writers');
    expect(fwCheck?.details?.dirty_count).toBe(0);

    const lag = await runCli(['doctor', '--only', 'links_extraction_lag', '--json'], env, 60_000);
    expect(lag.exitCode, lag.stderr).toBe(0);
    const lagData = JSON.parse(lag.stdout) as { checks: Array<{ name: string; status: string; message: string }> };
    const lagCheck = lagData.checks.find(c => c.name === 'links_extraction_lag');
    expect(lagCheck?.status).toBe('ok');
    expect(lagCheck?.message).not.toContain('pending link extraction');

    const backlinks = await runCli(['backlinks', 'companies/acme-example', '--source', 'notes', '--json'], env, 60_000);
    expect(backlinks.exitCode, backlinks.stderr).toBe(0);
    const rows = JSON.parse(backlinks.stdout) as Array<{ from_slug: string; link_source: string }>;
    expect(rows.some(l => l.from_slug === 'people/alice-example' && l.link_source === 'markdown')).toBe(true);
    expect(rows.some(l => l.from_slug === 'people/alice-example' && l.link_source === 'frontmatter')).toBe(true);
  }, 180_000);

  test('managed opts.slugs stamps exact Postgres microsecond updated_at without ms truncation or future overshoot', () =>
    managedBrain(async ({ engine: managed }) => {
      const notes = makeTempDir('gbrain-managed-micros-');
      seedFixtureNotes(notes);
      await runImport(managed, [notes, '--no-embed', '--json'], { noExtract: true });

      // Pin updated_at to a timestamp with both non-zero milliseconds (.876) and microseconds (543)
      // above LINK_EXTRACTOR_VERSION_TS, then extract via opts.slugs (no pre-populated stamp).
      await managed.executeRaw(
        "UPDATE pages SET updated_at = '2026-12-03T03:51:35.876543Z'::timestamptz, links_extracted_at = NULL WHERE slug = 'people/alice-example'",
      );
      const res = await extractManagedStaleLinks(managed, {
        sourceId: 'default',
        slugs: ['people/alice-example'],
        backlog: false,
        mentions: false,
      });
      expect(res.pages).toBe(1);

      const [row] = await managed.executeRaw<{ equal: boolean; extracted_iso: string; updated_iso: string }>(
        `SELECT links_extracted_at = updated_at AS equal,
          to_char(links_extracted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS extracted_iso,
          to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_iso
         FROM pages WHERE slug = 'people/alice-example'`,
      );
      expect(row?.updated_iso).toBe('2026-12-03T03:51:35.876543Z');
      expect(row?.extracted_iso).toBe('2026-12-03T03:51:35.876543Z');
      expect(row?.equal).toBe(true);

      // A subsequent edit 100 microseconds later must immediately show up as stale (no +1ms/Date.now overshoot).
      await managed.executeRaw(
        "UPDATE pages SET updated_at = updated_at + interval '100 microseconds' WHERE slug = 'people/alice-example'",
      );
      const versionTs = await effectiveLinkExtractorWatermark(managed);
      const staleAfterEdit = await managed.executeRaw<{ stale: boolean }>(
        "SELECT (links_extracted_at IS NULL OR links_extracted_at < GREATEST(updated_at, $1::timestamptz)) AS stale FROM pages WHERE slug = 'people/alice-example'",
        [versionTs],
      );
      expect(staleAfterEdit[0]?.stale).toBe(true);
    }), 120_000);

  test('managed extractStaleFromDB forwards mentions: false to skip mention pass', () =>
    managedBrain(async ({ engine: managed }) => {
      const notes = makeTempDir('gbrain-managed-mentions-');
      seedFixtureNotes(notes);
      await runImport(managed, [notes, '--no-embed', '--json'], { noExtract: true });

      const res = await extractStaleFromDB(managed, {
        dryRun: false,
        jsonMode: false,
        quiet: true,
        catchUp: false,
        sourceIdFilter: 'default',
        mentions: false,
      });
      expect(res.pagesProcessed).toBe(3);
      expect(res.mentions).toBeUndefined();
      expect(res.staleRemaining).toBe(0);
    }), 120_000);

  test('unmanaged extractImportLinks prioritizes importedSlugs ahead of older stale backlog under maxPages', async () => {
    for (let i = 1; i <= 5; i++) {
      await engine.putPage(`notes/old-${i}`, {
        type: 'note',
        title: `Old Note ${i}`,
        compiled_truth: `Legacy note ${i} without links.`,
      });
    }
    const notes = makeTempDir('gbrain-imp-priority-');
    mkdirSync(join(notes, 'companies'), { recursive: true });
    mkdirSync(join(notes, 'people'), { recursive: true });
    writeFileSync(join(notes, 'companies', 'acme-example.md'), ACME_MD);
    writeFileSync(join(notes, 'people', 'alice-example.md'), ALICE_MD);

    const home = makeTempDir('gbrain-imp-priority-home-');
    await withEnv({ GBRAIN_HOME: home }, () => runImport(engine, [notes, '--no-embed', '--json'], { noExtract: true }));

    const listStaleSpy = spyOn(engine, 'listStalePagesForExtraction');
    let summary: Awaited<ReturnType<typeof extractImportLinks>>;
    try {
      summary = await extractImportLinks(engine, {
        sourceId: 'default',
        managed: false,
        importedSlugs: ['companies/acme-example', 'people/alice-example'],
        maxPages: 2,
      });
      // Imported slugs run first via indexed lookup without scanning older stale backlog bodies.
      expect(listStaleSpy).not.toHaveBeenCalled();
    } finally {
      listStaleSpy.mockRestore();
    }
    expect(summary).not.toBeNull();
    expect(summary!.pagesProcessed).toBe(2);
    expect(summary!.linksCreated).toBeGreaterThanOrEqual(2);
    expect(summary!.staleRemaining).toBe(5);

    const backlinks = await engine.getBacklinks('companies/acme-example');
    expect(backlinks.some(l => l.from_slug === 'people/alice-example')).toBe(true);
    const oldStamps = await engine.executeRaw<{ links_extracted_at: string | null }>(
      "SELECT links_extracted_at FROM pages WHERE slug LIKE 'notes/old-%'",
    );
    expect(oldStamps.every(r => r.links_extracted_at === null)).toBe(true);
  }, 60_000);

  test('withBackgroundEffectsPaused hides queued persistence_effects from hasWork() until resumed', () =>
    managedBrain(async ({ engine: managed }) => {
      const notes = makeTempDir('gbrain-managed-pause-');
      seedFixtureNotes(notes);
      await runImport(managed, [notes, '--no-embed', '--json']);
      const [req] = await managed.executeRaw<{ id: string }>('SELECT id FROM persistence_requests ORDER BY created_at DESC LIMIT 1');
      expect(req?.id).toBeDefined();
      await managed.transaction(async (tx) => {
        await tx.executeRaw("SELECT set_config('gbrain.persistence_protocol', '2', true)");
        await tx.executeRaw(
          `INSERT INTO persistence_effects (request_id, kind, state, data, next_attempt_at)
           VALUES ($1::uuid, 'links', 'queued', '{}'::jsonb, now() - interval '1 second')
           ON CONFLICT (request_id, kind) DO UPDATE SET state = 'queued', next_attempt_at = now() - interval '1 second'`,
          [req!.id],
        );
      });
      const consumer = new PersistenceConsumer(managed, {} as never, async () => { throw new Error('unused'); });
      const probe = consumer as unknown as { hasWork(): Promise<boolean> };
      try {
        expect(await probe.hasWork()).toBe(true);
        const inside = await consumer.withBackgroundEffectsPaused(() => probe.hasWork());
        expect(inside).toBe(false);
        expect(await probe.hasWork()).toBe(true);
      } finally {
        await consumer.stop();
      }
    }), 120_000);

  test('extractImportLinks handles non-fatal errors, capability refusals, aborts, and staleRemaining formatting', async () => {
    // 1. Pre-aborted signal returns null silently without calling extractor
    const ac = new AbortController();
    ac.abort();
    const listSpy = spyOn(engine, 'countStalePagesForExtraction');
    try {
      expect(await extractImportLinks(engine, {
        sourceId: 'default',
        managed: false,
        importedSlugs: ['people/alice-example'],
        signal: ac.signal,
      })).toBeNull();
      expect(listSpy).not.toHaveBeenCalled();
    } finally {
      listSpy.mockRestore();
    }

    // 2. Non-fatal error warns to stderr and returns null without failing import
    const warnLines: string[] = [];
    const errSpy = spyOn(console, 'error').mockImplementation((...a: unknown[]) => { warnLines.push(a.map(String).join(' ')); });
    const failSpy = spyOn(engine, 'countStalePagesForExtraction').mockImplementation(async () => { throw new Error('simulated db hiccup'); });
    try {
      const res = await extractImportLinks(engine, {
        sourceId: 'default',
        managed: false,
        importedSlugs: ['people/alice-example'],
      });
      expect(res).toBeNull();
      expect(warnLines.some(line => line.includes('post-import link extraction did not finish') && line.includes('simulated db hiccup'))).toBe(true);
    } finally {
      failSpy.mockRestore();
      errSpy.mockRestore();
    }

    // 3. Engine capability refusal rethrows instead of being swallowed
    const capSpy = spyOn(engine, 'countStalePagesForExtraction').mockImplementation(async () => {
      throw Object.assign(new Error('missing capability'), { code: 'engine_capability_missing' });
    });
    try {
      await expect(extractImportLinks(engine, {
        sourceId: 'default',
        managed: false,
        importedSlugs: ['people/alice-example'],
      })).rejects.toMatchObject({ code: 'engine_capability_missing' });
    } finally {
      capSpy.mockRestore();
    }

    // 4. staleRemaining > 0 emits links_stale_remaining in JSON and follow-up CLI hint in summary lines
    const partial = { linksCreated: 4, pagesProcessed: 2, staleRemaining: 7 };
    expect(importLinksJsonFields(partial)).toEqual({ links_created: 4, links_stale_remaining: 7 });
    expect(importLinksSummaryLines(partial, 'notes')).toEqual([
      '  4 links extracted (2 pages)',
      "  7 page(s) still pending link extraction — run 'gbrain extract --stale --include-frontmatter --source-id notes' to finish",
    ]);
    expect(importLinksJsonFields({ linksCreated: 4, pagesProcessed: 2, staleRemaining: 0 })).toEqual({ links_created: 4 });
  }, 60_000);

  test('unmanaged extractStaleFromDB bounds maxPages by attempted rows even when pages are attendance-blocked', async () => {
    for (let i = 1; i <= 5; i++) {
      await engine.putPage(`meetings/blocked-${i}`, {
        type: 'meeting',
        title: `Blocked Meeting ${i}`,
        compiled_truth: `Waiting on [[people/missing-${i}]].`,
        frontmatter: { type: 'meeting', title: `Blocked Meeting ${i}`, attendees: [`[[people/missing-${i}]]`] },
      });
    }
    const res = await extractStaleFromDB(engine, {
      dryRun: false,
      jsonMode: false,
      quiet: true,
      includeFrontmatter: true,
      sourceIdFilter: 'default',
      catchUp: false,
      mentions: false,
      maxPages: 2,
    });
    expect(res.pagesProcessed).toBe(0);
    expect(res.skippedAttendanceIncomplete).toBe(2);
    expect(res.staleRemaining).toBe(5);
  }, 60_000);

  // An unmanaged brain without raw_sql (a Rust-style view: kind 'rust', no raw_sql capability, executeRaw refused) now
  // extracts right after import through the typed members, as PGLite does. PGLite and Postgres keep raw_sql, so their
  // own extraction is unchanged.
  test('extractImportLinks on an unmanaged brain without raw_sql extracts the links through typed members', async () => {
    const rawlessCaps = new Set([...(engine.capabilities ?? [])].filter(c => c !== 'raw_sql'));
    const rustStyle = new Proxy(engine, {
      get(target, prop, receiver) {
        if (prop === 'kind') return 'rust';
        if (prop === 'capabilities') return rawlessCaps;
        if (prop === 'executeRaw') return () => { throw capabilityMissing('raw_sql', 'executeRaw'); };
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const notes = makeTempDir('gbrain-imp-unmanaged-rawless-');
    seedFixtureNotes(notes);
    const home = makeTempDir('gbrain-imp-unmanaged-rawless-home-');
    await withEnv({ GBRAIN_HOME: home }, () => runImport(engine, [notes, '--no-embed', '--json'], { noExtract: true }));
    expect(await engine.getBacklinks('companies/acme-example')).toEqual([]);

    const res = await extractImportLinks(rustStyle, {
      sourceId: 'default',
      managed: false,
      importedSlugs: ['companies/acme-example', 'people/alice-example', 'meetings/2026-04-22-pricing'],
    });
    expect(res).not.toBeNull();
    expect(res!.pagesProcessed).toBe(3);
    const acmeBacklinks = await engine.getBacklinks('companies/acme-example');
    expect(acmeBacklinks.some(l => l.from_slug === 'people/alice-example' && l.link_source === 'markdown' && l.link_type === 'works_at')).toBe(true);
    expect(acmeBacklinks.some(l => l.from_slug === 'people/alice-example' && l.link_source === 'frontmatter' && l.origin_field === 'company')).toBe(true);
    expect(acmeBacklinks.some(l => l.from_slug === 'meetings/2026-04-22-pricing' && l.link_source === 'markdown')).toBe(true);
    const meetingBacklinks = await engine.getBacklinks('meetings/2026-04-22-pricing');
    expect(meetingBacklinks.some(l => l.from_slug === 'people/alice-example' && l.link_type === 'attended' && l.link_source === 'frontmatter')).toBe(true);
    expect(res!.linksCreated).toBe(acmeBacklinks.length + meetingBacklinks.length + (await engine.getBacklinks('people/alice-example')).length);
  }, 60_000);

  // Only a managed brain skips the extractor without raw_sql now (src/commands/import-links.ts); an unmanaged Rust brain
  // answers it through typed members.
  test('extractImportLinks returns null cleanly for a managed brain whose engine lacks raw_sql (Rust engine)', async () => {
    const rawlessCaps = new Set([...(engine.capabilities ?? [])].filter(c => c !== 'raw_sql'));
    const rawless = new Proxy(engine, {
      get(target, prop, receiver) {
        if (prop === 'capabilities') return rawlessCaps;
        if (prop === 'executeRaw') return () => { throw capabilityMissing('raw_sql', 'executeRaw'); };
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const notes = makeTempDir('gbrain-imp-rawless-');
    seedFixtureNotes(notes);
    const home = makeTempDir('gbrain-imp-rawless-home-');
    await withEnv({ GBRAIN_HOME: home }, () => runImport(engine, [notes, '--no-embed', '--json'], { noExtract: true }));

    const res = await extractImportLinks(rawless, {
      sourceId: 'default',
      managed: true,
      importedSlugs: ['companies/acme-example', 'people/alice-example'],
    });
    expect(res).toBeNull();
  }, 60_000);
});
