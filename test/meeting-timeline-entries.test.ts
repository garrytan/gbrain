/**
 * A timeline entry copied from a meeting onto a page the meeting names reads as the meeting does.
 *
 * 1. Protects: what the owner decides about a meeting, on every page that carries an entry copied from it.
 * 2. Fails when: a read treats the entry differently from its meeting, before or after the meeting changes; when the
 *    owner loses it; or when another meeting's entry goes missing.
 * 3. Real seams: page writes through the shared write path on managed and unmanaged brains, the extractor itself, member
 *    tokens verified by the serve --http verifier and dispatched with remote: true, on PGLite and on Postgres when
 *    DATABASE_URL is set.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { noGrantFederatedScope } from '../src/core/source-resolver.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests, privateTimelineEventFilterForCaller, privateTimelineEventFilterFragment, withCallerAccess } from '../src/core/search/private-visibility.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { bindCredential } from '../src/core/access/members.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { operationsByName } from '../src/core/operations.ts';
import { extractTimelineFromMeetings } from '../src/core/extract-timeline-from-meetings.ts';
import { runPhaseDrift } from '../src/core/cycle/drift.ts';
import { extractTimelineFromDB } from '../src/commands/extract-timeline-db.ts';
import { renderMaterializedBullet } from '../src/core/persistence/canonical-projections.ts';
import { pruneTimelineOrphans } from '../src/core/timeline-extract.ts';
import { recordRenameAlias } from '../src/core/page-state/rename-alias.ts';
import { testBackends } from './helpers/test-backends.ts';
import { readsUnscopedOnPurpose } from './helpers/reads-unscoped.ts';
import { beliefBrain, beliefEngineCase, type BeliefBrain } from './helpers/belief-ledger.ts';

const OWNER = 'owner-example', BOB = 'bob-example';
const ALICE = 'people/alice-example', PLAN = 'meetings/plan-example', OPEN = 'meetings/open-example', DAY = '2026-11-17';
const page = (title: string, type: string, body: string, extra = '') => `---\ntitle: ${title}\ntype: ${type}\n${extra}---\n# ${title}\n\n${body}\n`;
const meeting = (title: string, extra = '') => page(title, 'meeting', 'Talked with Alice Example.', `date: ${DAY}\n${extra}`);
const ENTRY = 'Discussed in Quincefruit planning', OPEN_ENTRY = 'Discussed in Loquat review';
const COPIED = { date: DAY, source: `extract-timeline-from-meetings:${PLAN}`, summary: ENTRY };
/** The copied entry's line in a page, as a person writes it and as GBrain did. */
const LINES = { plain: `- **${DAY}** | ${COPIED.source} — ${ENTRY}\n`, marked: `${renderMaterializedBullet(COPIED, ALICE)}\n` };
/** The reads that carry a page's timeline rows; each must show the open meeting's entry. */
const READS = ['get_page', 'get_timeline', 'entity_timeline', 'entity', 'chronicle_day', 'chronicle_since', 'volunteer_chronicle'];

