/**
 * Engine-parametrized regression scenarios for #12830 (Parts 1, 2, and 3).
 *
 * PGLite runs these from test/wanted-links-transcript-and-filter.test.ts;
 * Docker PG16 runs the identical scenarios from
 * test/e2e/wanted-links-transcript-and-filter-postgres.test.ts.
 */
import { expect } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { submitPageMutation } from '../../src/core/persistence/page-mutations.ts';
import { submissionAuthority } from '../../src/core/persistence/authority.ts';
import { admitWrite, claimNextWrite } from '../../src/core/persistence/journal.ts';
import { localHostId, registerLocalWriter } from '../../src/core/persistence/identity.ts';
import { preparePageMutation } from '../../src/core/persistence/page-prepare.ts';
import { publishMutation } from '../../src/core/persistence/coordinator.ts';
import { runPersistenceEffects } from '../../src/core/persistence/effects.ts';
import { extractStaleFromDB, runExtract } from '../../src/commands/extract.ts';
import { runMaintenanceSweep } from '../../src/core/sweep.ts';
import { reconcileSourceLinks } from '../../src/core/link-reconciliation.ts';
import { LINK_EXTRACTOR_VERSION_TS } from '../../src/core/link-extraction.ts';
import { loadActivePackForLocalEngine } from '../../src/core/schema-pack/best-effort.ts';
import { replaceWantedLinks, wantedReadAt } from '../../src/core/wanted-links.ts';
import { runTranscriptsIngest } from '../../src/core/transcripts/ingest.ts';
import { managedBrain } from './managed-brain.ts';

const put = (
  ctx: OperationContext,
  slug: string,
  body: string,
  opts: { type?: string; frontmatter?: string; expectedRevision?: string; sourceKind?: string } = {},
) =>
  submitPageMutation(ctx, {
    operation: 'put_page',
    params: {
      slug,
      request_id: randomUUID(),
      ...(opts.expectedRevision ? { expected_revision: opts.expectedRevision } : {}),
      ...(opts.sourceKind ? { source_kind: opts.sourceKind } : {}),
      content: `---\ntype: ${opts.type ?? 'note'}\ntitle: ${slug}\n${opts.frontmatter ?? ''}---\n\n${body}\n`,
    },
  }) as Promise<Record<string, any>>;

const wantedRows = (engine: BrainEngine, sourceId = 'default') =>
  engine.executeRaw<{ slug: string; target_ref: string; ref_kind: string; producer: string }>(
    `SELECT p.slug, w.target_ref, w.ref_kind, w.producer
       FROM wanted_links w JOIN pages p ON p.id = w.origin_page_id
      WHERE w.source_id = $1
      ORDER BY p.slug, w.producer, w.target_ref`,
    [sourceId],
  );

const backlinks = (engine: BrainEngine, slug: string, sourceId = 'default') =>
  engine.executeRaw<{ slug: string }>(
    `SELECT f.slug FROM links l
       JOIN pages f ON f.id = l.from_page_id
       JOIN pages t ON t.id = l.to_page_id
      WHERE t.source_id = $1 AND t.slug = $2
      ORDER BY f.slug`,
    [sourceId, slug],
  );

const TRANSCRIPT_POLLUTION_BODY = [
  'Read [CLAUDE.md](CLAUDE.md#L857-L860) and [Settings](mockups/settings.png).',
  'Checked [[people/alice-example]] and [[people/ghost-from-transcript]].',
  'Shell check: [[ "$STATUS" == "ok" ]] && [[ $VAR =~ ^[0-9]+$ ]] && [[ -f "$FILE" && -r "$FILE" ]].',
].join('\n');

/**
 * Writer 1 (links-preparation.ts + page-prepare.ts): local put_page suppresses
 * wanted_links for transcript origins identified by source_kind='transcript:*'
 * (even when frontmatter.transcript_import is stripped) OR by frontmatter.transcript_import,
 * while still linking to existing pages and still recording wanted_links on handwritten notes.
 */
