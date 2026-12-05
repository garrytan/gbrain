import { describe, expect, test } from 'bun:test';
import { formatEntityResult } from '../src/cli/entity-format.ts';

describe('formatEntityResult batch envelope (#10913)', () => {
  test('renders mixed hits and misses with totals without throwing', () => {
    const out = formatEntityResult({
      results: [
        { name: 'Acme Example', found: true, source_id: 'default', slug: 'companies/acme-example', title: 'Acme Example', type: 'company', aka: [], lead: '' },
        { name: 'Beta Example', found: false },
      ],
      found: 1,
      missing: 1,
    });
    expect(out).toBe('Acme Example → companies/acme-example [company]\nBeta Example → not found\nfound: 1 | missing: 1\n');
  });

  test('all-miss batch lists each name and ambiguous suggestions', () => {
    const out = formatEntityResult({
      results: [
        { name: 'Missing Example', found: false },
        {
          name: 'Alex',
          found: false,
          ambiguous: true,
          suggestions: [
            { slug: 'people/alex-one', title: 'Alex One' },
            { slug: 'people/alex-two', title: 'Alex Two' },
          ],
        },
      ],
      found: 0,
      missing: 2,
    });
    expect(out).toContain('Missing Example → not found');
    expect(out).toContain('Alex → not found (ambiguous); did you mean: people/alex-one, people/alex-two');
    expect(out).toContain('found: 0 | missing: 2');
  });

  test('name-variant hit carries the variant warning like the single-card renderer', () => {
    const out = formatEntityResult({
      results: [
        {
          name: 'Al Example',
          found: true,
          source_id: 'default',
          slug: 'people/alice-example',
          title: 'Alice Example',
          type: 'person',
          match: { via: 'Alice Example', kind: 'given_name_variant' },
          aka: [],
          lead: '',
        },
      ],
      found: 1,
      missing: 0,
    });
    expect(out).toContain('Al Example → people/alice-example [person]');
    expect(out).toContain('matched "Alice Example" as a name variant (given_name_variant); check the page before relying on it');
  });

  test('disambiguates source_id when hits span multiple sources or come from a non-default source', () => {
    const multi = formatEntityResult({
      results: [
        { name: 'Acme A', found: true, source_id: 'default', slug: 'companies/acme-example', title: 'Acme', type: 'company', aka: [], lead: '' },
        { name: 'Acme B', found: true, source_id: 'source-b', slug: 'companies/acme-example', title: 'Acme', type: 'company', aka: [], lead: '' },
      ],
      found: 2,
      missing: 0,
    });
    expect(multi).toContain('Acme A → default:companies/acme-example [company]');
    expect(multi).toContain('Acme B → source-b:companies/acme-example [company]');
  });

  test('single-card control stays unchanged', () => {
    const out = formatEntityResult({
      found: true,
      latency_ms: 4,
      card: {
        entity: { title: 'Acme Example', slug: 'companies/acme-example', type: 'company' },
        backlink_count: 2,
        active_fact_count: 1,
      },
    });
    expect(out).toContain('Acme Example (companies/acme-example) [company]  (4ms)');
    expect(out).toContain('backlinks: 2 | active facts: 1');
  });
});
