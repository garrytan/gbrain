/**
 * GST-5469 (GST-5452 Item 1) Postgres E2E: deterministic meeting/transcript attended
 * link extraction on live writes + safe, chunked, dry-run-first `gbrain repair backfill-attended`.
 * Uses strictly synthetic placeholder fixtures (alice-example, bob-example, acme-example).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { operations } from '../../src/core/operations.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { renderMeetingPage } from '../../src/core/meetings/render.ts';
import { buildRelationalArm } from '../../src/core/search/relational-recall.ts';
import { runRepairCommand } from '../../src/commands/repair.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { withEnv } from '../helpers/with-env.ts';

const DATABASE_URL = process.env.DATABASE_URL;

describe.skipIf(!DATABASE_URL)('Postgres E2E: meeting/transcript attended extraction + backfill-attended', () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let home: string;
  const sourceId = 'pg-att-e2e';

  beforeAll(async () => {
    ({ engine, close } = await isolatedPersistencePostgres(DATABASE_URL!));
    home = mkdtempSync(join(tmpdir(), 'gbrain-pg-att-backfill-'));
  }, 120_000);

  afterAll(async () => {
    await close?.();
    rmSync(home, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await engine.executeRaw('DELETE FROM sources WHERE id = $1', [sourceId]);
    await engine.executeRaw('INSERT INTO sources(id, name) VALUES ($1, $1)', [sourceId]);
  });

  async function runBackfill(args: string[]) {
    const lines: string[] = [];
    const orig = console.log;
    console.log = (...parts: unknown[]) => { lines.push(parts.map(String).join(' ')); };
    try {
      await withEnv({ GBRAIN_HOME: home }, () =>
        runRepairCommand(engine, ['backfill-attended', '--source', sourceId, ...args, '--json']),
      );
    } finally {
      console.log = orig;
    }
    return JSON.parse(lines.join('\n'));
  }

  test('live put_page + renderMeetingPage + chunked backfill-attended (dry-run, apply, segmented, idempotent, relational recall)', async () => {
    const putOp = operations.find(op => op.name === 'put_page')!;
    const ctx = {
      engine,
      config: { engine: 'postgres' as const },
      remote: false,
      sourceId,
      dryRun: false,
      logger: { info() {}, warn() {}, error() {} },
    };

    // Seed people (including two Alices so bare 'Alice' must be refused)
    await putOp.handler(ctx, {
      slug: 'people/alice-example',
      content: '---\ntype: person\ntitle: Alice Example\nemail: alice@acme-example.com\n---\nAlice Example.',
    });
    await putOp.handler(ctx, {
      slug: 'people/alice-other',
      content: '---\ntype: person\ntitle: Alice Other\nemail: alice.other@acme-example.com\n---\nAlice Other.',
    });
    await putOp.handler(ctx, {
      slug: 'people/bob-example',
      content: '---\ntype: person\ntitle: Bob Example\naliases: [bobdev]\n---\nBob Example.',
    });

    // 1. Live write via put_page with connector renderMeetingPage output
    const rendered = renderMeetingPage(
      {
        id: 'pg-mtg-1',
        title: 'Postgres Launch Review',
        startedAt: '2026-06-10T17:00:00Z',
        durationSec: 1800,
        organizerEmail: 'alice@acme-example.com',
        attendees: [
          { name: 'Alice Example', email: 'alice@acme-example.com' },
          { name: 'Alice', email: null },
        ],
        summary: 'Reviewed launch plan.',
        actionItems: ['Verify backfill on Postgres'],
        keywords: ['launch'],
        transcript: [
          { speaker: 'Alice Example', startSec: 5, text: 'Welcome everyone.' },
          { speaker: 'Bob Example', startSec: 25, text: 'Backfill is ready.' },
        ],
        url: null,
        isFinal: true,
      },
      { cfg: { provider: 'fireflies', privateOnly: false }, account: { userId: 'u-alice', name: 'Alice Example', email: 'alice@acme-example.com' } },
    );
    await putOp.handler(ctx, { slug: 'meetings/2026-06-10-launch-review', content: rendered });
    const liveAttended = (await engine.getBacklinks('meetings/2026-06-10-launch-review', { sourceId }))
      .filter(l => l.link_type === 'attended')
      .map(l => l.from_slug)
      .sort();
    expect([...new Set(liveAttended)]).toEqual(['people/alice-example', 'people/bob-example']);

    // 2. Seed historical pages directly (no auto_link) including source(subtype:transcript) & segmented transcript
    await engine.putPage('sources/2026-06-11-retro', {
      type: 'source',
      title: 'Retro Transcript',
      compiled_truth: 'Participants: Alice Example (Acme), Alice\n\n**Bob Example** (00:01:00): Great retro.',
      timeline: '',
      frontmatter: { type: 'source', subtype: 'transcript', title: 'Retro Transcript', participants: ['bobdev'] },
    }, { sourceId });

    const filler = 'Transcript line for Postgres segmented streaming verification.\n'.repeat(36_000);
    const bigTranscript = [
      '---',
      'type: transcript',
      'title: Segmented Architecture Call',
      '---',
      '',
      '**Alice Example** (00:00:05): Opening.',
      '',
      filler,
      '',
      '**Bob Example** (01:15:00): Closing.',
      '',
    ].join('\n');
    const imp = await importFromContent(engine, 'transcripts/2026-06-12-segmented', bigTranscript, { sourceId, noEmbed: true });
    expect(imp.status).toBe('imported');
    const segSnap = await engine.readPageSnapshot('transcripts/2026-06-12-segmented', { sourceId });
    expect(segSnap?.page.body_storage).toBe('segmented');

    // Record page revisions before backfill
    const revsBefore = await engine.executeRaw<{ slug: string; rev: string }>(
      'SELECT slug, knowledge_revision::text AS rev FROM pages WHERE source_id = $1 ORDER BY slug',
      [sourceId],
    );

    // Dry-run reports exact missing edges without mutating DB
    const dry = await runBackfill(['--batch-size', '2']);
    expect(dry.mode).toBe('dry_run');
    expect(dry.pages_scanned).toBe(3);
    expect(dry.segmented_pages_scanned).toBe(1);
    expect(dry.edges_already_present).toBe(2); // Alice + Bob on live meeting
    expect(dry.edges_to_insert).toBe(4); // Alice + Bob on source retro + Alice + Bob on segmented transcript
    expect(dry.edges_inserted).toBe(0);
    expect(dry.skipped_ambiguous).toBeGreaterThanOrEqual(1);

    // Apply in chunks of 1 via keyset cursor
    const w1 = await runBackfill(['--batch-size', '1', '--limit', '2', '--apply']);
    expect(w1.complete).toBe(false);
    expect(typeof w1.next_after).toBe('number');
    const w2 = await runBackfill(['--batch-size', '1', '--after', String(w1.next_after), '--apply']);
    expect(w2.complete).toBe(true);
    expect(w1.edges_inserted + w2.edges_inserted).toBe(4);

    // Idempotent rerun inserts 0
    const rerun = await runBackfill(['--batch-size', '2', '--apply']);
    expect(rerun.edges_inserted).toBe(0);
    expect(rerun.edges_to_insert).toBe(0);
    expect(rerun.edges_already_present).toBe(6);

    // Zero page mutations
    const revsAfter = await engine.executeRaw<{ slug: string; rev: string }>(
      'SELECT slug, knowledge_revision::text AS rev FROM pages WHERE source_id = $1 ORDER BY slug',
      [sourceId],
    );
    expect(revsAfter).toEqual(revsBefore);

    // Relational recall answers 'Who attended Retro Transcript?'
    const recalled = (await buildRelationalArm(engine, 'Who attended Retro Transcript?', { sourceId }))
      .map(r => r.slug)
      .sort();
    expect(recalled).toEqual(['people/alice-example', 'people/bob-example']);
  }, 120_000);
});
