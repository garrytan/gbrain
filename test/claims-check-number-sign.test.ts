/**
 * check_claims must read a number's sign: a draft that states 8% against an approved -8% (or a profit against an
 * approved loss) contradicts the allowed claim, so it must never read as supported. A hyphen between digits or after a
 * word (a range such as 10-12, B-8) and a list bullet ("- 8 customers") are not signs.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operations } from '../src/core/operations.ts';
import { allowedLines, checkClaim } from '../src/core/claims/check.ts';
import { searchCtx, seedPage } from './helpers/keyword-paging-fixture.ts';

const page = (...lines: string[]) => allowedLines({ slug: 'facts/acme-example-finance', source_id: 'default', body: lines.join('\n') });
const status = (claim: string, ...lines: string[]) => checkClaim(claim, page(...lines)).status;

describe('check_claims reads the sign of a number', () => {
  test('a percent with the opposite sign conflicts, in both directions', () => {
    expect(status('Our operating margin was 8%.', '- 2026-01-01: Operating margin was -8%. Source: finance export.')).toBe('conflicts');
    expect(status('Our operating margin was -8%.', '- 2026-01-01: Operating margin was 8%. Source: finance export.')).toBe('conflicts');
  });

  test('the Unicode minus sign is a sign too', () => {
    expect(status('Our operating margin was 8%.', '- 2026-01-01: Operating margin was −8%. Source: finance export.')).toBe('conflicts');
    expect(status('Our operating margin was -8%.', '- 2026-01-01: Operating margin was −8%. Source: finance export.')).toBe('supported');
  });

  test('a loss in currency never supports a profit, and the sign may sit before or after the symbol', () => {
    const loss = '- 2026-01-01: Net income was -$2,100,000. Source: finance export.';
    expect(status('Net income was $2,100,000.', loss)).toBe('conflicts');
    expect(status('Net income was $-2.1M.', loss)).toBe('supported');
    expect(status('Net income was -$2.1 million.', loss)).toBe('supported');
  });

  test('the same negative number is supported, also inside parentheses', () => {
    const line = '- 2026-01-01: Operating margin was -8%. Source: finance export.';
    expect(status('Our operating margin was -8%.', line)).toBe('supported');
    expect(status('Operating margin (-8%) missed the plan.', line)).toBe('supported');
    expect(status('Operating margin (8%) missed the plan.', line)).toBe('conflicts');
  });

  test('a hyphen between digits or after a word is not a sign', () => {
    expect(status('Headcount grew by 12 people.', '- 2026-01-01: Headcount grew by 10-12 people. Source: hr.')).toBe('supported');
    expect(status('Headcount grew by 10 people.', '- 2026-01-01: Headcount grew by 10-12 people. Source: hr.')).toBe('supported');
    expect(status('Tier B-8 had paying customers.', '- 2026-01-01: 8 paying customers. Source: billing export.')).toBe('supported');
    expect(status('The year-8 cohort had paying customers.', '- 2026-01-01: 8 paying customers. Source: billing export.')).toBe('supported');
  });

  test('a hyphen after a number\'s own unit is a range, not a sign', () => {
    for (const range of ['10%-12%', '10€-12€', '10 €-12 €', '10 €−12 €', '10k€-12k€', '10k €-12k €', '2.1 million €-3 million €', '$10-$12']) {
      const top = range.split(/[-−]/)[1]!;
      expect(status(`Prices grew by ${top} last year.`, `- 2026-01-01: Prices grew by ${range} last year. Source: finance export.`)).toBe('supported');
      expect(status(`Prices grew by -${top} last year.`, `- 2026-01-01: Prices grew by ${range} last year. Source: finance export.`)).toBe('conflicts');
    }
  });

  test('a minus after a currency symbol is a sign when the symbol belongs to the number after it', () => {
    for (const loss of ['lost $-2.1M', 'in Q3 $-2.1M', 'in 2026 $-2.1M', 'lost $-2,100,000, $300,000 over plan', 'lost €-2.1M']) {
      const line = `- 2026-01-01: Net income ${loss}. Source: finance export.`;
      expect(status(`Net income was ${loss.includes('€') ? '€' : '$'}2.1M.`, line)).toBe('conflicts');
      expect(status(`Net income was -${loss.includes('€') ? '€' : '$'}2.1M.`, line)).toBe('supported');
    }
  });

  test('a list bullet or a spaced dash before a number is not a sign', () => {
    expect(status('- 8 paying customers signed this month.', '- 2026-01-01: 8 paying customers. Source: billing export.')).toBe('supported');
    expect(status('Seats - 8 paying customers in total.', '- 2026-01-01: 8 paying customers. Source: billing export.')).toBe('supported');
  });

  test('a dated line whose text starts with a negative number keeps its sign', () => {
    expect(status('Our operating margin was 8%.', '- 2026-01-01: -8% operating margin. Source: finance export.')).toBe('conflicts');
    expect(status('Our operating margin was -8%.', '- 2026-01-01: -8% operating margin. Source: finance export.')).toBe('supported');
  });
});

describe('check_claims op with a negative allowed claim', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await seedPage(engine, 'facts/acme-example-finance', [
      'Acme Example finance facts.',
      '- 2026-01-01: Operating margin was -8%. Source: finance export.',
      '- 2026-01-01: Net income was -$2,100,000. Source: finance export.',
    ].join('\n'), { type: 'facts', frontmatter: { claims: 'allowed' } });
  }, 120_000);
  afterAll(async () => { await engine?.disconnect(); });

  test('a draft that flips both signs reads as two conflicts, citing the approved lines', async () => {
    const op = operations.find(o => o.name === 'check_claims')!;
    const out = await op.handler({ ...searchCtx(engine, false), sourceId: 'default' }, {
      text: 'Our operating margin was 8%. Net income was $2,100,000.',
      source_id: '__all__',
    }) as { claims: Array<{ status: string; conflicting?: Array<{ slug: string; line: number }> }>; summary: Record<string, number> };
    expect(out.claims.map(c => c.status)).toEqual(['conflicts', 'conflicts']);
    expect(out.claims.every(c => c.conflicting?.[0]?.slug === 'facts/acme-example-finance')).toBe(true);
    expect(out.summary).toEqual({ supported: 0, conflicts: 2, not_found: 0 });
  });
});
