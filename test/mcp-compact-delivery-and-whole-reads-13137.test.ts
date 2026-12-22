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
import { attachRetrievalRowMatchSpans } from '../src/core/search/lean-rows.ts';
import { budgetMcpSearchResult, extractQueryRelevantExcerpt, truncatePreservingWrappers } from '../src/mcp/search-inline-budget.ts';
import { applyMcpResultBudget, clampCompactExtraBlocks, prepareRedactedEgress, sweepRedactedToolBlocks } from '../src/mcp/mcp-result-format.ts';
import { formatGetPage } from '../src/cli/page-render.ts';
import { __resetProcessNoticeLedgerForTests } from '../src/core/notice-ledger.ts';
import { bodyPageSlot, keepRoomBody } from '../src/core/access/page-items.ts';
import { fenceTranscriptText } from '../src/core/search/transcript-quote.ts';
import { fenceTrustMarker } from '../src/core/eligibility/fence-overlay.ts';
import { renderTrustedText } from '../src/core/eligibility/labels.ts';
import type { Notice } from '../src/core/agent-output.ts';
import { dispatchToolCall, type ToolResult } from '../src/mcp/dispatch.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { startHttpTransport } from '../src/mcp/http-transport.ts';
import { RateLimiter } from '../src/mcp/rate-limit.ts';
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

  test('whole-read truncation preserves ROOM_BODY symbols, closing quote fences, <external-data> envelopes, and drops whole extra blocks', () => {
    const bigBody = Array.from({ length: 2600 }, (_, i) => `Line ${String(i + 1).padStart(4, '0')}: payload entry ${i} with <REDACTED:secret> marker.`).join('\n');
    expect(bigBody.length).toBeGreaterThan(150_000);
    const stripsFn = async () => true;

    // 1. ROOM_BODY preserved on deduped get_page (>150 KB include_content:true)
    const dedupInput = keepRoomBody(
      { slug: 'notes/room-dedup', source_id: 'team-a', compiled_truth: bigBody, timeline: '', content: bigBody, chars: bigBody.length * 2 },
      stripsFn,
    );
    const dedupNotices: Notice[] = [];
    const dedupOut = applyMcpResultBudget('get_page', dedupInput, { slug: 'notes/room-dedup', include_content: true }, { remote: true }, dedupNotices) as Record<string, unknown>;
    expect(dedupOut.compiled_truth).toBeUndefined();
    expect(typeof dedupOut.content).toBe('string');
    expect(bodyPageSlot(dedupOut, 'team-a', dedupOut)?.bodyStrips).toBe(stripsFn);

    // 2. ROOM_BODY + closing quote fence + view:'markdown' + source_id preserved on >280k quoted get_page
    const hugeBody = Array.from({ length: 4800 }, (_, i) => `Line ${String(i + 1).padStart(4, '0')}: third-party chat log line ${i} with standard ASCII padding.`).join('\n');
    const fencedHuge = fenceTranscriptText(hugeBody, 'chat/huge-quoted');
    const winInput = keepRoomBody(
      { slug: 'chat/huge-quoted', source_id: 'team-b', quoted: 'transcript', content: fencedHuge, chars: fencedHuge.length },
      stripsFn,
    );
    const winNotices: Notice[] = [];
    const winOut = applyMcpResultBudget('get_page', winInput, { slug: 'chat/huge-quoted', include_content: true }, { remote: true }, winNotices) as Record<string, unknown>;
    expect(winOut.body_mode).toBe('window');
    expect(bodyPageSlot(winOut, 'team-b', winOut)?.bodyStrips).toBe(stripsFn);
    expect(typeof winOut.window_text).toBe('string');
    expect((winOut.window_text as string).startsWith('[quoted ')).toBe(true);
    expect((winOut.window_text as string).endsWith('\n```')).toBe(true);
    expect((winOut.next as Record<string, unknown>)?.view).toBe('markdown');
    expect((winOut.next as Record<string, unknown>)?.source_id).toBe('team-b');

    // 3. Quarantined <external-data> envelope preserved on >280k get_page and fetch, and fail-closed on unrecognized wrapper
    const envelopedHuge = renderTrustedText(hugeBody, { trust_tier: 'external_untrusted', origin: 'quarantined' });
    const envPage = applyMcpResultBudget(
      'get_page',
      { slug: 'notes/quarantined-huge', source_id: 'default', quarantined: { body_enveloped: true }, content: envelopedHuge },
      { slug: 'notes/quarantined-huge', include_content: true },
      { remote: true },
      [],
    ) as Record<string, unknown>;
    expect((envPage.window_text as string)).toContain('<external-data ');
    expect((envPage.window_text as string).endsWith('\n</external-data>')).toBe(true);

    const envFetch = applyMcpResultBudget(
      'fetch',
      { id: 'f1', title: 'Quarantined', text: envelopedHuge, url: 'gbrain://q', metadata: { quarantined: { body_enveloped: true } } },
      { id: 'f1' },
      { remote: true },
      [],
    ) as Record<string, unknown>;
    expect((envFetch.text as string)).toContain('<external-data ');
    expect((envFetch.text as string).endsWith('\n</external-data>')).toBe(true);

    const failClosed = truncatePreservingWrappers('unwrapped raw text ' + 'x'.repeat(5000), 1000, { isEnveloped: true });
    expect(failClosed.failClosed).toBe(true);

    // 4. search-inline-budget preserves [fence trust: ...] + <external-data> envelope
    const fenceEnveloped = `[fence trust: external_untrusted]\n${renderTrustedText(bigBody, { trust_tier: 'external_untrusted', origin: 'facts-fence' })}`;
    const excerptRes = extractQueryRelevantExcerpt(fenceEnveloped, 'payload entry 1800', 2_000, false);
    expect(excerptRes.compacted).toBe(true);
    expect(excerptRes.text.startsWith('[fence trust: external_untrusted]\n<external-data ')).toBe(true);
    expect(excerptRes.text.endsWith('\n</external-data>')).toBe(true);

    // 5. clampCompactExtraBlocks drops whole trailing evidence blocks rather than slicing mid-envelope
    const extraBlock = `<external-data trust="external_untrusted" origin="saved-facts">\n${'z'.repeat(12_000)}\n</external-data>`;
    const built = {
      content: [
        { type: 'text' as const, text: 'a'.repeat(42_000) },
        { type: 'text' as const, text: extraBlock },
      ],
    };
    clampCompactExtraBlocks('search', built, 1, { remote: true });
    expect(built.content.length).toBe(1);
    expect(built.content[0]!.text.length).toBe(42_000);
  });

  test('handles outer <external-data> wrapping [quoted ...], dual compiled_truth+timeline fences, uncompactable search rows, and formatGetPage safety', () => {
    // 1. projectGetPage / projectFetchText order: <external-data> outside [quoted ...]
    const innerQuoted = fenceTranscriptText(Array.from({ length: 2400 }, (_, i) => `line ${i + 1}: quarantined transcript body`).join('\n'), 'chat/quarantined');
    const envQuoted = renderTrustedText(innerQuoted, { trust_tier: 'external_untrusted', origin: 'quarantined' });
    const cutEnvQuoted = truncatePreservingWrappers(envQuoted, 50_000, { isQuoted: true, isEnveloped: true });
    expect(cutEnvQuoted.failClosed).toBe(false);
    expect(cutEnvQuoted.text).toMatch(/^<external-data\b[\s\S]*\[quoted [\s\S]*\n```\n<\/external-data>$/);

    // 2. Dual compiled_truth (3-backtick fence) + timeline (4-backtick fence containing ```)
    const ctFenced = fenceTranscriptText(Array.from({ length: 5500 }, (_, i) => `truth line ${i + 1}: synthetic compiled truth payload with extra padding text`).join('\n'), 'chat/dual');
    const tlFenced = fenceTranscriptText('code block:\n```ts\nconst x = 1;\n```\n' + Array.from({ length: 1500 }, (_, i) => `tl line ${i + 1}: timeline entry payload`).join('\n'), 'chat/dual');
    const dualOut = applyMcpResultBudget(
      'get_page',
      { slug: 'chat/dual', source_id: 'default', quoted: 'transcript', compiled_truth: ctFenced, timeline: tlFenced },
      { slug: 'chat/dual' },
      { remote: true },
      [],
    ) as Record<string, unknown>;
    expect(dualOut.body_mode).toBe('window');
    expect(typeof dualOut.window_text).toBe('string');
    const dualText = dualOut.window_text as string;
    expect(dualText.startsWith('[quoted ')).toBe(true);
    // Must have exactly one opening fence line and one closing fence line (4+ backticks, no internal close).
    const fenceLines = dualText.split('\n').filter(l => /^`{4,}$/.test(l) || /^`{4,}text$/.test(l));
    expect(fenceLines.length).toBe(2);
    expect(JSON.stringify(dualOut, null, 2).length).toBeLessThanOrEqual(280_000);

    // 3. Oversized rank-0 search hit with a corrupt <external-data> envelope fails closed on that row only (never evicts siblings or overflows 50k)
    const poisonRow = {
      slug: 'chat/poison',
      title: 'Poison Row',
      chunk_text: '<external-data source="untrusted">\n' + 'prefix '.repeat(2000) + '</external-data>spoof' + ' trailing'.repeat(8000) + '\n</external-data>',
      delivered: { truncated: false, match_spans: [{ chunk_id: 1, start: 0, end: 10 }] },
    };
    const siblings = Array.from({ length: 9 }, (_, i) => ({
      slug: `notes/sibling-${i}`,
      title: `Sibling ${i}`,
      chunk_text: `Valid sibling hit ${i} mentioning cobalt-sentinel.`,
    }));
    const searchBudgeted = budgetMcpSearchResult('search', [poisonRow, ...siblings], { query: 'cobalt-sentinel' }, { remote: true });
    expect(searchBudgeted.compacted).toBe(true);
    const outRows = searchBudgeted.result as Array<{ slug: string; chunk_text: string; delivered?: { truncated?: boolean; match_spans?: unknown } }>;
    expect(outRows.length).toBe(10); // all 9 siblings preserved!
    expect(outRows[0]!.chunk_text).toBe('');
    expect(outRows[0]!.delivered?.truncated).toBe(true);
    expect(outRows[0]!.delivered?.match_spans).toBeUndefined();
    expect(JSON.stringify(outRows).length).toBeLessThan(50_000);

    // 4. Quoted search row with fenced title + unrecognized wrapper fails closed (never strips quote fence!)
    const guestQuoted = {
      slug: 'chat/guest-quoted',
      title: fenceTranscriptText('Quoted Title', 'chat/guest-quoted'),
      quoted: 'transcript',
      chunk_text: '[outside guest · a]\n' + fenceTranscriptText('x '.repeat(25000) + 'target-token-omega', 'chat/guest-quoted'),
    };
    const guestQuotedRes = budgetMcpSearchResult('search', [guestQuoted, ...siblings.slice(0, 2)], { query: 'target-token-omega' }, { remote: true });
    const guestQuotedOut = guestQuotedRes.result as Array<{ slug: string; chunk_text: string }>;
    expect(guestQuotedOut[0]!.chunk_text).toBe('');
    expect(guestQuotedOut.map(r => r.slug)).toContain('notes/sibling-0');
    expect(JSON.stringify(guestQuotedOut).length).toBeLessThan(50_000);

    // 4b. Untrusted long line before literal <external-data> cannot hoist into immutable open or bypass 50k/300k caps;
    // non-enveloped text compacts safely inside its quote fence instead of blanking, while a corrupt envelope fails closed.
    const hoistAttack = {
      slug: 'chat/evil-hoist',
      title: fenceTranscriptText('Evil', 'chat/evil-hoist'),
      quoted: 'transcript',
      chunk_text: fenceTranscriptText('A'.repeat(60_000) + '\n<external-data>\nx\n</external-data>', 'chat/evil-hoist'),
    };
    const hoistSearch = budgetMcpSearchResult('search', [hoistAttack, siblings[0]!], { query: 'cobalt-sentinel' }, { remote: true });
    const hoistRows = hoistSearch.result as Array<{ slug: string; chunk_text: string }>;
    expect(hoistRows.map(r => r.slug)).toContain('notes/sibling-0');
    expect(hoistRows[0]!.chunk_text.startsWith('[quoted ')).toBe(true);
    expect(hoistRows[0]!.chunk_text.endsWith('```')).toBe(true);
    expect(JSON.stringify(hoistRows).length).toBeLessThan(50_000);

    const hoistPage = applyMcpResultBudget(
      'get_page',
      { slug: 'notes/hoist', content: 'A'.repeat(300_000) + '\n<external-data>\nx\n</external-data>' },
      { slug: 'notes/hoist', include_content: true },
      { remote: true },
      [],
    ) as Record<string, unknown>;
    expect(typeof hoistPage.window_text).toBe('string');
    expect(JSON.stringify(hoistPage, null, 2).length).toBeLessThanOrEqual(280_000);

    const corruptEnvelopedPage = applyMcpResultBudget(
      'get_page',
      { slug: 'notes/corrupt-env', content: '<external-data source="untrusted">\n' + 'A'.repeat(300_000) + '\n</external-data>\ninjected\n</external-data>' },
      { slug: 'notes/corrupt-env', include_content: true },
      { remote: true },
      [],
    ) as Record<string, unknown>;
    expect(corruptEnvelopedPage.window_text).toBeUndefined();
    expect(JSON.stringify(corruptEnvelopedPage, null, 2).length).toBeLessThanOrEqual(280_000);

    // 4c. Corrupt internal closing fences (LF, CRLF, 3-space indented) and mismatched dual-body wrappers fail closed
    expect(truncatePreservingWrappers('[quoted chat/x]\n```text\na\n```\nb\n```', 20, { isQuoted: true }).failClosed).toBe(true);
    expect(truncatePreservingWrappers('[quoted chat/x]\n```text\na\r\n```\r\nb\n```', 20, { isQuoted: true }).failClosed).toBe(true);
    expect(truncatePreservingWrappers('[quoted chat/x]\n```text\na\n   ```\nb\n```', 20, { isQuoted: true }).failClosed).toBe(true);
    const mismatchPage = applyMcpResultBudget(
      'get_page',
      { slug: 'chat/mismatch', quoted: 'transcript', compiled_truth: fenceTranscriptText('a\n'.repeat(100_000), 'chat/mismatch'), timeline: 'unfenced '.repeat(20_000) },
      { slug: 'chat/mismatch' },
      { remote: true },
      [],
    ) as Record<string, unknown>;
    expect(mismatchPage.window_text).toBeUndefined();

    // 5. formatGetPage defense-in-depth: deduped content renders full body; windowed shape without body throws loudly
    const renderedDeduped = formatGetPage({
      slug: 'notes/big',
      title: 'Big',
      type: 'note',
      content: '---\ntype: note\ntitle: Big\n---\n\nComplete body preserved.',
    } as never);
    expect(renderedDeduped).toContain('Complete body preserved.');
    expect(() =>
      formatGetPage({
        slug: 'notes/huge',
        title: 'Huge',
        type: 'note',
        body_mode: 'window',
        window_truncated: true,
        window_text: 'partial',
      } as never),
    ).toThrow(/truncated window/);
  });

  test('high-limit search compaction preserves non-empty wrapped excerpts instead of blanking rows at floor', () => {
    const fiftyQuoted = Array.from({ length: 50 }, (_, i) => ({
      slug: `chat/session-${i}`,
      source_id: 'default',
      title: `Session ${i}`,
      quoted: 'transcript',
      chunk_id: 500 + i,
      chunk_text: fenceTranscriptText(
        `Intro notes for session ${i}.\n` + 'filler '.repeat(220) + `\nKey marker: amber-beacon-${i} confirmed.\n` + 'tail '.repeat(80),
        `chat/session-${i}`,
      ),
    }));
    const res50 = budgetMcpSearchResult('search', fiftyQuoted, { query: 'amber-beacon' }, { remote: true });
    const rows50 = res50.result as Array<{ slug: string; chunk_text: string }>;
    expect(rows50.length).toBeGreaterThan(20);
    expect(JSON.stringify(rows50).length).toBeLessThan(50_000);
    for (const r of rows50) {
      expect(r.chunk_text.length).toBeGreaterThan(0);
      expect(r.chunk_text).toContain('amber-beacon-');
      expect(r.chunk_text).toContain('[quoted');
    }

    const hundredObserved = Array.from({ length: 90 }, (_, i) => ({
      slug: `notes/obs-${i}`,
      source_id: 'default',
      title: `Note ${i}`,
      chunk_id: 900 + i,
      chunk_text: `[observed 2026-04-01]\n` + 'padding '.repeat(140) + `\nSignal quartz-delta-${i} recorded.\n`,
    }));
    const res90 = budgetMcpSearchResult('search', hundredObserved, { query: 'quartz-delta' }, { remote: true });
    const rows90 = res90.result as Array<{ slug: string; chunk_text: string }>;
    expect(rows90.length).toBeGreaterThan(30);
    expect(JSON.stringify(rows90).length).toBeLessThan(50_000);
    for (const r of rows90) {
      expect(r.chunk_text.length).toBeGreaterThan(0);
      expect(r.chunk_text).toContain('[observed 2026-04-01]');
      expect(r.chunk_text).toContain('quartz-delta-');
    }

    const tinyBudget = extractQueryRelevantExcerpt(
      fenceTranscriptText('x'.repeat(2000), 'chat/tiny-budget-example'),
      'x',
      120,
      true,
    );
    expect(tinyBudget.failClosed).toBe(true);
    expect(tinyBudget.text).toBe('');
  });

  test('semantic match_spans passage is always preserved even with zero literal query-word overlap and decoy matches elsewhere', () => {
    const earlyDecoy = 'Turn 1: Agenda item on database decision scheduling and database decision logistics.\n' + 'Routine standup status chatter. '.repeat(900) + '\n';
    const midDecoy = 'Turn 2: Follow-up database decision review and database decision notes.\n' + 'Routine weekly sync chatter. '.repeat(900) + '\n';
    const semanticTarget = 'Turn 99: Adopted PostgreSQL over MySQL for ACID durability and pgvector indexing.';
    const body = earlyDecoy + midDecoy + semanticTarget + '\n' + 'Closing wrap-up notes. '.repeat(200);
    const spanStart = body.indexOf(semanticTarget);
    const spanEnd = spanStart + semanticTarget.length;

    // Full surface (delivered.match_spans), single oversized hit (budget >= 2400 -> 2 anchors).
    const single = budgetMcpSearchResult(
      'search',
      [{
        slug: 'chat/semantic-only-example',
        title: 'Architecture Chat',
        chunk_id: 42,
        chunk_text: body,
        score: 0.95,
        delivered: { unit: 'conversation', chunk_ids: [42], match_spans: [{ chunk_id: 42, start: spanStart, end: spanEnd }], tokens: 12000, truncated: false },
      }],
      { query: 'database decision' },
      { remote: true },
    );
    expect(single.compacted).toBe(true);
    expect(JSON.stringify(single.result).length).toBeLessThan(MCP_COMPACT_CUTOFF_CHARS);
    expect((single.result as Array<{ chunk_text: string }>)[0]!.chunk_text).toContain('Adopted PostgreSQL over MySQL');

    // Lean surface (sideband ROW_MATCH_SPANS_SYM) under tight single-anchor budget (20 oversized rows).
    const meta: Record<string, unknown> = {};
    const rawRows = Array.from({ length: 20 }, (_, i) => ({
      slug: `chat/semantic-tight-${i}`,
      title: `Tight Chat ${i}`,
      chunk_id: 100 + i,
      chunk_text: body,
      score: 1 - i * 0.01,
      delivered: { match_spans: [{ chunk_id: 100 + i, start: spanStart, end: spanEnd }] },
    }));
    attachRetrievalRowMatchSpans(meta, rawRows);
    const leanRows = rawRows.map(({ delivered: _d, ...rest }) => rest);
    const tight = budgetMcpSearchResult('search', leanRows, { query: 'database decision' }, { remote: true, retrievalMeta: meta });
    expect(tight.compacted).toBe(true);
    expect(JSON.stringify(tight.result).length).toBeLessThan(MCP_COMPACT_CUTOFF_CHARS);
    for (const r of tight.result as Array<{ chunk_text: string }>) {
      expect(r.chunk_text).toContain('Adopted PostgreSQL over MySQL');
    }
  });

  test('water-filling budget gives a single long chat among 19 short notes generous context while staying strictly under 50k chars', () => {
    const longBody = Array.from({ length: 1200 }, (_, k) => `Turn ${k + 1}: Architecture discussion about alpha milestone ${k + 1}.`).join('\n');
    const shortNotes = Array.from({ length: 19 }, (_, i) => ({
      slug: `notes/short-${i}`,
      title: `Short ${i}`,
      chunk_text: `Short note ${i} mentioning alpha briefly.`,
      score: 0.5 - i * 0.01,
    }));
    for (const position of ['first', 'last'] as const) {
      const longRow = { slug: 'chat/one-long-example', title: 'Long Chat', chunk_text: longBody, score: 0.99 };
      const rows = position === 'first' ? [longRow, ...shortNotes] : [...shortNotes, longRow];
      const res = budgetMcpSearchResult('search', rows, { query: 'alpha milestone' }, { remote: true, roomDeclaration: true });
      expect(res.compacted).toBe(true);
      const outRows = res.result as Array<{ slug: string; chunk_text: string }>;
      expect(outRows.length).toBe(20);
      expect(JSON.stringify(outRows).length).toBeLessThan(MCP_COMPACT_CUTOFF_CHARS);
      const keptLong = outRows.find(r => r.slug === 'chat/one-long-example')!;
      expect(keptLong.chunk_text.length).toBeGreaterThanOrEqual(10_000);
      for (let i = 0; i < 19; i++) {
        expect(outRows.find(r => r.slug === `notes/short-${i}`)!.chunk_text).toBe(`Short note ${i} mentioning alpha briefly.`);
      }
    }

    // Heavy JSON escaping (quotes + newlines) still stays strictly below the 50k cutoff.
    const heavyEscaped = Array.from({ length: 1500 }, (_, k) => `"line-${k}": "alpha \\ quoted\\nvalue"`).join('\n');
    const escapedRes = budgetMcpSearchResult(
      'search',
      [{ slug: 'chat/escaped-long', title: 'Escaped Long', chunk_text: heavyEscaped, score: 0.99 }, ...shortNotes],
      { query: 'alpha' },
      { remote: true, roomDeclaration: true },
    );
    expect(escapedRes.compacted).toBe(true);
    expect(JSON.stringify(escapedRes.result).length).toBeLessThan(MCP_COMPACT_CUTOFF_CHARS);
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

      // Enforced-member CLI dispatch (GBRAIN_ENFORCED_MEMBER) stays exempt from MCP dedupe/windowing/backlink caps
      // so gbrain get --include-content never prints an empty body and gbrain backlinks keeps local 500 default.
      const enforced180 = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(engine, 'get_page', { slug: slug180, include_content: true }, { ...FULL_REMOTE, enforcedMember: true }),
      );
      expect(enforced180.isError).not.toBe(true);
      const ep180 = JSON.parse(enforced180.content[0]!.text) as Record<string, unknown>;
      expect(typeof ep180.compiled_truth).toBe('string');
      expect((ep180.compiled_truth as string)).toContain('Line 1650:');
      expect(typeof ep180.content).toBe('string');
      expect((ep180.content as string)).toContain('Line 1650:');
      expect(formatGetPage(ep180 as never)).toContain('Line 1650:');

      const enforcedLinks = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(engine, 'get_backlinks', { slug: SHORT_HUB }, { ...FULL_REMOTE, enforcedMember: true }),
      );
      expect(enforcedLinks.isError).not.toBe(true);
      const eLinks = JSON.parse(enforcedLinks.content[0]!.text) as Array<Record<string, unknown>>;
      expect(eLinks.length).toBe(SHORT_COUNT);
    });

    test('Fix 1 (stemmed/match_spans): stemmed query on oversized late chat keeps matched passage on full and lean surfaces', async () => {
      for (const opts of [FULL_REMOTE, STARTER_REMOTE]) {
        const res = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          dispatchToolCall(engine, 'search', { query: 'zephyrs turbines governors restarting' }, opts),
        );
        expect(res.isError).not.toBe(true);
        expect(totalVisibleChars(res)).toBeLessThan(MCP_COMPACT_CUTOFF_CHARS);
        const rows = JSON.parse(res.content[0]!.text) as Array<{ slug: string; chunk_text: string }>;
        const hit = rows.find(r => r.slug === LATE_CHAT);
        expect(hit).toBeDefined();
        expect(hit!.chunk_text).toContain('418 kPa');
      }
    });

    test('Fix 1+2+3 (>42 rows, limits 50/100 & tokenmax): every row shows match, cursor reaches 120/120 exactly once, and drop notice repeats per call', async () => {
      const filler = Array.from({ length: 85 }, (_, k) => `Turn ${k + 1}: routine discussion about quarterly operations and planning notes.`).join('\n');
      await asOwner(engine, async tx => {
        for (let i = 0; i < 120; i++) {
          const slug = `chat/amber-bulk-${String(i).padStart(3, '0')}`;
          const body = `${filler}\nTurn 90: unique signal amberbeacon marker for conversation ${i}.\nTurn 91: closing remarks.`;
          await importFromContent(tx, slug, serializeMarkdown({}, body, '', { type: 'conversation', title: `Amber Bulk ${i}`, tags: [] }), { noEmbed: true, forceRechunk: true });
        }
      });

      const stdioRemote = { remote: true, transport: 'stdio' as const, sourceId: 'default', takesHoldersAllowList: ['world'] };
      const extractCursor = (res: Awaited<ReturnType<typeof dispatchToolCall>>): string | null => {
        const metaNext = (res._meta?.retrieval as { next?: { cursor?: string } } | undefined)?.next?.cursor;
        if (typeof metaNext === 'string' && metaNext.length > 0) return metaNext;
        const allText = res.content.map(c => c.text).join('\n');
        return allText.match(/"cursor":"([A-Za-z0-9_.-]{20,})"/)?.[1] ?? null;
      };
      const extractDropOffset = (res: Awaited<ReturnType<typeof dispatchToolCall>>): number | null => {
        const allText = res.content.map(c => c.text).join('\n');
        const m = allText.match(/pass offset: (\d+)/);
        return m ? Number(m[1]) : null;
      };

      // 1. Keyword limit=50 and limit=100: cursor reaches all 120 pages exactly once, every row shows amberbeacon, <50k/call
      for (const lim of [50, 100]) {
        __resetProcessNoticeLedgerForTests();
        const seen = new Set<string>();
        let totalRows = 0;
        let cursor: string | null = null;
        let dropNoticeCalls = 0;
        let droppedRowCalls = 0;
        for (let step = 0; step < 10; step++) {
          const r = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
            dispatchToolCall(engine, 'search', { query: 'amberbeacon', match: 'keyword', limit: lim, ...(cursor ? { cursor } : {}) }, stdioRemote as never),
          );
          expect(r.isError).not.toBe(true);
          expect(totalVisibleChars(r)).toBeLessThan(MCP_COMPACT_CUTOFF_CHARS);
          const rows = JSON.parse(r.content[0]!.text) as Array<{ slug: string; chunk_text: string }>;
          for (const row of rows) {
            expect(seen.has(row.slug)).toBe(false);
            seen.add(row.slug);
            expect(row.chunk_text).toContain('amberbeacon');
          }
          totalRows += rows.length;
          const nextCur = extractCursor(r);
          if (rows.length < lim && nextCur) {
            droppedRowCalls++;
            const dropOff = extractDropOffset(r);
            if (dropOff !== null) {
              dropNoticeCalls++;
              expect(dropOff).toBe(totalRows);
            }
          }
          if (!nextCur) break;
          cursor = nextCur;
        }
        expect(seen.size).toBe(120);
        expect(totalRows).toBe(120);
        if (droppedRowCalls > 0) expect(dropNoticeCalls).toBe(droppedRowCalls);
      }

      // 2. Date-bounded keyword limit=100 (d1. cursor wrapper) also reaches 120/120 exactly once
      {
        __resetProcessNoticeLedgerForTests();
        const seen = new Set<string>();
        let cursor: string | null = null;
        for (let step = 0; step < 10; step++) {
          const r = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
            dispatchToolCall(engine, 'search', { query: 'amberbeacon', match: 'keyword', limit: 100, since: '30d', ...(cursor ? { cursor } : {}) }, stdioRemote as never),
          );
          expect(r.isError).not.toBe(true);
          expect(totalVisibleChars(r)).toBeLessThan(MCP_COMPACT_CUTOFF_CHARS);
          const rows = JSON.parse(r.content[0]!.text) as Array<{ slug: string; chunk_text: string }>;
          for (const row of rows) {
            expect(seen.has(row.slug)).toBe(false);
            seen.add(row.slug);
            expect(row.chunk_text).toContain('amberbeacon');
          }
          const nextCur = extractCursor(r);
          if (!nextCur) break;
          cursor = nextCur;
        }
        expect(seen.size).toBe(120);
      }

      // 3. query in tokenmax mode (limit=50) reaches 100/100 (query pool cap) with every row showing amberbeacon
      await engine.setConfig('search.mode', 'tokenmax');
      try {
        __resetProcessNoticeLedgerForTests();
        const seen = new Set<string>();
        let offset = 0;
        for (let step = 0; step < 8; step++) {
          const r = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
            dispatchToolCall(engine, 'query', { query: 'amberbeacon', limit: 50, ...(offset > 0 ? { offset } : {}) }, stdioRemote as never),
          );
          expect(r.isError).not.toBe(true);
          expect(totalVisibleChars(r)).toBeLessThan(MCP_COMPACT_CUTOFF_CHARS);
          const rows = JSON.parse(r.content[0]!.text) as Array<{ slug: string; chunk_text: string }>;
          if (rows.length === 0) break;
          for (const row of rows) {
            expect(seen.has(row.slug)).toBe(false);
            seen.add(row.slug);
            expect(row.chunk_text).toContain('amberbeacon');
          }
          const nextOff = extractDropOffset(r);
          offset = nextOff !== null ? nextOff : offset + rows.length;
          if (offset >= 100) break;
        }
        expect(seen.size).toBe(100);
      } finally {
        await engine.setConfig('search.mode', 'balanced');
      }
    });

    test('Fix 4 (long single line): get_page whole-read mid-line cut continues by byte offset without skipping line tail', async () => {
      const slug = `notes/single-line-${randomUUID().slice(0, 8)}`;
      const tailMarker = 'OMEGA-SINGLE-LINE-TAIL-9941';
      const singleLineBody = 'A'.repeat(290_000) + tailMarker;
      await asOwner(engine, async tx => {
        await importFromContent(tx, slug, serializeMarkdown({}, singleLineBody, '', { type: 'note', title: 'Single Line', tags: [] }), { noEmbed: true, forceRechunk: true });
      });

      for (const extraArgs of [{ body: 'full' }, { include_content: true }]) {
        const first = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          dispatchToolCall(engine, 'get_page', { slug, ...extraArgs }, FULL_REMOTE),
        );
        expect(first.isError).not.toBe(true);
        expect(totalVisibleChars(first)).toBeLessThanOrEqual(WHOLE_READ_EXPECTED_CEILING);
        const p1 = JSON.parse(first.content[0]!.text) as Record<string, unknown>;
        expect(p1.body_mode).toBe('window');
        expect(p1.window_truncated).toBe(true);
        const nextArgs = p1.next as Record<string, unknown> | undefined;
        expect(nextArgs).toBeDefined();
        // Must continue by byte offset, never lines: { from: 2 } past EOF!
        expect(nextArgs?.bytes).toBeDefined();
        expect(nextArgs?.lines).toBeUndefined();

        let assembled = (p1.window_text as string) ?? '';
        let callArgs: Record<string, unknown> | undefined = nextArgs;
        for (let step = 0; step < 6 && callArgs; step++) {
          const hop = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
            dispatchToolCall(engine, 'get_page', callArgs!, FULL_REMOTE),
          );
          expect(hop.isError).not.toBe(true);
          const hopObj = JSON.parse(hop.content[0]!.text) as Record<string, unknown>;
          const winText = (hopObj.window as { text?: string } | undefined)?.text ?? '';
          expect(winText.length).toBeGreaterThan(0);
          assembled += winText;
          const hopNext = hopObj.next as { arguments?: Record<string, unknown> } | undefined;
          callArgs = hopNext?.arguments;
        }
        expect(assembled).toContain(tailMarker);
      }
    });

    test('Fix 6 (inflected/stemmed multi-row excerpts): plurals and verb tenses match across default search, keyword limit 50, and tokenmax query limit 50', async () => {
      // Put ~2.2 KB of routine filler before the inflected match inside the matched chunk so a
      // chunk-head fallback on delivered.match_spans misses it when compacted to ~500-char rows.
      const leadFiller = Array.from({ length: 40 }, (_, k) =>
        `Turn ${k + 1}: Routine telemetry check ${k + 1} nominal across regional shard with zero anomalies.`,
      ).join('\n');
      const lateParagraph = 'Operational log: ' + 'status ok; '.repeat(185) + 'the caliber governor restarted cleanly after inspection.';
      await asOwner(engine, async tx => {
        for (let i = 0; i < 55; i++) {
          const slug = `chat/stem-bulk-${String(i).padStart(3, '0')}`;
          const body = `${leadFiller}\n\n${lateParagraph}\nClosing note ${i}.`;
          await importFromContent(tx, slug, serializeMarkdown({}, body, '', { type: 'conversation', title: `Stem Bulk ${i}`, tags: [] }), { noEmbed: true, forceRechunk: true });
        }
      });

      const stdioRemote = { remote: true, transport: 'stdio' as const, sourceId: 'default', takesHoldersAllowList: ['world'] };
      const q = 'calibers governors restarting';

      // 1. Default search (no options)
      const defRes = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(engine, 'search', { query: q }, stdioRemote as never),
      );
      expect(defRes.isError).not.toBe(true);
      expect(totalVisibleChars(defRes)).toBeLessThan(MCP_COMPACT_CUTOFF_CHARS);
      const defRows = JSON.parse(defRes.content[0]!.text) as Array<{ slug: string; chunk_text: string }>;
      expect(defRows.length).toBeGreaterThanOrEqual(10);
      const hasStemMatch = (text: string) => {
        const l = text.toLowerCase();
        return l.includes('caliber') && l.includes('governor') && l.includes('restart');
      };
      for (const r of defRows) {
        expect(hasStemMatch(r.chunk_text), `default search ${r.slug}`).toBe(true);
      }

      // 2. Keyword search at limit 50
      const kwRes = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(engine, 'search', { query: q, match: 'keyword', limit: 50 }, stdioRemote as never),
      );
      expect(kwRes.isError).not.toBe(true);
      expect(totalVisibleChars(kwRes)).toBeLessThan(MCP_COMPACT_CUTOFF_CHARS);
      const kwRows = JSON.parse(kwRes.content[0]!.text) as Array<{ slug: string; chunk_text: string }>;
      expect(kwRows.length).toBe(50);
      const kwMatched = kwRows.filter(r => hasStemMatch(r.chunk_text)).length;
      expect(kwMatched).toBe(50);

      // 3. query in tokenmax mode at limit 50
      await engine.setConfig('search.mode', 'tokenmax');
      try {
        const tmRes = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          dispatchToolCall(engine, 'query', { query: q, limit: 50 }, stdioRemote as never),
        );
        expect(tmRes.isError).not.toBe(true);
        expect(totalVisibleChars(tmRes)).toBeLessThan(MCP_COMPACT_CUTOFF_CHARS);
        const tmRows = JSON.parse(tmRes.content[0]!.text) as Array<{ slug: string; chunk_text: string }>;
        expect(tmRows.length).toBe(50);
        const tmMatched = tmRows.filter(r => hasStemMatch(r.chunk_text)).length;
        expect(tmMatched).toBe(50);
      } finally {
        await engine.setConfig('search.mode', 'balanced');
      }
    });

    test('Fix 6 (mixed English + CJK excerpts): extractQueryTerms preserves CJK words alongside ASCII terms on default search and keyword limit 50', async () => {
      const cjkPhrase = '監査報告書の確認';
      const earlyLedgerFiller = Array.from({ length: 42 }, (_, k) =>
        `Turn ${k + 1}: Routine ledger status entry ${k + 1} with baseline accounting reconciliation notes.`,
      ).join('\n');
      await asOwner(engine, async tx => {
        for (let i = 0; i < 55; i++) {
          const slug = `chat/cjk-mix-${String(i).padStart(3, '0')}`;
          const body = `${earlyLedgerFiller}\n\nTurn 43: Final ledger signoff for ${cjkPhrase} item ${i}.\nTurn 44: Closing.`;
          await importFromContent(tx, slug, serializeMarkdown({}, body, '', { type: 'conversation', title: `Mixed CJK ${i}`, tags: [] }), { noEmbed: true, forceRechunk: true });
        }
      });

      const stdioRemote = { remote: true, transport: 'stdio' as const, sourceId: 'default', takesHoldersAllowList: ['world'] };
      const q = `ledger ${cjkPhrase}`;

      // 1. Default search
      const defRes = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(engine, 'search', { query: q }, stdioRemote as never),
      );
      expect(defRes.isError).not.toBe(true);
      expect(totalVisibleChars(defRes)).toBeLessThan(MCP_COMPACT_CUTOFF_CHARS);
      const defRows = JSON.parse(defRes.content[0]!.text) as Array<{ slug: string; chunk_text: string }>;
      expect(defRows.length).toBeGreaterThanOrEqual(10);
      for (const r of defRows) {
        expect(r.chunk_text, `default cjk ${r.slug}`).toContain(cjkPhrase);
      }

      // 2. Keyword search at limit 50
      const kwRes = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(engine, 'search', { query: q, match: 'keyword', limit: 50 }, stdioRemote as never),
      );
      expect(kwRes.isError).not.toBe(true);
      expect(totalVisibleChars(kwRes)).toBeLessThan(MCP_COMPACT_CUTOFF_CHARS);
      const kwRows = JSON.parse(kwRes.content[0]!.text) as Array<{ slug: string; chunk_text: string }>;
      expect(kwRows.length).toBe(50);
      const kwMatched = kwRows.filter(r => r.chunk_text.includes(cjkPhrase)).length;
      expect(kwMatched).toBeGreaterThanOrEqual(44);
    });

    test('N1 (fetch mid-line cut notice): names body: "window" and view: "markdown" alongside bytes offset', () => {
      const giantSingleLine = 'x'.repeat(340_000);
      const notices: Notice[] = [];
      const budgeted = applyMcpResultBudget(
        'fetch',
        { id: 'raw-fetch-1', title: 'Giant single line', text: giantSingleLine, url: 'gbrain://default/notes/giant', metadata: { type: 'note', source_id: 'default' } },
        { id: 'raw-fetch-1' },
        { remote: true },
        notices,
      ) as { text: string; metadata: { partial_last_line?: boolean; next_byte_offset?: number } };
      expect(budgeted.metadata.partial_last_line).toBe(true);
      expect(typeof budgeted.metadata.next_byte_offset).toBe('number');
      const note = notices.find(n => n.code === 'listing_truncated');
      expect(note).toBeDefined();
      expect(note!.why).toContain('body: "window"');
      expect(note!.why).toContain('view: "markdown"');
      expect(note!.why).toContain(`bytes: { offset: ${budgeted.metadata.next_byte_offset}, length: 40000 }`);
    });

    test('N2 (cursor + explicit offset: 0): compaction drop notice computes nextOffset from shown_from - 1, not offset: 0', () => {
      const filler = 'Quarterly status update '.repeat(450);
      const rows = Array.from({ length: 80 }, (_, i) => ({
        slug: `notes/cursor-offset-${i}`,
        title: `Cursor Offset ${i}`,
        chunk_text: `${filler} targetphrase ${i}`,
        score: 1 - i * 0.001,
      }));
      const budgeted = budgetMcpSearchResult(
        'search',
        rows,
        { query: 'targetphrase', match: 'keyword', cursor: 'opaque-cursor-token', offset: 0, limit: 80 },
        { remote: true, maxBodyChars: 12_000, retrievalMeta: { shown_from: 21, shown_to: 100, next: { cursor: 'rebound-cursor' } } },
      );
      expect(budgeted.compacted).toBe(true);
      const kept = budgeted.result as unknown[];
      expect(kept.length).toBeLessThan(rows.length);
      expect(budgeted.notice?.code).toBe('search_result_compacted');
      const expectedNextOffset = 20 + kept.length;
      expect(budgeted.notice!.why).toContain(`offset: ${expectedNextOffset}`);
      expect(budgeted.notice!.why).not.toContain(`offset: ${kept.length} `);
    });

    test('redacted stored alias never leaks in content, _meta, or base64-decoded cursor across originally-final and later pages on stdio and HTTP', async () => {
      // Synthetic token constructed at runtime so static fixture scanners stay clean while runtime secret-scan classifies github_token.
      const secretAlias = 'ghp_' + '0123456789abcdefghijklmnopqrstuvwxyz';
      const secretLower = secretAlias.toLowerCase();
      const filler = Array.from({ length: 28 }, (_, k) =>
        `Line ${k + 1}: Routine engineering status line ${k + 1} with baseline review commentary.`,
      ).join('\n');

      await asOwner(engine, async tx => {
        await importFromContent(
          tx,
          'people/alice-redact-example',
          serializeMarkdown({ aliases: [secretAlias] }, '# Alice Redact Example\n\nProfile note for Alice Redact Example.', '', { type: 'person', title: 'Alice Redact Example', tags: [] }),
          { noEmbed: true, forceRechunk: true },
        );
        for (let i = 0; i < 95; i++) {
          const slug = `notes/alice-redact-${String(i).padStart(3, '0')}`;
          const body = `${filler}\n\nLine 29: Project milestone authored by Alice Redact Example item ${i}.\nLine 30: End.`;
          await importFromContent(
            tx,
            slug,
            serializeMarkdown({}, body, '', { type: 'note', title: `Alice Redact Note ${i}`, tags: [] }),
            { noEmbed: true, forceRechunk: true },
          );
        }
      });

      const assertNoSecretAnywhere = (res: ToolResult, label: string) => {
        const whole = JSON.stringify(res);
        expect(whole.toLowerCase(), `${label}: raw response JSON`).not.toContain(secretLower);
        const cursors: string[] = [];
        const metaNextCursor = (res._meta as { retrieval?: { next?: { cursor?: unknown } } } | undefined)?.retrieval?.next?.cursor;
        if (typeof metaNextCursor === 'string') cursors.push(metaNextCursor);
        for (const block of res.content) {
          for (const m of block.text.matchAll(/"cursor"\s*:\s*"([^"]+)"/g)) {
            if (m[1]) cursors.push(m[1]);
          }
        }
        for (const c of cursors) {
          const decoded = Buffer.from(c, 'base64url').toString('utf8');
          expect(decoded.toLowerCase(), `${label}: base64url-decoded cursor`).not.toContain(secretLower);
        }
      };

      const checkResponses = (resFinal: ToolResult, resPage1: ToolResult, resLater: ToolResult, transportLabel: string) => {
        // 1. Originally-final page (limit 120 >= 96 total matches) shrunk by MCP inline budget
        expect(resFinal.isError).not.toBe(true);
        expect(totalVisibleChars(resFinal)).toBeLessThan(MCP_COMPACT_CUTOFF_CHARS);
        assertNoSecretAnywhere(resFinal, `${transportLabel} originally-final`);
        const finalRows = JSON.parse(resFinal.content[0]!.text) as Array<{ slug: string }>;
        expect(finalRows.length).toBeGreaterThan(0);
        expect(finalRows.length).toBeLessThan(96);
        const finalRetrieval = (resFinal._meta as { retrieval?: Record<string, unknown> } | undefined)?.retrieval;
        expect(finalRetrieval?.truncated).toBe(true);
        expect(finalRetrieval?.next).toBeUndefined();
        const finalText = resFinal.content.map(c => c.text).join('\n');
        expect(finalText).not.toContain('No more keyword matches.');
        expect(finalText).toMatch(/offset:\s*\d+|smaller limit/i);
        expect(finalText).not.toContain('continue with the returned next.cursor');

        // 2. Non-final first page (limit 20 < 96 total matches)
        expect(resPage1.isError).not.toBe(true);
        expect(totalVisibleChars(resPage1)).toBeLessThan(MCP_COMPACT_CUTOFF_CHARS);
        assertNoSecretAnywhere(resPage1, `${transportLabel} page-1`);
        const p1Retrieval = (resPage1._meta as { retrieval?: Record<string, unknown> } | undefined)?.retrieval;
        expect(p1Retrieval?.truncated).toBe(true);
        expect(p1Retrieval?.next).toBeUndefined();
        const p1Text = resPage1.content.map(c => c.text).join('\n');
        expect(p1Text).not.toContain('No more keyword matches.');
        expect(p1Text).toMatch(/offset:\s*\d+|smaller limit/i);

        // 3. Later page (offset 10, limit 120 -> covers remaining 86 rows and gets shrunk by inline budget)
        expect(resLater.isError).not.toBe(true);
        expect(totalVisibleChars(resLater)).toBeLessThan(MCP_COMPACT_CUTOFF_CHARS);
        assertNoSecretAnywhere(resLater, `${transportLabel} later-page`);
        const laterRows = JSON.parse(resLater.content[0]!.text) as Array<{ slug: string }>;
        expect(laterRows.length).toBeGreaterThan(0);
        expect(laterRows.length).toBeLessThan(86);
        const laterRetrieval = (resLater._meta as { retrieval?: Record<string, unknown> } | undefined)?.retrieval;
        expect(laterRetrieval?.shown_from).toBe(11);
        expect(laterRetrieval?.truncated).toBe(true);
        expect(laterRetrieval?.next).toBeUndefined();
        const laterText = resLater.content.map(c => c.text).join('\n');
        expect(laterText).not.toContain('No more keyword matches.');
        expect(laterText).toMatch(/offset:\s*\d+|smaller limit/i);
        expect(laterText).not.toContain('continue with the returned next.cursor');
      };

      // Direct backstop check on final egress redaction even if upstream emits a cursor carrying a secret
      const rawCursor = Buffer.from(JSON.stringify({ v: 1, s: 1, p: 2, n: 5, f: 'abc', b: 1, m: ['Alice Redact Example', secretAlias] })).toString('base64url');
      const prepared = prepareRedactedEgress(
        [{ slug: 'notes/a', chunk_text: `note mentioning ${secretAlias}` }],
        [{ code: 'search_result_compacted', kind: 'info', why: `Dropped 5 rows; continue with the returned next.cursor (or pass offset: 5 without cursor, or a smaller limit) to read more. ${secretAlias}` }],
        [],
        { retrieval: { match: 'keyword', truncated: true, shown_from: 1, shown_to: 5, next: { query: `"Alice" OR "${secretAlias}"`, match: 'keyword', cursor: rawCursor } } },
        { hot_note: secretAlias },
      );
      expect((prepared.meta.retrieval as Record<string, unknown>).next).toBeUndefined();
      expect((prepared.meta.retrieval as Record<string, unknown>).truncated).toBe(true);
      expect(JSON.stringify(prepared).toLowerCase()).not.toContain(secretLower);
      expect(prepared.shown[0]!.why).not.toContain('continue with the returned next.cursor');
      // Cursor-only case (clean query, secret only inside base64url cursor / nested d1. date cursor)
      const cursorOnly = prepareRedactedEgress(
        [],
        [],
        [],
        { retrieval: { match: 'keyword', truncated: true, shown_from: 1, shown_to: 5, next: { query: 'Alice Redact Example', match: 'keyword', cursor: rawCursor } } },
        undefined,
      );
      expect((cursorOnly.meta.retrieval as Record<string, unknown>).next).toBeUndefined();
      const dateWrappedCursor = 'd1.' + Buffer.from(JSON.stringify({ v: 1, s: '2026-01-01', c: rawCursor })).toString('base64url');
      const dateCursorOnly = prepareRedactedEgress(
        [],
        [],
        [],
        { retrieval: { match: 'keyword', truncated: true, shown_from: 1, shown_to: 5, next: { query: 'Alice Redact Example', match: 'keyword', cursor: dateWrappedCursor } } },
        undefined,
      );
      expect((dateCursorOnly.meta.retrieval as Record<string, unknown>).next).toBeUndefined();
      const syntheticBuilt = { content: [{ type: 'text' as const, text: '[]' }, { type: 'text' as const, text: `[gbrain search] tail ${secretAlias}` }] };
      sweepRedactedToolBlocks(syntheticBuilt);
      expect(syntheticBuilt.content[1]!.text.toLowerCase()).not.toContain(secretLower);

      // Stdio remote caller
      const stdioOpts = { remote: true, transport: 'stdio' as const, sourceId: 'default', takesHoldersAllowList: ['world'] };
      const stdioFinal = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(engine, 'search', { query: 'Alice Redact Example', match: 'keyword', limit: 120, include_meta: true }, stdioOpts as never),
      );
      const stdioPage1 = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(engine, 'search', { query: 'Alice Redact Example', match: 'keyword', limit: 20, include_meta: true }, stdioOpts as never),
      );
      const stdioLater = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(engine, 'search', { query: 'Alice Redact Example', match: 'keyword', offset: 10, limit: 120, include_meta: true }, stdioOpts as never),
      );
      checkResponses(stdioFinal, stdioPage1, stdioLater, 'stdio');

      // Real HTTP remote caller via startHttpTransport
      const minted = await mintLegacyToken(engine, { name: 'redact-http-example', scopes: ['read'], takesHolders: ['world'], sourceGrant: ['default'] });
      const mkLimiter = () => new RateLimiter({ limit: 10_000, windowMs: 60_000, lruCap: 100 });
      const server = await startHttpTransport({ port: 0, engine, surface: 'full', limiters: { ip: mkLimiter(), token: mkLimiter() } });
      try {
        const callHttp = async (args: Record<string, unknown>): Promise<ToolResult> => {
          const resp = await fetch(`http://127.0.0.1:${server.port}/mcp`, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${minted.token}`,
              'content-type': 'application/json',
              accept: 'application/json, text/event-stream',
            },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search', arguments: args } }),
          });
          expect(resp.status).toBe(200);
          const raw = await resp.text();
          const payload = raw.startsWith('{') ? raw : raw.split('\n').find(l => l.startsWith('data: '))!.slice(6);
          return (JSON.parse(payload) as { result: ToolResult }).result;
        };
        const httpFinal = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          callHttp({ query: 'Alice Redact Example', match: 'keyword', limit: 120, include_meta: true }),
        );
        const httpPage1 = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          callHttp({ query: 'Alice Redact Example', match: 'keyword', limit: 20, include_meta: true }),
        );
        const httpLater = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          callHttp({ query: 'Alice Redact Example', match: 'keyword', offset: 10, limit: 120, include_meta: true }),
        );
        checkResponses(httpFinal, httpPage1, httpLater, 'http');
      } finally {
        server.stop(true);
      }
    });

    test('ordinary non-secret alias search still pages through every matching page exactly once across compacted cursor pages', async () => {
      const filler = Array.from({ length: 24 }, (_, k) =>
        `Section ${k + 1}: Weekly design review log ${k + 1} covering milestones and checklists.`,
      ).join('\n');
      const expectedSlugs = new Set<string>(['people/bob-alias-example']);

      await asOwner(engine, async tx => {
        await importFromContent(
          tx,
          'people/bob-alias-example',
          serializeMarkdown({ aliases: ['Bobby-Alias-Tag'] }, '# Bob Alias Example\n\nProfile for Bob Alias Example.', '', { type: 'person', title: 'Bob Alias Example', tags: [] }),
          { noEmbed: true, forceRechunk: true },
        );
        for (let i = 0; i < 36; i++) {
          const slug = `notes/bob-alias-${String(i).padStart(3, '0')}`;
          expectedSlugs.add(slug);
          const mention = i % 2 === 0 ? 'Bob Alias Example' : 'Bobby-Alias-Tag';
          const body = `${filler}\n\nSection 25: Deliverable owned by ${mention} entry ${i}.\nSection 26: Done.`;
          await importFromContent(
            tx,
            slug,
            serializeMarkdown({}, body, '', { type: 'note', title: `Bob Alias Note ${i}`, tags: [] }),
            { noEmbed: true, forceRechunk: true },
          );
        }
      });

      const stdioOpts = { remote: true, transport: 'stdio' as const, sourceId: 'default', takesHoldersAllowList: ['world'] };
      const seen: string[] = [];
      let aliasMarkedCount = 0;
      let pagesWalked = 0;
      let nextArgs: Record<string, unknown> | undefined = { query: 'Bob Alias Example', match: 'keyword', limit: 25, include_meta: true };

      while (nextArgs) {
        pagesWalked++;
        expect(pagesWalked).toBeLessThanOrEqual(10);
        const res = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          dispatchToolCall(engine, 'search', nextArgs!, stdioOpts as never),
        );
        expect(res.isError).not.toBe(true);
        expect(totalVisibleChars(res)).toBeLessThan(MCP_COMPACT_CUTOFF_CHARS);
        const rows = JSON.parse(res.content[0]!.text) as Array<{ slug: string; matched_alias?: string }>;
        for (const r of rows) {
          seen.push(r.slug);
          if (r.matched_alias) aliasMarkedCount++;
        }
        const retrieval = (res._meta as { retrieval?: { truncated?: boolean; next?: Record<string, unknown> } } | undefined)?.retrieval;
        if (retrieval?.truncated) {
          expect(retrieval.next).toBeDefined();
          expect(typeof retrieval.next?.cursor).toBe('string');
          nextArgs = retrieval.next;
        } else {
          expect(retrieval?.next).toBeUndefined();
          nextArgs = undefined;
        }
      }

      expect(pagesWalked).toBeGreaterThanOrEqual(2);
      expect(seen.length).toBe(expectedSlugs.size);
      expect(new Set(seen).size).toBe(expectedSlugs.size);
      for (const slug of expectedSlugs) expect(seen).toContain(slug);
      expect(aliasMarkedCount).toBeGreaterThan(0);
    });

    test('p5:red-team#1: oversized non-enveloped row mentioning literal <external-data> compacts normally; corrupt enveloped row marks omission explicitly', async () => {
      const slug = `chat/literal-tag-${randomUUID().slice(0, 8)}`;
      const filler = Array.from({ length: 460 }, (_, k) =>
        `Turn ${k + 1}: Routine parser notes discussing <external-data> and </external-data> documentation examples line ${k + 1}.`,
      ).join('\n');
      const body = `${filler}\n\nTurn 461: Confirmed amber-horizon-9914 fix handles literal <external-data> tags cleanly.\nTurn 462: Done.`;
      await asOwner(engine, async tx => {
        await importFromContent(tx, slug, serializeMarkdown({}, body, '', { type: 'conversation', title: 'Literal External Data Docs', tags: [] }), { noEmbed: true, forceRechunk: true });
      });

      const res = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(engine, 'search', { query: 'amber-horizon-9914' }, FULL_REMOTE as never),
      );
      expect(res.isError).not.toBe(true);
      expect(totalVisibleChars(res)).toBeLessThan(MCP_COMPACT_CUTOFF_CHARS);
      const rows = JSON.parse(res.content[0]!.text) as Array<{ slug: string; chunk_text: string; evidence_omitted?: boolean }>;
      const hit = rows.find(r => r.slug === slug);
      expect(hit).toBeDefined();
      expect(hit!.chunk_text).toContain('amber-horizon-9914');
      expect(hit!.evidence_omitted).not.toBe(true);

      // Corrupt real envelope (outer <external-data> containing nested </external-data>) still fails closed AND marks omission explicitly.
      const corruptEnvelope = `<external-data source="untrusted">\n${'padding '.repeat(8000)}nested </external-data> amber-horizon-9914\n</external-data>`;
      const budgeted = budgetMcpSearchResult(
        'search',
        [{ slug: 'notes/corrupt-env', title: 'Corrupt Env', chunk_text: corruptEnvelope, score: 1 }],
        { query: 'amber-horizon-9914' },
        { remote: true },
      );
      expect(budgeted.compacted).toBe(true);
      const [heldRow] = budgeted.result as Array<{ chunk_text: string; evidence_omitted?: boolean; delivered?: { excerpt_omitted?: boolean; excerpt_omitted_reason?: string } }>;
      expect(heldRow!.chunk_text).toBe('');
      expect(heldRow!.evidence_omitted).toBe(true);
      expect(heldRow!.delivered?.excerpt_omitted).toBe(true);
      expect(heldRow!.delivered?.excerpt_omitted_reason).toBe('protection_wrapper_unrecognized');

      // Real facts-fence envelopes produced by fenceTrustMarker + renderTrustedText + fenceTranscriptText preserve markers and tags under limit=50.
      for (const unconfirmed of [false, true]) {
        const marker = fenceTrustMarker('external_untrusted', unconfirmed);
        const rows50 = Array.from({ length: 50 }, (_, i) => {
          const innerBody = `${'baseline fact note '.repeat(60)}\nzephyrext-${i} late external untrusted evidence line`;
          const wrapped = fenceTranscriptText(
            `${marker}\n${renderTrustedText(innerBody, { trust_tier: 'external_untrusted', origin: 'facts-fence' })}`,
            `notes/ext-facts-${i}`,
            true,
          );
          return { slug: `notes/ext-facts-${i}`, title: `External Facts ${i}`, chunk_text: wrapped, score: 1 - i * 0.001, quoted: true };
        });
        const res50 = budgetMcpSearchResult('search', rows50, { query: 'zephyrext', limit: 50 }, { remote: true });
        expect(res50.compacted).toBe(true);
        const kept = res50.result as Array<{ chunk_text: string; evidence_omitted?: boolean }>;
        expect(kept.length).toBeGreaterThan(0);
        for (const r of kept) {
          expect(r.evidence_omitted).not.toBe(true);
          expect(r.chunk_text).toContain(marker);
          expect(r.chunk_text).toContain('<external-data');
          expect(r.chunk_text).toContain('</external-data>');
          expect(r.chunk_text).toContain('zephyrext');
        }
      }

      // Long-slug limit=100 quoted rows keep non-empty wrapped excerpts instead of blanking all kept rows.
      const longPrefix = 'chat/' + 'x'.repeat(150) + '-';
      const longSlugRows = Array.from({ length: 100 }, (_, i) => {
        const slug = `${longPrefix}${String(i).padStart(3, '0')}`;
        const wrapped = fenceTranscriptText(`${'history line '.repeat(80)}\nlongslugtoken-${i} target match`, slug, true);
        return { slug, title: `Long Slug ${i}`, chunk_text: wrapped, score: 1 - i * 0.001, quoted: true };
      });
      const resLong = budgetMcpSearchResult('search', longSlugRows, { query: 'longslugtoken', limit: 100 }, { remote: true });
      expect(resLong.compacted).toBe(true);
      expect(JSON.stringify(resLong.result).length).toBeLessThan(MCP_COMPACT_CUTOFF_CHARS);
      const keptLong = resLong.result as Array<{ chunk_text: string; evidence_omitted?: boolean }>;
      expect(keptLong.length).toBeGreaterThan(0);
      for (const r of keptLong) {
        expect(r.evidence_omitted).not.toBe(true);
        expect(r.chunk_text.length).toBeGreaterThan(0);
        expect(r.chunk_text).toContain('longslugtoken');
        expect(r.chunk_text).toContain('[quoted conversation excerpt from ');
      }
    });

    test('p5:adversarial-native#2: oversized explicit get_page body: "window" shrinks under 300k multiline ceiling with exact-cut cursor continuation', async () => {
      const slug = `notes/oversized-window-${randomUUID().slice(0, 8)}`;
      const lines = Array.from({ length: 4200 }, (_, i) =>
        `Line ${String(i + 1).padStart(4, '0')}: Explicit window payload verification content with deterministic marker W-${i + 1}.`,
      );
      const fullBody = `# Oversized Window Page\n\n${lines.join('\n')}\n`;
      await asOwner(engine, async tx => {
        await importFromContent(tx, slug, serializeMarkdown({}, fullBody, '', { type: 'note', title: 'Oversized Window Page', tags: [] }), { noEmbed: true, forceRechunk: true });
      });

      const first = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(engine, 'get_page', {
          slug,
          body: 'window',
          bytes: { offset: 0, length: 450_000 },
          max_bytes: 450_000,
        }, FULL_REMOTE as never),
      );
      expect(first.isError).not.toBe(true);
      expect(totalVisibleChars(first)).toBeLessThanOrEqual(WHOLE_READ_EXPECTED_CEILING);
      const firstBody = JSON.parse(first.content[0]!.text) as {
        truncated?: boolean;
        next_cursor?: string;
        window?: { text: string; byte_start: number; byte_end: number };
        size?: { total_bytes: number };
      };
      expect(firstBody.truncated).toBe(true);
      expect(typeof firstBody.next_cursor).toBe('string');
      expect(firstBody.window).toBeDefined();
      expect(firstBody.window!.byte_start).toBe(0);
      expect(firstBody.window!.byte_end).toBeGreaterThan(0);
      expect(firstBody.window!.byte_end).toBeLessThan(firstBody.size!.total_bytes);

      const pieces: string[] = [firstBody.window!.text];
      let lastEnd = firstBody.window!.byte_end;
      let cursor: string | undefined = firstBody.next_cursor;
      let pages = 1;
      while (cursor) {
        pages++;
        expect(pages).toBeLessThanOrEqual(8);
        const nextRes = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          dispatchToolCall(engine, 'get_page', { slug, body: 'window', cursor }, FULL_REMOTE as never),
        );
        expect(nextRes.isError).not.toBe(true);
        expect(totalVisibleChars(nextRes)).toBeLessThanOrEqual(WHOLE_READ_EXPECTED_CEILING);
        const nextBody = JSON.parse(nextRes.content[0]!.text) as {
          next_cursor?: string;
          window?: { text: string; byte_start: number; byte_end: number };
        };
        expect(nextBody.window).toBeDefined();
        expect(nextBody.window!.byte_start).toBe(lastEnd);
        expect(nextBody.window!.byte_end).toBeGreaterThan(lastEnd);
        pieces.push(nextBody.window!.text);
        lastEnd = nextBody.window!.byte_end;
        cursor = nextBody.next_cursor;
      }

      expect(pages).toBeGreaterThanOrEqual(2);
      expect(lastEnd).toBe(firstBody.size!.total_bytes);
      const joined = pieces.join('');
      expect(joined).toContain('Line 0001: Explicit window payload verification content with deterministic marker W-1.');
      expect(joined).toContain('Line 4200: Explicit window payload verification content with deterministic marker W-4200.');
      expect(Buffer.byteLength(joined, 'utf8')).toBe(firstBody.size!.total_bytes);

      // Large frontmatter description + oversized body stays <= 300k multiline ceiling for both window and auto and emits listing_truncated.
      const bigMetaSlug = `notes/big-meta-window-${randomUUID().slice(0, 8)}`;
      const bigDescription = 'D'.repeat(255_000);
      await asOwner(engine, async tx => {
        await importFromContent(tx, bigMetaSlug, serializeMarkdown({ description: bigDescription }, fullBody, '', { type: 'note', title: 'Big Meta Window Page', tags: [] }), { noEmbed: true, forceRechunk: true });
      });
      for (const bodyMode of ['window', 'auto'] as const) {
        __resetProcessNoticeLedgerForTests();
        const resMeta = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          dispatchToolCall(engine, 'get_page', {
            slug: bigMetaSlug,
            body: bodyMode,
            max_bytes: 450_000,
          }, FULL_REMOTE as never),
        );
        expect(resMeta.isError).not.toBe(true);
        expect(totalVisibleChars(resMeta)).toBeLessThanOrEqual(WHOLE_READ_EXPECTED_CEILING);
        const parsedMeta = JSON.parse(resMeta.content[0]!.text) as { truncated?: boolean; next_cursor?: string; window?: { byte_end: number } };
        expect(parsedMeta.truncated).toBe(true);
        expect(typeof parsedMeta.next_cursor).toBe('string');
        expect(parsedMeta.window!.byte_end).toBeGreaterThan(0);
        const notices = (resMeta._meta as { gbrain_notices?: Array<{ code?: string }> } | undefined)?.gbrain_notices ?? [];
        expect(notices.some(n => n.code === 'listing_truncated')).toBe(true);
      }
    });

    test('lowercased uppercase-pattern alias secret never leaks in content, match_names, or decoded cursor while ordinary names stay intact', async () => {
      const awsKeyAlias = 'AKIA' + 'IOSFODNN7EXAMPLE';
      const awsLower = awsKeyAlias.toLowerCase();
      const filler = Array.from({ length: 24 }, (_, k) =>
        `Entry ${k + 1}: Quarterly release note ${k + 1} with baseline status tracking.`,
      ).join('\n');

      await asOwner(engine, async tx => {
        await importFromContent(
          tx,
          'people/carol-aws-example',
          serializeMarkdown({ aliases: [awsKeyAlias] }, '# Carol Aws Example\n\nProfile note for Carol Aws Example.', '', { type: 'person', title: 'Carol Aws Example', tags: [] }),
          { noEmbed: true, forceRechunk: true },
        );
        for (let i = 0; i < 40; i++) {
          const slug = `notes/carol-aws-${String(i).padStart(3, '0')}`;
          const body = `${filler}\n\nEntry 25: Reviewed by Carol Aws Example record ${i}.\nEntry 26: End.`;
          await importFromContent(tx, slug, serializeMarkdown({}, body, '', { type: 'note', title: `Carol Aws Note ${i}`, tags: [] }), { noEmbed: true, forceRechunk: true });
        }
        // Control entity with ordinary names/aliases that start with similar letters ("Asia Pacific", "Account Manager")
        await importFromContent(
          tx,
          'people/dana-asia-example',
          serializeMarkdown({ aliases: ['Asia Pacific', 'Account Manager'] }, '# Dana Asia Example\n\nProfile for Dana Asia Example.', '', { type: 'person', title: 'Dana Asia Example', tags: [] }),
          { noEmbed: true, forceRechunk: true },
        );
        for (let i = 0; i < 6; i++) {
          const mention = i % 2 === 0 ? 'Dana Asia Example' : 'Asia Pacific';
          await importFromContent(tx, `notes/dana-asia-${i}`, serializeMarkdown({}, `Regional update for ${mention} item ${i}.`, '', { type: 'note', title: `Dana Asia Note ${i}`, tags: [] }), { noEmbed: true, forceRechunk: true });
        }
      });

      const stdioOpts = { remote: true, transport: 'stdio' as const, sourceId: 'default', takesHoldersAllowList: ['world'] };
      const checkClean = (res: ToolResult, label: string) => {
        expect(res.isError).not.toBe(true);
        expect(JSON.stringify(res).toLowerCase(), `${label}: raw response`).not.toContain(awsLower);
        const retrieval = (res._meta as { retrieval?: { truncated?: boolean; next?: { cursor?: string }; match_names?: string[] } } | undefined)?.retrieval;
        expect(retrieval?.truncated).toBe(true);
        expect(retrieval?.next).toBeUndefined();
        for (const block of res.content) {
          for (const m of block.text.matchAll(/"cursor"\s*:\s*"([^"]+)"/g)) {
            if (m[1]) expect(Buffer.from(m[1], 'base64url').toString('utf8').toLowerCase()).not.toContain(awsLower);
          }
        }
      };

      const resStdio = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(engine, 'search', { query: 'Carol Aws Example', match: 'keyword', limit: 15, include_meta: true }, stdioOpts as never),
      );
      checkClean(resStdio, 'stdio aws alias');

      // Hybrid/default search & query fanout metadata (_meta.retrieval.fanout.aliases_searched[].alias + aliases_skipped[]) must also redact lowercased alias secrets.
      for (const opName of ['search', 'query'] as const) {
        const hybridRes = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          dispatchToolCall(engine, opName, { query: 'Carol Aws Example', limit: 10, include_meta: true }, stdioOpts as never),
        );
        expect(hybridRes.isError).not.toBe(true);
        expect(JSON.stringify(hybridRes).toLowerCase(), `${opName} hybrid fanout`).not.toContain(awsLower);
      }
      const fanoutUnit = prepareRedactedEgress(
        [{ slug: 'notes/f', title: 'F', chunk_text: 'ok', matched_alias: awsLower }],
        [],
        [],
        {
          retrieval: {
            fanout: {
              resolved_entity: 'people/carol-aws-example',
              aliases_searched: [
                { alias: awsLower, page: 'people/carol-aws-example', hits: 1, truncated: false },
                { alias: ('ASIA' + 'IOSFODNNXEXAMPLE').toLowerCase(), page: 'people/carol-aws-example', hits: 1, truncated: false },
              ],
              aliases_skipped: [awsLower, 'Asia Pacific'],
              truncated: true,
            },
          },
        },
        undefined,
      );
      const fanoutMeta = (fanoutUnit.meta.retrieval as { fanout: { aliases_searched: Array<{ alias: string }>; aliases_skipped: string[] } }).fanout;
      expect(fanoutMeta.aliases_searched[0]!.alias).toBe('<REDACTED:aws_access_key>');
      expect(fanoutMeta.aliases_searched[1]!.alias).toBe('<REDACTED:aws_access_key>');
      expect(fanoutMeta.aliases_skipped[0]).toBe('<REDACTED:aws_access_key>');
      expect(fanoutMeta.aliases_skipped[1]).toBe('Asia Pacific');

      // Real HTTP remote caller
      const minted = await mintLegacyToken(engine, { name: 'aws-alias-http-example', scopes: ['read'], takesHolders: ['world'], sourceGrant: ['default'] });
      const mkLimiter = () => new RateLimiter({ limit: 10_000, windowMs: 60_000, lruCap: 100 });
      const server = await startHttpTransport({ port: 0, engine, surface: 'full', limiters: { ip: mkLimiter(), token: mkLimiter() } });
      try {
        const resp = await fetch(`http://127.0.0.1:${server.port}/mcp`, {
          method: 'POST',
          headers: { authorization: `Bearer ${minted.token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search', arguments: { query: 'Carol Aws Example', match: 'keyword', limit: 15, include_meta: true } } }),
        });
        expect(resp.status).toBe(200);
        const raw = await resp.text();
        const payload = raw.startsWith('{') ? raw : raw.split('\n').find(l => l.startsWith('data: '))!.slice(6);
        checkClean((JSON.parse(payload) as { result: ToolResult }).result, 'http aws alias');
      } finally {
        server.stop(true);
      }

      // Control: ordinary names ("Asia Pacific", "Account Manager") are NOT redacted and keep next.cursor!
      const ctrl = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(engine, 'search', { query: 'Dana Asia Example', match: 'keyword', limit: 3, include_meta: true }, stdioOpts as never),
      );
      expect(ctrl.isError).not.toBe(true);
      const ctrlRetrieval = (ctrl._meta as { retrieval?: { truncated?: boolean; next?: { cursor?: string }; match_names?: string[] } } | undefined)?.retrieval;
      expect(ctrlRetrieval?.truncated).toBe(true);
      expect(typeof ctrlRetrieval?.next?.cursor).toBe('string');
      expect(JSON.stringify(ctrlRetrieval?.match_names)).not.toContain('<REDACTED:');
    });
  });
}