export async function writer1LinksPreparationSuppressesTranscripts(databaseUrl?: string) {
  await managedBrain(async ({ engine, ctx }) => {
    await put(ctx, 'people/alice-example', 'Alice.', { type: 'person' });

    const t1 = await put(ctx, 'conversations/sessions/2026-10-01-codex-a', TRANSCRIPT_POLLUTION_BODY, {
      type: 'conversation',
      sourceKind: 'transcript:codex',
      frontmatter: 'transcript_import:\n  harness: codex\n  session_id: s-a\n',
    });
    expect((t1.outcome ?? t1).auto_links.wanted_count).toBe(0);

    const t2 = await put(ctx, 'conversations/sessions/2026-10-01-claude-b', TRANSCRIPT_POLLUTION_BODY, {
      type: 'conversation',
      sourceKind: 'transcript:claude-code',
    });
    expect((t2.outcome ?? t2).auto_links.wanted_count).toBe(0);

    const t3 = await put(ctx, 'conversations/sessions/2026-10-01-legacy-c', TRANSCRIPT_POLLUTION_BODY, {
      type: 'conversation',
      frontmatter: 'transcript_import:\n  harness: openclaw\n  session_id: s-c\n',
    });
    expect((t3.outcome ?? t3).auto_links.wanted_count).toBe(0);

    const note = await put(ctx, 'notes/handwritten', [
      'Met [[people/alice-example]] and [[people/carol-example]].',
      'Image [Settings](mockups/settings.png) and shell [[ "$X" == "y" ]].',
    ].join('\n'));
    expect((note.outcome ?? note).auto_links.wanted_count).toBe(1);

    expect((await backlinks(engine, 'people/alice-example')).map(r => r.slug)).toEqual([
      'conversations/sessions/2026-10-01-claude-b',
      'conversations/sessions/2026-10-01-codex-a',
      'conversations/sessions/2026-10-01-legacy-c',
      'notes/handwritten',
    ]);

    expect(await wantedRows(engine)).toEqual([
      { slug: 'notes/handwritten', target_ref: 'people/carol-example', ref_kind: 'slug', producer: 'body' },
    ]);
  }, { databaseUrl });
}

/**
 * Writer 2 (effect-links.ts): remote runLinksEffect suppresses wanted_links for
 * transcript pages (both source_kind and frontmatter.transcript_import, clearing
 * stale rows too), AND only records authoredRef-backed missing targets (never
 * bare prose paths, shell expressions, or non-note assets) on handwritten notes.
 */
