/**
 * #11294: advisor chronicle_coverage_gap must scope its emitted chronicle-backfill
 * fix command to the source(s) that actually have uncovered pages, instead of
 * emitting a bare command that scans an empty default source.
 *
 * Uses synthetic placeholders only. Keyless PGLite.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { collectChronicle } from '../src/core/advisor/collect-chronicle.ts';
import type { AdvisorContext } from '../src/core/advisor/types.ts';
import { runChronicleBackfill } from '../src/core/chronicle/backfill.ts';

describe('#11294: chronicle_coverage_gap source scoping', () => {
  let engine: PGLiteEngine;
  const fixedNow = new Date('2026-12-08T12:00:00Z');
  const ctx = (): AdvisorContext => ({ engine, remote: false, now: fixedNow } as unknown as AdvisorContext);

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  }, 60_000);

  afterAll(async () => {
    await engine.disconnect();
  });

  beforeEach(async () => {
    await engine.executeRaw('DELETE FROM timeline_entries');
    await engine.executeRaw('DELETE FROM pages');
    await engine.executeRaw("DELETE FROM sources WHERE id <> 'default'");
  });

  test('named source with empty default emits --source <id> and matches runChronicleBackfill', async () => {
    await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('team-notes', 'Team Notes')");
    await engine.putPage('meetings/weekly-sync', {
      type: 'meeting', title: 'Weekly Sync', compiled_truth: 'a'.repeat(140), frontmatter: { date: '2026-12-07' },
    }, { sourceId: 'team-notes' });
    await engine.putPage('conversations/design-chat', {
      type: 'conversation', title: 'Design Chat', compiled_truth: 'b'.repeat(140), frontmatter: { date: '2026-12-07' },
    }, { sourceId: 'team-notes' });

    const findings = await collectChronicle.collect(ctx());
    const gaps = findings.filter(f => f.id.startsWith('chronicle_coverage_gap'));
    expect(gaps).toHaveLength(1);
    expect(gaps[0]!.id).toBe('chronicle_coverage_gap:team-notes');
    expect(gaps[0]!.title).toContain('2 recent meeting, conversation or calendar page(s)');
    expect(gaps[0]!.title).toContain('in source team-notes');
    expect(gaps[0]!.fix.command_argv).toEqual([
      'gbrain', 'chronicle-backfill', '--source', 'team-notes', '--since', '2026-11-08', '--limit', '50', '--dry-run',
    ]);

    // Real seam check: running backfill with the default source scans 0, while running with the emitted --source finds the 2 pages.
    const defaultDryRun = await runChronicleBackfill(engine, { sourceId: 'default', since: '2026-11-08', dryRun: true, now: fixedNow });
    const scopedDryRun = await runChronicleBackfill(engine, { sourceId: 'team-notes', since: '2026-11-08', dryRun: true, now: fixedNow });
    expect(defaultDryRun.scanned).toBe(0);
    expect(scopedDryRun.scanned).toBe(2);
  });

  test('multiple sources emit one deterministically ordered finding per source with accurate counts and skips archived sources', async () => {
    await engine.executeRaw("INSERT INTO sources (id, name, archived) VALUES ('source-b', 'Source B', false), ('source-a', 'Source A', false), ('archived-src', 'Archived', true)");
    await engine.putPage('meetings/def-1', { type: 'meeting', title: 'Default 1', compiled_truth: 'x'.repeat(140), frontmatter: { date: '2026-12-07' } }, { sourceId: 'default' });
    await engine.putPage('meetings/a-1', { type: 'meeting', title: 'A 1', compiled_truth: 'x'.repeat(140), frontmatter: { date: '2026-12-07' } }, { sourceId: 'source-a' });
    await engine.putPage('meetings/a-2', { type: 'meeting', title: 'A 2', compiled_truth: 'x'.repeat(140), frontmatter: { date: '2026-12-07' } }, { sourceId: 'source-a' });
    await engine.putPage('calendar/b-1', { type: 'calendar-event', title: 'B 1', compiled_truth: 'x'.repeat(140), frontmatter: { date: '2026-12-07' } }, { sourceId: 'source-b' });
    await engine.putPage('meetings/arch-1', { type: 'meeting', title: 'Archived 1', compiled_truth: 'x'.repeat(140), frontmatter: { date: '2026-12-07' } }, { sourceId: 'archived-src' });

    const findings = await collectChronicle.collect(ctx());
    const gaps = findings.filter(f => f.id.startsWith('chronicle_coverage_gap'));
    expect(gaps.map(g => g.id)).toEqual([
      'chronicle_coverage_gap',
      'chronicle_coverage_gap:source-a',
      'chronicle_coverage_gap:source-b',
    ]);
    expect(gaps[0]!.title).toBe("1 recent meeting, conversation or calendar page(s) aren't in the timeline yet (1 meeting)");
    expect(gaps[0]!.fix.command_argv).toEqual([
      'gbrain', 'chronicle-backfill', '--since', '2026-11-08', '--limit', '50', '--dry-run',
    ]);
    expect(gaps[1]!.title).toBe("2 recent meeting, conversation or calendar page(s) aren't in the timeline yet (2 meeting) in source source-a");
    expect(gaps[1]!.fix.command_argv).toEqual([
      'gbrain', 'chronicle-backfill', '--source', 'source-a', '--since', '2026-11-08', '--limit', '50', '--dry-run',
    ]);
    expect(gaps[2]!.title).toBe("1 recent meeting, conversation or calendar page(s) aren't in the timeline yet (1 calendar-event) in source source-b");
    expect(gaps[2]!.fix.command_argv).toEqual([
      'gbrain', 'chronicle-backfill', '--source', 'source-b', '--since', '2026-11-08', '--limit', '50', '--dry-run',
    ]);
  });
});
