import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';

// `"\ud83c"` in an ASCII file is valid YAML and decodes to half an emoji, which jsonb refuses.
// Title, tags and body are already stored with U+FFFD; a frontmatter value or key must not fail the file.
describe('lone surrogate from a YAML escape in frontmatter', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }, 120_000);
  afterAll(async () => { await engine.disconnect(); });

  for (const [name, line, expected] of [
    ['value', 'summary: "party \\ud83c"', { summary: 'party �' }],
    ['list item', 'guests: ["ana", "\\udf89"]', { guests: ['ana', '�'] }],
    ['key', '"k\\ud83c": v', { 'k�': 'v' }],
    ['intact pair', 'summary: "party \\ud83c\\udf89"', { summary: 'party 🎉' }],
  ] as const) {
    test(name, async () => {
      const slug = `notes/${name.replace(' ', '-')}`;
      const result = await importFromContent(engine, slug, `---\ntitle: T\n${line}\n---\n\nbody ${name}\n`, { noEmbed: true });
      expect(result.status).toBe('imported');
      expect((await engine.getPage(slug))!.frontmatter).toEqual(expected);
    });
  }
});
