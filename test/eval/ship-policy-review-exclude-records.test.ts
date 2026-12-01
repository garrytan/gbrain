import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const policy = JSON.parse(readFileSync(new URL('../../.gstack/ship-policy.json', import.meta.url), 'utf8')) as { review_exclude_paths: string[] };
const GLOB = 'docs/benchmarks/*/**/records/**';
const D = 'docs/benchmarks/2026-12-01-new-study';
const excluded = ['records/answers.ndjson', 'counted/claude/records/rows.jsonl', 'pilot/a/records/judgments.ndjson', 'records/labels/people.csv', 'records/episodes.jsonl.gz'].map(p => `${D}/${p}`);
const kept = [
  'docs/benchmarks/2026-12-01-new-study.md',
  'docs/benchmarks/2026-12-01-new-study-preregistration.md',
  `${D}/README.md`,
  `${D}/receipt.json`,
  `${D}/counted/claude/run-config.json`,
  `${D}/counted/claude/leases/a1-0000.json`,
  `${D}/recount.ts`,
  `${D}/rows.ndjson`,
  'docs/benchmarks/preregistrations.d/new-study.json',
  'docs/benchmarks/records/stray.json',
  'eval/data/new-study/records/questions.json',
  'eval/runner/new-study.ts',
];

describe("ship policy: reviewers leave out a results folder's records/ folder", () => {
  // Value: protects=a results pull request that keeps its bulk records in a records/ folder needs no exclusion pull request first, while its receipts, run configs, leases, write-up, recount and preregistration stay in review; fails_when=the glob is dropped, or widened past records/ folders under docs/benchmarks/<folder>/; why_new=11 pull requests each landed one experiment's exclusion before its results; seam=.gstack/ship-policy.json review_exclude_paths through git ls-files :(glob); no_claim=gstack's own keep rules (code, config names, named-by-code files)
  test("lists the glob, and the whole exclusion list matches only records/ folders' files", () => {
    expect(policy.review_exclude_paths).toContain(GLOB);
    const repo = mkdtempSync(join(tmpdir(), 'review-exclude-records-'));
    try {
      const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
      git('init', '-q');
      for (const path of [...excluded, ...kept]) {
        mkdirSync(join(repo, dirname(path)), { recursive: true });
        writeFileSync(join(repo, path), '');
      }
      git('add', '-A');
      const matched = git('ls-files', '--', ...policy.review_exclude_paths.map(p => ':(glob)' + p)).split('\n').filter(Boolean).sort();
      expect(matched).toEqual([...excluded].sort());
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