export async function writer2EffectLinksEnforcesAuthoredRefAndTranscriptSuppression(databaseUrl?: string) {
  const sourceId = 'default';
  const clientId = 'client-12830-effect';
  await managedBrain(async ({ engine }) => {
    const config = { engine: (databaseUrl ? 'postgres' : 'pglite') as 'postgres' | 'pglite', embedding_disabled: true };
    const remote: Partial<OperationContext> = {
      remote: true,
      auth: {
        token: 'fixture',
        clientId,
        principal: { kind: 'oauth_client', id: clientId },
        scopes: ['read', 'write'],
        sourceId,
      } as OperationContext['auth'],
    };

    const remoteWrite = async (slug: string, content: string) => {
      const [src] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation FROM sources WHERE id=$1', [sourceId]);
      const ctx: OperationContext = { engine, config, dryRun: false, remote: false, sourceId, logger: { info() {}, warn() {}, error() {} }, ...remote };
      const authority = await submissionAuthority(ctx, 'put_page', sourceId, src!.incarnation, slug);
      const current = await engine.readPageSnapshot(slug, { sourceId });
      const intent = { content, ...(current ? { expected_revision: current.revision } : {}) };
      await admitWrite(engine, {
        principal: authority.principal,
        authority,
        operation: 'put_page',
        sourceId,
        sourceIncarnation: src!.incarnation,
        slug,
        pageId: current?.page.id ?? null,
        requestId: randomUUID(),
        callerIntent: intent,
        intent,
      });
      const row = (await claimNextWrite(engine, localHostId()))!;
      const committed = await publishMutation(engine, row, await preparePageMutation(engine, row, config));
      expect(committed.state).toBe('committed');
      await runPersistenceEffects(engine, config, { hostId: localHostId(), limit: 50 });
      const [eff] = await engine.executeRaw<{ state: string; outcome: Record<string, unknown> | null }>(
        "SELECT state, outcome FROM persistence_effects WHERE request_id=$1::uuid AND kind='links'",
        [committed.id],
      );
      expect(eff).toMatchObject({ state: 'committed' });
    };

    await remoteWrite(
      'conversations/sessions/2026-10-01-remote-fm',
      `---\ntype: conversation\ntitle: Remote Transcript FM\ntranscript_import:\n  harness: codex\n  session_id: r-fm\n---\n\n${TRANSCRIPT_POLLUTION_BODY}\n`,
    );

    // Pre-existing transcript page seeded in setup with source_kind='transcript:codex' + stale wanted row.
    await remoteWrite(
      'conversations/sessions/2026-10-01-remote-sk',
      `---\ntype: conversation\ntitle: Remote Transcript SK\n---\n\n${TRANSCRIPT_POLLUTION_BODY}\n`,
    );

    await remoteWrite(
      'notes/remote-handwritten',
      [
        '---',
        'type: note',
        'title: Remote Handwritten',
        '---',
        '',
        'Met [[people/alice-example]] and [[people/ghost-remote]].',
        'Basenames: [[secret-codename]] and [[absent-codename]].',
        'Bare prose path: see docs/guides/missing-guide and ops/unauthored/path for details.',
        'Shell: [[ "$VAR" == "foo" ]] and [[ $X =~ ^bar$ ]] and [[ -f "$F" && -r "$F" ]].',
        'Asset: [Mockup](mockups/settings.png) and [[files/q4-deck.pdf]].',
      ].join('\n') + '\n',
    );

    expect((await backlinks(engine, 'people/alice-example')).map(r => r.slug)).toEqual([
      'conversations/sessions/2026-10-01-remote-fm',
      'conversations/sessions/2026-10-01-remote-sk',
      'notes/remote-handwritten',
    ]);

    expect(await wantedRows(engine)).toEqual([
      { slug: 'notes/remote-handwritten', target_ref: 'absent-codename', ref_kind: 'slug', producer: 'body' },
      { slug: 'notes/remote-handwritten', target_ref: 'people/ghost-remote', ref_kind: 'slug', producer: 'body' },
      { slug: 'notes/remote-handwritten', target_ref: 'secret-codename', ref_kind: 'slug', producer: 'body' },
    ]);
  }, {
    databaseUrl,
    setup: async ({ engine }) => {
      await engine.setConfig('link_resolution.global_basename', 'true');
      await engine.putPage('people/alice-example', { type: 'person', title: 'Alice', compiled_truth: 'Alice.', timeline: '' }, { sourceId });
      await engine.putPage('private/secret-codename', { type: 'note', title: 'Secret Codename', compiled_truth: 'Private.', timeline: '', frontmatter: { visibility: 'private' } }, { sourceId });
      await engine.putPage('conversations/sessions/2026-10-01-remote-sk', {
        type: 'conversation',
        title: 'Remote Transcript SK',
        compiled_truth: 'Initial.',
        timeline: '',
        source_kind: 'transcript:codex',
      }, { sourceId });
      const [skPage] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE slug='conversations/sessions/2026-10-01-remote-sk'");
      await engine.transaction(tx => replaceWantedLinks(tx, { pageId: Number(skPage!.id), sourceId }, {
        producers: ['body'],
        rows: [{ producer: 'body', ref_kind: 'slug', target_source_id: sourceId, target_ref: 'conversations/sessions/stale-claude', link_type: 'mentions', context: 'stale' }],
      }));
      await registerLocalWriter(engine, 'cli');
      await engine.executeRaw(
        `INSERT INTO oauth_clients(client_id,client_secret_hash,client_name,scope,source_id,bound_slug_prefixes)
         VALUES($1,'fixture-hash','example-client','read write',$2,NULL)`,
        [clientId, sourceId],
      );
    },
  });
}

