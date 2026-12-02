import { describe, expect, test } from 'bun:test';
import { formatEntityResult } from '../src/cli/entity-format.ts';

describe('formatEntityResult batch envelope', () => {
  test('prints one row per name and the totals', () => {
    const env = {
      results: [
        { name: 'Acme Example', found: true, source_id: 'default', slug: 'companies/acme', title: 'Acme', type: 'company', aka: [], lead: '' },
        { name: 'Beta Example', found: false },
      ],
      found: 1,
      missing: 1,
    };
    let out = '';
    try { out = formatEntityResult(env); } catch (e) { out = `THROWN: ${(e as Error).message}`; }
    expect(out).toBe('Acme Example → companies/acme [company]\nBeta Example → not found\nfound: 1 | missing: 1\n');
  });

  test('all-miss batch still lists each name', () => {
    const out = formatEntityResult({ results: [{ name: 'X', found: false }], found: 0, missing: 1 });
    expect(out).toContain('X → not found');
  });
});
