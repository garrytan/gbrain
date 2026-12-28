import { describe, expect, test } from 'bun:test';
import { stripLeadingLogEnvelope } from '../../src/core/search/dedup.ts';

const BODY = 'Quarterly partner payout rate is 5% for enterprise accounts.';

/** Keyword search's supersession walk counts results with the same text after this envelope once. */
describe('stripLeadingLogEnvelope', () => {
  test('drops a generic leading timestamp or sequence counter', () => {
    for (const texts of [
      [`[2026-01-02T09:00:00Z] Log #1: ${BODY}`, `[2026-01-03T09:00:00Z] Log #2: ${BODY}`],
      [`# Daily Sync Log 2026-01-02 #1\n\n${BODY}`, `# Daily Sync Log 2026-01-03 #2\n\n${BODY}`, `# Daily Sync Log (2026-01-04) — Run #3\n\n${BODY}`],
      [`2026-01-02 | Entry #14 — ${BODY}`, `2026-01-05 | Entry #15 — ${BODY}`],
    ]) expect(new Set(texts.map(stripLeadingLogEnvelope)).size).toBe(1);
  });

  test('keeps claims in the body, dates that open a sentence and named headings', () => {
    const mustDiffer: Array<[string, string, string]> = [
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
    for (const [label, a, b] of mustDiffer) {
      expect(stripLeadingLogEnvelope(a), label).not.toBe(stripLeadingLogEnvelope(b));
    }
  });

  test('stays linear on long runs of padding, digits and dots', () => {
    const t0 = performance.now();
    for (const text of [
      `# - run${' '.repeat(220)}x\n\n${BODY}`,
      `# ${' '.repeat(5900)}${BODY}`,
      `run${' '.repeat(10_000)}${BODY}`,
      `${'0'.repeat(5900)}x ${BODY}`,
      `Run #1: 0${'.'.repeat(5900)}0 ${BODY}`,
    ]) for (let i = 0; i < 20; i++) expect(stripLeadingLogEnvelope(text)).toContain(BODY);
    expect(performance.now() - t0).toBeLessThan(2000);
  });
});

describe('claim divergence scanners', () => {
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
});
