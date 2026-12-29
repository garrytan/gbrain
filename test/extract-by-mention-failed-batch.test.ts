/**
 * `gbrain extract links --by-mention --source db`: a page whose mention links failed to write is never checkpointed as
 * completed, so a resumed run scans it again and writes the links.
 *
 * The additive path batches link rows and writes them with addLinksBatch. When that write fails, the run logs a batch
 * error and carries on; before this fix it still moved every staged page into the checkpoint, so a run that stopped
 * before its clean exit left those pages marked done and the resume skipped them: their mention links were never
 * written. A page with no mentions, or whose rows all wrote, is still checkpointed as before.
 *
 * "Stopped before its clean exit" is simulated by skipping the clean-exit DELETE of the checkpoint row, so the second
 * run resumes from exactly what the first run persisted.
 */

import { describe, test, expect, beforeAll, afterAll, beforeEach, spyOn } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runExtract } from '../src/commands/extract.ts';
import { setCliOptions } from '../src/core/cli-options.ts';
import { loadOpCheckpoint, mentionsFingerprint } from '../src/core/op-checkpoint.ts';
import { buildGazetteer, hashGazetteer } from '../src/core/by-mention.ts';

let engine: PGLiteEngine;

const origLog = console.log;
const origErr = console.error;
const origStdoutWrite = process.stdout.write.bind(process.stdout);
const origStderrWrite = process.stderr.write.bind(process.stderr);

function silenceCli(): void {
  console.log = () => {};
  console.error = () => {};
  (process.stdout as unknown as { write: unknown }).write = (() => true) as unknown as typeof process.stdout.write;
  (process.stderr as unknown as { write: unknown }).write = (() => true) as unknown as typeof process.stderr.write;
}

function restoreCli(): void {
  console.log = origLog;
  console.error = origErr;
  (process.stdout as unknown as { write: unknown }).write = origStdoutWrite;
  (process.stderr as unknown as { write: unknown }).write = origStderrWrite;
}

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  setCliOptions({ quiet: true, progressJson: false, progressInterval: 1000, explain: false, timeoutMs: null, brain: null });
}, 60_000);

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  await engine.executeRaw('DELETE FROM links');
  await engine.executeRaw('DELETE FROM pages');
  await engine.executeRaw('DELETE FROM op_checkpoints');
});

async function runByMention(): Promise<void> {
  silenceCli();
  try {
    await runExtract(engine, ['links', '--by-mention', '--source', 'db']);
  } catch (e) {
    if (!(e instanceof Error && e.message.startsWith('__test_exit:'))) throw e;
  } finally {
    restoreCli();
  }
}

/**
 * One by-mention run whose addLinksBatch calls listed in `failCalls` (1-based) reject, and that stops before its
 * clean-exit checkpoint clear. Returns how many addLinksBatch calls it made and how many it failed.
 */
async function interruptedRunWithFailedWrites(failCalls: (n: number) => boolean): Promise<{ calls: number; failed: number }> {
  const original = engine.addLinksBatch.bind(engine);
  let calls = 0;
  let failed = 0;
  const writes = spyOn(engine, 'addLinksBatch').mockImplementation(async (...args: Parameters<typeof engine.addLinksBatch>) => {
    calls++;
    if (failCalls(calls)) {
      failed++;
      throw new Error('injected link write failure');
    }
    return original(...args);
  });
  const originalDirect = engine.executeRawDirect.bind(engine);
  const direct = spyOn(engine, 'executeRawDirect').mockImplementation((async (sql: string, params?: unknown[]) => {
    if (/^\s*DELETE FROM op_checkpoint/.test(sql)) return [];
    return originalDirect(sql, params as never);
  }) as typeof engine.executeRawDirect);
  try {
    await runByMention();
  } finally {
    writes.mockRestore();
    direct.mockRestore();
  }
  return { calls, failed };
}

async function persistedCheckpoint(): Promise<string[]> {
  const gazetteerHash = hashGazetteer(await buildGazetteer(engine));
  const fingerprint = mentionsFingerprint({ source: undefined, type: undefined, since: undefined, gazetteerHash });
  return (await loadOpCheckpoint(engine, { op: 'extract-by-mention', fingerprint })).sort();
}

async function mentionLinksFrom(slug: string): Promise<number> {
  const rows = await engine.executeRaw<{ c: string }>(
    `SELECT COUNT(*)::text AS c FROM links l JOIN pages fp ON fp.id = l.from_page_id
      WHERE fp.slug = $1 AND l.link_source = 'mentions'`,
    [slug],
  );
  return Number(rows[0]!.c);
}

/** `n` distinct two-word entity names made of letters only (aaa Zentar, aab Zentar, ...). */
function entityNames(n: number): string[] {
  const letters = 'abcdefghijklmnopqrstuvwxyz';
  return Array.from({ length: n }, (_, i) => {
    const a = letters[Math.floor(i / 676) % 26]!, b = letters[Math.floor(i / 26) % 26]!, c = letters[i % 26]!;
    return `Qu${a}${b}${c}vel Zentaro`;
  });
}

describe('by-mention: a failed additive link write is not checkpointed as completed', () => {
  test('the page whose batch failed stays un-checkpointed and the resume writes its links; a page with no mentions is checkpointed', async () => {
    await engine.putPage('companies/acme', { type: 'company', title: 'Acme Corp', compiled_truth: 'acme body', timeline: '', frontmatter: {} });
    await engine.putPage('writing/fails', { type: 'note', title: 'fails', compiled_truth: 'We met with Acme Corp.', timeline: '', frontmatter: {} });
    await engine.putPage('writing/quiet', { type: 'note', title: 'quiet', compiled_truth: 'Nothing to see here.', timeline: '', frontmatter: {} });

    const run = await interruptedRunWithFailedWrites(() => true);
    // The injection fired: the only batch was written once and failed, so no link exists yet.
    expect(run).toEqual({ calls: 1, failed: 1 });
    expect(await mentionLinksFrom('writing/fails')).toBe(0);

    const persisted = await persistedCheckpoint();
    expect(persisted).toContain('default::writing/quiet');
    expect(persisted).not.toContain('default::writing/fails');

    // The resume reads that checkpoint and scans the failed page again.
    await runByMention();
    expect(await mentionLinksFrom('writing/fails')).toBe(1);
  });

  test('a page whose rows straddle a failed batch and a later successful one stays un-checkpointed', async () => {
    // 101 mentions on one page: the first 100 rows fill a batch that is flushed mid-page (and fails here), the 101st
    // goes in the final batch, which succeeds.
    const names = entityNames(101);
    for (const [i, name] of names.entries()) {
      await engine.putPage(`people/zentaro-${i}`, { type: 'person', title: name, compiled_truth: 'body', timeline: '', frontmatter: {} });
    }
    await engine.putPage('writing/roster', {
      type: 'note', title: 'roster', compiled_truth: names.map((n) => `We met ${n}.`).join('\n'), timeline: '', frontmatter: {},
    });

    const run = await interruptedRunWithFailedWrites((n) => n === 1);
    expect(run).toEqual({ calls: 2, failed: 1 });
    // Only the final batch's row landed.
    expect(await mentionLinksFrom('writing/roster')).toBe(1);
    expect(await persistedCheckpoint()).not.toContain('default::writing/roster');

    await runByMention();
    expect(await mentionLinksFrom('writing/roster')).toBe(101);
  }, 60_000);
});
