import { existsSync, readFileSync } from 'fs';

export interface FixtureRow {
  query: string;
  expected_top_3_slugs: string[];
  expect_no_match?: true;
  notes?: string;
}

export function readFixture(path: string): FixtureRow[] {
  if (!existsSync(path)) {
    throw new Error(`fixture not found: ${path}`);
  }
  const raw = readFileSync(path, 'utf-8');
  const rows: FixtureRow[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('#')) continue;
    let obj: unknown;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      throw new Error(`malformed JSONL line: ${trimmed.slice(0, 80)}`);
    }
    if (
      obj &&
      typeof obj === 'object' &&
      typeof (obj as Record<string, unknown>).query === 'string' &&
      Array.isArray((obj as Record<string, unknown>).expected_top_3_slugs)
    ) {
      const o = obj as Record<string, unknown>;
      const expected = (o.expected_top_3_slugs as unknown[]).filter(
        (s): s is string => typeof s === 'string',
      );
      const row: FixtureRow = {
        query: o.query as string,
        expected_top_3_slugs: expected,
      };
      if (o.expect_no_match === true) {
        if (expected.length || (o.expected_top_3_slugs as unknown[]).length) {
          throw new Error('expect_no_match requires an empty expected_top_3_slugs array');
        }
        row.expect_no_match = true;
      }
      if (typeof o.notes === 'string') row.notes = o.notes;
      rows.push(row);
    } else {
      throw new Error(`fixture row missing required fields (query, expected_top_3_slugs): ${trimmed.slice(0, 80)}`);
    }
  }
  return rows;
}
