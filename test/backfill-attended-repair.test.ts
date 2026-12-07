/**
 * GST-5469 (GST-5452 Item 1): `gbrain repair backfill-attended` safe, chunked, dry-run-first backfill.
 * All fixtures are strictly synthetic (alice-example, bob-example, carol-example, acme-example).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { REPAIR_HELP, parseRepairArgs, runRepairCommand } from '../src/commands/repair.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { randomUUID } from 'node:crypto';
import { initGuestSource } from '../src/core/guests/sources.ts';
import { withWriteAttribution } from '../src/core/persistence/context.ts';
import { runBackfillAttended } from '../src/core/repair/backfill-attended.ts';
import { previewAttendanceRepair } from '../src/core/attendance-repair.ts';
import { buildRelationalArm } from '../src/core/search/relational-recall.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';

interface BackfillJsonResult {
  kind: 'backfill-attended';
  mode: 'dry_run' | 'apply';
  source_ids: string[];
  batch_size: number;
  after: number;
  limit: number | null;
  pages_scanned: number;
  pages_matched: number;
  pages_with_missing_edges: number;
  segmented_pages_scanned: number;
  edges_already_present: number;
  edges_to_insert: number;
  edges_inserted: number;
  skipped_ambiguous: number;
  skipped_unmatched: number;
  batches: number;
  complete: boolean;
  next_after: number | null;
  ambiguous_samples: Array<{ source_id: string; slug: string; raw: string; source: string }>;
  sample_edges: Array<{ source_id: string; from_slug: string; to_slug: string; link_source: string }>;
}

describe('gbrain repair backfill-attended', () => {
  let engine: PGLiteEngine;
  let home: string;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    home = mkdtempSync(join(tmpdir(), 'gbrain-backfill-attended-'));
  }, 60_000);

  afterAll(async () => {
    await engine.disconnect();
    rmSync(home, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await resetPgliteState(engine);
  });

  async function runCli(args: string[]): Promise<BackfillJsonResult> {
    const lines: string[] = [];
    const orig = console.log;
    console.log = (...parts: unknown[]) => { lines.push(parts.map(String).join(' ')); };
    try {
      await withEnv({ GBRAIN_HOME: home }, () => runRepairCommand(engine, ['backfill-attended', ...args, '--json']));
    } finally {
      console.log = orig;
    }
    return JSON.parse(lines.join('\n')) as BackfillJsonResult;
  }

  async function seedCorpus() {
    await engine.putPage('people/alice-example', {
      type: 'person', title: 'Alice Example', compiled_truth: 'Alice.', timeline: '',
      frontmatter: { type: 'person', title: 'Alice Example', email: 'alice@acme-example.com' },
    });
    await engine.putPage('people/alice-other', {
      type: 'person', title: 'Alice Other', compiled_truth: 'Other Alice.', timeline: '',
      frontmatter: { type: 'person', title: 'Alice Other', email: 'alice.other@acme-example.com' },
    });
    await engine.putPage('people/bob-example', {
      type: 'person', title: 'Bob Example', compiled_truth: 'Bob.', timeline: '',
      frontmatter: { type: 'person', title: 'Bob Example', aliases: ['bobdev'] },
    });

    // Meeting 1: frontmatter Name <email> + ambiguous bare first name "Alice" + external guest
    await engine.putPage('meetings/2026-06-01-kickoff', {
      type: 'meeting', title: 'Kickoff',
      compiled_truth: '**Attendees:** Alice Example <alice@acme-example.com>, Alice, External Guest',
      timeline: '',
      frontmatter: { type: 'meeting', title: 'Kickoff', attendees: ['Alice Example <alice@acme-example.com>', 'Alice'] },
    });

    // Meeting 2: already has one manual attended edge for Bob; missing Alice in body Participants
    await engine.putPage('meetings/2026-06-02-sync', {
      type: 'meeting', title: 'Sync',
      compiled_truth: 'Participants: Alice Example (Acme), Bob Example',
      timeline: '',
      frontmatter: { type: 'meeting', title: 'Sync' },
    });
    await engine.addLink('people/bob-example', 'meetings/2026-06-02-sync', 'Manual edge', 'attended', 'manual');

    // Transcript 3: type transcript with speaker timestamps + alias in frontmatter speakers
    await engine.putPage('transcripts/2026-06-03-demo', {
      type: 'transcript', title: 'Demo Call',
      compiled_truth: '**Alice Example** (00:00:10): Welcome.\n**Unknown speaker** (00:00:20): Hi.',
      timeline: '',
      frontmatter: { type: 'transcript', title: 'Demo Call', speakers: ['bobdev'] },
    });

    // Source transcript 4: type source + subtype transcript
    await engine.putPage('sources/2026-06-04-review', {
      type: 'source', title: 'Review Transcript',
      compiled_truth: 'Present: Alice Example',
      timeline: '',
      frontmatter: { type: 'source', subtype: 'transcript', title: 'Review Transcript' },
    });

    // Plain note (should not be scanned)
    await engine.putPage('notes/ordinary', {
      type: 'note', title: 'Ordinary Note',
      compiled_truth: 'Attendees: Alice Example',
      timeline: '',
      frontmatter: { type: 'note', title: 'Ordinary Note' },
    });
  }

  test('help documents backfill-attended and flag validation rejects invalid values', async () => {
    expect(REPAIR_HELP).toContain('backfill-attended');
    expect(() => parseRepairArgs(['backfill-attended', '--batch-size', '0'])).toThrow(OperationError);
    expect(() => parseRepairArgs(['backfill-attended', '--after', '0'])).toThrow(OperationError);
    expect(() => parseRepairArgs(['backfill-attended', '--yes'])).toThrow(OperationError);
  });

  test('dry-run by default reports exact counts and mutates zero rows; --apply inserts missing edges idempotently in batches', async () => {
    await seedCorpus();

    const beforeRevs = await engine.executeRaw<{ slug: string; knowledge_revision: string }>(
      `SELECT slug, knowledge_revision FROM pages ORDER BY slug`,
    );
    const beforeLinks = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM links WHERE link_type = 'attended'`);
    expect(Number(beforeLinks[0].n)).toBe(1); // Only the manual Bob edge

    const dry = await runCli(['--batch-size', '2']);
    expect(dry.kind).toBe('backfill-attended');
    expect(dry.mode).toBe('dry_run');
    expect(dry.pages_scanned).toBe(4);
    expect(dry.pages_matched).toBe(4);
    expect(dry.edges_already_present).toBe(1);
    expect(dry.edges_to_insert).toBe(5);
    expect(dry.edges_inserted).toBe(0);
    expect(dry.skipped_ambiguous).toBeGreaterThanOrEqual(1);
    expect(dry.batches).toBeGreaterThanOrEqual(2);
    expect(dry.complete).toBe(true);

    // Dry run mutated NOTHING
    const afterDryLinks = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM links WHERE link_type = 'attended'`);
    expect(Number(afterDryLinks[0].n)).toBe(1);

    // Apply in batches of 2
    const applied = await runCli(['--batch-size', '2', '--apply']);
    expect(applied.mode).toBe('apply');
    expect(applied.edges_inserted).toBe(5);
    expect(applied.edges_already_present).toBe(1);
    expect(applied.complete).toBe(true);

    const edges = await engine.executeRaw<{ from_slug: string; to_slug: string }>(
      `SELECT f.slug AS from_slug, t.slug AS to_slug
         FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id
        WHERE l.link_type = 'attended'
        ORDER BY t.slug, f.slug`,
    );
    expect(edges).toEqual([
      { from_slug: 'people/alice-example', to_slug: 'meetings/2026-06-01-kickoff' },
      { from_slug: 'people/alice-example', to_slug: 'meetings/2026-06-02-sync' },
      { from_slug: 'people/bob-example', to_slug: 'meetings/2026-06-02-sync' },
      { from_slug: 'people/alice-example', to_slug: 'sources/2026-06-04-review' },
      { from_slug: 'people/alice-example', to_slug: 'transcripts/2026-06-03-demo' },
      { from_slug: 'people/bob-example', to_slug: 'transcripts/2026-06-03-demo' },
    ]);

    // Zero page mutations (knowledge_revision untouched)
    const afterRevs = await engine.executeRaw<{ slug: string; knowledge_revision: string }>(
      `SELECT slug, knowledge_revision FROM pages ORDER BY slug`,
    );
    expect(afterRevs).toEqual(beforeRevs);

    // Idempotent second --apply run inserts 0 new rows
    const rerun = await runCli(['--batch-size', '2', '--apply']);
    expect(rerun.edges_inserted).toBe(0);
    expect(rerun.edges_to_insert).toBe(0);
    expect(rerun.edges_already_present).toBe(6);
  });

  test('resumable keyset cursor (--limit + --after) processes every page across windows without skips or duplicates', async () => {
    await seedCorpus();

    const w1 = await runCli(['--batch-size', '1', '--limit', '2', '--apply']);
    expect(w1.pages_scanned).toBe(2);
    expect(w1.complete).toBe(false);
    expect(typeof w1.next_after).toBe('number');
    expect(w1.next_after).toBeGreaterThan(0);

    const w2 = await runCli(['--batch-size', '1', '--limit', '2', '--after', String(w1.next_after), '--apply']);
    expect(w2.pages_scanned).toBe(2);
    expect(w2.complete).toBe(true);
    expect(w2.next_after).toBeNull();

    const w3 = await runCli(['--batch-size', '1', '--limit', '2', '--after', String(w1.next_after! + 10_000), '--apply']);
    expect(w3.pages_scanned).toBe(0);
    expect(w3.complete).toBe(true);

    expect(w1.edges_inserted + w2.edges_inserted + w3.edges_inserted).toBe(5);
  });

  test('streams segmented large transcript pages and scopes cleanly with --source', async () => {
    await seedCorpus();
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ('source-b', 'Source B')`);
    await engine.putPage('people/carol-example', {
      type: 'person', title: 'Carol Example', compiled_truth: 'Carol.', timeline: '',
      frontmatter: { type: 'person', title: 'Carol Example', email: 'carol@acme-example.com' },
    }, { sourceId: 'source-b' });
    await engine.putPage('meetings/2026-06-05-isolated', {
      type: 'meeting', title: 'Source B Sync',
      compiled_truth: 'Attendees: Carol Example', timeline: '',
      frontmatter: { type: 'meeting', title: 'Source B Sync' },
    }, { sourceId: 'source-b' });

    // Multi-segment transcript (>2 MiB) with speakers at start and end
    const filler = 'Discussion line about roadmap milestones and architecture details.\n'.repeat(35_000);
    const bigTranscript = [
      '---',
      'type: transcript',
      'title: Long Transcript',
      '---',
      '',
      '**Alice Example** (00:00:05): Opening remarks.',
      '',
      filler,
      '',
      '**Bob Example** (01:20:00): Closing summary.',
      '',
    ].join('\n');
    const imported = await importFromContent(engine, 'transcripts/2026-06-06-long', bigTranscript, { sourceId: 'default', noEmbed: true });
    expect(imported.status).toBe('imported');
    const snap = await engine.readPageSnapshot('transcripts/2026-06-06-long', { sourceId: 'default' });
    expect(snap?.page.body_storage).toBe('segmented');

    // --source source-b touches only source-b
    const onlyB = await runCli(['--source', 'source-b', '--apply']);
    expect(onlyB.pages_scanned).toBe(1);
    expect(onlyB.edges_inserted).toBe(1);

    // default source backfills inline + segmented transcript cleanly
    const onlyDefault = await runCli(['--source', 'default', '--batch-size', '3', '--apply']);
    expect(onlyDefault.segmented_pages_scanned).toBe(1);
    expect(onlyDefault.edges_inserted).toBe(7); // 5 from seedCorpus + Alice & Bob from segmented transcript
    const longBacklinks = (await engine.getBacklinks('transcripts/2026-06-06-long', { sourceId: 'default' }))
      .filter(l => l.link_type === 'attended')
      .map(l => l.from_slug)
      .sort();
    expect(longBacklinks).toEqual(['people/alice-example', 'people/bob-example']);
  }, 60_000);

  test('git-backed brain: backfill-attended mutates links only and leaves markdown files untouched', async () => {
    await seedCorpus();
    const repo = mkdtempSync(join(tmpdir(), 'gbrain-backfill-git-'));
    try {
      mkdirSync(join(repo, 'meetings'), { recursive: true });
      const filePath = join(repo, 'meetings/2026-06-01-kickoff.md');
      const originalContent = '---\ntype: meeting\ntitle: Kickoff\n---\nOriginal disk file.\n';
      writeFileSync(filePath, originalContent);
      await engine.executeRaw(`UPDATE sources SET local_path = $1 WHERE id = 'default'`, [repo]);

      const applied = await runCli(['--apply']);
      expect(applied.edges_inserted).toBe(5);
      expect(readFileSync(filePath, 'utf8')).toBe(originalContent);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('skips guest sources, quarantined pages, held-extraction pages, and concurrently edited origins', async () => {
    await seedCorpus();
    const guestWriter = { kind: 'oauth_client' as const, id: 'guest-a' };
    await initGuestSource(engine, 'guest-source', [`${guestWriter.kind}:${guestWriter.id}`]);
    const reqId = randomUUID();
    await engine.transaction(tx => withWriteAttribution(tx, {
      requestId: reqId, principal: guestWriter, trust: { tier: 'external_untrusted', origin: { channel: 'test' } },
    }, async () => {
      await tx.executeRaw("SELECT set_config('gbrain.guest_note', $1, true)", [reqId]);
      await tx.putPage('people/guest-alice', {
        type: 'person', title: 'Alice Guest', compiled_truth: 'Guest Alice.', timeline: '',
        frontmatter: { type: 'person', title: 'Alice Guest' },
      }, { sourceId: 'guest-source' });
      await tx.putPage('meetings/2026-06-07-guest', {
        type: 'meeting', title: 'Guest Meeting', compiled_truth: 'Attendees: Alice Guest', timeline: '',
        frontmatter: { type: 'meeting', title: 'Guest Meeting', attendees: ['Alice Guest'] },
      }, { sourceId: 'guest-source' });
    }));

    await engine.putPage('meetings/2026-06-08-quarantined', {
      type: 'meeting', title: 'Quarantined Meeting', compiled_truth: 'Attendees: Alice Example', timeline: '',
      frontmatter: { type: 'meeting', title: 'Quarantined Meeting', quarantine: { reason: 'junk', at: '2026-06-08T00:00:00Z' } },
    });
    await engine.putPage('meetings/2026-06-09-held', {
      type: 'meeting', title: 'Held Meeting', compiled_truth: 'Attendees: Alice Example', timeline: '',
      frontmatter: { type: 'meeting', title: 'Held Meeting' },
    });
    await engine.executeRaw(
      "UPDATE pages SET links_extract_failure = '{\"state\":\"held\",\"code\":\"test\"}'::jsonb WHERE source_id = 'default' AND slug = 'meetings/2026-06-09-held'",
    );

    const dry = await runCli([]);
    expect(dry.source_ids).not.toContain('guest-source');
    expect(dry.pages_scanned).toBe(4);

    const origBatch = engine.readPageSnapshotsBatch.bind(engine);
    let mutated = false;
    engine.readPageSnapshotsBatch = (async (...args: Parameters<typeof engine.readPageSnapshotsBatch>) => {
      const res = await origBatch(...args);
      if (!mutated && res.snapshots.has('default\0meetings/2026-06-01-kickoff')) {
        mutated = true;
        await engine.putPage('meetings/2026-06-01-kickoff', {
          type: 'meeting', title: 'Kickoff', compiled_truth: 'Attendees removed.', timeline: '',
          frontmatter: { type: 'meeting', title: 'Kickoff' },
        });
      }
      return res;
    }) as typeof engine.readPageSnapshotsBatch;

    try {
      const applied = await runBackfillAttended(engine, { apply: true });
      expect(applied.edges_inserted).toBe(4);
      expect(await engine.getBacklinks('meetings/2026-06-01-kickoff')).toEqual([]);
      expect(await engine.getBacklinks('meetings/2026-06-07-guest', { sourceId: 'guest-source' })).toEqual([]);
      expect(await engine.getBacklinks('meetings/2026-06-08-quarantined')).toEqual([]);
      expect(await engine.getBacklinks('meetings/2026-06-09-held')).toEqual([]);
    } finally {
      engine.readPageSnapshotsBatch = origBatch;
    }
  });

  test('Step 11 regressions: cross-source ref rejection, attendance-repair retains plain-text edges, globalBasename, segmented plain-colon, relational recall note isolation', async () => {
    await seedCorpus();
    // Foreign source reference in default meeting must not map to local people/alice-example
    await engine.putPage('meetings/2026-06-10-foreign', {
      type: 'meeting', title: 'Foreign Ref Meeting', compiled_truth: 'Attendees: [[work:people/alice-example]]', timeline: '',
      frontmatter: { type: 'meeting', title: 'Foreign Ref Meeting', attendees: ['work:people/alice-example'] },
    });

    // Bare wikilink attendee with global_basename enabled
    await engine.setConfig('link_resolution.global_basename', 'true');
    await engine.putPage('meetings/2026-06-11-bare', {
      type: 'meeting', title: 'Bare Wikilink Meeting', compiled_truth: 'Attendees: [[alice-example]]', timeline: '',
      frontmatter: { type: 'meeting', title: 'Bare Wikilink Meeting' },
    });

    // Segmented (>64KB) transcript with 2 plain-colon speakers far apart across windows
    const filler = 'Detailed product notes paragraph. '.repeat(2600);
    await engine.putPage('transcripts/2026-06-12-plain-seg', {
      type: 'transcript', title: 'Long Plain Speaker Transcript',
      compiled_truth: `Alice Example: Opening remarks.\n\n${filler}\n\nBob Example: Closing thoughts.`,
      timeline: '',
      frontmatter: { type: 'transcript', title: 'Long Plain Speaker Transcript' },
    });

    // Plain-text meeting that will be checked by existing attendance-repair
    await engine.putPage('meetings/2026-06-13-plain', {
      type: 'meeting', title: 'Unique Sync Title', compiled_truth: 'Attendees: Alice Example', timeline: '',
      frontmatter: { type: 'meeting', title: 'Unique Sync Title' },
    });
    // Ordinary note sharing the same title must NOT break relational recall for the meeting
    await engine.putPage('notes/same-title-note', {
      type: 'note', title: 'Unique Sync Title', compiled_truth: 'Unrelated note.', timeline: '',
      frontmatter: { type: 'note', title: 'Unique Sync Title' },
    });

    const applied = await runBackfillAttended(engine, { apply: true });
    expect(applied.edges_inserted).toBeGreaterThanOrEqual(9);
    expect(await engine.getBacklinks('meetings/2026-06-10-foreign')).toEqual([]);
    expect((await engine.getBacklinks('meetings/2026-06-11-bare')).map(l => l.from_slug)).toEqual(['people/alice-example']);
    expect((await engine.getBacklinks('transcripts/2026-06-12-plain-seg')).map(l => l.from_slug).sort()).toEqual([
      'people/alice-example',
      'people/bob-example',
    ]);

    // Existing attendance-repair must retain the plain-text attended edge, not schedule removal
    const repairPreview = await previewAttendanceRepair(engine, {
      sourceId: 'default', remote: false, approved: true,
    } as never);
    const plainOrigin = repairPreview.origins.find(o => o.page.slug === 'meetings/2026-06-13-plain');
    expect(plainOrigin).toBeDefined();
    expect(plainOrigin!.remove).toEqual([]);
    expect(plainOrigin!.unchanged).toBe(1);

    // Frontmatter bare wikilink resolves person outside people/ when globalBasename is enabled
    await engine.putPage('team/erin-example', {
      type: 'person', title: 'Erin Example', compiled_truth: 'Erin.', timeline: '',
      frontmatter: { type: 'person', title: 'Erin Example' },
    });
    await engine.putPage('meetings/2026-06-14-fm-bare', {
      type: 'meeting', title: 'FM Bare Meeting', compiled_truth: 'Notes.', timeline: '',
      frontmatter: { type: 'meeting', title: 'FM Bare Meeting', attendees: ['[[erin-example]]'] },
    });

    // Meeting with subtype=transcript and plain speaker turns retained by attendance-repair
    await engine.putPage('meetings/2026-06-15-sub-tr', {
      type: 'meeting', title: 'Sub Transcript Meeting',
      compiled_truth: 'Alice Example: First.\nBob Example: Second.', timeline: '',
      frontmatter: { type: 'meeting', title: 'Sub Transcript Meeting', subtype: 'transcript' },
    });

    // Slug-prefix source page (calls/2026-06-16-call) without subtype/legacy_type is found by exact-title recall
    await engine.putPage('calls/2026-06-16-call', {
      type: 'source', title: 'Prefix Call Sync', compiled_truth: 'Attendees: Alice Example', timeline: '',
      frontmatter: { type: 'source', title: 'Prefix Call Sync' },
    });

    // Segmented meeting with ## Transcript heading followed by distant plain-colon speakers across windows
    await engine.putPage('meetings/2026-06-17-seg-heading', {
      type: 'meeting', title: 'Segmented Heading Meeting',
      compiled_truth: `## Transcript\n\nAlice Example: Start.\n\n${filler}\n\nBob Example: End.`, timeline: '',
      frontmatter: { type: 'meeting', title: 'Segmented Heading Meeting' },
    });

    const applied2 = await runBackfillAttended(engine, { apply: true });
    expect(applied2.edges_inserted).toBe(6);
    expect((await engine.getBacklinks('meetings/2026-06-14-fm-bare')).map(l => l.from_slug)).toEqual(['team/erin-example']);
    expect((await engine.getBacklinks('meetings/2026-06-17-seg-heading')).map(l => l.from_slug).sort()).toEqual([
      'people/alice-example',
      'people/bob-example',
    ]);

    // attendance-repair retains plain speaker turns on meeting with subtype=transcript
    const repairPreview2 = await previewAttendanceRepair(engine, { sourceId: 'default', remote: false, approved: true } as never);
    const subTrOrigin = repairPreview2.origins.find(o => o.page.slug === 'meetings/2026-06-15-sub-tr');
    expect(subTrOrigin).toBeDefined();
    expect(subTrOrigin!.remove).toEqual([]);
    expect(subTrOrigin!.unchanged).toBe(2);

    // Relational recall finds both Unique Sync Title (despite same-titled note) and slug-prefix source calls/2026-06-16-call
    await installFixtureChunks(engine, 'people/alice-example', [{ chunk_index: 0, chunk_source: 'compiled_truth', chunk_text: 'Alice Example.' }]);
    const rel = await buildRelationalArm(engine, 'Who attended Unique Sync Title?', { sourceId: 'default' });
    expect(rel.map(r => r.slug)).toContain('people/alice-example');
    const relCall = await buildRelationalArm(engine, 'Who attended Prefix Call Sync?', { sourceId: 'default' });
    expect(relCall.map(r => r.slug)).toContain('people/alice-example');
  });
});
