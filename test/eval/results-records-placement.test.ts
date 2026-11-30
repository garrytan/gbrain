import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';

const CUTOFF = '2026-11-30';
const ROWS = /\.(ndjson|jsonl)(\.(gz|zst))?$/;

export function misplacedRows(paths: string[]): string[] {
  return paths.filter(p => {
    const m = /^docs\/benchmarks\/(\d{4}-\d{2}-\d{2})[^/]*\/(.+)$/.exec(p);
    return !!m && m[1]! >= CUTOFF && ROWS.test(p) && !m[2]!.split('/').slice(0, -1).includes('records');
  });
}

describe("results folders keep row files under records/", () => {
  // Value: protects=a results folder dated from 2026-11-30 keeps its per-row files in records/, so /ship's review exclusion covers them and no results pull request reviews bulk rows; fails_when=a new results folder commits .ndjson or .jsonl rows (compressed or not) outside a records/ folder; why_new=#676 added the records/ convention with nothing enforcing it; seam=git ls-files; no_claim=what the rows hold, or folders dated before the cutoff
  test('the rule flags rows outside records/ only in folders dated from the cutoff', () => {
    expect(misplacedRows([
      'docs/benchmarks/2026-12-01-x/records/answers.ndjson',
      'docs/benchmarks/2026-12-01-x/counted/a/records/rows.jsonl.gz',
      'docs/benchmarks/2026-12-01-x/receipt.json',
      'docs/benchmarks/2026-12-01-x/rows.ndjson',
      'docs/benchmarks/2026-12-01-x/counted/a/judgments.jsonl.zst',
      'docs/benchmarks/2026-12-01-x/records.ndjson',
      'docs/benchmarks/2026-11-29-old/rows.ndjson',
      'eval/data/new/rows.jsonl',
    ])).toEqual([
      'docs/benchmarks/2026-12-01-x/rows.ndjson',
      'docs/benchmarks/2026-12-01-x/counted/a/judgments.jsonl.zst',
      'docs/benchmarks/2026-12-01-x/records.ndjson',
    ]);
  });

  test('no committed results folder breaks it', () => {
    const files = execFileSync('git', ['ls-files', '-z', '--', 'docs/benchmarks'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(Boolean);
    expect(misplacedRows(files)).toEqual([]);
  });
});