async function readers(b: BeliefBrain, granted: string[] = []) {
  const tokens: Record<string, string> = {};
  for (const id of [OWNER, BOB]) await b.engine.executeRaw('INSERT INTO access_members (id) VALUES ($1)', [id]);
  for (const [name, member] of [['owner', OWNER], ['bob', BOB], ['unbound', undefined]] as const) {
    const minted = await mintLegacyToken(b.engine, { name, scopes: ['read', 'write', 'admin'], takesHolders: ['world'], sourceGrant: [b.sourceId, ...granted] });
    tokens[name] = minted.token;
    if (member) await bindCredential(b.engine, { kind: 'token', id: minted.id }, { member });
    else await readsUnscopedOnPurpose(b.engine, minted.id);
  }
  await setOwner(b.engine, OWNER);
  __resetPrivateVisibilityCacheForTests();
  const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(b.engine), transaction: fn => b.engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
  const call = async (who: string, op: string, params: Record<string, unknown>) => {
    const auth = await provider.verifyAccessToken(tokens[who]!) as unknown as AuthInfo;
    const sourceId = auth.sourceId ?? b.sourceId;
    const localFederated = await noGrantFederatedScope(b.engine, auth.hasSourceGrant, sourceId);
    const out = await dispatchToolCall(b.engine, op, params, { remote: true, transport: 'http', auth, sourceId,
      takesHoldersAllowList: auth.takesHoldersAllowList ?? ['world'], ...(localFederated ? { localFederatedSourceIds: localFederated } : {}) });
    return { isError: out.isError === true, text: JSON.stringify(out) };
  };
  /** Which of READS show `words` to `who`. */
  const shows = async (who: string, words: string) => {
    const s = { source_id: b.sourceId };
    const params: Record<string, Record<string, unknown>> = {
      get_page: { slug: ALICE, include_content: true, include_timeline_entries: true, ...s }, get_timeline: { slug: ALICE, ...s }, entity_timeline: { slug: ALICE, ...s },
      entity: { name: ALICE, ...s }, chronicle_day: { date: DAY }, chronicle_since: { date: DAY }, volunteer_chronicle: { days: 3650, entities: ALICE },
    };
    const seen: string[] = [];
    for (const op of READS) {
      const { isError, text } = await call(who, op, params[op]!);
      expect({ who, op, isError }).toEqual({ who, op, isError: false });
      if (text.includes(words)) seen.push(op);
    }
    return seen;
  };
  const opens = async (who: string, slug: string) => !(await call(who, 'get_page', { slug, source_id: b.sourceId })).isError;
  return { call, shows, opens, tokens };
}

/** A change made outside the shared write path (an older release, another process), on managed brains too. */
const raw = <T = Record<string, unknown>>(b: BeliefBrain, sql: string, params: unknown[] = []) => b.engine.transaction(async tx => {
  await tx.executeRaw('SET LOCAL session_replication_role = replica');
  return tx.executeRaw<T>(sql, params);
});
const local = async (b: BeliefBrain) => JSON.stringify(await operationsByName.get_timeline!.handler({ ...b.ctx, sourceId: b.sourceId }, { slug: ALICE }));
const copied = (b: BeliefBrain) => b.engine.executeRaw<{ id: number }>(`SELECT id FROM timeline_entries WHERE summary = $1`, [ENTRY]);

function markdown(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    if (name === '.git') return [];
    const path = join(dir, name);
    return statSync(path).isDirectory() ? markdown(path) : name.endsWith('.md') ? [path] : [];
  });
}

/** The stored texts of Alice's page that hold `words`. */
async function stored(b: BeliefBrain, words: string): Promise<string[]> {
  const at = [b.sourceId, ALICE, `%${words}%`];
  const has = async (name: string, sql: string) => (await b.engine.executeRaw(sql, at)).length ? [name] : [];
  return [
    ...await has('page', `SELECT 1 FROM pages WHERE source_id=$1 AND slug=$2 AND (compiled_truth LIKE $3 OR timeline LIKE $3)`),
    ...await has('chunks', `SELECT 1 FROM content_chunks c JOIN pages p ON p.id=c.page_id WHERE p.source_id=$1 AND p.slug=$2 AND c.chunk_text LIKE $3`),
    ...await has('versions', `SELECT 1 FROM page_versions v JOIN pages p ON p.id=v.page_id WHERE p.source_id=$1 AND p.slug=$2 AND (v.compiled_truth LIKE $3 OR v.timeline LIKE $3)`),
    ...markdown(b.root).filter(path => path.includes('alice-example') && readFileSync(path, 'utf8').includes(words)).map(() => 'file'),
  ];
}

/** Alice's page with one entry copied from each of two open meetings. */
async function seeded(b: BeliefBrain) {
  await b.put(ALICE, page('Alice Example', 'person', 'Works at Acme Example.'));
  await b.put(PLAN, meeting('Quincefruit planning'));
  await b.put(OPEN, meeting('Loquat review'));
  expect(await extractTimelineFromMeetings(b.engine)).toMatchObject({ batch_errors: 0, entries_created: 2 });
  expect(await copied(b)).toHaveLength(1);
}

