/**
 * A one-time safety notice claimed by a call whose result is refused as
 * result_too_large must still reach the client on that refusal.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { serializeMarkdown } from '../src/core/markdown.ts';
import { EGRESS_CAP_MIN } from '../src/core/egress-budget.ts';
import { __resetBehaviorNoticeForTests } from '../src/core/behavior-change-notice.ts';
import { __resetProcessNoticeLedgerForTests } from '../src/core/notice-ledger.ts';
import { _resetDbPlaneMergeMemoForTests } from '../src/core/config-db-merge.ts';
import { withEnv } from './helpers/with-env.ts';

const DAY = 24 * 60 * 60 * 1000;
let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  const body = Array.from({ length: 5000 }, (_, i) => `line ${i} text about acme-example widgets`).join('\n');
  const r = await importFromContent(engine, 'logs/wide', serializeMarkdown({}, body, '', { type: 'note', title: 'wide', tags: [] }),
    { sourceId: 'default', noEmbed: true, forceRechunk: true });
  expect(r.status).toBe('imported');
}, 120_000);

afterAll(async () => { await engine.disconnect(); }, 60_000);

beforeEach(() => {
  __resetBehaviorNoticeForTests();
  __resetProcessNoticeLedgerForTests();
  _resetDbPlaneMergeMemoForTests();
});

describe('oversized refusal keeps the claimed notice', () => {
  test('a first call over the frame cap still delivers behavior_changes', async () => {
    await engine.executeRaw(`UPDATE sources SET created_at = $1::timestamptz`, [new Date(Date.now() - 2 * DAY).toISOString()]);
    const home = mkdtempSync(join(tmpdir(), 'gbrain-oversized-notice-'));
    try {
    await withEnv({ GBRAIN_HOME: home, GBRAIN_CHAT_FALLBACK_CHAIN: undefined, GBRAIN_CHAT_FALLBACK_ON_REFUSAL: undefined }, async () => {
      const config = { engine: 'pglite', database_path: join(home, 'brain'), mcp: { max_result_bytes_stdio: EGRESS_CAP_MIN } } as any;
      const opts = { remote: true, transport: 'stdio' as const, sourceId: 'default', config };
      const refused = await dispatchToolCall(engine as never, 'get_chunks', { slug: 'logs/wide', limit: 500 }, opts);
      expect(refused.isError).toBe(true);
      const env = JSON.parse(refused.content[0]!.text) as { code?: string; error?: string; notices?: Array<{ code: string }> };
      expect(env.code ?? env.error).toBe('result_too_large');
      const delivered = (r: { content: Array<{ text: string }> }) =>
        r.content.map(c => c.text).join('').includes('behavior_changes');
      expect(delivered(refused)).toBe(true);
      const next = await dispatchToolCall(engine as never, 'list_pages', {}, opts);
      expect(delivered(next)).toBe(false);
    });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
