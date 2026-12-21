/**
 * #12982: conversation_format_coverage must mark exact=false and warn unknown when skipped oversized
 * raw_transcript sidecars leave zero comparable candidates.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { CONVERSATION_BODY_MAX_BYTES } from '../src/core/conversation-parser/body.ts';
import { computeConversationFormatCoverageCheck } from '../src/commands/doctor/checks/conversation-coverage.ts';

let engine: PGLiteEngine;
let folder = '';

beforeAll(async () => {
  folder = mkdtempSync(join(tmpdir(), 'gbrain-conv-12982-'));
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.setConfig('sync.repo_path', folder);
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
  rmSync(folder, { recursive: true, force: true });
});

test('skipped oversized transcript yields warn/unknown and exact=false; normal transcript yields exact=true', async () => {
  const bigPath = join(folder, 'oversized.txt');
  writeFileSync(bigPath, '');
  truncateSync(bigPath, CONVERSATION_BODY_MAX_BYTES + 1);

  await engine.putPage('meetings/oversized-example', {
    title: 'Oversized Example',
    type: 'meeting',
    compiled_truth: '## Transcript\nPlaceholder',
    frontmatter: { raw_transcript: bigPath },
  });

  const unknownRes = await computeConversationFormatCoverageCheck(engine);
  expect(unknownRes.status).toBe('warn');
  expect(unknownRes.message).toContain('unknown');
  expect(unknownRes.message).toContain('1 oversized transcripts skipped');
  expect(unknownRes.details).toMatchObject({
    sampled: 1,
    exact: false,
    oversized: 1,
    health: 'unknown',
    reason: 'bound',
    bound: 'oversized',
  });

  // Neighboring control: with another comparable transcript, check reports ok (matched) but exact remains false.
  await engine.putPage('meetings/matched-example', {
    title: 'Matched Example',
    type: 'meeting',
    compiled_truth: [
      '**Alice Example** (2024-03-15 9:00 AM): hello',
      '**Bob Example** (2024-03-15 9:02 AM): hi there',
      '**Alice Example** (2024-03-15 9:05 AM): shipping it',
    ].join('\n'),
  });
  const mixedRes = await computeConversationFormatCoverageCheck(engine);
  expect(mixedRes.status).toBe('ok');
  expect(mixedRes.details).toMatchObject({ sampled: 2, exact: false, oversized: 1 });
  expect(mixedRes.message).toContain('1 oversized transcripts skipped');

  // Once the oversized sidecar shrinks to a parseable transcript, exact becomes true again.
  writeFileSync(bigPath, [
    '**Alice Example** (2024-03-16 10:00 AM): recap',
    '**Bob Example** (2024-03-16 10:01 AM): confirmed',
  ].join('\n'));
  const exactRes = await computeConversationFormatCoverageCheck(engine);
  expect(exactRes.status).toBe('ok');
  expect(exactRes.details).toMatchObject({ sampled: 2, exact: true });
  expect((exactRes.details as Record<string, unknown>)?.oversized).toBeUndefined();
});

test('capped sample of all-oversized transcripts keeps bound="oversized" instead of overwriting with "sample"', async () => {
  const cappedEngine = new PGLiteEngine();
  await cappedEngine.connect({});
  await cappedEngine.initSchema();
  await cappedEngine.setConfig('sync.repo_path', folder);
  try {
    const bigPath = join(folder, 'oversized-capped.txt');
    writeFileSync(bigPath, '');
    truncateSync(bigPath, CONVERSATION_BODY_MAX_BYTES + 1);
    for (let i = 0; i < 51; i++) {
      await cappedEngine.putPage(`meetings/capped-oversized-${i}`, {
        title: `Capped Oversized ${i}`,
        type: 'meeting',
        compiled_truth: '## Transcript\nPlaceholder',
        frontmatter: { raw_transcript: bigPath },
      });
    }
    const res = await computeConversationFormatCoverageCheck(cappedEngine);
    expect(res.status).toBe('warn');
    expect(res.details).toMatchObject({
      sampled: 50,
      exact: false,
      oversized: 50,
      health: 'unknown',
      reason: 'bound',
      bound: 'oversized',
    });
  } finally {
    await cappedEngine.disconnect();
  }
});
