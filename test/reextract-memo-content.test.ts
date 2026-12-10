import { afterAll, beforeAll, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { regularPageVersionToken, terminalAuditFact } from '../src/core/facts/conversation-window-extract.ts';
import { conversationPaidSql, recordReextractMemo } from '../src/core/facts/conversation-memo.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});
afterAll(async () => { await engine.disconnect(); });

test('a completion memo covers only the page version that produced its terminal row', async () => {
  const slug = 'ochre-session';
  await engine.putPage(slug, { type: 'note', title: 'Ochre', compiled_truth: 'Original pigment notes.', timeline: '' });
  const page = await engine.getPage(slug);
  await engine.insertFacts([terminalAuditFact(slug, 1, regularPageVersionToken(page!))], { source_id: 'default' });
  const paid = async () => (await engine.executeRaw<{ paid: boolean }>(
    `SELECT ${conversationPaidSql} AS paid FROM facts f WHERE f.source_markdown_slug=$1`, [slug]))[0]?.paid;
  await recordReextractMemo(engine, 'default', slug);
  expect(await paid()).toBe(true);
  const replacement = 'Revised pigment notes.';
  await engine.executeRaw('UPDATE pages SET compiled_truth=$1,content_hash=$2 WHERE slug=$3',
    [replacement, createHash('sha256').update(replacement).digest('hex'), slug]);
  expect(await paid()).toBe(false);
  await recordReextractMemo(engine, 'default', slug);
  expect(await paid()).toBe(false);
});
