/**
 * #1123 — the multi_source_drift doctor recommendation must only reference
 * CLI surfaces that actually exist. Pre-fix it pointed at
 * 'gbrain sources rehome' (never built) and at 'gbrain delete <slug>'
 * without saying that delete targets the ACTIVE source — following it
 * literally on a multi-source brain deletes the correctly-routed row.
 */

import { describe, test, expect } from 'bun:test';
import { multiSourceDriftAdvice } from '../src/commands/doctor.ts';

describe('#1123 — multiSourceDriftAdvice references only real surfaces', () => {
  const advice = multiSourceDriftAdvice(45, 'foo (intended=wiki)');

  test('carries the count and sample', () => {
    expect(advice).toContain('45 page slug(s)');
    expect(advice).toContain('foo (intended=wiki)');
  });

  test('points at the re-sync path that reconciles drift', () => {
    expect(advice).toContain("'gbrain sync --source <id> --full --dry-run'");
    expect(advice).not.toContain('without deleting data');
    expect(advice).toContain("gbrain sources status");
    expect(advice).toContain("gbrain sync --source <id> --full");
  });

  test('does not reference the never-built rehome command', () => {
    expect(advice).not.toContain('rehome');
  });

  test('names no delete command: the default page holds links, timeline and facts the re-synced one lacks', () => {
    for (const text of [advice, multiSourceDriftAdvice(45, 'foo (intended=wiki)', true)]) {
      expect(text).not.toMatch(/gbrain delete|--force|--purge/);
      for (const read of ['get', 'backlinks', 'timeline']) expect(text).toContain(`gbrain ${read} <slug> --source-id <id>`);
    }
  });

  // #4490: the advice used to name only two causes.
  // The third cause — the file behind the slug is not git-tracked, so the
  // recommended re-sync imports NOTHING for it — must be named, along
  // with the sync flag that covers it.
  test('#4490: names the untracked-file cause and --include-gitignored', () => {
    expect(advice).toContain('--include-gitignored');
    expect(advice.toLowerCase()).toContain('not git-tracked');
  });

  // #5477: managed sync refuses a git pull and --include-gitignored, so the
  // managed advice names `--no-pull` and drops the ignored-file walk, while
  // the unmanaged advice stays byte-identical.
  test('managed advice names --no-pull and no --include-gitignored', () => {
    const managed = multiSourceDriftAdvice(45, 'foo (intended=wiki)', true);
    expect(managed).toContain("'gbrain sync --source <id> --no-pull --full'");
    expect(managed).not.toContain('--include-gitignored');
  });

  test('unmanaged advice is byte-identical to the default', () => {
    expect(multiSourceDriftAdvice(45, 'foo (intended=wiki)', false)).toBe(advice);
    expect(advice).toBe(
      "45 page slug(s) appear at 'default' but NOT at the intended source (e.g., foo (intended=wiki)). " +
      'Three possible causes: (1) pre-v0.30.3 putPage misroutes; (2) the intended source never completed initial sync and the default page is unrelated; ' +
      '(3) the file behind the slug is not git-tracked in the source repo — the sync walker reads through git objects, so a re-sync imports nothing for it. ' +
      "Verify with 'gbrain sources status', look at what a re-sync would change with 'gbrain sync --source <id> --full --dry-run', then re-sync with 'gbrain sync --source <id> --full' (adds the missing pages; like every full sync, it also deletes pages whose files are gone from the source's folder); " +
      "for cause (3), commit the file or use 'gbrain sync --source <id> --include-gitignored' (full filesystem walk that also picks up ignored/untracked syncable files). " +
      "The page at 'default' stays, and the re-synced page has only what is in the file. " +
      "Do not delete the 'default' page because of this check: once a deleted page is purged, after 72 hours by default, its text, links, timeline, facts and history are gone for good. " +
      'Compare the two pages, once with --source-id default and once with --source-id <id> ' +
      '(gbrain get <slug> --source-id <id>, gbrain backlinks <slug> --source-id <id>, gbrain timeline <slug> --source-id <id>), and ask the user which one to keep.',
    );
  });
});
