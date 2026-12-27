/**
 * #13161, end to end through the real CLI: put_page, extract-conversation-facts and remember write, then recall, the
 * entity card and search (its "Saved facts" text) read. A trip, an award and a software move leave the saved employer,
 * role, city, headquarters and plan in every read; real changes of the same attributes still end them. Only the model
 * is a stand-in, an OpenAI-compatible server on localhost that the CLI reaches through LITELLM_BASE_URL.
 * PGLite (no git), and Postgres through test/e2e/facts-unslotted-transition-precision-13161-postgres.test.ts.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SLOT_TAG_SYSTEM } from '../src/core/facts/slot-tagging.ts';
import { runCli } from './helpers/cli-spawn.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const PERSON = 'people/alice-example';
const COLLEAGUE = 'people/dana-example';
const COMPANY = 'companies/acme-example';
interface Said { entity: string; fact: string; slot?: [dimension: string, value: string] }
const alice = (fact: string, slot?: Said['slot']): Said => ({ entity: PERSON, fact: 'Alice Example ' + fact, slot });
const dana = (fact: string, slot?: Said['slot']): Said => ({ entity: COLLEAGUE, fact: 'Dana Example ' + fact, slot });
const acme = (fact: string, slot?: Said['slot']): Said => ({ entity: COMPANY, fact: 'Acme Example ' + fact, slot });

const SAVED = [
  alice('works at Initech.', ['employer', 'Initech']),
  dana('is VP of Sales.', ['role', 'VP of Sales']),
  alice('lives in Berlin.', ['location', 'Berlin']),
  acme('is headquartered in Hamburg.', ['location', 'Hamburg']),
  acme('is on the Enterprise plan.', ['plan', 'Enterprise']),
];
const UNRELATED = [
  alice('left Monday for Porto.'),
  dana('was named Employee of the Year.'),
  alice('moved to Thursday for the review.'),
  acme('moved to Google Workspace.'),
  acme('switched to free shipping.'),
];
const CHANGES = [
  alice('left Initech for Globex.'),
  dana('was named Chief Revenue Officer.'),
  alice('moved to Lisbon.'),
  acme('moved its headquarters to Lisbon.'),
  acme('downgraded to Pro.'),
];
const EVERYTHING = [...SAVED, ...UNRELATED, ...CHANGES];

/** Answers the extraction call with the sentences the turn holds, and the slot-tagging call with the slots of those that have one. */
function modelStandIn() {
  return Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const body = await req.json() as { model: string; messages: Array<{ role: string; content: unknown }> };
      const textOf = (role: string) => body.messages.filter(m => m.role === role).map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n');
      const asked = textOf('user');
      const answer = textOf('system') === SLOT_TAG_SYSTEM
        ? { slots: asked.split('\n').flatMap(line => {
          const said = EVERYTHING.find(s => line.includes(s.fact));
          return said?.slot ? [{ i: Number(/\d+/.exec(line)![0]), dimension: said.slot[0], value: said.slot[1] }] : [];
        }) }
        : { facts: EVERYTHING.filter(s => asked.includes(s.fact)).map(s => ({ fact: s.fact, kind: s.slot ? 'fact' : 'event', entity: s.entity, confidence: 1, notability: 'high', attributed_to: 'user' })) };
      return Response.json({
        id: 'stand-in', object: 'chat.completion', created: 1, model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(answer) }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
    },
  });
}

for (const backend of testBackends()) {
  describe('#13161 through the CLI (' + backend + ')', () => {
    let home: string;
    let model: ReturnType<typeof modelStandIn>;
    let postgres: Awaited<ReturnType<typeof isolatedPersistencePostgres>> | undefined;

    async function gbrain(args: string[], stdin?: string) {
      const r = await runCli(args, { home, cwd: home, timeoutMs: 120_000, stdin, env: { LITELLM_BASE_URL: 'http://127.0.0.1:' + model.port + '/v1' } });
      const diagnostics = postgres ? r.stderr.replaceAll(postgres.databaseUrl, '<database>') : r.stderr;
      expect(r.exitCode, args[0] + '\n' + diagnostics).toBe(0);
      return r;
    }

    async function converse(day: string, said: Said[]): Promise<void> {
      const slug = 'conversations/' + day;
      await gbrain(['put', slug], ['---', 'title: Conversation ' + day, 'type: conversation', 'date: ' + day, '---',
        '**user** (' + day + ' 9:00 AM): ' + said.map(s => s.fact).join(' '), '**assistant** (' + day + ' 9:01 AM): Noted.', '**user** (' + day + ' 9:02 AM): Thanks.', ''].join('\n'));
      const r = await gbrain(['extract-conversation-facts', '--slug', slug, '--sleep', '0']);
      expect(r.stdout + r.stderr).toContain('extracted ' + said.length + ' facts');
    }

    /** For each saved fact, the reads that still state it. */
    async function stated(): Promise<Record<string, string[]>> {
      const seen: Record<string, string[]> = Object.fromEntries(SAVED.map(s => [s.fact, []]));
      for (const entity of [PERSON, COLLEAGUE, COMPANY]) {
        for (const [reader, args] of [['recall', ['recall', '--entity', entity, '--json']], ['entity', ['entity', entity, '--json']]] as const) {
          const { stdout } = await gbrain([...args]);
          for (const s of SAVED) if (stdout.includes(JSON.stringify(s.fact))) seen[s.fact]!.push(reader);
        }
      }
      for (const s of SAVED) {
        const { stdout } = await gbrain(['search', s.fact.replace(/\.$/, '')]);
        const savedFacts = stdout.split('Saved facts (remember)')[1] ?? '';
        if (savedFacts.includes(s.fact)) seen[s.fact]!.push('search');
      }
      return seen;
    }
    const all = (readers: string[]) => Object.fromEntries(SAVED.map(s => [s.fact, readers]));

    beforeAll(async () => {
      home = mkdtempSync(join(tmpdir(), 'gbrain-13161-'));
      model = modelStandIn();
      if (backend === 'postgres') postgres = await isolatedPersistencePostgres(requirePostgresTestDatabase());
      await gbrain(['init', ...(postgres ? ['--url', postgres.databaseUrl] : ['--pglite']), '--no-embedding', '--non-interactive', '--chat-model', 'litellm:stand-in']);
      await gbrain(['config', 'set', 'facts.extraction_model', 'litellm:stand-in']);
      await gbrain(['put', PERSON], '---\ntitle: Alice Example\ntype: person\n---\n# Alice Example\n');
      await gbrain(['put', COLLEAGUE], '---\ntitle: Dana Example\ntype: person\n---\n# Dana Example\n');
      await gbrain(['put', COMPANY], '---\ntitle: Acme Example\ntype: company\n---\n# Acme Example\n');
    }, 300_000);
    afterAll(async () => {
      await model?.stop(true);
      await postgres?.close();
      if (home) rmSync(home, { recursive: true, force: true });
    }, 60_000);

    test('everyday sentences keep the saved facts in recall, entity and search, and real changes end them', async () => {
      await converse('2026-01-10', SAVED);
      expect(await stated()).toEqual(all(['recall', 'entity', 'search']));

      await converse('2026-03-10', UNRELATED);
      await gbrain(['remember', UNRELATED[0]!.fact, '--entity', PERSON, '--provenance', 'told in chat', '--content-origin', 'user_said']);
      expect(await stated()).toEqual(all(['recall', 'entity', 'search']));

      await converse('2026-04-10', CHANGES);
      expect(await stated()).toEqual(all([]));
    }, 600_000);
  });
}
