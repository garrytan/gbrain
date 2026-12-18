/**
 * PR #5086 follow-up: `think` bounds its evidence to the one explicit date a question names, but a date the question
 * uses as a bound or an exclusion is not the span it asks about. "What happened since September 2026?" was bounded to
 * September 2026, and "before September 2026" too, the opposite of the question: every page dated in the months the
 * question asks about was dropped from the evidence (WINDOW_EXCLUDED_<n>_PAGES).
 *
 * Protects: a single date with a bound or exclusion word right before it (since, after, before, until, by, as of, not
 * in, except, …) or right after it (onwards, and later, to now) derives no window, so every page stays evidence as it
 * did before #5086; a date the question is about ("in September 2026", "the 2026-09-15 meeting", "mid-September 2026")
 * still bounds it. Seams: `parseQuestionWindow`, `runThink({ stubResponse })` on a PGLite brain.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { runThink } from '../src/core/think/index.ts';
import { parseQuestionWindow } from '../src/core/think/temporal-window.ts';
import { __setEmbedTransportForTests } from '../src/core/ai/gateway.ts';

describe('parseQuestionWindow: a date used as a bound or an exclusion is not the window', () => {
  test('a bound or exclusion word before the date leaves the window open', () => {
    for (const q of [
      'what happened since September 2026', 'what changed after 2026-09-15', 'what did we decide before September 2026',
      'decisions until 2026-09', 'everything up to 2026-09-15', 'notes prior to September 2026', 'what shipped by 2026-09-30',
      'our runway as of 2026-09-15', 'what changed after the 2026-09-15 offsite', 'hiring since mid-September 2026',
      'meetings in or before 2026-09', 'what happened in Q3 except September 2026', 'reviews not in 2026-09',
      'what was said till September 2026', 'what happened following 2026-09-15', 'plans starting 2026-10',
    ]) {
      expect([q, parseQuestionWindow(q)]).toEqual([q, null]);
    }
  });

  test('a bound word after the date leaves the window open', () => {
    for (const q of ['hiring from September 2026 onwards', 'reviews 2026-09 and later', 'the plan from 2026-09-15 to now',
      'decisions September 2026 or earlier', 'what changed from 2026-09 to date']) {
      expect([q, parseQuestionWindow(q)]).toEqual([q, null]);
    }
  });

  test('a date the question is about still bounds it', () => {
    expect(parseQuestionWindow('what happened in September 2026')).toEqual({ since: '2026-09', until: '2026-09' });
    expect(parseQuestionWindow('what did we decide at the 2026-09-15 offsite')).toEqual({ since: '2026-09-15', until: '2026-09-15' });
    expect(parseQuestionWindow('hiring in mid-September 2026')).toEqual({ since: '2026-09', until: '2026-09' });
    expect(parseQuestionWindow('what was sent by email in 2026-09')).toEqual({ since: '2026-09', until: '2026-09' });
    expect(parseQuestionWindow('what happened during 2026-09 and why')).toEqual({ since: '2026-09', until: '2026-09' });
    expect(parseQuestionWindow('the board meeting of September 2026 and its follow-ups')).toEqual({ since: '2026-09', until: '2026-09' });
  });
});

describe('runThink: a question asking since or before a date keeps the pages it asks about', () => {
  let engine: PGLiteEngine;
  const stub = { answer: 'stubbed', citations: [], gaps: [] };
  const evidence = async (question: string) => {
    const r = await runThink(engine, { question, stubResponse: stub });
    return { warnings: r.warnings, window_source: r.window_source, slugs: (r.feedback_evidence ?? []).map((e) => e.slug).sort() };
  };

  beforeAll(async () => {
    __setEmbedTransportForTests(() => { throw new Error('keyword-only test'); });
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    for (const date of ['2026-06-01', '2026-09-10', '2026-11-20']) {
      const slug = `brain/ops/${date}`;
      const imported = await importFromContent(engine, slug, `---\ntitle: ${slug}\ntype: meeting\ndate: "${date}T09:00:00Z"\n---\n\noperations review notes\n`,
        { noEmbed: true, sourceId: 'default' });
      expect(imported.status).toBe('imported');
    }
  }, 60_000);
  afterAll(async () => { __setEmbedTransportForTests(null); await engine.disconnect(); });

  test('"since September 2026" keeps the November page', async () => {
    const r = await evidence('operations review since September 2026');
    expect(r.slugs).toContain('brain/ops/2026-11-20');
    expect(r.window_source).toBeUndefined();
    expect(r.warnings).not.toContain('WINDOW_FROM_QUESTION');
  });

  test('"before September 2026" keeps the June page', async () => {
    const r = await evidence('operations review before September 2026');
    expect(r.slugs).toContain('brain/ops/2026-06-01');
    expect(r.warnings.filter((w) => w.startsWith('WINDOW_'))).toEqual([]);
  });

  test('"2026-09 onwards" keeps the November page', async () => {
    expect((await evidence('operations review 2026-09 onwards')).slugs).toContain('brain/ops/2026-11-20');
  });

  test('"in September 2026" is still bounded to September', async () => {
    const r = await evidence('operations review in September 2026');
    expect(r.window_source).toBe('question');
    expect(r.slugs).toEqual(['brain/ops/2026-09-10']);
  });
});
