/**
 * Issue #13137: compact MCP delivery for search/query (<50k UTF-16 chars with
 * query-relevant excerpts), bounded multiline whole-document retrieval
 * (get_page, fetch, get_chunks, explicit-override recall, assemble_evidence)
 * with _meta["anthropic/maxResultSizeChars"] and portable continuation, and
 * get_backlinks default remote limit 100 + serialized-size guard + cursor.
 * Runs on PGLite, and on Postgres when DATABASE_URL is set. Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { serializeMarkdown } from '../src/core/markdown.ts';
import { operations } from '../src/core/operations.ts';
import { buildToolDefs } from '../src/mcp/tool-defs.ts';
import { trimChunksToCharBudget } from '../src/core/ops/read-paging.ts';
import { attachDeliveredLineMeta, markDeliveredLineRangeRemapped } from '../src/core/line-anchors.ts';
import { budgetMcpSearchResult } from '../src/mcp/search-inline-budget.ts';
import { dispatchToolCall, type ToolResult } from '../src/mcp/dispatch.ts';
import { allowedOpNames } from '../src/mcp/surface.ts';
import { encodeDeepResearchId } from '../src/core/deep-research-id.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { asOwner } from './helpers/owner-tier.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';

const MCP_COMPACT_CUTOFF_CHARS = 50_000;
const WHOLE_READ_EXPECTED_CEILING = 300_000;

const FULL_REMOTE = {
  remote: true,
  transport: 'stdio' as const,
  surface: 'full' as const,
  allowedOps: allowedOpNames(operations, 'full'),
  sourceId: 'default',
};

const STARTER_REMOTE = {
  remote: true,
  transport: 'stdio' as const,
  surface: 'starter' as const,
  allowedOps: allowedOpNames(operations, 'starter'),
  sourceId: 'default',
};

function totalVisibleChars(res: ToolResult): number {
  return res.content.reduce((sum, block) => sum + block.text.length, 0);
}

function makeChatTranscript(turns: number, needleTurn: number, needleLine: string, label: string): string {
  const lines: string[] = [`# ${label}`, ''];
  for (let i = 1; i <= turns; i++) {
    if (i === needleTurn) {
      lines.push(`**user (turn ${i}):** ${needleLine}`);
      lines.push(`**assistant (turn ${i}):** Confirmed: ${needleLine} — logged in deployment checklist.`);
    } else {
      lines.push(
        `**user (turn ${i}):** Routine telemetry check ${i} for ${label}: queue depth nominal, worker heartbeat steady, disk headroom stable across region shard ${i % 7}.`,
      );
      lines.push(
        `**assistant (turn ${i}):** Acknowledged check ${i}. All baseline indicators for ${label} remain within normal operating thresholds with zero anomalies observed.`,
      );
    }
    lines.push('');
  }
  return lines.join('\n');
}

function makeLargeLogBody(lineCount: number): string {
  const lines: string[] = ['# Large Audit Log', ''];
  for (let i = 1; i <= lineCount; i++) {
    lines.push(
      `Line ${String(i).padStart(4, '0')}: audit event alpha-${i} recorded steady throughput and checksum ok-${(i * 17) % 997} for acme-example.`,
    );
  }
  return lines.join('\n');
}

describe('tool definitions _meta["anthropic/maxResultSizeChars"]', () => {
  test('emits bounded _meta["anthropic/maxResultSizeChars"] on whole-read tools only', () => {
    const defs = new Map(buildToolDefs(operations).map(d => [d.name, d]));
    for (const name of ['get_page', 'fetch', 'get_chunks', 'recall', 'assemble_evidence']) {
      const def = defs.get(name) as (ReturnType<typeof buildToolDefs>[number] & { _meta?: Record<string, unknown> }) | undefined;
      expect(def, name).toBeDefined();
      const maxChars = def?._meta?.['anthropic/maxResultSizeChars'];
      expect(typeof maxChars, `${name} _meta['anthropic/maxResultSizeChars']`).toBe('number');
      expect(maxChars as number, name).toBeGreaterThanOrEqual(200_000);
      expect(maxChars as number, name).toBeLessThanOrEqual(WHOLE_READ_EXPECTED_CEILING);
    }
    for (const name of ['search', 'query', 'get_backlinks', 'traverse_graph', 'list_pages']) {
      const def = defs.get(name) as (ReturnType<typeof buildToolDefs>[number] & { _meta?: Record<string, unknown> }) | undefined;
      expect(def, name).toBeDefined();
      expect(def?._meta?.['anthropic/maxResultSizeChars'], name).toBeUndefined();
    }
  });

  test('trimChunksToCharBudget uses engine paging ordinals and never splits shared federated positions', () => {
    // Segmented page after edits: stored chunk_index is insertion order [0, 5, 1, 2],
    // while document-order paging positions are [10, 11, 12, 13].
    const segRows = [
      { id: 1, page_id: 7, chunk_index: 0, chunk_text: 'a'.repeat(400) },
      { id: 2, page_id: 7, chunk_index: 5, chunk_text: 'b'.repeat(400) },
      { id: 3, page_id: 7, chunk_index: 1, chunk_text: 'c'.repeat(400) },
      { id: 4, page_id: 7, chunk_index: 2, chunk_text: 'd'.repeat(400) },
    ];
    const ordMap = new Map(segRows.map((r, i) => [r.id, 10 + i]));
    const segFit = trimChunksToCharBudget(segRows, {
      maxChars: 1_400,
      positionOf: c => ordMap.get(c.id)!,
    });
    expect(segFit.chunks.map(c => c.id)).toEqual([1, 2]);
    // Must advance to document-order position 12 (not stored chunk_index 1 or 5).
    expect(segFit.nextFromIndexOverride).toBe(12);

    // Federated read with two pages sharing position 0 and position 1:
    const fedRows = [
      { id: 11, page_id: 1, chunk_index: 0, chunk_text: 'x'.repeat(350) },
      { id: 12, page_id: 2, chunk_index: 0, chunk_text: 'y'.repeat(350) },
      { id: 13, page_id: 1, chunk_index: 1, chunk_text: 'z'.repeat(350) },
      { id: 14, page_id: 2, chunk_index: 1, chunk_text: 'w'.repeat(350) },
    ];
    const fedFit = trimChunksToCharBudget(fedRows, { maxChars: 1_500 });
    // Both rows at chunk_index 0 stay atomic; continuation starts cleanly at 1.
    expect(fedFit.chunks.map(c => c.id)).toEqual([11, 12]);
    expect(fedFit.nextFromIndexOverride).toBe(1);
  });

  test('budgetMcpSearchResult projects >500-line primary_only coordinates accurately, remaps match_spans, and omits unverified coordinates', () => {
    const lines = Array.from({ length: 700 }, (_, i) =>
      i === 619
        ? 'Line 0620: Primary needle quasar-calibration-991 verified here.'
        : `Line ${String(i + 1).padStart(4, '0')}: filler telemetry record padding for oversized page.`,
    );
    const body = lines.join('\n');
    const needle = 'quasar-calibration-991';
    const needleStart = body.indexOf(needle);
    expect(needleStart).toBeGreaterThan(35_000);

    // 1. Oversized >500-line un-gapped page: deliveredBlockLineRange fell back to primary_only (line 620)
    //    while carrying blockLineStart = 1. Compaction must NOT double-count 620 + 619 = 1239.
    const deliveredUnGapped: Record<string, unknown> = {
      mode: 'full_page',
      match_spans: [{ chunk_id: 42, start: needleStart, end: needleStart + needle.length }],
    };
    const range = attachDeliveredLineMeta(deliveredUnGapped, {
      line_start: 620,
      line_end: 620,
      meta: { kind: 'primary_only', primaryChunkId: 42, blockLineStart: 1 },
    });
    const row = {
      slug: 'notes/long-telemetry',
      chunk_id: 42,
      chunk_text: body,
      ...range,
      delivered: deliveredUnGapped,
    };
    const out = budgetMcpSearchResult('search', [row], { query: needle }, { remote: true, maxBodyChars: 4_000 });
    expect(out.compacted).toBe(true);
    const compacted = (out.result as Array<Record<string, unknown>>)[0]!;
    expect(compacted.line_start).toBeGreaterThanOrEqual(550);
    expect(compacted.line_start).toBeLessThanOrEqual(620);
    expect(compacted.line_end).toBeGreaterThanOrEqual(620);
    expect(compacted.line_end).toBeLessThanOrEqual(700);
    const slicedLines = lines.slice((compacted.line_start as number) - 1, compacted.line_end as number).join('\n');
    expect(slicedLines).toContain(needle);
    const remappedSpans = (compacted.delivered as { match_spans: Array<{ chunk_id: number; start: number; end: number }> }).match_spans;
    expect(remappedSpans.length).toBe(1);
    expect((compacted.chunk_text as string).slice(remappedSpans[0]!.start, remappedSpans[0]!.end)).toBe(needle);

    // 2. Remapped (neutralized/fenced) row must omit line_start/line_end rather than guessing by newline counts.
    const deliveredRemapped: Record<string, unknown> = {
      mode: 'full_page',
      match_spans: [{ chunk_id: 43, start: needleStart, end: needleStart + needle.length }],
    };
    attachDeliveredLineMeta(deliveredRemapped, {
      line_start: 620,
      line_end: 620,
      meta: { kind: 'primary_only', primaryChunkId: 43, blockLineStart: 1 },
    });
    markDeliveredLineRangeRemapped(deliveredRemapped);
    const remappedRow = {
      slug: 'chat/remapped-log',
      chunk_id: 43,
      chunk_text: body,
      line_start: 620,
      line_end: 620,
      delivered: deliveredRemapped,
    };
    const outRemapped = budgetMcpSearchResult('search', [remappedRow], { query: needle }, { remote: true, maxBodyChars: 4_000 });
    const compactedRemapped = (outRemapped.result as Array<Record<string, unknown>>)[0]!;
    expect(compactedRemapped.line_start).toBeUndefined();
    expect(compactedRemapped.line_end).toBeUndefined();
  });
});

for (const kind of testBackends()) {
  describe(`MCP compact delivery, whole-read formatting, and backlink sizing (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;

    const LATE_CHAT = 'chat/session-late-anchor';
    const EARLY_CHAT = 'chat/session-early-anchor';
    const LARGE_LOG = 'notes/large-audit-log';
    const HEAVY_HUB = 'notes/backlink-heavy-hub';
    const SHORT_HUB = 'notes/backlink-short-hub';
    const HEAVY_COUNT = 140;
    const SHORT_COUNT = 135;

    beforeAll(async () => {
      if (kind === 'postgres') {
        ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      } else {
        engine = new PGLiteEngine();
        await engine.connect({ engine: 'pglite' } as never);
        await engine.initSchema();
        close = () => engine.disconnect();
      }
      await disposePersistenceConsumer(engine);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await registerLocalWriter(engine, 'cli');
      await engine.setConfig('search.track_retrieval', 'false');

      await asOwner(engine, async tx => {
        // 1. Oversized 56+ KB chat session with query needle near the VERY END (turn 190 of 200)
        const lateChatBody = makeChatTranscript(
          200,
          190,
          'The zephyr turbine governor threshold is strictly 418 kPa during cold restart.',
          'Late Anchor Session',
        );
        expect(lateChatBody.length).toBeGreaterThan(55_000);
        await importFromContent(
          tx,
          LATE_CHAT,
          serializeMarkdown({}, lateChatBody, '', { type: 'chat', title: 'Late Anchor Chat', tags: ['zephyr'] }),
          { noEmbed: true, forceRechunk: true },
        );

        // 2. Oversized 42+ KB chat session with needle near the start
        const earlyChatBody = makeChatTranscript(
          155,
          9,
          'The juniper valve calibration code is JUN-774 for staging.',
          'Early Anchor Session',
        );
        expect(earlyChatBody.length).toBeGreaterThan(42_000);
        await importFromContent(
          tx,
          EARLY_CHAT,
          serializeMarkdown({}, earlyChatBody, '', { type: 'chat', title: 'Early Anchor Chat', tags: ['juniper'] }),
          { noEmbed: true, forceRechunk: true },
        );

        // 3. 6 x 42+ KB multi-chat corpus all matching "cobalt routing failover matrix"
        for (let i = 0; i < 6; i++) {
          const body = makeChatTranscript(
            155,
            120 + i,
            `Cobalt routing failover matrix partition-${i} assigns standby ring-${i} at 95ms budget.`,
            `Cobalt Session ${i}`,
          );
          await importFromContent(
            tx,
            `chat/cobalt-corpus-${String(i).padStart(2, '0')}`,
            serializeMarkdown({}, body, '', { type: 'chat', title: `Cobalt Corpus ${i}`, tags: ['cobalt'] }),
            { noEmbed: true, forceRechunk: true },
          );
        }

        // 4. 141+ KB large log page for whole-document retrieval tests
        const logBody = makeLargeLogBody(1_500);
        expect(logBody.length).toBeGreaterThan(135_000);
        await importFromContent(
          tx,
          LARGE_LOG,
          serializeMarkdown({}, logBody, '', { type: 'note', title: 'Large Audit Log', tags: ['audit'] }),
          { noEmbed: true, forceRechunk: true },
        );

        // 5. Small control note
        await importFromContent(
          tx,
          'notes/small-control-beacon',
          serializeMarkdown({}, 'Small control kestrel calibration value is K-992.', '', { type: 'note', title: 'Kestrel Control', tags: [] }),
          { noEmbed: true, forceRechunk: true },
        );

        // 6. Backlink hubs (heavy 1,600-char contexts x 140, short contexts x 135)
        await importFromContent(
          tx,
          HEAVY_HUB,
          serializeMarkdown({}, '# Heavy Backlink Hub\n\nCentral hub page.', '', { type: 'note', title: 'Heavy Backlink Hub', tags: [] }),
          { noEmbed: true, forceRechunk: true },
        );
        await importFromContent(
          tx,
          SHORT_HUB,
          serializeMarkdown({}, '# Short Backlink Hub\n\nShort hub page.', '', { type: 'note', title: 'Short Backlink Hub', tags: [] }),
          { noEmbed: true, forceRechunk: true },
        );
        const heavyFiller = 'Detailed engineering review context covering quarterly milestones and architecture signoff. '.repeat(17);
        for (let i = 0; i < HEAVY_COUNT; i++) {
          const slug = `notes/heavy-ref-${String(i).padStart(3, '0')}`;
          await importFromContent(
            tx,
            slug,
            serializeMarkdown({}, `# Heavy Ref ${i}\n\nSee [[${HEAVY_HUB}]] for review ${i}.`, '', { type: 'note', title: `Heavy Ref ${i}`, tags: [] }),
            { noEmbed: true, forceRechunk: true },
          );
          await tx.addLink(slug, HEAVY_HUB, `heavy-ctx-${String(i).padStart(3, '0')}: ${heavyFiller}`, 'mentions', 'manual');
        }
        for (let i = 0; i < SHORT_COUNT; i++) {
          const slug = `notes/short-ref-${String(i).padStart(3, '0')}`;
          await importFromContent(
            tx,
            slug,
            serializeMarkdown({}, `# Short Ref ${i}\n\nShort link to [[${SHORT_HUB}]].`, '', { type: 'note', title: `Short Ref ${i}`, tags: [] }),
            { noEmbed: true, forceRechunk: true },
          );
          await tx.addLink(slug, SHORT_HUB, `short-ctx-${String(i).padStart(3, '0')}`, 'mentions', 'manual');
        }
      });
    }, 180_000);

    afterAll(async () => {
      await close?.();
    });

    test('Req 1: oversized single chat search/query stays < 50k chars and preserves late query-relevant excerpt (not head truncation)', async () => {
      for (const op of ['search', 'query'] as const) {
        const args = op === 'query'
          ? { query: 'zephyr turbine governor threshold 418', expand: false }
          : { query: 'zephyr turbine governor threshold 418' };
        const res = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () => dispatchToolCall(engine, op, args, FULL_REMOTE));
        expect(res.isError).not.toBe(true);
        expect(totalVisibleChars(res), `${op} total chars`).toBeLessThan(MCP_COMPACT_CUTOFF_CHARS);
        expect(res.content[0]!.text).not.toContain('\n  ');

        const rows = JSON.parse(res.content[0]!.text) as Array<Record<string, unknown>>;
        expect(rows.length).toBeGreaterThanOrEqual(1);
        const hit = rows.find(r => r.slug === LATE_CHAT);
        expect(hit, `${op} hit`).toBeDefined();
        expect(String(hit!.chunk_text)).toContain('418 kPa');
        expect(hit!.source_id).toBe('default');
        expect(String(hit!.title)).toContain('Late Anchor Chat');
        expect(typeof hit!.chunk_id).toBe('number');
        // Transcript quote fence must remain balanced and intact
        const text = String(hit!.chunk_text);
        expect(text).toContain('[quoted ');
        expect(text.trimEnd().endsWith('```')).toBe(true);
      }
    });

    test('Req 1: 6 x 42 KB multi-chat corpus stays < 50k chars for both search and query with attribution and continuation', async () => {
      for (const op of ['search', 'query'] as const) {
        const args = op === 'query'
          ? { query: 'cobalt routing failover matrix', expand: false, limit: 6 }
          : { query: 'cobalt routing failover matrix', limit: 6 };
        const res = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () => dispatchToolCall(engine, op, args, FULL_REMOTE));
        expect(res.isError).not.toBe(true);
        expect(totalVisibleChars(res), `${op} multi-chat total chars`).toBeLessThan(MCP_COMPACT_CUTOFF_CHARS);
        expect(res.content[0]!.text).not.toContain('\n  ');

        const rows = JSON.parse(res.content[0]!.text) as Array<Record<string, unknown>>;
        expect(rows.length).toBeGreaterThanOrEqual(3);
        for (const r of rows) {
          expect(typeof r.slug).toBe('string');
          expect(r.source_id).toBe('default');
          expect(typeof r.chunk_id).toBe('number');
          expect(String(r.chunk_text)).toContain('failover matrix');
        }
        // Usable continuation: can read surrounding passage via get_page around_chunk_id or line range
        const first = rows[0]!;
        const followUp = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          dispatchToolCall(engine, 'get_page', { slug: first.slug, around_chunk_id: first.chunk_id }, FULL_REMOTE),
        );
        expect(followUp.isError).not.toBe(true);
        expect(followUp.content[0]!.text).toContain('failover matrix');
      }
    });

    test('Req 1 control: small normal search stays compact JSON and untouched', async () => {
      const res = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(engine, 'search', { query: 'kestrel calibration K-992' }, FULL_REMOTE),
      );
      expect(res.isError).not.toBe(true);
      expect(res.content[0]!.text).not.toContain('\n  ');
      const rows = JSON.parse(res.content[0]!.text) as Array<Record<string, unknown>>;
      expect(rows[0]?.slug).toBe('notes/small-control-beacon');
      expect(String(rows[0]?.chunk_text)).toContain('K-992');
    });

    test('Req 2: whole-read tools serialize readable multiline JSON within <= 300k ceiling with portable continuation', async () => {
      // get_page on 141 KB log page
      const gp = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(engine, 'get_page', { slug: LARGE_LOG }, FULL_REMOTE),
      );
      expect(gp.isError).not.toBe(true);
      expect(totalVisibleChars(gp)).toBeLessThanOrEqual(WHOLE_READ_EXPECTED_CEILING);
      expect(gp.content[0]!.text).toContain('\n  ');
      expect(gp.content[0]!.text.split('\n').length).toBeGreaterThan(5);
      expect((JSON.parse(gp.content[0]!.text) as { slug: string }).slug).toBe(LARGE_LOG);

      // get_page portable line-window continuation for non-Claude clients
      const gpWin = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(engine, 'get_page', { slug: LARGE_LOG, lines: { from: 100, count: 25 } }, FULL_REMOTE),
      );
      expect(gpWin.isError).not.toBe(true);
      expect(gpWin.content[0]!.text).toContain('\n  ');
      const parsedWin = JSON.parse(gpWin.content[0]!.text) as { window?: { text?: string }; next_cursor?: string };
      expect(parsedWin.window?.text).toContain('Line 0100');
      expect(typeof parsedWin.next_cursor).toBe('string');
      // Follow portable next_cursor for non-Claude clients
      const gpNext = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(engine, 'get_page', { slug: LARGE_LOG, cursor: parsedWin.next_cursor }, FULL_REMOTE),
      );
      expect(gpNext.isError).not.toBe(true);
      expect(gpNext.content[0]!.text).toContain('\n  ');
      expect((JSON.parse(gpNext.content[0]!.text) as { window?: { text?: string } }).window?.text).toContain('Line 0125');

      // get_page include_content on 42 KB chat
      const gpInc = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(engine, 'get_page', { slug: EARLY_CHAT, include_content: true }, FULL_REMOTE),
      );
      expect(gpInc.isError).not.toBe(true);
      expect(totalVisibleChars(gpInc)).toBeLessThanOrEqual(WHOLE_READ_EXPECTED_CEILING);
      expect(gpInc.content[0]!.text).toContain('\n  ');

      // fetch on 141 KB log page
      const fetchId = encodeDeepResearchId('default', LARGE_LOG);
      const fetched = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(engine, 'fetch', { id: fetchId }, FULL_REMOTE),
      );
      expect(fetched.isError).not.toBe(true);
      expect(totalVisibleChars(fetched)).toBeLessThanOrEqual(WHOLE_READ_EXPECTED_CEILING);
      expect(fetched.content[0]!.text).toContain('\n  ');
      expect((JSON.parse(fetched.content[0]!.text) as { text: string }).text).toContain('Line 1250');

      // get_chunks on 141 KB log page
      const chunks = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(engine, 'get_chunks', { slug: LARGE_LOG, limit: 500 }, FULL_REMOTE),
      );
      expect(chunks.isError).not.toBe(true);
      expect(totalVisibleChars(chunks)).toBeLessThanOrEqual(WHOLE_READ_EXPECTED_CEILING);
      expect(chunks.content[0]!.text).toContain('\n  ');
      expect(chunks.content[0]!.text.split('\n').length).toBeGreaterThan(20);

      // explicit-override recall (return_unit: 'auto') -> multiline + <= 300k ceiling
      const recOverride = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(
          engine,
          'recall',
          { query: 'cobalt routing failover matrix', return_unit: 'auto', budget_tokens: 30_000 },
          FULL_REMOTE,
        ),
      );
      expect(recOverride.isError).not.toBe(true);
      expect(totalVisibleChars(recOverride)).toBeLessThanOrEqual(WHOLE_READ_EXPECTED_CEILING);
      expect(recOverride.content[0]!.text).toContain('\n  ');
      expect(recOverride.content[0]!.text.split('\n').length).toBeGreaterThan(10);

      // default unparameterized recall stays compact JSON and <= 25 KB
      const recDefault = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(engine, 'recall', { query: 'cobalt routing failover matrix' }, STARTER_REMOTE),
      );
      expect(recDefault.isError).not.toBe(true);
      expect(recDefault.content[0]!.text).not.toContain('\n  ');
      expect(Buffer.byteLength(recDefault.content[0]!.text, 'utf8')).toBeLessThanOrEqual(25_000);

      // assemble_evidence -> multiline + <= 300k ceiling
      const chunkRows = JSON.parse(chunks.content[0]!.text) as Array<{ id: number }>;
      const assembled = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(
          engine,
          'assemble_evidence',
          {
            hits: [{ source_id: 'default', slug: LARGE_LOG, chunk_id: chunkRows[0]!.id }],
            return_unit: 'page',
          },
          FULL_REMOTE,
        ),
      );
      expect(assembled.isError).not.toBe(true);
      expect(totalVisibleChars(assembled)).toBeLessThanOrEqual(WHOLE_READ_EXPECTED_CEILING);
      expect(assembled.content[0]!.text).toContain('\n  ');
    });

    test('Req 3: get_backlinks defaults to remote limit 100 and pages cleanly to 100% completion', async () => {
      const seen = new Set<string>();
      let cursor: string | undefined;
      let pages = 0;
      do {
        const res = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          dispatchToolCall(engine, 'get_backlinks', { slug: SHORT_HUB, ...(cursor ? { cursor } : {}) }, FULL_REMOTE),
        );
        expect(res.isError).not.toBe(true);
        expect(totalVisibleChars(res)).toBeLessThan(MCP_COMPACT_CUTOFF_CHARS);
        const rows = JSON.parse(res.content[0]!.text) as Array<{ from_slug: string; truncated?: boolean; next_cursor?: string }>;
        if (pages === 0) {
          expect(rows.length).toBe(100);
          expect((res._meta?.pagination as { limit?: number })?.limit).toBe(100);
        }
        for (const r of rows) {
          expect(seen.has(r.from_slug), `duplicate ${r.from_slug}`).toBe(false);
          seen.add(r.from_slug);
        }
        cursor = rows[rows.length - 1]?.next_cursor;
        pages++;
      } while (cursor);
      expect(pages).toBe(2);
      expect(seen.size).toBe(SHORT_COUNT);
    });

    test('Req 3: get_backlinks serialized-size guard keeps heavy contexts < 50k chars even with limit=500 and recovers 100% lossless via cursor', async () => {
      for (const explicitLimit of [undefined, 500]) {
        const seen = new Set<string>();
        let cursor: string | undefined;
        let pages = 0;
        do {
          const res = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
            dispatchToolCall(
              engine,
              'get_backlinks',
              {
                slug: HEAVY_HUB,
                ...(explicitLimit !== undefined ? { limit: explicitLimit } : {}),
                ...(cursor ? { cursor } : {}),
              },
              FULL_REMOTE,
            ),
          );
          expect(res.isError).not.toBe(true);
          expect(totalVisibleChars(res), `limit=${explicitLimit} page=${pages}`).toBeLessThan(MCP_COMPACT_CUTOFF_CHARS);
          const rows = JSON.parse(res.content[0]!.text) as Array<{ from_slug: string; context: string; truncated?: boolean; next_cursor?: string }>;
          expect(rows.length).toBeGreaterThan(0);
          for (const r of rows) {
            expect(seen.has(r.from_slug), `duplicate ${r.from_slug}`).toBe(false);
            seen.add(r.from_slug);
          }
          cursor = rows[rows.length - 1]?.next_cursor;
          pages++;
          expect(pages).toBeLessThan(20);
        } while (cursor);
        expect(pages).toBeGreaterThan(2);
        expect(seen.size).toBe(HEAVY_COUNT);
      }
    });

    test('Req 3: get_backlinks group="page" stays < 50k chars and continues cleanly via cursor', async () => {
      const seen = new Set<string>();
      let cursor: string | null = null;
      let pages = 0;
      do {
        const res = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          dispatchToolCall(
            engine,
            'get_backlinks',
            { slug: HEAVY_HUB, group: 'page', limit: 200, ...(cursor ? { cursor } : {}) },
            FULL_REMOTE,
          ),
        );
        expect(res.isError).not.toBe(true);
        expect(totalVisibleChars(res)).toBeLessThan(MCP_COMPACT_CUTOFF_CHARS);
        const body = JSON.parse(res.content[0]!.text) as { rows: Array<{ slug: string }>; cursor: string | null; truncated: boolean };
        for (const r of body.rows) {
          expect(seen.has(r.slug)).toBe(false);
          seen.add(r.slug);
        }
        cursor = body.cursor;
        pages++;
      } while (cursor);
      expect(seen.size).toBe(HEAVY_COUNT);
    });

    test('Req 2: get_page include_content on >150 KB page dedups lossless under 300k and >300 KB safely windows without truncating round-trip content', async () => {
      const slug180 = `notes/large-180k-${randomUUID().slice(0, 8)}`;
      const slug320 = `notes/large-320k-${randomUUID().slice(0, 8)}`;
      const body180 = makeLargeLogBody(1650); // ~180 KB raw -> >360 KB if compiled_truth + content duplicated
      const body320 = makeLargeLogBody(2950); // ~325 KB raw -> >300 KB even single-copy
      await asOwner(engine, async tx => {
        await importFromContent(tx, slug180, serializeMarkdown({}, body180, '', { type: 'note', title: 'Large 180k', tags: [] }), { noEmbed: true, forceRechunk: true });
        await importFromContent(tx, slug320, serializeMarkdown({}, body320, '', { type: 'note', title: 'Large 320k', tags: [] }), { noEmbed: true, forceRechunk: true });
      });

      const res180 = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(engine, 'get_page', { slug: slug180, include_content: true }, FULL_REMOTE),
      );
      expect(res180.isError).not.toBe(true);
      expect(totalVisibleChars(res180)).toBeLessThanOrEqual(WHOLE_READ_EXPECTED_CEILING);
      const p180 = JSON.parse(res180.content[0]!.text) as Record<string, unknown>;
      // Complete canonical markdown kept lossless for round-trip; duplicate compiled_truth omitted.
      expect(typeof p180.content).toBe('string');
      expect((p180.content as string)).toContain('Line 0001:');
      expect((p180.content as string)).toContain('Line 1650:');
      expect(p180.compiled_truth).toBeUndefined();

      const res320 = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(engine, 'get_page', { slug: slug320, include_content: true }, FULL_REMOTE),
      );
      expect(res320.isError).not.toBe(true);
      expect(totalVisibleChars(res320)).toBeLessThanOrEqual(WHOLE_READ_EXPECTED_CEILING);
      const p320 = JSON.parse(res320.content[0]!.text) as Record<string, unknown>;
      // Must never emit a partial content field that could cause put_page data loss.
      expect(p320.content).toBeUndefined();
      expect(p320.compiled_truth).toBeUndefined();
      expect(p320.body_mode).toBe('window');
      expect(p320.window_truncated).toBe(true);
      expect(typeof p320.window_text).toBe('string');
      expect((p320.next as { slug?: string; lines?: { from?: number } })?.slug).toBe(slug320);
    });
  });
}
