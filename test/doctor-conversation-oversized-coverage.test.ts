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
  folder = mkdtempSync(join(tmpdir(), 'conv-oversized-'));
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.setConfig('sync.repo_path', folder);
});
afterAll(async () => {
  await engine.disconnect();
  rmSync(folder, { recursive: true, force: true });
});

test('a skipped oversized transcript is unknown, inexact coverage', async () => {
  const path = join(folder, 'spring.txt');
  writeFileSync(path, '');
  truncateSync(path, CONVERSATION_BODY_MAX_BYTES + 1);
  await engine.putPage('meetings/spring', {
    title: 'Spring', type: 'meeting', compiled_truth: '## Transcript\nSeeds',
    frontmatter: { raw_transcript: path },
  });
  const result = await computeConversationFormatCoverageCheck(engine);
  expect(result.status).toBe('warn');
  expect(result.details).toMatchObject({ sampled: 1, exact: false, oversized: 1 });
  expect(result.message).toContain('unknown');
  writeFileSync(path, 'Seasonal summary');
  const summary = await computeConversationFormatCoverageCheck(engine);
  expect(summary.details).toMatchObject({ sampled: 1, exact: true });
});
