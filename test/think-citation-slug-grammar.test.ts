/**
 * think reads `[slug]` and `[slug#row]` markers out of the answer: as the citations when the model leaves the
 * structured `citations` field empty (CITATIONS_REGEX_FALLBACK), and to cross-check the structured list (#4376).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  1. Contract: every slug validatePageSlug accepts (#3417: letters and numbers in any script; `.` and `_` that the
 *     sync slugifier keeps, as in `notes/v1.0.0` and `people/my_file_name`; colon-separated parts) is recognized
 *     inside a marker, so a fallback answer keeps its citations and a structured citation whose marker is in the
 *     answer draws no CITATIONS_STRUCTURED_NOT_INLINE warning. Bracketed prose that is no slug still is no citation.
 *  2. Regression: the marker regex still had the pre-#3417 shape `[a-z0-9][a-z0-9-]*`, so `[people/张伟]`,
 *     `[notes/v1.0.0]` and `[notes/q3_review#2]` were dropped from a fallback answer's citations, and each such
 *     structured citation was reported as missing from the answer. Fails on master.
 *  3. Existing coverage: think-pipeline's cite-render tests and cite-render-closure use ASCII hyphen slugs only.
 *  4. Seam: `parseInlineCitations` / `resolveCitations`, and `runThink` with a stub client on a PGLite brain.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runThink, type ThinkLLMClient } from '../src/core/think/index.ts';
import { parseInlineCitations, resolveCitations } from '../src/core/think/cite-render.ts';
import { __setEmbedTransportForTests } from '../src/core/ai/gateway.ts';
import { importFromContent } from '../src/core/import-file.ts';

const SLUGS = ['people/张伟', 'notes/v1.0.0', 'notes/q3_review', 'people/josé-garcía', 'calendar:event-42', 'notes/_index'];

function stubClient(payload: unknown): ThinkLLMClient {
  return {
    create: async () => ({
      id: 'msg_slug_grammar', type: 'message', role: 'assistant', model: 'stub', stop_reason: 'end_turn', stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, server_tool_use: null, service_tier: null },
      content: [{ type: 'text', text: JSON.stringify(payload) }],
    }),
  };
}

describe('parseInlineCitations reads every slug validatePageSlug accepts', () => {
  test('slugs in other scripts, with dots, underscores or colon parts, as pages and as takes', () => {
    const cites = parseInlineCitations(`Approved [people/张伟], shipped [notes/v1.0.0#2], reviewed [notes/q3_review], `
      + `owned by [people/josé-garcía#1], scheduled [calendar:event-42] and indexed [notes/_index].`);
    expect(cites.map((c) => [c.page_slug, c.row_num])).toEqual([
      ['people/张伟', null], ['notes/v1.0.0', 2], ['notes/q3_review', null], ['people/josé-garcía', 1], ['calendar:event-42', null], ['notes/_index', null],
    ]);
  });

  test('bracketed prose that is no slug is still no citation', () => {
    expect(parseInlineCitations('See [the appendix], [../etc/passwd], [.hidden], [a/b c] and [notes//x].')).toEqual([]);
  });

  test('a structured citation whose marker is in the answer draws no closure warning', () => {
    const r = resolveCitations(SLUGS.map((page_slug) => ({ page_slug, row_num: null })), `Cited ${SLUGS.map((s) => `[${s}]`).join(' ')}.`);
    expect(r.warnings).toEqual([]);
    expect(r.citations.map((c) => c.page_slug)).toEqual(SLUGS);
  });
});

describe('runThink keeps a fallback answer\'s citations of such slugs', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => {
    __setEmbedTransportForTests(() => { throw new Error('keyword-only test'); });
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    for (const slug of SLUGS) {
      const imported = await importFromContent(engine, slug, `---\ntitle: ${slug}\ntype: note\n---\n\nThe Acme Example renewal was approved in the review.\n`,
        { noEmbed: true, sourceId: 'default' });
      expect([slug, imported.status]).toEqual([slug, 'imported']);
    }
  }, 60_000);
  afterAll(async () => { __setEmbedTransportForTests(null); await engine.disconnect(); });

  test('inline markers only: every cited page is a citation, none is outside the gather', async () => {
    const result = await runThink(engine, {
      question: 'Was the Acme Example renewal approved?',
      client: stubClient({ answer: `Approved ${SLUGS.map((s) => `[${s}]`).join(' ')}.`, citations: [], gaps: [] }),
    });
    expect(result.warnings).toContain('CITATIONS_REGEX_FALLBACK');
    expect(result.citations.map((c) => c.page_slug).sort()).toEqual([...SLUGS].sort());
    expect(result.citations.every((c) => c.source_id === 'default')).toBe(true);
    expect(result.warnings.filter((w) => w.startsWith('CITATION_NOT_IN_GATHER'))).toEqual([]);
  });
});
