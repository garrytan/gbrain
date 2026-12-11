/**
 * GST-5938: list_pages / search / catalog tool results in prior turns must NOT
 * suppress proactive retrieval pointers for unopened pages.
 *
 * Protects:
 * - Turn 1 list_pages / find_pages / search / query / resolve_slugs tool results
 *   (OpenClaw toolResult, OpenAI role:'tool', Anthropic user tool_result blocks,
 *   MCP-prefixed tool names, and unnamed/bash catalog JSON/TSV output) do not
 *   suppress Turn 2 proactive pointers to unopened pages.
 * - Once a page is genuinely opened via get_page or entity (or already injected
 *   as a proactive pointer / assistant reference), proactive pointers ARE
 *   suppressed on the next turn.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { serializeMarkdown } from '../src/core/markdown.ts';
import { getPriorContextText, isCatalogToolPayload, isPartialPagePayload } from '../src/core/context/prior-context.ts';
import { createGBrainContextEngine } from '../src/core/context-engine.ts';
import { PROACTIVE_CANONICAL_COMPLETENESS_CUE, resolveEntitiesToPointers } from '../src/core/context/retrieval-reflex.ts';
import { PROACTIVE_CONTEXT_VERIFICATION_CUE } from '../src/core/context/turn-context-envelope.ts';
import { TurnTailCoordinator } from '../src/core/context/turn-tail.ts';
import { formatFindPages } from '../src/cli/format-page-lookup.ts';
import { asOwner } from './helpers/owner-tier.ts';

const TARGET_SLUG = 'reference/calibration-ledger';
const TARGET_TITLE = 'Calibration Ledger';
const LIST_PAGES_JSON = JSON.stringify([
  { slug: 'people/alice-example', type: 'person', title: 'Alice Example', updated_at: '2026-12-01' },
  { slug: TARGET_SLUG, type: 'reference', title: TARGET_TITLE, updated_at: '2026-12-08' },
]);
const GET_PAGE_JSON = JSON.stringify({
  slug: TARGET_SLUG,
  title: TARGET_TITLE,
  type: 'reference',
  compiled_truth: 'Calibration Ledger tracks score floors and drift thresholds across evaluation runs.',
});

let engine: PGLiteEngine;
let tmpDir: string;

function makeContextEngine() {
  return createGBrainContextEngine({
    workspaceDir: tmpDir,
    contextFolding: false,
    resolveEntities: (candidates, opts) =>
      resolveEntitiesToPointers(engine, 'default', candidates, {
        priorContextText: opts?.priorContextText,
        maxPointers: opts?.maxPointers,
        suppression: opts?.suppression,
      }),
  });
}

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), 'gbrain-ce-gst5938-'));
  mkdirSync(join(tmpDir, 'memory'), { recursive: true });
  writeFileSync(join(tmpDir, 'memory', 'heartbeat-state.json'), JSON.stringify({ userAwake: true }));

  engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite' } as never);
  await engine.initSchema();
  await asOwner(engine, async tx => {
    await importFromContent(
      tx,
      TARGET_SLUG,
      serializeMarkdown(
        {},
        '# Calibration Ledger\n\nCalibration Ledger records score floors, baseline variance, and drift thresholds for every evaluation lane.',
        '',
        { type: 'reference', title: TARGET_TITLE, tags: ['eval', 'calibration'] },
      ),
      { noEmbed: true, forceRechunk: true },
    );
  });
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('GST-5938: catalog tool results do not suppress proactive pointers to unopened pages', () => {
  test('Turn 1 list_pages toolResult does NOT suppress Turn 2 proactive pointer; get_page DOES suppress it', async () => {
    const ce = makeContextEngine();

    // Turn 2 after Turn 1 ran list_pages({ limit: 100, sort: "slug" }) — page NOT opened yet.
    const afterList = await ce.assemble({
      sessionId: 'gst5938-list-vs-get',
      messages: [
        { role: 'user', content: 'List what notes we have in the workspace.' },
        { role: 'assistant', content: [{ type: 'toolCall', id: 'tc1', name: 'list_pages', arguments: { limit: 100, sort: 'slug' } }] },
        { role: 'toolResult', toolCallId: 'tc1', toolName: 'list_pages', content: [{ type: 'text', text: LIST_PAGES_JSON }] },
        { role: 'assistant', content: 'The brain contains 2 pages across people and reference.' },
        { role: 'user', content: 'What thresholds are in the Calibration Ledger?' },
      ],
    });
    expect(afterList.systemPromptAddition ?? '').toContain(TARGET_SLUG);

    // Turn 3 after Turn 2 genuinely opened the page with get_page — pointer MUST now be suppressed.
    const afterGet = await ce.assemble({
      sessionId: 'gst5938-list-vs-get',
      messages: [
        { role: 'user', content: 'List what notes we have in the workspace.' },
        { role: 'assistant', content: [{ type: 'toolCall', id: 'tc1', name: 'list_pages', arguments: { limit: 100, sort: 'slug' } }] },
        { role: 'toolResult', toolCallId: 'tc1', toolName: 'list_pages', content: [{ type: 'text', text: LIST_PAGES_JSON }] },
        { role: 'assistant', content: 'The brain contains 2 pages across people and reference.' },
        { role: 'user', content: 'What thresholds are in the Calibration Ledger?' },
        { role: 'assistant', content: [{ type: 'toolCall', id: 'tc2', name: 'get_page', arguments: { slug: TARGET_SLUG } }] },
        { role: 'toolResult', toolCallId: 'tc2', toolName: 'get_page', content: [{ type: 'text', text: GET_PAGE_JSON }] },
        { role: 'assistant', content: 'The thresholds cover score floors and drift thresholds.' },
        { role: 'user', content: 'Can we double-check the Calibration Ledger again?' },
      ],
    });
    expect(afterGet.systemPromptAddition ?? '').not.toContain(TARGET_SLUG);
  });

  test('other catalog/search tools, MCP-prefixed names, OpenAI role:tool, Anthropic tool_result, and unnamed catalog JSON/TSV do not suppress', async () => {
    const ce = makeContextEngine();

    const catalogCases: Array<{ label: string; prior: Array<{ role: string; content: unknown; [key: string]: unknown }> }> = [
      {
        label: 'MCP-prefixed mcp__gbrain__list_pages',
        prior: [
          { role: 'toolResult', toolCallId: 'c1', toolName: 'mcp__gbrain__list_pages', content: LIST_PAGES_JSON },
        ],
      },
      {
        label: 'find_pages / search / query / resolve_slugs',
        prior: [
          { role: 'toolResult', toolCallId: 'c2', toolName: 'find_pages', content: JSON.stringify({ matches: [{ slug: TARGET_SLUG, title: TARGET_TITLE }] }) },
          { role: 'toolResult', toolCallId: 'c3', toolName: 'search', content: JSON.stringify([{ slug: TARGET_SLUG, title: TARGET_TITLE, chunk: 'snippet' }]) },
          { role: 'toolResult', toolCallId: 'c4', toolName: 'query', content: JSON.stringify([{ slug: TARGET_SLUG, title: TARGET_TITLE, chunk_text: 'snippet' }]) },
          { role: 'toolResult', toolCallId: 'c5', toolName: 'resolve_slugs', content: JSON.stringify({ resolved: [{ slug: TARGET_SLUG }] }) },
        ],
      },
      {
        label: 'OpenAI role:tool resolved via assistant tool_calls',
        prior: [
          { role: 'assistant', content: null, tool_calls: [{ id: 'oa1', type: 'function', function: { name: 'gbrain_list_pages', arguments: '{}' } }] },
          { role: 'tool', tool_call_id: 'oa1', content: LIST_PAGES_JSON },
        ],
      },
      {
        label: 'Anthropic user tool_result for list_pages',
        prior: [
          { role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'list_pages', input: { limit: 100 } }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: LIST_PAGES_JSON }] },
        ],
      },
      {
        label: 'unnamed toolResult carrying list_pages TSV output',
        prior: [
          { role: 'toolResult', toolCallId: 'sh1', toolName: 'bash', content: `people/alice-example\tperson\t2026-12-01\tAlice Example\n${TARGET_SLUG}\treference\t2026-12-08\t${TARGET_TITLE}\n` },
        ],
      },
      {
        label: 'unnamed toolResult carrying catalog JSON array without page body',
        prior: [
          { role: 'toolResult', toolCallId: 'sh2', content: LIST_PAGES_JSON },
        ],
      },
      {
        label: 'bash toolResult carrying real formatFindPages 5-column TSV output (dated + undated)',
        prior: [
          {
            role: 'toolResult',
            toolCallId: 'sh3',
            toolName: 'bash',
            content: formatFindPages({
              complete: true,
              total: 2,
              limit: 50,
              pages: [
                { slug: 'people/alice-example', source_id: 'default', type: 'person', updated_at: null, title: 'Alice Example' },
                { slug: TARGET_SLUG, source_id: 'default', type: 'reference', updated_at: '2026-12-08T00:00:00Z', title: TARGET_TITLE },
              ],
            }),
          },
        ],
      },
      {
        label: 'bash toolResult carrying truncated formatFindPages output with [find] stderr header',
        prior: [
          {
            role: 'toolResult',
            toolCallId: 'sh4',
            toolName: 'bash',
            content: `[find] showing 2 of 50 matches (--limit 2); narrow the pattern, add --type or --source, or raise --limit.\n` + formatFindPages({
              complete: true,
              total: 2,
              limit: 2,
              pages: [
                { slug: 'people/alice-example', source_id: 'default', type: 'person', updated_at: null, title: 'Alice Example' },
                { slug: TARGET_SLUG, source_id: 'default', type: 'reference', updated_at: '2026-12-08T00:00:00Z', title: TARGET_TITLE },
              ],
            }),
          },
        ],
      },
      {
        label: 'Anthropic user tool_result for non-page tool (whois) does not gain new suppression',
        prior: [
          { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_whois', name: 'whois', input: { query: 'Calibration' } }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_whois', content: `Matched slug: ${TARGET_SLUG}` }] },
        ],
      },
      {
        label: 'Anthropic user tool_result for entity_timeline carrying top-level entity + citation slug does not suppress unopened cited page',
        prior: [
          { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_timeline', name: 'entity_timeline', input: { slug: 'people/alice-example' } }] },
          {
            role: 'user',
            content: [{
              type: 'tool_result',
              tool_use_id: 'tu_timeline',
              content: JSON.stringify({
                protocol_version: 1,
                slug: 'people/alice-example',
                found: true,
                entity: { slug: 'people/alice-example', title: 'Alice Example' },
                events: [{ date: '2026-12-08', citation: TARGET_SLUG, summary: 'Updated thresholds.' }],
              }),
            }],
          },
        ],
      },
    ];

    for (const c of catalogCases) {
      const res = await ce.assemble({
        sessionId: `gst5938-${c.label}`,
        messages: [
          { role: 'user', content: 'Browse workspace pages.' },
          ...c.prior,
          { role: 'assistant', content: 'Done browsing.' },
          { role: 'user', content: 'Check the Calibration Ledger for me.' },
        ],
      });
      expect(res.systemPromptAddition, `case failed: ${c.label}`).toContain(TARGET_SLUG);
    }
  });

  test('Anthropic tool_result for get_page and OpenClaw entity toolResult DO suppress', async () => {
    const ce = makeContextEngine();

    const anthropicGet = await ce.assemble({
      sessionId: 'gst5938-anthropic-get',
      messages: [
        { role: 'user', content: 'Open the Calibration Ledger.' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_get', name: 'get_page', input: { slug: TARGET_SLUG } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_get', content: GET_PAGE_JSON }] },
        { role: 'assistant', content: 'Opened it.' },
        { role: 'user', content: 'What else is in the Calibration Ledger?' },
      ],
    });
    expect(anthropicGet.systemPromptAddition ?? '').not.toContain(TARGET_SLUG);

    const entityRead = await ce.assemble({
      sessionId: 'gst5938-entity-read',
      messages: [
        { role: 'user', content: 'Look up Calibration Ledger.' },
        { role: 'toolResult', toolCallId: 'ent1', toolName: 'entity', content: JSON.stringify({ entity: { slug: TARGET_SLUG, title: TARGET_TITLE }, facts: [] }) },
        { role: 'assistant', content: 'Looked it up.' },
        { role: 'user', content: 'Summarize Calibration Ledger.' },
      ],
    });
    expect(entityRead.systemPromptAddition ?? '').not.toContain(TARGET_SLUG);

    // Anthropic Bash tool_result carrying opened-page JSON (`gbrain get ... --json`) or frontmatter markdown suppresses.
    const anthropicBashJson = await ce.assemble({
      sessionId: 'gst5938-anthropic-bash-json',
      messages: [
        { role: 'user', content: 'Open the Calibration Ledger via shell.' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_bash_json', name: 'Bash', input: { command: `gbrain get ${TARGET_SLUG} --json` } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_bash_json', content: GET_PAGE_JSON }] },
        { role: 'assistant', content: 'Opened via JSON.' },
        { role: 'user', content: 'What else is in the Calibration Ledger?' },
      ],
    });
    expect(anthropicBashJson.systemPromptAddition ?? '').not.toContain(TARGET_SLUG);

    const anthropicBashMd = await ce.assemble({
      sessionId: 'gst5938-anthropic-bash-md',
      messages: [
        { role: 'user', content: 'Open the Calibration Ledger markdown.' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_bash_md', name: 'Bash', input: { command: `gbrain get ${TARGET_SLUG}` } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_bash_md', content: `---\ntitle: ${TARGET_TITLE}\ntype: reference\n---\n# ${TARGET_TITLE}\n\nSlug: ${TARGET_SLUG}` }] },
        { role: 'assistant', content: 'Opened via markdown.' },
        { role: 'user', content: 'What else is in the Calibration Ledger?' },
      ],
    });
    expect(anthropicBashMd.systemPromptAddition ?? '').not.toContain(TARGET_SLUG);
  });

  test('prior assistant mention / already-injected proactive pointer still suppresses', async () => {
    const ce = makeContextEngine();
    const res = await ce.assemble({
      sessionId: 'gst5938-prior-pointer',
      messages: [
        { role: 'user', content: 'Tell me about the ledger.' },
        { role: 'assistant', content: `Relevant page already checked: ${TARGET_SLUG}.` },
        { role: 'user', content: 'And what about Calibration Ledger thresholds?' },
      ],
    });
    expect(res.systemPromptAddition ?? '').not.toContain(TARGET_SLUG);
  });

  test('unnamed tool results with single-newline, CRLF, space-joined, or multi-block [gbrain ...] trailers still classify accurately (GST-6162)', async () => {
    const notice = '[gbrain notice freshness kind=info]\nwhy: 1 page pending sync.\nnext: report';
    const degraded = '[gbrain degraded: fts_only] Keyword fallback active.';

    // Direct parser checks for single-\n, \r\n, and space-joined MCP trailers.
    expect(isCatalogToolPayload(`${LIST_PAGES_JSON}\n${notice}`)).toBe(true);
    expect(isCatalogToolPayload(`${LIST_PAGES_JSON}\r\n${notice}`)).toBe(true);
    expect(isCatalogToolPayload(`${LIST_PAGES_JSON} ${notice}`)).toBe(true);
    expect(isCatalogToolPayload(`${LIST_PAGES_JSON} ${notice} ${degraded}`)).toBe(true);
    expect(isCatalogToolPayload(`{"pages":${LIST_PAGES_JSON}}\n${notice}`)).toBe(true);
    expect(isCatalogToolPayload(`{"pages":${LIST_PAGES_JSON}} ${degraded}`)).toBe(true);

    // Opened page mentioning [gbrain notice ...] inside JSON content must NOT be misclassified as catalog.
    const pageWithNoticeInside = JSON.stringify({
      slug: TARGET_SLUG,
      title: 'How [gbrain notice foo] works',
      compiled_truth: 'Notes on [gbrain notice bar] and Calibration Ledger.',
    });
    expect(isCatalogToolPayload(pageWithNoticeInside)).toBe(false);
    expect(isCatalogToolPayload(`${pageWithNoticeInside} ${notice}`)).toBe(false);

    const ce = makeContextEngine();
    const unnamedCatalogCases: Array<{ label: string; prior: Array<{ role: string; content: unknown; [k: string]: unknown }> }> = [
      {
        label: 'unnamed role:tool with single-newline [gbrain notice]',
        prior: [{ role: 'tool', tool_call_id: 'u1', content: `${LIST_PAGES_JSON}\n${notice}` }],
      },
      {
        label: 'unnamed role:tool with CRLF [gbrain notice]',
        prior: [{ role: 'tool', tool_call_id: 'u2', content: `${LIST_PAGES_JSON}\r\n${notice}` }],
      },
      {
        label: 'unnamed role:tool with space-joined [gbrain notice]',
        prior: [{ role: 'tool', tool_call_id: 'u3', content: `${LIST_PAGES_JSON} ${notice}` }],
      },
      {
        label: 'unnamed toolResult with multi-block MCP content array [json, notice]',
        prior: [
          {
            role: 'toolResult',
            toolCallId: 'u4',
            content: [
              { type: 'text', text: LIST_PAGES_JSON },
              { type: 'text', text: notice },
            ],
          },
        ],
      },
      {
        label: 'unnamed toolResult with multi-block MCP content array (inline single-newline + separate degraded block)',
        prior: [
          {
            role: 'toolResult',
            toolCallId: 'u5',
            content: [
              { type: 'text', text: `${LIST_PAGES_JSON}\n${notice}` },
              { type: 'text', text: degraded },
            ],
          },
        ],
      },
      {
        label: 'unnamed role:tool wrapper object with space-joined notice',
        prior: [{ role: 'tool', tool_call_id: 'u6', content: `{"pages":${LIST_PAGES_JSON}} ${notice}` }],
      },
    ];

    for (const c of unnamedCatalogCases) {
      const res = await ce.assemble({
        sessionId: `gst6162-${c.label}`,
        messages: [
          { role: 'user', content: 'Browse workspace pages.' },
          ...c.prior,
          { role: 'assistant', content: 'Done browsing.' },
          { role: 'user', content: 'Check the Calibration Ledger for me.' },
        ],
      });
      expect(res.systemPromptAddition, `catalog case suppressed pointer: ${c.label}`).toContain(TARGET_SLUG);
    }

    // Unnamed Anthropic tool_result blocks carrying genuinely opened get_page payloads
    // with single-newline, space-joined, or multi-block [gbrain ...] trailers MUST still suppress.
    const openedCases: Array<{ label: string; content: unknown }> = [
      { label: 'single-newline trailer', content: `${GET_PAGE_JSON}\n${notice}` },
      { label: 'CRLF trailer', content: `${GET_PAGE_JSON}\r\n${notice}` },
      { label: 'space-joined trailer', content: `${GET_PAGE_JSON} ${notice}` },
      { label: 'multi-block MCP array [json, notice]', content: [{ type: 'text', text: GET_PAGE_JSON }, { type: 'text', text: notice }] },
      { label: 'page mentioning [gbrain notice] in body + trailing notice', content: `${pageWithNoticeInside} ${notice}` },
    ];

    for (const c of openedCases) {
      const res = await ce.assemble({
        sessionId: `gst6162-opened-${c.label}`,
        messages: [
          { role: 'user', content: 'Open the Calibration Ledger.' },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: `tu_open_${c.label}`, content: c.content }] },
          { role: 'assistant', content: 'Opened.' },
          { role: 'user', content: 'What else is in the Calibration Ledger?' },
        ],
      });
      expect(res.systemPromptAddition ?? '', `opened case failed to suppress: ${c.label}`).not.toContain(TARGET_SLUG);
    }
  });

  test('trailer stripping stays linear on long blank-line, space, and repeated notice-prefix runs without backtracking', () => {
    const manyNewlines = `header${'\n'.repeat(50_000)}footer`;
    const manySpaces = `{${' '.repeat(50_000)}not-json`;
    const repeatedNotices = `log ${' [gbrain notice x]'.repeat(30_000)} tail`;
    const t0 = performance.now();
    const out1 = getPriorContextText([
      { role: 'toolResult', toolCallId: 'perf1', content: manyNewlines },
      { role: 'user', content: 'next turn' },
    ]);
    const out2 = getPriorContextText([
      { role: 'toolResult', toolCallId: 'perf2', content: manySpaces },
      { role: 'user', content: 'next turn' },
    ]);
    const out3 = getPriorContextText([
      { role: 'toolResult', toolCallId: 'perf3', content: repeatedNotices },
      { role: 'user', content: 'next turn' },
    ]);
    const elapsedMs = performance.now() - t0;
    expect(out1).toContain('footer');
    expect(out2).toContain('not-json');
    expect(out3).toContain('tail');
    expect(elapsedMs).toBeLessThan(250);
  });

  test('shell TSV catalog output with leading notice or space-joined multiline notice still classifies as catalog', async () => {
    const ce = makeContextEngine();
    const tsv = `${TARGET_SLUG}\tproject\t2026-04-01\tCalibration Ledger\nother/page\tconcept\t2026-03-01\tOther`;
    const notice = '[gbrain notice stale_index kind=info]\nwhy: index is behind by 1 file';
    const cases = [
      { label: 'leading multiline notice before TSV (merged stderr+stdout)', content: `${notice}\n\n${tsv}` },
      { label: 'leading single-line notice before TSV', content: `[gbrain degraded: keyword_only]\n${tsv}` },
      { label: 'space-joined multiline notice after TSV', content: `${tsv} ${notice}` },
    ];
    for (const c of cases) {
      expect(isCatalogToolPayload(c.content), `isCatalogToolPayload false: ${c.label}`).toBe(true);
      const res = await ce.assemble({
        sessionId: `gst6162-tsv-${c.label}`,
        messages: [
          { role: 'user', content: 'List workspace pages.' },
          { role: 'toolResult', toolCallId: `tsv_${c.label}`, toolName: 'bash', content: c.content },
          { role: 'assistant', content: 'Listed.' },
          { role: 'user', content: 'Check the Calibration Ledger for me.' },
        ],
      });
      expect(res.systemPromptAddition, `TSV catalog case suppressed pointer: ${c.label}`).toContain(TARGET_SLUG);
    }
  });

  test('partial/filtered get_page reads (grep, section, lines, bytes, around_chunk_id, cursor, outline, window, #line=) do NOT suppress full-page proactive pointers (GST-6257)', async () => {
    const ce = makeContextEngine();
    const notice = '[gbrain notice freshness kind=info]\nwhy: 1 page pending sync.';

    const grepJson = JSON.stringify({
      slug: TARGET_SLUG,
      title: TARGET_TITLE,
      body: 'grep',
      grep: { term: 'score floors', context: 1, total_matches: 1, returned_matches: 1, omitted_matches: 0, blocks: [{ line_start: 4, line_end: 6, match_starts: [5], text: 'score floors' }] },
      chars: 12,
      truncated: false,
    });
    const sectionJson = JSON.stringify({
      slug: TARGET_SLUG,
      title: TARGET_TITLE,
      body: 'section',
      section: { heading: 'Thresholds', level: 2, heading_path: ['Thresholds'], line_start: 10, line_end: 18, text: '## Thresholds\nfloor 0.9' },
      chars: 23,
      truncated: false,
    });
    const windowJson = JSON.stringify({
      slug: TARGET_SLUG,
      title: TARGET_TITLE,
      body: 'window',
      window: { line_start: 1, line_end: 20, byte_start: 0, byte_end: 400, text: 'partial window' },
      chars: 14,
      truncated: true,
      next_cursor: 'gpw1.abc',
    });
    const autoTruncatedOutlineJson = JSON.stringify({
      slug: TARGET_SLUG,
      title: TARGET_TITLE,
      body: 'outline',
      outline: { total_entries: 12, entries: [{ heading: 'Overview', level: 1, line_start: 1, line_end: 20 }] },
      window: { line_start: 1, line_end: 20, byte_start: 0, byte_end: 16000, text: 'first window' },
      truncated: true,
      auto_reason: 'over_inline_bytes',
    });
    const noneJson = JSON.stringify({
      slug: TARGET_SLUG,
      title: TARGET_TITLE,
      body: 'none',
      truncated: true,
    });
    const fetchWindowedJson = JSON.stringify({
      id: TARGET_SLUG,
      title: TARGET_TITLE,
      text: 'first window of large page',
      url: `gbrain://default/${TARGET_SLUG}`,
      metadata: { revision: 'r1', truncated: true, total_bytes: 400000, next_id: 'next-anchor' },
    });

    const partialCases: Array<{ label: string; prior: Array<{ role: string; content: unknown; [k: string]: unknown }> }> = [
      {
        label: 'OpenClaw get_page with grep arg',
        prior: [
          { role: 'assistant', content: [{ type: 'toolCall', id: 'p_grep', name: 'get_page', arguments: { slug: TARGET_SLUG, grep: 'score floors' } }] },
          { role: 'toolResult', toolCallId: 'p_grep', toolName: 'get_page', content: [{ type: 'text', text: grepJson }] },
        ],
      },
      {
        label: 'MCP-prefixed get_page with section arg',
        prior: [
          { role: 'assistant', content: [{ type: 'toolCall', id: 'p_sec', name: 'mcp__gbrain__get_page', arguments: { slug: TARGET_SLUG, section: 'Thresholds' } }] },
          { role: 'toolResult', toolCallId: 'p_sec', toolName: 'mcp__gbrain__get_page', content: sectionJson },
        ],
      },
      {
        label: 'OpenAI role:tool get_page with JSON-string lines arg',
        prior: [
          { role: 'assistant', content: null, tool_calls: [{ id: 'p_lines', type: 'function', function: { name: 'gbrain_get_page', arguments: JSON.stringify({ slug: TARGET_SLUG, lines: { from: 1, count: 20 } }) } }] },
          { role: 'tool', tool_call_id: 'p_lines', content: windowJson },
        ],
      },
      {
        label: 'Anthropic tool_use get_page with around_chunk_id arg',
        prior: [
          { role: 'assistant', content: [{ type: 'tool_use', id: 'p_chunk', name: 'get_page', input: { slug: TARGET_SLUG, around_chunk_id: 42 } }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'p_chunk', content: windowJson }] },
        ],
      },
      {
        label: 'OpenClaw get_page with bytes arg',
        prior: [
          { role: 'assistant', content: [{ type: 'toolCall', id: 'p_bytes', name: 'get_page', arguments: { slug: TARGET_SLUG, bytes: { offset: 0, length: 400 } } }] },
          { role: 'toolResult', toolCallId: 'p_bytes', toolName: 'get_page', content: windowJson },
        ],
      },
      {
        label: 'OpenClaw get_page with cursor arg',
        prior: [
          { role: 'assistant', content: [{ type: 'toolCall', id: 'p_cur', name: 'get_page', arguments: { slug: TARGET_SLUG, cursor: 'gpw1.abc' } }] },
          { role: 'toolResult', toolCallId: 'p_cur', toolName: 'get_page', content: windowJson },
        ],
      },
      {
        label: 'OpenClaw get_page with slug#line= anchor',
        prior: [
          { role: 'assistant', content: [{ type: 'toolCall', id: 'p_anchor', name: 'get_page', arguments: { slug: `${TARGET_SLUG}#line=10-20` } }] },
          { role: 'toolResult', toolCallId: 'p_anchor', toolName: 'get_page', content: windowJson },
        ],
      },
      {
        label: 'OpenClaw get_page body:auto auto-truncated to outline+window',
        prior: [
          { role: 'assistant', content: [{ type: 'toolCall', id: 'p_auto', name: 'get_page', arguments: { slug: TARGET_SLUG } }] },
          { role: 'toolResult', toolCallId: 'p_auto', toolName: 'get_page', content: autoTruncatedOutlineJson },
        ],
      },
      {
        label: 'OpenClaw get_page body:none metadata read',
        prior: [
          { role: 'assistant', content: [{ type: 'toolCall', id: 'p_none', name: 'get_page', arguments: { slug: TARGET_SLUG, body: 'none' } }] },
          { role: 'toolResult', toolCallId: 'p_none', toolName: 'get_page', content: noneJson },
        ],
      },
      {
        label: 'orphaned get_page grep result with single-newline notice trailer (no prior toolCall)',
        prior: [
          { role: 'toolResult', toolCallId: 'p_orphan_grep', toolName: 'get_page', content: `${grepJson}\n${notice}` },
        ],
      },
      {
        label: 'orphaned get_page section result with space-joined notice trailer',
        prior: [
          { role: 'tool', tool_call_id: 'p_orphan_sec', name: 'get_page', content: `${sectionJson} ${notice}` },
        ],
      },
      {
        label: 'windowed fetch result (metadata.truncated: true)',
        prior: [
          { role: 'assistant', content: [{ type: 'toolCall', id: 'p_fetch', name: 'fetch', arguments: { id: TARGET_SLUG } }] },
          { role: 'toolResult', toolCallId: 'p_fetch', toolName: 'fetch', content: fetchWindowedJson },
        ],
      },
      {
        label: 'bash gbrain get --grep CLI call',
        prior: [
          { role: 'assistant', content: [{ type: 'tool_use', id: 'p_sh_grep', name: 'bash', input: { command: `gbrain get ${TARGET_SLUG} --grep "score floors"` } }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'p_sh_grep', content: `[gbrain] grep "score floors": 1 matching paragraph, 45 chars.\n-- lines 4-6 (match at 5)\n${TARGET_SLUG}: score floors` }] },
        ],
      },
      {
        label: 'bash gbrain get --section CLI call (OpenClaw toolResult)',
        prior: [
          { role: 'assistant', content: [{ type: 'toolCall', id: 'p_sh_sec', name: 'bash', arguments: { command: `gbrain get ${TARGET_SLUG} --section Thresholds` } }] },
          { role: 'toolResult', toolCallId: 'p_sh_sec', toolName: 'bash', content: `## Thresholds\nSee ${TARGET_SLUG} floor 0.9` },
        ],
      },
      {
        label: 'unnamed toolResult carrying CLI partial stderr note',
        prior: [
          { role: 'toolResult', toolCallId: 'p_sh_partial', content: `[gbrain] partial page: bytes 0-400 of 300000 bytes (lines 1-20).\n${TARGET_SLUG} excerpt` },
        ],
      },
      {
        label: 'errored get_page toolResult (isError: true)',
        prior: [
          { role: 'assistant', content: [{ type: 'toolCall', id: 'p_err', name: 'get_page', arguments: { slug: TARGET_SLUG } }] },
          { role: 'toolResult', toolCallId: 'p_err', toolName: 'get_page', isError: true, content: `page_not_found: ${TARGET_SLUG}` },
        ],
      },
      {
        label: 'foreign mcp__kv__get returning catalog listing (toolResult)',
        prior: [
          { role: 'assistant', content: [{ type: 'toolCall', id: 'p_kv_get', name: 'mcp__kv__get', arguments: { key: 'index' } }] },
          { role: 'toolResult', toolCallId: 'p_kv_get', toolName: 'mcp__kv__get', content: JSON.stringify({ pages: [{ slug: TARGET_SLUG, title: TARGET_TITLE }] }) },
        ],
      },
      {
        label: 'foreign mcp__kv__get returning catalog listing (Anthropic tool_result block)',
        prior: [
          { role: 'assistant', content: [{ type: 'tool_use', id: 'p_kv_blk', name: 'mcp__kv__get', input: { key: 'index' } }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'p_kv_blk', content: JSON.stringify({ pages: [{ slug: TARGET_SLUG, title: TARGET_TITLE }] }) }] },
        ],
      },
      {
        label: 'get_page known_as_of returning segmented body_ref without body',
        prior: [
          { role: 'assistant', content: [{ type: 'toolCall', id: 'p_ka_seg', name: 'get_page', arguments: { slug: TARGET_SLUG, known_as_of: '2026-06-01T00:00:00Z' } }] },
          { role: 'toolResult', toolCallId: 'p_ka_seg', toolName: 'get_page', content: JSON.stringify({ slug: TARGET_SLUG, title: TARGET_TITLE, body: 'segmented', body_ref: { total_bytes: 250000 } }) },
        ],
      },
      {
        label: 'get_page known_as_of returning oversized inline body_ref without compiled_truth',
        prior: [
          { role: 'assistant', content: [{ type: 'toolCall', id: 'p_ka_big', name: 'get_page', arguments: { slug: TARGET_SLUG, known_as_of: '2026-06-01T00:00:00Z' } }] },
          { role: 'toolResult', toolCallId: 'p_ka_big', toolName: 'get_page', content: JSON.stringify({ slug: TARGET_SLUG, title: TARGET_TITLE, body: 'inline', body_ref: { total_bytes: 250000 } }) },
        ],
      },
      {
        label: 'get_page known_as_of returning quarantined unavailable interval',
        prior: [
          { role: 'assistant', content: [{ type: 'toolCall', id: 'p_ka_quar', name: 'get_page', arguments: { slug: TARGET_SLUG, known_as_of: '2026-06-01T00:00:00Z' } }] },
          { role: 'toolResult', toolCallId: 'p_ka_quar', toolName: 'get_page', content: JSON.stringify({ slug: TARGET_SLUG, title: TARGET_TITLE, body: 'unavailable', quarantined: { body_omitted: true } }) },
        ],
      },
      {
        label: 'get_page known_as_of metadata-only response (body: live without compiled_truth)',
        prior: [
          { role: 'assistant', content: [{ type: 'toolCall', id: 'p_ka_live', name: 'get_page', arguments: { slug: TARGET_SLUG, known_as_of: '2026-06-01T00:00:00Z' } }] },
          { role: 'toolResult', toolCallId: 'p_ka_live', toolName: 'get_page', content: JSON.stringify({ slug: TARGET_SLUG, title: TARGET_TITLE, body: 'live' }) },
        ],
      },
      {
        label: 'get_page known_as_of metadata-only response (body: version without compiled_truth, args stripped)',
        prior: [
          { role: 'toolResult', toolCallId: 'p_ka_ver', toolName: 'get_page', content: JSON.stringify({ slug: TARGET_SLUG, title: TARGET_TITLE, body: 'version' }) },
        ],
      },
      {
        label: 'shell gbrain get --json host-clipped unparseable JSON retaining slug',
        prior: [
          { role: 'assistant', content: [{ type: 'toolCall', id: 'p_sh_clip', name: 'bash', arguments: { command: `gbrain get ${TARGET_SLUG} --json` } }] },
          { role: 'toolResult', toolCallId: 'p_sh_clip', toolName: 'bash', content: `{"slug":"${TARGET_SLUG}","title":"${TARGET_TITLE}","compiled_truth":"clipped mid-output...` },
        ],
      },
      {
        label: 'shell gbrain get piped into head -5 (clipped stdout with YAML frontmatter)',
        prior: [
          { role: 'assistant', content: [{ type: 'toolCall', id: 'p_sh_pipe', name: 'bash', arguments: { command: `gbrain get ${TARGET_SLUG} | head -5` } }] },
          { role: 'toolResult', toolCallId: 'p_sh_pipe', toolName: 'bash', content: `---\ntitle: ${TARGET_TITLE}\n---\nfirst lines` },
        ],
      },
      {
        label: 'compound shell command gbrain list && kubectl get (TSV catalog must not match gbrain get)',
        prior: [
          { role: 'assistant', content: [{ type: 'toolCall', id: 'p_sh_comp', name: 'bash', arguments: { command: 'gbrain list && kubectl get pods' } }] },
          { role: 'toolResult', toolCallId: 'p_sh_comp', toolName: 'bash', content: `${TARGET_SLUG}\treference\t2026-04-01\t${TARGET_TITLE}` },
        ],
      },
      {
        label: 'shell gbrain get --json piped into jq -r .slug (bare slug stdout has no page body)',
        prior: [
          { role: 'assistant', content: [{ type: 'toolCall', id: 'p_sh_jq', name: 'bash', arguments: { command: `gbrain get ${TARGET_SLUG} --json | jq -r .slug` } }] },
          { role: 'toolResult', toolCallId: 'p_sh_jq', toolName: 'bash', content: TARGET_SLUG },
        ],
      },
      {
        label: 'global-flag-first shell gbrain --brain work get piped into head -5',
        prior: [
          { role: 'assistant', content: [{ type: 'toolCall', id: 'p_sh_bf', name: 'bash', arguments: { command: `gbrain --brain work get ${TARGET_SLUG} | head -5` } }] },
          { role: 'toolResult', toolCallId: 'p_sh_bf', toolName: 'bash', content: `---\ntitle: ${TARGET_TITLE}\n---\nfirst lines` },
        ],
      },
      {
        label: 'compound shell command where a LATER gbrain get is partial (full first && partial second)',
        prior: [
          { role: 'assistant', content: [{ type: 'toolCall', id: 'p_sh_mix', name: 'bash', arguments: { command: `gbrain get notes/other && gbrain get ${TARGET_SLUG} --section Thresholds` } }] },
          { role: 'toolResult', toolCallId: 'p_sh_mix', toolName: 'bash', content: `---\ntitle: Other\n---\nOther body\n[gbrain] section Thresholds: lines 1-2\n## Thresholds\nfloor 0.9 for ${TARGET_SLUG}` },
        ],
      },
      {
        label: 'fetch returning quarantined empty body (metadata.quarantined.body_omitted)',
        prior: [
          { role: 'assistant', content: [{ type: 'toolCall', id: 'p_f_quar', name: 'fetch', arguments: { id: TARGET_SLUG } }] },
          { role: 'toolResult', toolCallId: 'p_f_quar', toolName: 'fetch', content: JSON.stringify({ id: TARGET_SLUG, title: TARGET_TITLE, text: '', url: `gbrain://default/${TARGET_SLUG}`, metadata: { revision: 'r1', quarantined: { body_omitted: true } } }) },
        ],
      },
      {
        label: 'host-clipped unparseable get_page JSON retaining slug',
        prior: [
          { role: 'assistant', content: [{ type: 'toolCall', id: 'p_clip', name: 'get_page', arguments: { slug: TARGET_SLUG } }] },
          { role: 'toolResult', toolCallId: 'p_clip', toolName: 'get_page', content: `{"slug":"${TARGET_SLUG}","title":"${TARGET_TITLE}","compiled_truth":"truncated mid-string...` },
        ],
      },
    ];

    for (const c of partialCases) {
      const res = await ce.assemble({
        sessionId: `gst6257-partial-${c.label}`,
        messages: [
          { role: 'user', content: 'Check one threshold.' },
          ...c.prior,
          { role: 'assistant', content: 'Checked one snippet.' },
          { role: 'user', content: 'Give me the full Calibration Ledger details.' },
        ],
      });
      expect(res.systemPromptAddition, `partial read suppressed pointer: ${c.label}`).toContain(TARGET_SLUG);
    }

    // Partial read on Turn 1 followed by genuine full get_page on Turn 2 MUST suppress on Turn 3.
    const afterPartialThenFull = await ce.assemble({
      sessionId: 'gst6257-partial-then-full',
      messages: [
        { role: 'user', content: 'Grep the ledger.' },
        { role: 'assistant', content: [{ type: 'toolCall', id: 't1', name: 'get_page', arguments: { slug: TARGET_SLUG, grep: 'score' } }] },
        { role: 'toolResult', toolCallId: 't1', toolName: 'get_page', content: grepJson },
        { role: 'assistant', content: 'Found a match.' },
        { role: 'user', content: 'Now read the full Calibration Ledger.' },
        { role: 'assistant', content: [{ type: 'toolCall', id: 't2', name: 'get_page', arguments: { slug: TARGET_SLUG } }] },
        { role: 'toolResult', toolCallId: 't2', toolName: 'get_page', content: GET_PAGE_JSON },
        { role: 'assistant', content: 'Read the full ledger.' },
        { role: 'user', content: 'Anything else in Calibration Ledger?' },
      ],
    });
    expect(afterPartialThenFull.systemPromptAddition ?? '').not.toContain(TARGET_SLUG);

    // Genuine full get_page whose body mentions CLI partial markers MUST still suppress.
    const fullPageMentioningPartialMarkers = JSON.stringify({
      slug: TARGET_SLUG,
      title: TARGET_TITLE,
      type: 'reference',
      compiled_truth: 'Docs note: [gbrain] grep "foo" and [gbrain] partial page: bytes 0-10 and "body": "grep" are CLI outputs.',
    });
    const afterFullWithDocStrings = await ce.assemble({
      sessionId: 'gst6257-full-with-doc-strings',
      messages: [
        { role: 'user', content: 'Open the Calibration Ledger.' },
        { role: 'assistant', content: [{ type: 'toolCall', id: 't3', name: 'get_page', arguments: { slug: TARGET_SLUG } }] },
        { role: 'toolResult', toolCallId: 't3', toolName: 'get_page', content: `${fullPageMentioningPartialMarkers}\n${notice}` },
        { role: 'assistant', content: 'Done.' },
        { role: 'user', content: 'Re-check Calibration Ledger.' },
      ],
    });
    expect(afterFullWithDocStrings.systemPromptAddition ?? '').not.toContain(TARGET_SLUG);

    // Genuine complete fetch response MUST suppress.
    const fullFetchJson = JSON.stringify({
      id: TARGET_SLUG,
      title: TARGET_TITLE,
      text: '# Calibration Ledger\nFull page body with score floors.',
      url: `gbrain://default/${TARGET_SLUG}`,
      metadata: { revision: 'r1', type: 'reference', source_id: 'default' },
    });
    const afterFullFetch = await ce.assemble({
      sessionId: 'gst6257-full-fetch',
      messages: [
        { role: 'user', content: 'Fetch the Calibration Ledger.' },
        { role: 'assistant', content: [{ type: 'toolCall', id: 'tf1', name: 'fetch', arguments: { id: TARGET_SLUG } }] },
        { role: 'toolResult', toolCallId: 'tf1', toolName: 'fetch', content: fullFetchJson },
        { role: 'assistant', content: 'Fetched.' },
        { role: 'user', content: 'Re-check Calibration Ledger.' },
      ],
    });
    expect(afterFullFetch.systemPromptAddition ?? '').not.toContain(TARGET_SLUG);

    // Literal slug containing #line= returning full compiled_truth MUST suppress (test/line-anchors.test.ts).
    const literalLineSlug = 'notes/literal#line=10';
    const literalFullJson = JSON.stringify({
      slug: literalLineSlug,
      title: 'Literal Line Page',
      type: 'note',
      compiled_truth: 'Full body of literal slug page.',
    });
    const literalPriorText = getPriorContextText([
      { role: 'user', content: 'Read the literal page.' },
      { role: 'assistant', content: [{ type: 'toolCall', id: 'tl1', name: 'get_page', arguments: { slug: literalLineSlug } }] },
      { role: 'toolResult', toolCallId: 'tl1', toolName: 'get_page', content: literalFullJson },
      { role: 'user', content: 'Follow-up on literal page.' },
    ]);
    expect(literalPriorText).toContain(literalLineSlug);

    // Shell CLI gbrain get on literal #line= slug returning matching full JSON MUST also suppress.
    const shellLiteralPriorText = getPriorContextText([
      { role: 'user', content: 'Read the literal page via CLI.' },
      { role: 'assistant', content: [{ type: 'toolCall', id: 'tls1', name: 'bash', arguments: { command: `gbrain get '${literalLineSlug}' --json` } }] },
      { role: 'toolResult', toolCallId: 'tls1', toolName: 'bash', content: literalFullJson },
      { role: 'user', content: 'Follow-up.' },
    ]);
    expect(shellLiteralPriorText).toContain(literalLineSlug);

    // Shell CLI gbrain get with merged stderr status banner ([gbrain] revision / valid_time) + full Markdown MUST suppress.
    const cliBannerFullMd = `[gbrain] revision rev-42 (2026-04-01)\n[gbrain] valid_time 2026-04-01\n---\ntitle: ${TARGET_TITLE}\n---\n# ${TARGET_TITLE}\nFull body of ${TARGET_SLUG}.`;
    const afterCliBanner = await ce.assemble({
      sessionId: 'gst6257-cli-banner-full',
      messages: [
        { role: 'user', content: 'Read full Calibration Ledger via CLI.' },
        { role: 'assistant', content: [{ type: 'toolCall', id: 'cb1', name: 'bash', arguments: { command: `gbrain get ${TARGET_SLUG} --include-content` } }] },
        { role: 'toolResult', toolCallId: 'cb1', toolName: 'bash', content: cliBannerFullMd },
        { role: 'assistant', content: 'Read.' },
        { role: 'user', content: 'Check Calibration Ledger again.' },
      ],
    });
    expect(afterCliBanner.systemPromptAddition ?? '').not.toContain(TARGET_SLUG);

    // Shell CLI gbrain get with leading [outside guest ...] banner before full YAML frontmatter MUST suppress.
    const cliGuestFullMd = `[outside guest: read-only]\n---\ntitle: ${TARGET_TITLE}\n---\n# ${TARGET_TITLE}\nFull body of ${TARGET_SLUG}.`;
    const afterCliGuest = await ce.assemble({
      sessionId: 'gst6257-cli-guest-full',
      messages: [
        { role: 'user', content: 'Read Calibration Ledger as guest.' },
        { role: 'assistant', content: [{ type: 'toolCall', id: 'cg1', name: 'bash', arguments: { command: `gbrain get ${TARGET_SLUG}` } }] },
        { role: 'toolResult', toolCallId: 'cg1', toolName: 'bash', content: cliGuestFullMd },
        { role: 'assistant', content: 'Read.' },
        { role: 'user', content: 'Check Calibration Ledger again.' },
      ],
    });
    expect(afterCliGuest.systemPromptAddition ?? '').not.toContain(TARGET_SLUG);

    // Compound shell command where a LATER unrelated segment uses a pipe MUST NOT mark the full gbrain get as clipped.
    const afterFullPlusLaterPipe = await ce.assemble({
      sessionId: 'gst6257-full-plus-later-pipe',
      messages: [
        { role: 'user', content: 'Read Calibration Ledger and inspect files.' },
        { role: 'assistant', content: [{ type: 'toolCall', id: 'lp1', name: 'bash', arguments: { command: `gbrain get ${TARGET_SLUG} --json && ls | grep md` } }] },
        { role: 'toolResult', toolCallId: 'lp1', toolName: 'bash', content: GET_PAGE_JSON },
        { role: 'assistant', content: 'Done.' },
        { role: 'user', content: 'Check Calibration Ledger again.' },
      ],
    });
    expect(afterFullPlusLaterPipe.systemPromptAddition ?? '').not.toContain(TARGET_SLUG);

    // known_as_of read that set aside grep/lines (set_aside.ignored) and returned the full recorded page MUST suppress.
    const knownAsOfFullJson = JSON.stringify({
      slug: TARGET_SLUG,
      title: TARGET_TITLE,
      body: 'live',
      compiled_truth: 'Full recorded page at known_as_of.',
      set_aside: { ignored: ['grep'], note: 'Read the whole page as recorded at known_as_of.' },
    });
    const afterKnownAsOfSetAside = await ce.assemble({
      sessionId: 'gst6257-known-as-of-set-aside',
      messages: [
        { role: 'user', content: 'Read historical Calibration Ledger.' },
        { role: 'assistant', content: [{ type: 'toolCall', id: 'ka1', name: 'get_page', arguments: { slug: TARGET_SLUG, known_as_of: '2026-06-01T00:00:00Z', grep: 'score' } }] },
        { role: 'toolResult', toolCallId: 'ka1', toolName: 'get_page', content: knownAsOfFullJson },
        { role: 'assistant', content: 'Read full historical page.' },
        { role: 'user', content: 'Check Calibration Ledger again.' },
      ],
    });
    expect(afterKnownAsOfSetAside.systemPromptAddition ?? '').not.toContain(TARGET_SLUG);

    // get_page with harmless outline_from: 0 returning full compiled_truth MUST suppress.
    const afterOutlineZero = await ce.assemble({
      sessionId: 'gst6257-outline-from-zero',
      messages: [
        { role: 'user', content: 'Read Calibration Ledger.' },
        { role: 'assistant', content: [{ type: 'toolCall', id: 'oz1', name: 'get_page', arguments: { slug: TARGET_SLUG, outline_from: 0 } }] },
        { role: 'toolResult', toolCallId: 'oz1', toolName: 'get_page', content: GET_PAGE_JSON },
        { role: 'assistant', content: 'Read.' },
        { role: 'user', content: 'Re-check Calibration Ledger.' },
      ],
    });
    expect(afterOutlineZero.systemPromptAddition ?? '').not.toContain(TARGET_SLUG);

    // Non-gbrain tool outputs and non-page shell JSON containing generic fields like line_start/truncated/next_cursor are NOT dropped.
    const foreignCodeToolText = getPriorContextText([
      { role: 'user', content: 'Search local code.' },
      { role: 'assistant', content: [{ type: 'toolCall', id: 'fc1', name: 'code_search', arguments: { q: 'ledger' } }] },
      { role: 'toolResult', toolCallId: 'fc1', toolName: 'code_search', content: JSON.stringify({ line_start: 10, truncated: true, snippet: TARGET_SLUG }) },
      { role: 'assistant', content: [{ type: 'toolCall', id: 'sh1', name: 'bash', arguments: { command: 'gh api /repos/acme/app/issues' } }] },
      { role: 'toolResult', toolCallId: 'sh1', toolName: 'bash', content: JSON.stringify({ next_cursor: 'cur_2', truncated: true, note: 'other-marker' }) },
      { role: 'user', content: 'Follow-up.' },
    ]);
    expect(foreignCodeToolText).toContain(TARGET_SLUG);
    expect(foreignCodeToolText).toContain('other-marker');

    // Direct isPartialPagePayload unit checks + linear-time check
    expect(isPartialPagePayload(grepJson)).toBe(true);
    expect(isPartialPagePayload(`${grepJson}\n${notice}`)).toBe(true);
    expect(isPartialPagePayload(`${sectionJson} ${notice}`)).toBe(true);
    expect(isPartialPagePayload(windowJson)).toBe(true);
    expect(isPartialPagePayload(autoTruncatedOutlineJson)).toBe(true);
    expect(isPartialPagePayload(noneJson)).toBe(true);
    expect(isPartialPagePayload(fetchWindowedJson)).toBe(true);
    expect(isPartialPagePayload(`[gbrain] grep "x": 1 matching paragraph, 10 chars.\n-- lines 1-2 (match at 1)\nfoo`)).toBe(true);
    expect(isPartialPagePayload(`## Active\nfoo\n[gbrain] section Active: lines 1-2, 10 chars.`)).toBe(true);
    expect(isPartialPagePayload(GET_PAGE_JSON)).toBe(false);
    expect(isPartialPagePayload(fullPageMentioningPartialMarkers)).toBe(false);
    expect(isPartialPagePayload(`---\ntitle: ${TARGET_TITLE}\n---\n# ${TARGET_TITLE}\nBody`)).toBe(false);

    // End-to-end tail_ephemeral: partial get_page(grep) on Turn 1 preserves full-page
    // proactive pointer + completeness cue in Turn 2 dynamicTail with byte-identical frozen prefix.
    const coordinator = new TurnTailCoordinator({ initialMode: 'model_request' });
    const tailCe = createGBrainContextEngine({
      workspaceDir: tmpDir,
      promptCacheMode: 'tail_ephemeral',
      tailCoordinator: coordinator,
      contextFolding: false,
      resolveEntities: (candidates, opts) =>
        resolveEntitiesToPointers(engine, 'default', candidates, {
          priorContextText: opts?.priorContextText,
          maxPointers: opts?.maxPointers,
          suppression: opts?.suppression,
        }),
    });
    const turn2Res = await tailCe.assemble({
      sessionId: 'gst6257-tail-ephemeral',
      turnId: 'turn-2',
      messages: [
        { role: 'user', content: 'Check one score floor.' },
        { role: 'assistant', content: [{ type: 'toolCall', id: 'te1', name: 'get_page', arguments: { slug: TARGET_SLUG, grep: 'score floors' } }] },
        { role: 'toolResult', toolCallId: 'te1', toolName: 'get_page', content: grepJson },
        { role: 'assistant', content: 'Checked one snippet.' },
        { role: 'user', content: 'Give me the full Calibration Ledger details.' },
      ],
    });
    expect(turn2Res.systemPromptAddition ?? '').not.toContain(TARGET_SLUG);
    expect(turn2Res.systemPromptAddition ?? '').not.toContain(PROACTIVE_CANONICAL_COMPLETENESS_CUE);
    const turn2Tail = coordinator.resolveForModelRequest({ sessionId: 'gst6257-tail-ephemeral', turnId: 'turn-2' });
    expect(turn2Tail).toBeTruthy();
    expect(turn2Tail).toContain(TARGET_SLUG);
    expect(turn2Tail).toContain(PROACTIVE_CANONICAL_COMPLETENESS_CUE);
    expect(turn2Tail!.split(PROACTIVE_CANONICAL_COMPLETENESS_CUE)).toHaveLength(2);
    expect(turn2Tail).toContain(PROACTIVE_CONTEXT_VERIFICATION_CUE);
    expect(turn2Tail!.split(PROACTIVE_CONTEXT_VERIFICATION_CUE)).toHaveLength(2);
    coordinator.markModelRequestDelivered({ sessionId: 'gst6257-tail-ephemeral' });

    // After genuine full get_page on Turn 2, Turn 3 keeps the exact frozen prefix and suppresses the pointer.
    const turn3Res = await tailCe.assemble({
      sessionId: 'gst6257-tail-ephemeral',
      turnId: 'turn-3',
      messages: [
        { role: 'user', content: 'Check one score floor.' },
        { role: 'assistant', content: [{ type: 'toolCall', id: 'te1', name: 'get_page', arguments: { slug: TARGET_SLUG, grep: 'score floors' } }] },
        { role: 'toolResult', toolCallId: 'te1', toolName: 'get_page', content: grepJson },
        { role: 'assistant', content: 'Checked one snippet.' },
        { role: 'user', content: 'Give me the full Calibration Ledger details.' },
        { role: 'assistant', content: [{ type: 'toolCall', id: 'te2', name: 'get_page', arguments: { slug: TARGET_SLUG } }] },
        { role: 'toolResult', toolCallId: 'te2', toolName: 'get_page', content: GET_PAGE_JSON },
        { role: 'assistant', content: 'Here is the complete ledger.' },
        { role: 'user', content: 'Double-check Calibration Ledger again.' },
      ],
    });
    expect(turn3Res.systemPromptAddition).toBe(turn2Res.systemPromptAddition);
    const turn3Tail = coordinator.resolveForModelRequest({ sessionId: 'gst6257-tail-ephemeral', turnId: 'turn-3' });
    expect(turn3Tail ?? '').not.toContain(TARGET_SLUG);
  });
});
