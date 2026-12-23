/**
 * #11294: advisor chronicle_coverage_gap must scope its emitted chronicle-backfill
 * fix command to the source(s) that actually have uncovered pages, enforce remote
 * caller source/privacy boundaries, and preserve --source through backfill's
 * dry-run next_command handoff.
 *
 * Uses synthetic placeholders only. Keyless PGLite.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { collectChronicle } from '../src/core/advisor/collect-chronicle.ts';
import type { AdvisorContext } from '../src/core/advisor/types.ts';
import { runChronicleBackfill } from '../src/core/chronicle/backfill.ts';
import { operationsByName, OperationError, type OperationContext } from '../src/core/operations.ts';

describe('#11294: chronicle_coverage_gap source scoping', () => {
  let engine: PGLiteEngine;
  // The advisor operation reads the real clock, so pages are dated from it: fixed dates leave its 30-day window later.
  const now = new Date();
  const daysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10);
  const yesterday = daysAgo(1), since = daysAgo(30);
  const ctx = (over: Partial<AdvisorContext> = {}): AdvisorContext => ({
    engine,
    remote: false,
    now,
    ...over,
  } as unknown as AdvisorContext);

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  }, 60_000);

  afterAll(async () => {
    await engine.disconnect();
  });

  beforeEach(async () => {
    await engine.executeRaw('DELETE FROM needs_rederive');
    await engine.executeRaw('DELETE FROM timeline_entries');
    await engine.executeRaw('DELETE FROM facts');
    await engine.executeRaw('DELETE FROM pages');
    await engine.executeRaw("DELETE FROM sources WHERE id <> 'default'");
    await engine.unsetConfig('mcp.publish_advisor');
  });

  test('named source with empty default emits --source <id> and preserves --source through backfill next_command', async () => {
    await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('team-notes', 'Team Notes')");
    await engine.putPage('meetings/weekly-sync', {
      type: 'meeting', title: 'Weekly Sync', compiled_truth: 'a'.repeat(140), frontmatter: { date: yesterday },
    }, { sourceId: 'team-notes' });
    await engine.putPage('conversations/design-chat', {
      type: 'conversation', title: 'Design Chat', compiled_truth: 'b'.repeat(140), frontmatter: { date: yesterday },
    }, { sourceId: 'team-notes' });

    const findings = await collectChronicle.collect(ctx());
    const gaps = findings.filter(f => f.id.startsWith('chronicle_coverage_gap'));
    expect(gaps).toHaveLength(1);
    expect(gaps[0]!.id).toBe('chronicle_coverage_gap:team-notes');
    expect(gaps[0]!.title).toContain('2 recent meeting, conversation or calendar page(s)');
    expect(gaps[0]!.title).toContain('in source team-notes');
    expect(gaps[0]!.fix.command_argv).toEqual([
      'gbrain', 'chronicle-backfill', '--source', 'team-notes', '--since', since, '--limit', '50', '--dry-run',
    ]);

    // Real seam check: running backfill with the default source scans 0, while running with the emitted --source
    // finds the 2 pages and preserves --source team-notes in the paid --yes next_command handoff.
    const defaultDryRun = await runChronicleBackfill(engine, { sourceId: 'default', since, limit: 50, dryRun: true, now });
    const scopedDryRun = await runChronicleBackfill(engine, { sourceId: 'team-notes', since, limit: 50, dryRun: true, now });
    expect(defaultDryRun.scanned).toBe(0);
    expect(scopedDryRun.scanned).toBe(2);
    expect(scopedDryRun.queued).toBe(2);
    expect(scopedDryRun.next_command).toBe(`gbrain chronicle-backfill --source team-notes --since ${since} --limit 50 --yes`);
  });

  test('multi-source backfill dry-run does not emit an unscoped --yes command', async () => {
    await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('source-a', 'Source A'), ('source-b', 'Source B')");
    await engine.putPage('meetings/a-1', { type: 'meeting', title: 'A 1', compiled_truth: 'a'.repeat(140), frontmatter: { date: yesterday } }, { sourceId: 'source-a' });
    await engine.putPage('meetings/b-1', { type: 'meeting', title: 'B 1', compiled_truth: 'b'.repeat(140), frontmatter: { date: yesterday } }, { sourceId: 'source-b' });

    const multiDryRun = await runChronicleBackfill(engine, { sourceIds: ['source-a', 'source-b'], since, limit: 25, maxUsd: 10, model: 'anthropic:claude-sonnet-4-6', dryRun: true, now });
    expect(multiDryRun.queued).toBe(2);
    expect(multiDryRun.next_command).toBe('');
    expect(multiDryRun.message).toContain(`gbrain chronicle-backfill --source <id> --since ${since} --limit 25 --dry-run`);
    expect(multiDryRun.message).toContain('allocating your $10.00 --max-usd budget per source');

    // Archived source pages must be skipped by backfill just like advisor coverage.
    await engine.executeRaw("INSERT INTO sources (id, name, archived) VALUES ('archived-bf', 'Archived BF', true)");
    await engine.putPage('meetings/arch-bf', { type: 'meeting', title: 'Archived BF', compiled_truth: 'c'.repeat(140), frontmatter: { date: yesterday } }, { sourceId: 'archived-bf' });

    // Local CLI __all__ converts to {} via sourceScopeOpts; on a multi-source brain it must also suppress unscoped --yes
    // and exclude archived sources.
    const backfillOp = operationsByName['chronicle_backfill']!;
    const allSourcesDryRun = (await backfillOp.handler({
      engine,
      config: {} as OperationContext['config'],
      logger: { info() {}, warn() {}, error() {}, debug() {} } as unknown as OperationContext['logger'],
      dryRun: false,
      remote: false,
      sourceId: '__all__',
    } as OperationContext, { since, limit: 25, dry_run: true })) as { queued: number; next_command: string; message: string };
    expect(allSourcesDryRun.queued).toBe(2);
    expect(allSourcesDryRun.next_command).toBe('');
    expect(allSourcesDryRun.message).toContain('all sources');
    expect(allSourcesDryRun.message).toContain(`gbrain chronicle-backfill --source <id> --since ${since} --limit 25 --dry-run`);
  });

  test('multiple sources emit deterministic per-source findings with explicit --source default and skip archived sources', async () => {
    await engine.executeRaw("INSERT INTO sources (id, name, archived) VALUES ('source-b', 'Source B', false), ('source-a', 'Source A', false), ('archived-src', 'Archived', true)");
    await engine.putPage('meetings/def-1', { type: 'meeting', title: 'Default 1', compiled_truth: 'x'.repeat(140), frontmatter: { date: yesterday } }, { sourceId: 'default' });
    await engine.putPage('meetings/a-1', { type: 'meeting', title: 'A 1', compiled_truth: 'x'.repeat(140), frontmatter: { date: yesterday } }, { sourceId: 'source-a' });
    await engine.putPage('meetings/a-2', { type: 'meeting', title: 'A 2', compiled_truth: 'x'.repeat(140), frontmatter: { date: yesterday } }, { sourceId: 'source-a' });
    await engine.putPage('calendar/b-1', { type: 'calendar-event', title: 'B 1', compiled_truth: 'x'.repeat(140), frontmatter: { date: yesterday } }, { sourceId: 'source-b' });
    await engine.putPage('meetings/arch-1', { type: 'meeting', title: 'Archived 1', compiled_truth: 'x'.repeat(140), frontmatter: { date: yesterday } }, { sourceId: 'archived-src' });

    const findings = await collectChronicle.collect(ctx());
    const gaps = findings.filter(f => f.id.startsWith('chronicle_coverage_gap'));
    expect(gaps.map(g => g.id)).toEqual([
      'chronicle_coverage_gap',
      'chronicle_coverage_gap:source-a',
      'chronicle_coverage_gap:source-b',
    ]);
    // On a multi-source brain, default carries explicit --source default so ambient GBRAIN_SOURCE/.gbrain-source cannot redirect it.
    expect(gaps[0]!.title).toBe("1 recent meeting, conversation or calendar page(s) aren't in the timeline yet (1 meeting) in source default");
    expect(gaps[0]!.fix.command_argv).toEqual([
      'gbrain', 'chronicle-backfill', '--source', 'default', '--since', since, '--limit', '50', '--dry-run',
    ]);
    expect(gaps[1]!.title).toBe("2 recent meeting, conversation or calendar page(s) aren't in the timeline yet (2 meeting) in source source-a");
    expect(gaps[1]!.fix.command_argv).toEqual([
      'gbrain', 'chronicle-backfill', '--source', 'source-a', '--since', since, '--limit', '50', '--dry-run',
    ]);
    expect(gaps[2]!.title).toBe("1 recent meeting, conversation or calendar page(s) aren't in the timeline yet (1 calendar-event) in source source-b");
    expect(gaps[2]!.fix.command_argv).toEqual([
      'gbrain', 'chronicle-backfill', '--source', 'source-b', '--since', since, '--limit', '50', '--dry-run',
    ]);
  });

  test('remote MCP advisor op scopes chronicle_coverage_gap to granted sources, hides private pages, and fails closed without grants', async () => {
    await engine.setConfig('mcp.publish_advisor', 'true');
    await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('source-a', 'Source A'), ('source-b', 'Source B')");
    await engine.putPage('meetings/a-public', { type: 'meeting', title: 'Public A', compiled_truth: 'x'.repeat(140), frontmatter: { date: yesterday } }, { sourceId: 'source-a' });
    await engine.putPage('meetings/a-private', { type: 'meeting', title: 'Private A', compiled_truth: 'x'.repeat(140), frontmatter: { date: yesterday, visibility: 'private' } }, { sourceId: 'source-a' });
    await engine.putPage('meetings/b-secret', { type: 'meeting', title: 'Secret B', compiled_truth: 'x'.repeat(140), frontmatter: { date: yesterday } }, { sourceId: 'source-b' });

    const advisorOp = operationsByName['advisor']!;
    const baseOpCtx = (over: Partial<OperationContext>): OperationContext => ({
      engine,
      config: {} as OperationContext['config'],
      logger: { info() {}, warn() {}, error() {}, debug() {} } as unknown as OperationContext['logger'],
      dryRun: false,
      remote: true,
      ...over,
    } as OperationContext);

    // Caller granted only source-a sees only the 1 non-private page in source-a; never source-b.
    const scopedReport = (await advisorOp.handler(baseOpCtx({
      auth: { allowedSources: ['source-a'] } as unknown as OperationContext['auth'],
    }), {})) as { findings: Array<{ id: string; title: string; fix: { command_argv?: string[] } }> };
    const scopedGaps = scopedReport.findings.filter(f => f.id.startsWith('chronicle_coverage_gap'));
    expect(scopedGaps).toHaveLength(1);
    expect(scopedGaps[0]!.id).toBe('chronicle_coverage_gap:source-a');
    expect(scopedGaps[0]!.title).toContain('1 recent meeting');
    expect(JSON.stringify(scopedReport)).not.toContain('source-b');

    // Remote caller with explicit empty grant is rejected by sourceScopeOpts.
    await expect(advisorOp.handler(baseOpCtx({
      auth: { allowedSources: [] } as unknown as OperationContext['auth'],
    }), {})).rejects.toBeInstanceOf(OperationError);

    // Remote grant containing only default still emits --source default without enumerating other sources.
    await engine.putPage('meetings/def-public', { type: 'meeting', title: 'Public Default', compiled_truth: 'x'.repeat(140), frontmatter: { date: yesterday } }, { sourceId: 'default' });
    const defaultOnlyRemote = (await advisorOp.handler(baseOpCtx({
      auth: { allowedSources: ['default'] } as unknown as OperationContext['auth'],
    }), {})) as { findings: Array<{ id: string; title: string; fix: { command_argv?: string[] } }> };
    const defaultGap = defaultOnlyRemote.findings.find(f => f.id === 'chronicle_coverage_gap');
    expect(defaultGap).toBeDefined();
    expect(defaultGap!.fix.command_argv).toContain('--source');
    expect(defaultGap!.fix.command_argv).toContain('default');
    expect(JSON.stringify(defaultOnlyRemote)).not.toContain('source-a');
    expect(JSON.stringify(defaultOnlyRemote)).not.toContain('source-b');

    // Ontology conflicts over remote MCP advisor must also obey source, privacy, and diary entity/provenance confinement.
    await engine.mergeOntologyFact({ entitySlug: 'people/secret-b', dimension: 'role', value: 'advisor', source: 'meetings/b1', validFrom: '2026-05-01', sourceId: 'source-b', visibility: 'world' });
    await engine.mergeOntologyFact({ entitySlug: 'people/secret-b', dimension: 'role', value: 'founder', source: 'meetings/b2', validFrom: '2026-01-01', sourceId: 'source-b', visibility: 'world' });
    await engine.mergeOntologyFact({ entitySlug: 'people/private-a', dimension: 'role', value: 'advisor', source: 'meetings/p1', validFrom: '2026-05-01', sourceId: 'source-a', visibility: 'private' });
    await engine.mergeOntologyFact({ entitySlug: 'people/private-a', dimension: 'role', value: 'founder', source: 'meetings/p2', validFrom: '2026-01-01', sourceId: 'source-a', visibility: 'private' });
    await engine.mergeOntologyFact({ entitySlug: 'people/diary-a', dimension: 'role', value: 'advisor', source: 'life/diary/d1', validFrom: '2026-05-01', sourceId: 'source-a', visibility: 'world' });
    await engine.mergeOntologyFact({ entitySlug: 'people/diary-a', dimension: 'role', value: 'founder', source: 'meetings/a2', validFrom: '2026-01-01', sourceId: 'source-a', visibility: 'world' });
    await engine.mergeOntologyFact({ entitySlug: 'life/diary/entry-1', dimension: 'mood', value: 'calm', source: 'meetings/a1', validFrom: '2026-05-01', sourceId: 'source-a', visibility: 'world' });
    await engine.mergeOntologyFact({ entitySlug: 'life/diary/entry-1', dimension: 'mood', value: 'busy', source: 'meetings/a2', validFrom: '2026-01-01', sourceId: 'source-a', visibility: 'world' });
    await engine.mergeOntologyFact({ entitySlug: 'people/visible-a', dimension: 'role', value: 'advisor', source: 'meetings/a3', validFrom: '2026-05-01', sourceId: 'source-a', visibility: 'world' });
    await engine.mergeOntologyFact({ entitySlug: 'people/visible-a', dimension: 'role', value: 'founder', source: 'meetings/a4', validFrom: '2026-01-01', sourceId: 'source-a', visibility: 'world' });
    const conflictRemote = (await advisorOp.handler(baseOpCtx({
      auth: { allowedSources: ['source-a'] } as unknown as OperationContext['auth'],
    }), {})) as { findings: Array<{ id: string; detail?: string }> };
    const conflictFinding = conflictRemote.findings.find(f => f.id === 'ontology_conflicts');
    expect(conflictFinding).toBeDefined();
    expect(conflictFinding!.detail).toBe('people/visible-a.role');
    expect(JSON.stringify(conflictRemote)).not.toContain('people/secret-b');
    expect(JSON.stringify(conflictRemote)).not.toContain('people/private-a');
    expect(JSON.stringify(conflictRemote)).not.toContain('people/diary-a');
    expect(JSON.stringify(conflictRemote)).not.toContain('life/diary/entry-1');

    // Direct collector call with remote=true and no allowedSources fails closed (0 gap and 0 conflict findings).
    const unscopedRemote = await collectChronicle.collect(ctx({ remote: true }));
    expect(unscopedRemote.filter(f => f.id.startsWith('chronicle_coverage_gap'))).toHaveLength(0);
    expect(unscopedRemote.find(f => f.id === 'ontology_conflicts')).toBeUndefined();
  });

  test('advisor coverage and chronicle-backfill skip needs_rederive and quarantined pages (local and remote)', async () => {
    await engine.setConfig('mcp.publish_advisor', 'true');
    await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('held-src', 'Held Source')");
    await engine.putPage('meetings/rederive-held', {
      type: 'meeting', title: 'Rederive Held', compiled_truth: 'a'.repeat(140), frontmatter: { date: yesterday },
    }, { sourceId: 'held-src' });
    await engine.putPage('meetings/quarantined', {
      type: 'meeting', title: 'Quarantined', compiled_truth: 'b'.repeat(140),
      frontmatter: { date: yesterday, quarantine: { reason: 'junk_pattern', detail: 'synthetic', at: now.toISOString() } },
    }, { sourceId: 'held-src' });
    const [heldRow] = await engine.executeRaw<{ id: string }>(
      "SELECT id::text FROM pages WHERE source_id='held-src' AND slug='meetings/rederive-held'",
    );
    await engine.executeRaw(
      "INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('pages', $1, 'held-src', 'page purge')",
      [heldRow!.id],
    );

    const localFindings = await collectChronicle.collect(ctx());
    expect(localFindings.filter(f => f.id.startsWith('chronicle_coverage_gap'))).toHaveLength(0);

    const advisorOp = operationsByName['advisor']!;
    const remoteReport = (await advisorOp.handler({
      engine,
      config: {} as OperationContext['config'],
      logger: { info() {}, warn() {}, error() {}, debug() {} } as unknown as OperationContext['logger'],
      dryRun: false,
      remote: true,
      auth: { allowedSources: ['held-src'] } as unknown as OperationContext['auth'],
    } as unknown as OperationContext, {})) as { findings: Array<{ id: string }> };
    expect(remoteReport.findings.filter(f => f.id.startsWith('chronicle_coverage_gap'))).toHaveLength(0);
    expect(JSON.stringify(remoteReport)).not.toContain('held-src');

    const backfillDryRun = await runChronicleBackfill(engine, { sourceId: 'held-src', since, dryRun: true, now });
    expect(backfillDryRun.scanned).toBe(0);
    expect(backfillDryRun.queued).toBe(0);
  });
});
