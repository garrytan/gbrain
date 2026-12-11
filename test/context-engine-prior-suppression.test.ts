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
import { getPriorContextText } from '../src/core/context/prior-context.ts';
import { createGBrainContextEngine } from '../src/core/context-engine.ts';
import { resolveEntitiesToPointers } from '../src/core/context/retrieval-reflex.ts';
import { formatFindPages } from '../src/cli/format-page-lookup.ts';
import { isCatalogToolPayload } from '../src/core/context/prior-context.ts';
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
});
