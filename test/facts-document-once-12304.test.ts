/**
 * #12304: a matching fact's words are parsed once per read, not once per word asked for or mention in the statement.
 *
 * 1. Protects: recall's question ranking and the saved facts beside a search name the facts keyword document's index
 *    expression only where the index serves it; what they count and rank on is the once-parsed document, and both find
 *    the same facts in the same order as that expression does.
 * 2. Fails when: a read counts or ranks on the index expression again, which parses each fact's text twice and its
 *    slug three times per mention (72,000 facts with one common word: seconds).
 * 3. Seams: the statements the real operations send, read off executeRaw. test/facts-fts-index.test.ts holds the two
 *    documents equal text for text. Made-up names only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { factsFtsDocument } from '../src/core/fts-language.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

for (const kind of testBackends()) {
  describe(`the facts keyword document of a read (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); close = () => engine.disconnect(); }
      for (const [slug, fact] of [
        ['people/alice-example', 'Alice renews the harbor lease every spring'], ['companies/quartz-beacon', 'The lease was signed in the harbor office'],
        ['people/bob-example', 'Bob keeps the harbor keys'], [null, 'The spring offsite is in Denver'],
      ]) await engine.executeRaw(`INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, valid_from, source) VALUES ('default', $1, $2, 'fact', 'world', '2026-03-01', 'fixture')`, [slug, fact]);
    }, 180_000);
    afterAll(async () => { await close?.(); });

    /** The operation's answer and how often each of its keyword reads names the index's expression. */
    async function sent(op: string, params: Record<string, unknown>) {
      const statements: string[] = [];
      const seen = new Proxy(engine, { get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (typeof value !== 'function') return value;
        if (prop === 'executeRaw') return (sql: string, ...rest: unknown[]) => { statements.push(sql); return (value as (...a: unknown[]) => unknown).call(target, sql, ...rest); };
        if (prop === 'transaction') return (fn: (tx: BrainEngine) => Promise<unknown>) => (value as BrainEngine['transaction']).call(target, (tx) => fn(new Proxy(tx, { get(t, p) {
          const v = Reflect.get(t, p, t);
          if (typeof v !== 'function') return v;
          return p === 'executeRaw' ? (sql: string, ...rest: unknown[]) => { statements.push(sql); return v.call(t, sql, ...rest); } : v.bind(t);
        } })));
        return value.bind(target);
      } });
      const out = await dispatchToolCall(seen, op, params, { remote: false, sourceId: 'default' });
      const doc = factsFtsDocument('f');
      return { body: JSON.parse((out.content[0] as { text: string }).text), out, mentions: statements.filter((s) => s.includes(doc)).map((s) => s.split(doc).length - 1) };
    }

    test('recall ranks a question on the once-parsed document', async () => {
      const { body, mentions } = await sent('recall', { question: 'harbor lease spring' });
      expect(mentions).toEqual([1]);
      expect(body.facts.map((f: { fact: string }) => f.fact.split(' ')[0])[0]).toBe('Alice');
    }, 60_000);

    test('a search counts its words in saved facts on the once-parsed document', async () => {
      const { out, mentions } = await sent('search', { query: 'harbor lease' });
      expect(mentions).toEqual([1]);
      const text = JSON.stringify(out);
      expect(text).toContain('Alice renews the harbor lease');
      expect(text).toContain('The lease was signed in the harbor office');
      expect(text).not.toContain('Bob keeps the harbor keys');
    }, 60_000);
  });
}