/**
 * Writers 3a (extractLinksFromDB), 3b (extractStaleFromDB + existing-brain derived cleanup
 * preserving original transcripts untouched), 4 (sweep.ts), and 5 (link-reconciliation.ts).
 */
export async function writers345AndExistingDerivedCleanupPreserveTranscripts(databaseUrl?: string) {
  const sourceId = 'default';
  const tSkSlug = 'conversations/sessions/2026-10-01-sk-only';
  const tFmSlug = 'conversations/sessions/2026-10-01-fm-only';
  const noteSlug = 'notes/daily-summary';
  await managedBrain(async ({ engine }) => {

    const transcriptSnapshot = async (slug: string) => {
      const [row] = await engine.executeRaw<{
        id: number; slug: string; title: string; compiled_truth: string; timeline: string;
        frontmatter: Record<string, unknown>; source_kind: string | null; knowledge_revision: string; deleted_at: string | null;
      }>(
        `SELECT id, slug, title, compiled_truth, timeline, frontmatter, source_kind,
                knowledge_revision::text AS knowledge_revision, deleted_at::text AS deleted_at
           FROM pages WHERE source_id = $1 AND slug = $2`,
        [sourceId, slug],
      );
      return row!;
    };

    const skBefore = await transcriptSnapshot(tSkSlug);
    const fmBefore = await transcriptSnapshot(tFmSlug);
    const [noteRow] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug=$1', [noteSlug]);

    const seedStalePollution = async () => {
      const readAt = await wantedReadAt(engine);
      await engine.transaction(async tx => {
        await replaceWantedLinks(tx, { pageId: Number(skBefore.id), sourceId }, {
          producers: ['body', 'frontmatter'],
          readAt,
          rows: [
            { producer: 'body', ref_kind: 'slug', target_source_id: sourceId, target_ref: 'conversations/sessions/claude', link_type: 'mentions', context: 'old' },
            { producer: 'frontmatter', ref_kind: 'slug', target_source_id: sourceId, target_ref: 'people/stale-fm-target', link_type: '', context: 'old fm' },
          ],
        });
        await replaceWantedLinks(tx, { pageId: Number(fmBefore.id), sourceId }, {
          producers: ['body', 'frontmatter'],
          readAt,
          rows: [
            { producer: 'body', ref_kind: 'slug', target_source_id: sourceId, target_ref: 'people/ghost-from-transcript', link_type: 'mentions', context: 'old' },
            { producer: 'frontmatter', ref_kind: 'slug', target_source_id: sourceId, target_ref: 'people/fm-ghost', link_type: '', context: 'old fm' },
          ],
        });
      });
      const preBumpIso = new Date(Date.parse(LINK_EXTRACTOR_VERSION_TS) - 86_400_000).toISOString();
      await engine.executeRaw(
        'UPDATE pages SET links_extracted_at = $1::timestamptz, updated_at = $1::timestamptz',
        [preBumpIso],
      );
    };

    // Writer 3b: extractStaleFromDB (existing-brain cleanup via watermark bump)
    await seedStalePollution();
    expect(await engine.countStalePagesForExtraction({ versionTs: LINK_EXTRACTOR_VERSION_TS })).toBe(4);
    await extractStaleFromDB(engine, { dryRun: false, jsonMode: true, quiet: true, catchUp: true });
    expect(await engine.countStalePagesForExtraction({ versionTs: LINK_EXTRACTOR_VERSION_TS })).toBe(0);
    expect(await wantedRows(engine)).toEqual([
      { slug: noteSlug, target_ref: 'people/carol-example', ref_kind: 'slug', producer: 'body' },
    ]);
    expect(await transcriptSnapshot(tSkSlug)).toEqual(skBefore);
    expect(await transcriptSnapshot(tFmSlug)).toEqual(fmBefore);
    expect((await backlinks(engine, 'people/alice-example')).map(r => r.slug)).toEqual([tFmSlug, tSkSlug, noteSlug]);

    // Writer 3a: extractLinksFromDB (`gbrain extract links --source db`)
    await seedStalePollution();
    await runExtract(engine, ['links', '--source', 'db', '--include-frontmatter', '--json']);
    expect(await wantedRows(engine)).toEqual([
      { slug: noteSlug, target_ref: 'people/carol-example', ref_kind: 'slug', producer: 'body' },
    ]);
    expect(await transcriptSnapshot(tSkSlug)).toEqual(skBefore);
    expect(await transcriptSnapshot(tFmSlug)).toEqual(fmBefore);

    // Writer 4: runMaintenanceSweep (`src/core/sweep.ts`)
    await seedStalePollution();
    await engine.executeRaw('UPDATE pages SET updated_at = now(), links_extracted_at = NULL');
    await runMaintenanceSweep(engine, { sourceId, budgetMs: 60_000, recentDays: 1, batchLimit: 50 });
    expect(await wantedRows(engine)).toEqual([
      { slug: noteSlug, target_ref: 'people/carol-example', ref_kind: 'slug', producer: 'body' },
    ]);
    expect(await transcriptSnapshot(tSkSlug)).toEqual(skBefore);
    expect(await transcriptSnapshot(tFmSlug)).toEqual(fmBefore);

    // Writer 5: reconcileSourceLinks (`src/core/link-reconciliation.ts`)
    await seedStalePollution();
    const pack = (await loadActivePackForLocalEngine(engine, { sourceId }))!.manifest;
    const rec = await reconcileSourceLinks(engine, sourceId, { pack, globalBasename: false });
    expect(rec.ok).toBe(true);
    expect(await wantedRows(engine)).toEqual([
      { slug: noteSlug, target_ref: 'people/carol-example', ref_kind: 'slug', producer: 'body' },
    ]);
    expect(await transcriptSnapshot(tSkSlug)).toEqual(skBefore);
    expect(await transcriptSnapshot(tFmSlug)).toEqual(fmBefore);
    expect(Number(noteRow!.id)).toBeGreaterThan(0);
  }, {
    databaseUrl,
    setup: async ({ engine }) => {
      await engine.putPage('people/alice-example', { type: 'person', title: 'Alice', compiled_truth: 'Alice.', timeline: '' }, { sourceId });
      await engine.putPage(tSkSlug, {
        type: 'conversation',
        title: 'SK Transcript',
        compiled_truth: TRANSCRIPT_POLLUTION_BODY,
        timeline: '',
        source_kind: 'transcript:codex',
      }, { sourceId });
      await engine.putPage(tFmSlug, {
        type: 'conversation',
        title: 'FM Transcript',
        compiled_truth: TRANSCRIPT_POLLUTION_BODY,
        timeline: '',
        frontmatter: { transcript_import: { harness: 'claude-code', session_id: 'legacy-fm' }, related: ['people/fm-ghost'] },
      }, { sourceId });
      await engine.putPage(noteSlug, {
        type: 'note',
        title: 'Daily Summary',
        compiled_truth: 'Talked to [[people/alice-example]] and [[people/carol-example]].\nAsset [Pic](mockups/settings.png).\nShell [[ $X =~ ^foo$ ]].',
        timeline: '',
      }, { sourceId });
    },
  });
}

