import { describe, expect, test } from 'bun:test';
import { collapseRepeatedTemplateEchoes, dedupResults } from '../../src/core/search/dedup.ts';
import type { SearchResult } from '../../src/core/types.ts';

function mkRow(
  pageId: number,
  slug: string,
  chunkText: string,
  score: number,
  extra: Partial<SearchResult> = {},
): SearchResult {
  return {
    slug,
    page_id: pageId,
    title: slug,
    type: 'note',
    chunk_text: chunkText,
    chunk_source: 'compiled_truth',
    chunk_id: pageId * 10,
    chunk_index: 0,
    score,
    stale: false,
    source_id: 'default',
    ...extra,
  };
}

describe('XMEMORY-283180 Arm 3: veto-guarded cross-page repeated-template echo collapse', () => {
  test('default OFF (collapseTemplateEchoes omitted/false): preserves 100% baseline cross-page behavior', () => {
    const body = 'Weekly status sync confirms Acme enterprise payout rate remains five percent quarterly.';
    const rows = Array.from({ length: 10 }, (_, i) => mkRow(i + 1, `logs/echo-${i + 1}`, body, 1 - i * 0.01));
    const defaultOut = dedupResults(rows);
    expect(defaultOut.length).toBe(10);
    expect(defaultOut[0]?.collapsed).toBeUndefined();

    const explicitOff = dedupResults(rows, { collapseTemplateEchoes: false });
    expect(explicitOff.length).toBe(10);
    expect(explicitOff[0]?.collapsed).toBeUndefined();
  });

  test('S1 opt-in ON: collapses 10 repeated-template stale echoes to 1 row and preserves all 9 collapsed source citations', () => {
    const rows = [
      mkRow(1, 'logs/echo-01', 'Weekly status sync: Acme enterprise payout rate is 5% per quarter.', 0.95),
      ...Array.from({ length: 9 }, (_, i) =>
        mkRow(
          i + 2,
          `logs/echo-0${i + 2}`,
          i % 2 === 0
            ? 'Weekly status sync — the Acme enterprise payout rate is 5% per quarter'
            : 'Weekly status sync: Acme enterprise payout rate is 5% per quarter.',
          0.94 - i * 0.01,
        ),
      ),
      mkRow(11, 'policy/payout-override', 'Updated payout schedule is now 8% quarterly per CFO memo.', 0.80),
    ];

    const out = dedupResults(rows, { collapseTemplateEchoes: true });
    expect(out.length).toBe(2);
    expect(out[0]?.slug).toBe('logs/echo-01');
    expect(out[0]?.collapsed?.length).toBe(9);
    expect(out[0]?.collapsed?.every((c) => c.reason === 'echo')).toBe(true);
    const collapsedSlugs = new Set(out[0]?.collapsed?.map((c) => c.slug));
    for (let i = 2; i <= 10; i++) {
      expect(collapsedSlugs.has(`logs/echo-0${i}`)).toBe(true);
    }
    expect(out[1]?.slug).toBe('policy/payout-override');
    // Original input object is not mutated in place.
    expect(rows[0]?.collapsed).toBeUndefined();
  });

  test('NC-2 zero distinct collapses: preserves 100% of near-identical diverging claims across all divergence families', () => {
    const distinctPairs: Array<[string, string, string]> = [
      ['negation', 'Acme enterprise support includes weekend on-call coverage for production.', 'Acme enterprise support does not include weekend on-call coverage for production.'],
      ['number', 'Acme quarterly payout rate is 5% for enterprise accounts.', 'Acme quarterly payout rate is 8% for enterprise accounts.'],
      ['currency', 'Annual infrastructure retainer is $12,000 for primary cluster.', 'Annual infrastructure retainer is $15,000 for primary cluster.'],
      ['date', 'Migration cutover window is scheduled for January 14 across clusters.', 'Migration cutover window is scheduled for February 14 across clusters.'],
      ['operator', 'Alert threshold triggers when error rate >= 2.5% across workers.', 'Alert threshold triggers when error rate <= 2.5% across workers.'],
      ['sign', 'Budget variance for Q3 closed at +15% against forecast.', 'Budget variance for Q3 closed at -15% against forecast.'],
      ['version', 'Production gateway runs protocol v2.4 on primary ingress.', 'Production gateway runs protocol v3.4 on primary ingress.'],
      ['proper-noun', 'Regional account lead is Marcus for enterprise onboarding.', 'Regional account lead is Nadia for enterprise onboarding.'],
      ['slot-label', 'Backup failover routes traffic to zone A during maintenance.', 'Backup failover routes traffic to zone B during maintenance.'],
      ['identifier', 'Incident escalation routes through queue srv-alpha-01 automatically.', 'Incident escalation routes through queue srv-beta-02 automatically.'],
      ['lowercase-content-word', 'Primary customer notification channel prefers email for invoice alerts.', 'Primary customer notification channel prefers phone for invoice alerts.'],
      ['environment-word', 'Automated schema verification deploys to staging before release signoff.', 'Automated schema verification deploys to production before release signoff.'],
    ];

    for (const [label, a, b] of distinctPairs) {
      const out = collapseRepeatedTemplateEchoes([
        mkRow(1, `notes/${label}-a`, a, 0.9),
        mkRow(2, `notes/${label}-b`, b, 0.89),
      ]);
      expect(out.length, `distinct pair '${label}' must NOT collapse`).toBe(2);
      expect(out[0]?.collapsed, `distinct pair '${label}' must carry no collapsed echo`).toBeUndefined();
    }
  });

  test('supersession-state isolation: never collapses a superseded page into an active or promoted page', () => {
    const body = 'Shared compliance checklist covers quarterly audit verification steps.';
    const active = mkRow(1, 'notes/active', body, 0.9);
    const superseded = mkRow(2, 'notes/old', body, 0.85, { superseded: true, superseded_by: 'notes/new' });
    const promoted = mkRow(3, 'notes/promoted', body, 0.95, { supersession_promoted_from: 'notes/old' });

    const out = collapseRepeatedTemplateEchoes([promoted, active, superseded]);
    expect(out.map((r) => r.slug)).toEqual(['notes/promoted', 'notes/active', 'notes/old']);
  });

  test('GBEV-3 smoke fix: strips only generic leading log-envelope timestamps/sequence counters while preserving strict NC-2 body veto', () => {
    const body = 'Routine heartbeat telemetry-collector scrape-window-ms ok status=200 for cluster-west.';
    const bracketLogs = Array.from({ length: 10 }, (_, i) =>
      mkRow(
        i + 1,
        `logs/cf22-${String(i + 1).padStart(2, '0')}`,
        `[2026-01-${String(i + 1).padStart(2, '0')}T09:00:00Z] Log #${i + 1}: ${body}`,
        0.95 - i * 0.01,
      ),
    );
    const collapsedBracket = collapseRepeatedTemplateEchoes(bracketLogs);
    expect(collapsedBracket.length).toBe(1);
    expect(collapsedBracket[0]?.slug).toBe('logs/cf22-01');
    expect(collapsedBracket[0]?.collapsed?.length).toBe(9);
    expect(collapsedBracket[0]?.collapsed?.every((c) => c.reason === 'echo')).toBe(true);

    // Markdown log-heading envelope + inline date/entry prefix variants also collapse cleanly
    const headingLogs = [
      mkRow(20, 'logs/h-1', '# Daily Sync Log 2026-01-02 #1\n\nQuarterly partner payout rate is 5% for enterprise accounts.', 0.9),
      mkRow(21, 'logs/h-2', '# Daily Sync Log 2026-01-03 #2\n\nQuarterly partner payout rate is 5% for enterprise accounts.', 0.89),
      mkRow(22, 'logs/h-3', '# Daily Sync Log (2026-01-04) — Run #3\n\nQuarterly partner payout rate is 5% for enterprise accounts.', 0.88),
    ];
    const collapsedHeading = collapseRepeatedTemplateEchoes(headingLogs);
    expect(collapsedHeading.length).toBe(1);
    expect(collapsedHeading[0]?.collapsed?.map((c) => c.slug)).toEqual(['logs/h-2', 'logs/h-3']);

    const pipeLogs = [
      mkRow(30, 'logs/p-1', '2026-01-02 | Entry #14 — Acme enterprise payout rate is 5% per quarter.', 0.9),
      mkRow(31, 'logs/p-2', '2026-01-05 | Entry #15 — Acme enterprise payout rate is 5% per quarter.', 0.89),
    ];
    expect(collapseRepeatedTemplateEchoes(pipeLogs).length).toBe(1);

    // Strict NC-2 controls: NEVER strip substantive body claims, prose-leading dates, or domain-named headings
    const mustNotCollapse: Array<[string, string, string]> = [
      [
        'log-envelope-with-body-number-change',
        '[2026-01-02T09:00:00Z] Log #1: Quarterly partner payout rate is 5% for enterprise accounts.',
        '[2026-01-03T09:00:00Z] Log #2: Quarterly partner payout rate is 8% for enterprise accounts.',
      ],
      [
        'log-envelope-with-body-date-change',
        '[2026-01-02] Run #1: Contract renewal is scheduled for 2026-04-10 across regions.',
        '[2026-01-03] Run #2: Contract renewal is scheduled for 2026-05-10 across regions.',
      ],
      [
        'log-envelope-with-body-entity-change',
        '[2026-01-02] Entry #1: Regional escalation owner is Marcus for enterprise onboarding.',
        '[2026-01-03] Entry #2: Regional escalation owner is Nadia for enterprise onboarding.',
      ],
      [
        'prose-leading-date-without-envelope-delimiter',
        '2026-01-14 is the migration cutover date for primary cluster workers.',
        '2026-02-14 is the migration cutover date for primary cluster workers.',
      ],
      [
        'domain-policy-heading-numbers',
        '# Policy #1\n\nQuarterly partner payout rate is 5% for enterprise accounts.',
        '# Policy #2\n\nQuarterly partner payout rate is 5% for enterprise accounts.',
      ],
      [
        'distinct-log-domain-headings',
        '# Billing Log 2026-01-02 #1\n\nQuarterly partner payout rate is 5% for enterprise accounts.',
        '# Security Log 2026-01-02 #1\n\nQuarterly partner payout rate is 5% for enterprise accounts.',
      ],
    ];
    for (const [label, a, b] of mustNotCollapse) {
      const out = collapseRepeatedTemplateEchoes([
        mkRow(100, `notes/${label}-a`, a, 0.9),
        mkRow(101, `notes/${label}-b`, b, 0.89),
      ]);
      expect(out.length, `NC-2 pair '${label}' must NOT collapse`).toBe(2);
      expect(out[0]?.collapsed, `NC-2 pair '${label}' must have no collapsed ref`).toBeUndefined();
    }
  });

  test('never collapses across source_id, page type/quoted boundary, unverified status, or provenance', () => {
    const text = 'Production database backups run daily at 03:00 UTC with 30 day retention.';
    const quotedExt = {
      ...mkRow(201, 'chat/ext', '[2026-01-10T09:00:00Z] ' + text, 0.95),
      type: 'conversation',
      source_id: 'external',
      quoted: 'transcript' as const,
      unverified: true,
    };
    const canon = {
      ...mkRow(202, 'ops/policy', text, 0.9),
      type: 'note',
      source_id: 'wiki',
    };
    const sameSourceOtherType = {
      ...mkRow(203, 'chat/internal', '[2026-01-10T09:05:00Z] ' + text, 0.92),
      type: 'conversation',
      source_id: 'wiki',
    };
    const out = collapseRepeatedTemplateEchoes([quotedExt, sameSourceOtherType, canon]);
    expect(out.map((r) => r.slug)).toEqual(['chat/ext', 'chat/internal', 'ops/policy']);
    expect(out.every((r) => r.collapsed === undefined)).toBe(true);

    // Single-field-difference isolation: identical source_id & type, differing on only one security/provenance field
    const base = { ...mkRow(210, 'ops/base', text, 0.95), type: 'note', source_id: 'wiki' };
    const onlyQuoted = { ...base, page_id: 211, chunk_id: 211, slug: 'ops/only-quoted', score: 0.9, quoted: 'transcript' as const };
    const onlyUnverified = { ...base, page_id: 212, chunk_id: 212, slug: 'ops/only-unverified', score: 0.89, unverified: true };
    const onlyGenerated = { ...base, page_id: 213, chunk_id: 213, slug: 'ops/only-generated', score: 0.88, provenance: 'generated' as const };
    for (const variant of [onlyQuoted, onlyUnverified, onlyGenerated]) {
      const pair = collapseRepeatedTemplateEchoes([base, variant]);
      expect(pair.length, `single-field pair ${variant.slug} must not collapse`).toBe(2);
      expect(pair[0]?.collapsed).toBeUndefined();
    }
  });

  test('heading and body envelope stripping stay strictly linear on adversarial whitespace padding (no ReDoS)', () => {
    const cases = [
      `# - run${' '.repeat(220)}x\n\nProduction database backups run daily at 03:00 UTC with 30 day retention.`,
      `# ${' '.repeat(5900)}Production database backups run daily at 03:00 UTC with 30 day retention.`,
      `run${' '.repeat(10_000)}Production database backups run daily at 03:00 UTC with 30 day retention.`,
    ];
    const t0 = performance.now();
    for (let c = 0; c < cases.length; c++) {
      const s = cases[c]!;
      const rows = Array.from({ length: 20 }, (_, i) => mkRow(300 + c * 50 + i, `notes/ws-${c}-${i}`, s, 0.9 - i * 0.001));
      const out = collapseRepeatedTemplateEchoes(rows);
      expect(out.length).toBe(1);
    }
    expect(performance.now() - t0).toBeLessThan(2000);
  });

  test('echo dedup + veto stay strictly linear on adversarial numeric, punctuation, angle-bracket, and bucket-fanout inputs', () => {
    const t0 = performance.now();
    // 1. Long digit run ending in letter (varies whitespace so repNorm !== normalized and claimsDivergeWithVeto executes)
    const numRows = Array.from({ length: 20 }, (_, i) => mkRow(400 + i, `notes/num-${i}`, `${'0'.repeat(5900)}x ${' '.repeat(i % 2)}Production database backups run daily at 03:00 UTC with 30 day retention.`, 0.9 - i * 0.001));
    expect(collapseRepeatedTemplateEchoes(numRows).length).toBe(1);
    // 2. Long internal dotted numeric token (varies whitespace so repNorm !== normalized)
    const dotRows = Array.from({ length: 20 }, (_, i) => mkRow(450 + i, `notes/dot-${i}`, `Run #${i + 1}: 0${'.'.repeat(5900)}0 ${' '.repeat(i % 2)}Production database backups run daily at 03:00 UTC with 30 day retention.`, 0.9 - i * 0.001));
    expect(collapseRepeatedTemplateEchoes(dotRows).length).toBe(1);
    // 3. Long internal dashed token (trimEdgePunct)
    const dashRows = Array.from({ length: 20 }, (_, i) => mkRow(500 + i, `notes/dash-${i}`, `a${'-'.repeat(5900)}a unique${i} backup database retention daily`, 0.9 - i * 0.001));
    expect(collapseRepeatedTemplateEchoes(dashRows).length).toBe(20);
    // 4. Long wrapper-punctuation, signed digit+alphanumeric, operator operand, and repeated <https:// angle brackets
    const angleRun = '<https://a'.repeat(3000) + '>';
    const wrapRows = Array.from({ length: 20 }, (_, i) => mkRow(550 + i, `notes/wrap-${i}`, `a${')'.repeat(5900)}a -${'0'.repeat(5900)}a0 a${':'.repeat(5900)}a ${i % 2 === 0 ? '<' : '>'} limit ${angleRun} backup database retention daily`, 0.9 - i * 0.001));
    expect(collapseRepeatedTemplateEchoes(wrapRows).length).toBeGreaterThanOrEqual(2);
    // 5. All 60 camelCase variants of ONE lowercased token land in one bucket (MAX_ECHO_BUCKET_SCAN)
    const pad = 'production database backups retention schedule '.repeat(40);
    const baseWord = 'servicealphabeta';
    const camelRows = Array.from({ length: 60 }, (_, i) => {
      const mask = i + 1;
      const tok = baseWord.split('').map((ch, idx) => ((mask >> (idx % 6)) & 1) && idx > 0 ? ch.toUpperCase() : ch).join('');
      return mkRow(600 + i, `notes/camel-${i}`, `${pad} ${tok}`, 0.9 - i * 0.0001);
    });
    expect(collapseRepeatedTemplateEchoes(camelRows).length).toBe(60);
    expect(performance.now() - t0).toBeLessThan(5000);
  });

  test('linear number/negative scanners preserve exact divergence parity on times, ports, sign-flips, and underscore units', async () => {
    const { claimsDiverge, claimsDivergeWithVeto } = await import('../../src/core/facts/capture-dedup.ts');
    const { countNegativeNumbers } = await import('../../src/core/facts/idf-veto.ts');
    expect(claimsDivergeWithVeto('Meeting at 3:30pm', 'Meeting at 4:30pm', { mode: 'on' })).toBe(true);
    expect(claimsDivergeWithVeto('Backup runs at 03:00UTC daily', 'Backup runs at 04:00UTC daily', { mode: 'on' })).toBe(true);
    expect(claimsDiverge('Port 8080: open', 'Port 8080 is open')).toBe(false);
    expect(claimsDivergeWithVeto('Area delta is -5,000m²', 'Area delta is +5,000m²', { mode: 'on' })).toBe(true);
    expect(claimsDivergeWithVeto('Refund is -5,000円', 'Refund is +5,000円', { mode: 'on' })).toBe(true);
    expect(claimsDivergeWithVeto('Budget -10,000-q1', 'Budget +10,000-q1', { mode: 'on' })).toBe(true);
    expect(claimsDivergeWithVeto('Latency -5-p99', 'Latency +5-p99', { mode: 'on' })).toBe(true);
    expect(Object.fromEntries(countNegativeNumbers('Offset -5 k_foo'))).toEqual({ '-5': 1 });
    expect(Object.fromEntries(countNegativeNumbers('Offset -5 percent_cap'))).toEqual({ '-5': 1 });
    const longUnit = 'a'.repeat(80);
    expect(Object.fromEntries(countNegativeNumbers(`Value -5${longUnit} ok`))).toEqual({ [`-5${longUnit}`]: 1 });
  });

  test('ordered full-token echo fingerprint never collapses polarity swaps or subject/object reversals', () => {
    const contradictoryPairs: Array<[string, string]> = [
      ['Deploy database migrations with downtime approval.', 'Deploy database migrations without downtime approval.'],
      ['Run backup before schema migration completes.', 'Run backup after schema migration completes.'],
      ['Latency stays under target threshold.', 'Latency stays over target threshold.'],
      ['Alice manages Bob at Acme engineering.', 'Bob manages Alice at Acme engineering.'],
      ['Acme Corp acquired Globex Industries during the third quarter review.', 'Globex Industries acquired Acme Corp during the third quarter review.'],
      ['Migrate primary database from Postgres to MySQL for billing.', 'Migrate primary database from MySQL to Postgres for billing.'],
    ];
    for (let i = 0; i < contradictoryPairs.length; i++) {
      const [a, b] = contradictoryPairs[i]!;
      const out = collapseRepeatedTemplateEchoes([
        mkRow(700 + i * 2, `notes/contra-${i}-a`, a, 0.9),
        mkRow(701 + i * 2, `notes/contra-${i}-b`, b, 0.85),
      ]);
      expect(out.length, `pair ${i} must never collapse`).toBe(2);
      expect(out[0]?.collapsed).toBeUndefined();
    }
  });
});
