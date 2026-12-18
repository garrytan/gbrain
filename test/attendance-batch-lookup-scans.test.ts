import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { makeResolver } from '../src/core/link-extraction.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';

const PEOPLE: Array<[string, string, Record<string, unknown>]> = [
  ['people/jose-garcia', 'José García', { aliases: ['Joe G'], email: 'jose@example.invalid' }],
  ['people/ada-lovelace', 'Ada Lovelace', { emails: ['mailto:ada@example.invalid'] }],
  ['people/ada-byron', 'Ada Byron', {}],
  ['people/zoe-fold', 'Zoë Æther', {}],
];
const NAMES = ['Jose Garcia', 'JOSÉ GARCÍA', 'Joe G', 'jose@example.invalid', 'Ada Lovelace', 'ada@example.invalid',
  'Ada', 'Zoe Aether', 'Zoë Æther', 'Nobody Here', 'Jose', 'Ada Byron', 'Joe G', 'Zoe', 'Someone Else',
  'Ada Lovelace', 'Jose Garcia', 'Ghost One', 'Ghost Two', 'Ghost Three'];

describe('attendee resolution after the first scans', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite' } as never);
    await engine.initSchema();
    for (const [slug, title, frontmatter] of PEOPLE) {
      await engine.putPage(slug, { type: 'person', title, compiled_truth: title, frontmatter } as never);
    }
  }, 120_000);
  afterAll(async () => { await engine?.disconnect(); });

  test('lookups past the eighth narrow to key matches and resolve as the scanning resolver does', async () => {
    const statements: string[] = [];
    const original = engine.executeRaw.bind(engine);
    (engine as { executeRaw: unknown }).executeRaw = (sql: string, params?: unknown[]) => { statements.push(sql); return original(sql, params as never); };
    const batch = makeResolver(engine as never, { mode: 'batch', sourceId: 'default' });
    const live = makeResolver(engine as never, { mode: 'live', sourceId: 'default' });
    const got: Array<string | null> = [];
    const want: Array<string | null> = [];
    for (const name of NAMES) got.push(await batch.resolveAttendance!(name, 'people'));
    const batchStatements = statements.length;
    for (const name of NAMES) want.push(await live.resolveAttendance!(name, 'people'));
    (engine as { executeRaw: unknown }).executeRaw = original;
    const scans = statements.slice(0, batchStatements).filter(s => s.includes("type='person'") && !s.includes('slug=ANY($7'));
    // eight scans, plus the one statement that reads the key index
    expect(scans.length).toBeLessThanOrEqual(9);
    expect(got).toEqual(want);
    expect(want).toContain('people/jose-garcia');
  }, 60_000);
});