/**
 * Part 2 + COO Mandatory Regression #1: shell expressions and non-note assets
 * never pollute wanted_links, while legitimate handwritten wikilinks (notes,
 * entities, slugs, nested paths, dotted domains, versions, punctuation, aliases,
 * anchors, Unicode) continue extracting, populating wanted_links, and healing
 * into real edges when their targets appear.
 */
export async function part2ShellAssetRejectionAndLegitimateHandwrittenWikilinks(databaseUrl?: string) {
  await managedBrain(async ({ engine, ctx }) => {
    await engine.setConfig('link_resolution.cross_source', 'true');

    await put(ctx, 'originals/photos/team.png', 'Team photo metadata.', { type: 'original' });

    const noteContent = [
      'Shell checks: [[ "$x" == "foo" ]], [[ $VAR =~ ^[0-9]+$ ]], [[ -f "$FILE" && -r "$FILE" ]],',
      '[[ -z "${FOO:-}" ]], [[ $a -eq $b || $c != "d" ]], [[ ! -d /tmp/foo ]], [[ $(git status) == "" ]],',
      "[[ 'yes' = 'no' ]], [[ foo || bar ]], [[ foo && bar ]], [[ $1 ]].",
      'Assets: [[mockups/settings.png]], [Settings](mockups/settings.png), [[diagram.svg]],',
      '[Deck](files/q4-deck.pdf), [[photo.HEIC]], [[archive/backup.tar.gz]], [[font.woff2]],',
      '[[clip.mp4]], [[data/export.csv]], [[sheet.xlsx]].',
      'Existing image: [Team Photo](originals/photos/team.png).',
      'People & entities: [[people/carol-example]], [[Alice Example]], [[Fast-Weigh]], [[2026-05-07-cost-plan]].',
      'Nested paths & dotted domains/versions: [[ops/services/pointer-agent]], [[notes/2026/q4/launch-plan]],',
      '[[companies/acme.io]], [[companies/scale.ai]], [[companies/notion.so]], [[requests/x/template-1.0.0-alignment]].',
      'Aliases & anchors: [[people/bob-example|Bob "Ace" Example]], [[concepts/rag#Hybrid Search|Hybrid Search]].',
      'Qualified cross-source: [[archive:people/erin-example]].',
      "Punctuation & titles: [[R&D Strategy]], [[Ben & Jerry's]], [[O'Reilly Media]], [[Founder's Guide]],",
      '[[Project (2026)]], [[$10M Plan]], [[Dr. Jane Smith]], [[Ship It!]], [[Đức Example]].',
    ].join('\n');

    await put(ctx, 'notes/regression-1', noteContent);
    await extractStaleFromDB(engine, { dryRun: false, jsonMode: true, quiet: true, catchUp: true });

    expect(await backlinks(engine, 'originals/photos/team.png')).toEqual([{ slug: 'notes/regression-1' }]);

    const rows = await wantedRows(engine);
    const targets = rows.map(r => `${r.ref_kind}:${r.target_ref}`).sort();

    const expectedLegit = [
      'slug:people/carol-example',
      'name:alice-example',
      'name:fast-weigh',
      'name:2026-05-07-cost-plan',
      'slug:ops/services/pointer-agent',
      'slug:notes/2026/q4/launch-plan',
      'slug:companies/acme.io',
      'slug:companies/scale.ai',
      'slug:companies/notion.so',
      'slug:requests/x/template-1.0.0-alignment',
      'slug:people/bob-example',
      'slug:concepts/rag',
      'slug:people/erin-example',
      'name:rd-strategy',
      'name:ben-jerrys',
      'name:oreilly-media',
      'name:founders-guide',
      'name:project-2026',
      'name:10m-plan',
      'name:dr-jane-smith',
      'name:ship-it',
      'name:duc-example',
    ].sort();
    expect(targets).toEqual(expectedLegit);

    await put(ctx, 'companies/acme.io', 'Acme IO.', { type: 'company' });
    await put(ctx, 'people/carol-example', 'Carol.', { type: 'person' });
    await extractStaleFromDB(engine, { dryRun: false, jsonMode: true, quiet: true, catchUp: true });
    expect(await backlinks(engine, 'companies/acme.io')).toEqual([{ slug: 'notes/regression-1' }]);
    expect(await backlinks(engine, 'people/carol-example')).toEqual([{ slug: 'notes/regression-1' }]);
    const remaining = (await wantedRows(engine)).map(r => r.target_ref);
    expect(remaining).not.toContain('companies/acme.io');
    expect(remaining).not.toContain('people/carol-example');
  }, {
    databaseUrl,
    setup: async ({ engine }) => {
      await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('archive', 'archive')");
    },
  });
}

