import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { extractNerLinks } from '../src/core/extract-ner.ts';
import { inferLinkType, traceLinkType } from '../src/core/link-extraction.ts';
import { edgeTakesVerb, subjectTakesVerb, targetTakesVerb } from '../src/core/link-target-roles.ts';

const infer = (pageType: string, ctx: string, slug: string, targetType?: string | null) =>
  inferLinkType(pageType as never, ctx, ctx, slug, targetType);

describe('role verbs require an entity subject and a non-slack target (#10921)', () => {
  const PROSE = 'Alice Example founded Acme Example in 2024.';

  test('document, media, temporal, slack, concept and event subjects (incl. writing and untyped slugs) do not emit role edges', () => {
    for (const pt of ['source', 'conversation', 'note', 'email', 'inbox', 'meeting', 'calendar', 'calendar-event', 'media', 'image', 'transcript', 'slack', 'slack-thread', 'imessage', 'writing', 'article', 'essay', 'memo', 'concept', 'event', 'decision']) {
      expect(subjectTakesVerb('founded', pt)).toBe(false);
      expect(subjectTakesVerb('works_at', pt)).toBe(false);
      expect(subjectTakesVerb('invested_in', pt)).toBe(false);
      expect(subjectTakesVerb('advises', pt)).toBe(false);
      expect(subjectTakesVerb('mentions', pt)).toBe(true);
      const expected = pt === 'image' ? 'image_of' : 'mentions';
      expect(infer(pt, PROSE, 'companies/acme-example', 'company')).toBe(expected);
      const attachedCtx = 'Alice Example founded [Acme Example](companies/acme-example) in 2024.';
      expect(traceLinkType(pt as never, attachedCtx, attachedCtx, 'companies/acme-example', 'company', attachedCtx.indexOf('['), attachedCtx, true).type).toBe(expected);
    }
  });

  test('slack targets stay mentions whether identified by type or slug prefix', () => {
    for (const verb of ['works_at', 'founded', 'invested_in', 'advises']) {
      expect(targetTakesVerb(verb, 'slack/c0example/2026-01-05', 'slack')).toBe(false);
      expect(targetTakesVerb(verb, 'slack/c0example/2026-01-05', undefined)).toBe(false);
      expect(edgeTakesVerb('person', verb, 'slack/c0example/2026-01-05', 'slack')).toBe(false);
      expect(edgeTakesVerb('person', verb, 'slack/c0example/2026-01-05', undefined)).toBe(false);
    }
    expect(infer('company', PROSE, 'slack/c0example/2026-01-05', 'slack')).toBe('mentions');
    expect(infer('person', 'Alice Example works at [General](slack/c0example/2026-01-05).', 'slack/c0example/2026-01-05', undefined)).toBe('mentions');
  });

  test('company-prefix person prior cannot re-admit a known non-employer target type', () => {
    const partnerGlobal = 'Alice Example is a partner at Fund A.';
    const trace = traceLinkType('person', 'Met at [Channel](companies/slack-notes).', partnerGlobal, 'companies/slack-notes', 'slack', 7, partnerGlobal, true);
    expect(trace.type).toBe('mentions');
  });

  test('entity controls and #10962 directional rules stay intact', () => {
    expect(infer('person', PROSE, 'companies/acme-example', 'company')).toBe('founded');
    expect(infer('person', 'Alice Example works at [Acme Example](companies/acme-example).', 'companies/acme-example', 'company')).toBe('works_at');
    expect(edgeTakesVerb('company', 'works_at', 'companies/acme-example', 'company')).toBe(false);
    expect(edgeTakesVerb('fund', 'invested_in', 'people/alice-example', 'person')).toBe(false);
    expect(edgeTakesVerb('fund', 'invested_in', 'companies/acme-example', 'company')).toBe(true);
    expect(edgeTakesVerb('custom-org', 'founded', 'companies/acme-example', 'company')).toBe(true);
    expect(subjectTakesVerb('founded', null, 'notes/daily-log')).toBe(false);
    expect(subjectTakesVerb('works_at', undefined, 'slack/c0example/2026-01-05')).toBe(false);
    expect(subjectTakesVerb('founded', '', 'writing/essay-example')).toBe(false);
    expect(edgeTakesVerb(null, 'founded', 'companies/acme-example', 'company', 'meetings/2026-01-05-sync')).toBe(false);
  });

  describe('NER path skips document-subject role edges while preserving entity subjects', () => {
    let engine: PGLiteEngine;

    beforeAll(async () => {
      engine = new PGLiteEngine();
      await engine.connect({});
      await engine.initSchema();
    }, 120_000);

    afterAll(async () => {
      await engine.disconnect();
    });

    test('extractNerLinks does not emit typed role links from a source or note page', async () => {
      await engine.putPage('companies/acme-example', {
        type: 'company',
        title: 'Acme Example',
        compiled_truth: 'Acme Example builds tools.',
        timeline: '',
        frontmatter: {},
      });
      await engine.putPage('sources/meeting-notes', {
        type: 'source',
        title: 'Meeting Notes',
        compiled_truth: 'Dana Example works at Acme Example.',
        timeline: '',
        frontmatter: {},
      });
      await engine.putPage('people/dana-example', {
        type: 'person',
        title: 'Dana Example',
        compiled_truth: 'Dana Example works at Acme Example.',
        timeline: '',
        frontmatter: {},
      });

      await extractNerLinks(engine);

      const fromSource = await engine.executeRaw<{ link_type: string }>(
        `SELECT l.link_type FROM links l JOIN pages f ON f.id = l.from_page_id WHERE f.slug = 'sources/meeting-notes'`,
      );
      expect(fromSource).toEqual([]);

      const fromPerson = await engine.executeRaw<{ link_type: string; to_slug: string }>(
        `SELECT l.link_type, t.slug AS to_slug FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id WHERE f.slug = 'people/dana-example'`,
      );
      expect(fromPerson).toContainEqual({ link_type: 'works_at', to_slug: 'companies/acme-example' });
    });
  });
});