for (const engineCase of testBackends().map(beliefEngineCase)) for (const managed of [true, false]) {
  const brain = (run: (b: BeliefBrain) => Promise<void>) => beliefBrain(run, { managed, databaseUrl: engineCase.databaseUrl });
  describe(`entries copied from a meeting (${engineCase.name}, ${managed ? 'managed' : 'unmanaged'})`, () => {
    for (const mark of ['visibility: private', 'access: private'])
      test(`an entry follows its meeting when the owner sets and removes \`${mark}\``, () => brain(async b => {
        await seeded(b);
        const r = await readers(b);
        const [row] = await copied(b);
        const attribution = (who: string) => r.call(who, 'get_write_attribution', { slug: ALICE, source_id: b.sourceId, timeline: Number(row!.id) });
        const check = async (others: string[]) => {
          for (const who of ['bob', 'unbound']) {
            expect({ who, opens: await r.opens(who, PLAN) }).toEqual({ who, opens: others.length > 0 });
            expect({ who, entry: await r.shows(who, ENTRY) }).toEqual({ who, entry: others });
            expect({ who, open: await r.shows(who, OPEN_ENTRY) }).toEqual({ who, open: READS });
            expect({ who, attributed: !(await attribution(who)).isError }).toEqual({ who, attributed: others.length > 0 });
          }
          expect(await r.shows('owner', ENTRY)).toEqual(READS);
          expect(await local(b)).toContain(ENTRY);
        };
        await check(READS);
        await b.put(PLAN, meeting('Quincefruit planning', `${mark}\n`));
        await check([]);
        expect(await extractTimelineFromMeetings(b.engine)).toMatchObject({ batch_errors: 0, entries_created: 0 });
        await check([]);
        const { revision } = (await b.engine.readPageSnapshot(PLAN, { sourceId: b.sourceId }))!;
        await b.op('edit_page', { slug: PLAN, expected_revision: revision, edits: [{ old_text: `${mark}\n`, new_text: '' }] });
        await check(READS);
        expect(await copied(b)).toEqual([row!]);
      }), 240_000);

    test("saving the page leaves a copied entry out of the page's text, so it still follows its meeting", () => brain(async b => {
      await seeded(b);
      await b.op('add_timeline_entry', { slug: ALICE, date: DAY, source: 'manual', summary: 'Medlar pact signed' });
      const [row] = await copied(b);
      const r = await readers(b);
      const save = async (where: string) => {
        await b.put(ALICE, `${page('Alice Example', 'person', `Works at ${where}.`)}\n## Timeline\n\n- **${DAY}** | manual — Medlar pact signed\n`);
        expect(await stored(b, `Works at ${where}`)).toEqual(expect.arrayContaining(['page', 'chunks']));
        for (const words of ['Quincefruit', 'Loquat review']) expect({ where, words, stored: await stored(b, words) }).toEqual({ where, words, stored: [] });
        expect(await copied(b)).toEqual([row!]);
      };
      await save('Beta Example');
      expect(await r.shows('bob', ENTRY)).toEqual(READS);
      expect(await stored(b, 'Medlar pact')).toEqual(expect.arrayContaining(['page', 'chunks']));
      await b.put(PLAN, meeting('Quincefruit planning', 'visibility: private\n'));
      await save('Gamma Example');
      expect(await r.shows('bob', ENTRY)).toEqual([]);
      for (const op of ['search', 'query', 'recall']) expect({ op, found: (await r.call('bob', op, { query: 'Quincefruit', source_id: b.sourceId })).text.includes('Quincefruit planning') }).toEqual({ op, found: false });
      expect((await r.call('bob', 'search', { query: 'Gamma Example', source_id: b.sourceId })).text).toContain(ALICE);
      expect(await r.shows('owner', ENTRY)).toEqual(READS);
    }), 240_000);

    for (const [form, line] of Object.entries(LINES)) {
      test(`a copied entry that an earlier release wrote into the page's text can still be deleted there (${form})`, () => brain(async b => {
        await seeded(b);
        const body = page('Alice Example', 'person', 'Works at Acme Example.');
        await b.put(ALICE, `${body}\n## Timeline\n\n${line}- **${DAY}** | manual — Medlar pact signed\n`);
        expect(await copied(b)).toHaveLength(1);
        const now = await b.engine.readPageSnapshot(ALICE, { sourceId: b.sourceId });
        await b.op('put_page', { slug: ALICE, content: `${body}\n## Timeline\n\n- **${DAY}** | manual — Medlar pact signed\n`, expected_revision: now!.revision });
        expect(await copied(b)).toEqual([]);
      }), 240_000);

      test(`a save that keeps the page's timeline keeps a copied entry for good (${form})`, () => brain(async b => {
        await seeded(b);
        await b.put(ALICE, `${page('Alice Example', 'person', 'Works at Acme Example.')}\n## Timeline\n\n${line}- **${DAY}** | manual — Medlar pact signed\n`);
        const [row] = await copied(b);
        await b.put(ALICE, page('Alice Example', 'person', 'Works at Beta Example.'));
        await b.put(PLAN, meeting('Quincefruit planning', 'visibility: private\n'));
        await extractTimelineFromDB(b.engine, { dryRun: false, jsonMode: true });
        expect((await pruneTimelineOrphans(b.engine, { dryRun: false, coordinated: managed })).removed).toBe(0);
        expect(await copied(b)).toEqual([row!]);
        const r = await readers(b);
        expect(await r.shows('owner', ENTRY)).toEqual(READS);
      }), 240_000);
    }

    test('an entry follows its meeting under a new slug, and stays with the owner once the meeting is gone', () => brain(async b => {
      await seeded(b);
      const r = await readers(b);
      const rename = async (from: string, to: string) => {
        await b.engine.transaction(async tx => {
          await tx.executeRaw('SET LOCAL session_replication_role = replica');
          await tx.executeRaw('UPDATE pages SET slug = $2 WHERE slug = $1', [from, to]);
          await recordRenameAlias(tx, b.sourceId, from, to);
        });
      };
      await rename(PLAN, 'meetings/moved-example');
      expect(await r.shows('bob', ENTRY)).toEqual(READS);
      await raw(b, `UPDATE pages SET frontmatter = '{"visibility":"private"}'::jsonb WHERE slug = 'meetings/moved-example'`);
      expect(await r.shows('bob', ENTRY)).toEqual([]);
      expect(await r.shows('owner', ENTRY)).toEqual(READS);
      await rename(OPEN, PLAN);
      expect(await r.opens('bob', PLAN)).toBe(true);
      expect(await r.shows('bob', ENTRY)).toEqual([]);
      await raw(b, `DELETE FROM pages WHERE slug IN ($1, 'meetings/moved-example')`, [PLAN]);
      expect(await r.shows('bob', ENTRY)).toEqual([]);
      expect(await r.shows('owner', ENTRY)).toEqual(READS);
      expect(await local(b)).toContain(ENTRY);
    }), 240_000);

    test("the meeting in the entry's own source decides; one in another source counts only when there is none", () => brain(async b => {
      await seeded(b);
      await raw(b, `INSERT INTO sources (id, name, config) VALUES ('other-example', 'other-example', '{}'::jsonb)`);
      await raw(b, `INSERT INTO pages (source_id, slug, type, title, compiled_truth, frontmatter) VALUES ('other-example', $1, 'meeting', 'Quincefruit planning', 'x', '{"visibility":"private"}'::jsonb)`, [PLAN]);
      const r = await readers(b, ['other-example']);
      const other = (frontmatter: string) => raw(b, `UPDATE pages SET frontmatter = $1::text::jsonb WHERE source_id = 'other-example'`, [frontmatter]);
      expect(await r.shows('bob', ENTRY)).toEqual(READS);
      await b.put(PLAN, meeting('Quincefruit planning', 'visibility: private\n'));
      await other('{}');
      expect(await r.shows('bob', ENTRY)).toEqual([]);
      await raw(b, `DELETE FROM pages WHERE source_id = $1 AND slug = $2`, [b.sourceId, PLAN]);
      expect(await r.shows('bob', ENTRY)).toEqual(READS);
      await other('{"visibility":"private"}');
      expect(await r.shows('bob', ENTRY)).toEqual([]);
    }), 240_000);

    test("an entry copied from another source's meeting is read by those who read that source", () => brain(async b => {
      await seeded(b);
      await raw(b, `INSERT INTO sources (id, name, config) VALUES ('other-example', 'other-example', '{}'::jsonb)`);
      await raw(b, `UPDATE pages SET source_id = 'other-example' WHERE slug = $1`, [PLAN]);
      const r = await readers(b);
      const granted = await mintLegacyToken(b.engine, { name: 'granted', scopes: ['read'], takesHolders: ['world'], sourceGrant: [b.sourceId, 'other-example'] });
      await bindCredential(b.engine, { kind: 'token', id: granted.id }, { member: BOB });
      r.tokens.granted = granted.token;
      expect(await r.shows('bob', ENTRY)).toEqual([]);
      expect(await r.shows('bob', OPEN_ENTRY)).toEqual(READS);
      for (const who of ['granted', 'owner']) expect({ who, entry: await r.shows(who, ENTRY) }).toEqual({ who, entry: READS });
      const stdio = async (stdioMember: string | undefined, floor: string[], header?: string) => JSON.stringify(await dispatchToolCall(b.engine, 'get_timeline', { slug: ALICE },
        { remote: true, transport: 'stdio', sourceId: b.sourceId, stdioMember, localFederatedSourceIds: [b.sourceId, ...floor], ...(header ? { onBehalfOf: { header } } : {}) })).includes(ENTRY);
      expect([await stdio(BOB, []), await stdio(BOB, ['other-example']), await stdio(OWNER, []), await stdio(undefined, []), await stdio('unknown-example', [])]).toEqual([false, true, true, true, false]);
      await b.engine.setConfig('mcp.stdio_may_act_for', `${BOB},guest`);
      for (const [floor, shown] of [[[], false], [['other-example'], true]] as Array<[string[], boolean]>) expect(await stdio(undefined, floor, 'guest')).toBe(shown);
      const member = (hiddenSources: string[]) => withCallerAccess({ identity: [`member:${BOB}`], hiddenSources }, async () =>
        (await b.engine.executeRaw(`SELECT 1 FROM timeline_entries te WHERE te.summary = $1 AND ${privateTimelineEventFilterForCaller('te')}`, [ENTRY])).length);
      expect([await member(['other-example']), await member([])]).toEqual([0, 1]);
    }), 240_000);

    // The report is saved in `default`, which only the managed brain's pages are in; elsewhere it is private either way.
    if (managed) test('a page written from a copied entry follows the meeting it was copied from', () => brain(async b => {
      await seeded(b);
      const [held] = await b.engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug = $1', [ALICE]);
      await raw(b, `INSERT INTO takes (page_id, row_num, claim, kind, holder, weight) VALUES ($1, 1, 'Alice stays', 'take', 'world', 0.6)`, [held!.id]);
      const r = await readers(b);
      const report = async (cycleDate: string) => {
        const done = await runPhaseDrift(b.engine, { dryRun: false, forceEnabled: true, cycleDate, auditPath: join(b.root, '..', `budget-${randomUUID()}.jsonl`),
          judge: async ({ evidence }) => ({ drifted: true, confidence: 0.9, reasoning: /Quincefruit planning/.exec(evidence)?.[0] ?? 'none' }) });
        expect(done.status).toBe('complete');
        const read = (who: string) => r.call(who, 'get_page', { slug: `reports/drift-${cycleDate}`, include_content: true, source_id: 'default' });
        expect((await read('owner')).text).toContain('Quincefruit planning');
        return !(await read('bob')).isError;
      };
      expect(await report('2026-11-20')).toBe(true);
      await raw(b, `INSERT INTO sources (id, name, config) VALUES ('other-example', 'other-example', '{}'::jsonb)`);
      await raw(b, `UPDATE pages SET source_id = 'other-example' WHERE slug = $1`, [PLAN]);
      expect(await report('2026-11-19')).toBe(false);
      await raw(b, 'UPDATE pages SET source_id = $2 WHERE slug = $1', [PLAN, b.sourceId]);
      await b.put(PLAN, meeting('Quincefruit planning', 'visibility: private\n'));
      expect(await report('2026-11-21')).toBe(false);
    }), 240_000);

    test('a read without a caller applies the same rule', () => brain(async b => {
      await seeded(b);
      const served = async () => (await b.engine.executeRaw<{ summary: string }>(`SELECT te.summary FROM timeline_entries te WHERE ${privateTimelineEventFilterFragment('te')} ORDER BY te.summary`)).map(row => row.summary);
      expect(await served()).toEqual([OPEN_ENTRY, ENTRY]);
      await b.put(PLAN, meeting('Quincefruit planning', 'visibility: private\n'));
      expect(await served()).toEqual([OPEN_ENTRY]);
    }), 240_000);
  });
}