/**
 * End-to-end Part 1 + Part 3 on real ingest: importing Codex rollouts (guardian
 * skipped by default, non-guardian subagent + ordinary imported) produces ZERO
 * wanted_links from imported transcript pages, leaves pre-existing guardian
 * transcripts untouched, and is idempotent on re-import.
 */
export async function part1And3TranscriptIngestEndToEnd(databaseUrl?: string) {
  await managedBrain(async ({ engine, ctx }) => {
    const dir = mkdtempSync(join(tmpdir(), 'gb-12830-ingest-'));
    try {
      const line = (timestamp: string, type: string, payload: unknown) => JSON.stringify({ timestamp, type, payload });
      const meta = (id: string, at: string, source?: unknown) =>
        line(at, 'session_meta', { id, session_id: 'root', timestamp: at, cwd: '/repo', cli_version: '0.159.3', ...(source === undefined ? {} : { source }) });
      const writeRollout = (name: string, lines: string[]) => {
        const p = join(dir, name);
        writeFileSync(p, lines.join('\n') + '\n');
        return p;
      };

      const pGuardian = writeRollout('rollout-guardian.jsonl', [
        meta('s-guardian', '2026-10-01T09:00:00.000Z', { subagent: { other: 'guardian' } }),
        line('2026-10-01T09:00:01.000Z', 'response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Approved: [[ "$X" == "1" ]] and [CLAUDE.md](CLAUDE.md#L1).' }] }),
      ]);
      const pWorker = writeRollout('rollout-worker.jsonl', [
        meta('s-worker', '2026-10-01T09:30:00.000Z', { subagent: { thread_spawn: { parent_thread_id: 'root', depth: 1 } } }),
        line('2026-10-01T09:30:01.000Z', 'response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Checked [CLAUDE.md](CLAUDE.md#L10) and [Settings](mockups/settings.png) and [[people/ghost-worker]].' }] }),
      ]);
      const pOrdinary = writeRollout('rollout-ordinary.jsonl', [
        meta('s-ordinary', '2026-10-01T10:00:00.000Z', 'cli'),
        line('2026-10-01T10:00:01.000Z', 'event_msg', { type: 'user_message', message: 'Check [[ $VAR =~ ^ok$ ]] and [README.md](README.md).' }),
        line('2026-10-01T10:00:02.000Z', 'response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Reviewed [[people/ghost-ordinary]] and [Pic](mockups/ui.png).' }] }),
      ]);

      const first = await runTranscriptsIngest(engine, {
        paths: [pGuardian, pWorker, pOrdinary],
        format: 'codex',
        sourceId: 'default',
        context: ctx,
      });
      expect(first).toMatchObject({
        cleanScan: true,
        driftFiles: 0,
        subagentRollouts: 1,
        guardianReviewSkipped: 1,
        sessionsImported: 2,
      });

      await extractStaleFromDB(engine, { dryRun: false, jsonMode: true, quiet: true, catchUp: true });
      expect(await wantedRows(engine)).toEqual([]);

      const optedIn = await runTranscriptsIngest(engine, {
        paths: [pGuardian, pWorker, pOrdinary],
        format: 'codex',
        sourceId: 'default',
        includeGuardian: true,
        context: ctx,
      });
      expect(optedIn).toMatchObject({
        cleanScan: true,
        driftFiles: 0,
        subagentRollouts: 2,
        guardianReviewSkipped: 0,
        sessionsImported: 3,
      });
      await extractStaleFromDB(engine, { dryRun: false, jsonMode: true, quiet: true, catchUp: true });
      expect(await wantedRows(engine)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, { databaseUrl });
}
