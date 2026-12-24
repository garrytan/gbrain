/**
 * After a restore, a source with a fact that may be a purged one is closed to everyone but the owner at the machine until the owner decides.
 *
 * 1. Protects: when a backup is restored whose purge record cannot say whether a purge finished, no other connection reads or
 *    writes anything in the source of that fact, whatever page states it and also when the fact moved; other sources stay open. When the
 *    record is damaged, nothing says which source it is, and every one closes. Each answer says that the source is closed and
 *    nothing else. `gbrain export` leaves the source out, and what was derived from it in another source is hidden too.
 *    Only the owner opens it, with `gbrain beliefs open` at a terminal and after seeing what is undecided: no agent, deletion, later replay, restart, sync,
 *    upgrade or retention does. What cannot be read counts as closed. An ordinary upgrade, sync or purge, or a restore that leaves nothing undecided, closes nothing.
 * 2. Fails when: a remote answer holds the words, a page's name, a number, a date or "purge", or a source opens or closes for any other reason.
 * 3. PGLite, and PostgreSQL when DATABASE_URL is set (test/postgres-unit-arms.txt).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PURGE_MIRROR_FILE, purgeLinesFromDatabase, purgeReplayExitCode, purgeReplayNotes, readPurgeRecord, replayPurges, type PurgeMirrorLine, type PurgeReplayResult } from '../src/core/belief/purge-mirror.ts';
import type { PurgeRecord } from '../src/core/belief/purge-record.ts';
import { clearPolicyInvalid, coverageRows, markPolicyInvalid } from '../src/core/access/policy.ts';
import { closeAfterReplay, readClosedSources } from '../src/core/belief/closed-sources.ts';
import { _resetCliExitVerdictForTests } from '../src/core/cli-force-exit.ts';
import { __setEmbedTransportForTests, __setRerankTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { hiddenCli, hiddenReport, openCli } from '../src/commands/beliefs-hidden.ts';
import { ownerConfirmsRecord } from '../src/commands/beliefs-replay-purges.ts';
import { runExport } from '../src/commands/export.ts';
import { runMigrateEngine } from '../src/commands/migrate-engine.ts';
import { runTakesMutation } from '../src/commands/takes-mutation.ts';
import { carryRenameIdentity } from '../src/commands/sync/renames.ts';
import { purgeDeletedPagesCoordinated } from '../src/core/persistence/purge-deleted.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import { parseAllFactsFencesFor } from '../src/core/facts-fence.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { runMigrations } from '../src/core/migrate.ts';
import { operations } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { startPersistenceConsumer } from '../src/core/persistence/service.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { openCopyableBrain, type CopyableBrain } from './helpers/copyable-brain.ts';
import { asRestored } from './helpers/purge-restored.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

type Outcome = Record<string, any>;
const root = mkdtempSync(join(tmpdir(), 'gbrain-purge-withheld-'));
const env = { GBRAIN_HOME: join(root, 'home'), OPENAI_API_KEY: undefined, VOYAGE_API_KEY: undefined, ANTHROPIC_API_KEY: undefined };
const DEVON = 'people/devon-example', ELLIS = 'people/ellis-example', DAY = 'notes/day-example', LONG = 'notes/long-example';
const FACT = 'Keeps the QUARTZTOKEN in a blue locker.', DATE = '2025-03-14';

const page = (title: string, rows: string[], extra = '') => `---\ntype: person\ntitle: ${title}\n---\n# ${title}\n\n${extra}\n\n## Facts\n\n<!--- gbrain:facts:begin -->
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|
${rows.map((claim, i) => `| ${i + 1} | ${claim} | fact | 1.0 | world | medium | ${DATE} |  | test |  |`).join('\n')}
<!--- gbrain:facts:end -->\n`;
const call = (engine: BrainEngine, name: string, params: Record<string, unknown>) => operations.find(o => o.name === name)!.handler({
  engine, config: {}, sourceId: 'default', remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} },
} as unknown as OperationContext, params) as Promise<Outcome>;
async function published(engine: BrainEngine): Promise<void> {
  startPersistenceConsumer(engine, {} as never);
  for (const until = Date.now() + 20_000; Date.now() < until; await Bun.sleep(50)) if (!(await engine.executeRaw("SELECT 1 FROM persistence_effects WHERE kind='withdrawal-mirror' AND state<>'committed'")).length) return;
  throw new Error('withdrawal mirrors did not publish');
}
async function purge(engine: BrainEngine, id: number): Promise<Outcome> {
  await published(engine);
  const dry = await call(engine, 'purge_fact', { id, dry_run: true });
  return call(engine, 'purge_fact', { id, confirm: dry.confirm_token, expected_revision: dry.expected_revision, request_id: randomUUID() });
}

/** What a parameter of a read tool is given: something that would find the page or the fact. */
function argument(name: string, type: unknown, id: number): unknown {
  if (/slug|^page|entity|^id$|^who|^name|subject|^from$|^to$/.test(name)) return type === 'array' ? [DEVON] : name === 'id' && type === 'number' ? id : DEVON;
  if (/query|text|question|phrase|words|topic|claim|prompt|task|pattern/.test(name)) return type === 'array' ? ['QUARTZTOKEN'] : 'QUARTZTOKEN';
  if (/since|date|as_of|day|month/.test(name)) return undefined;
  return name === 'include_expired' || name === 'include_deleted' ? true : undefined;
}
/** Every read tool a remote caller has, called with the page, with the day page and with nothing optional; each answer as text. */
async function readAll(engine: BrainEngine, id: number): Promise<Map<string, string>> {
  const answers = new Map<string, string>();
  for (const op of operations.filter(o => o.mutating !== true && o.localOnly !== true && !/^(sync_|run_|submit_|wait_|watch_)/.test(o.name))) {
    const all: Record<string, unknown> = {}, needed: Record<string, unknown> = {};
    for (const [name, spec] of Object.entries(op.params)) {
      const value = argument(name, spec.type, id);
      if (value !== undefined) all[name] = value;
      if (spec.required) needed[name] = value ?? (spec.type === 'number' ? 1 : spec.type === 'array' ? [DEVON] : DATE);
    }
    const day = Object.fromEntries(Object.entries({ ...needed, ...('slug' in op.params ? { slug: DAY } : {}) }).map(([k, v]) => [k, v === DEVON ? DAY : v]));
    for (const [form, params] of Object.entries({ all: { ...needed, ...all }, needed, day })) {
      const result = await dispatchToolCall(engine, op.name, params, { remote: true, sourceId: 'default' }).catch(error => ({ content: [{ text: String(error) }] }));
      answers.set(`${op.name} (${form})`, JSON.stringify(result.content));
    }
  }
  return answers;
}
/** The tools whose answer gives the fact away. The other person's identical statement is not it: only its own record may hold the words. These two answers name purges in every brain. */
const NAMES_PURGES = /^(policy_snapshot|list_page_purges) /;
const giving = (answers: Map<string, string>, id: number) => [...answers].filter(([name, text]) => new RegExp(`fact_id\\W{1,6}${id}\\b|day-example[^]*QUARTZTOKEN|devon-example[^]{0,400}QUARTZTOKEN|QUARTZTOKEN[^]{0,400}devon-example`, 'i').test(text) || !NAMES_PURGES.test(name) && /\bpurg/i.test(text)).map(([name]) => name);

afterAll(() => rmSync(root, { recursive: true, force: true }));

const NOTICE = 'closed after a restore', archived = '2026-01-01T00:00:00.000Z';
/** A call refused before it reads anything: its arguments are wrong, or this connection never has the tool. */
const NOT_ASKED = /\\"code\\": \\"(invalid_params|trusted_local_only|episodes_disabled|unknown_tool)\\"/;
/** What a closed source may tell another connection: that it is closed. */
const TELLS = /TOKEN|devon|ellis|robin|people\/|notes\/|\bpurg|withh|crossed|hidden fact|fact_id|\b20\d\d-\d\d-\d\d/i;
const said = (r: { content: unknown }) => JSON.stringify(r.content);
const idOf = async (engine: BrainEngine, fact: string) => Number((await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact=$1', [fact]))[0]?.id ?? 0);
const closedNow = async (engine: BrainEngine) => (await readClosedSources(engine)).sort();
const read = async (engine: BrainEngine, slug: string, sourceId = 'default') => {
  const r = await dispatchToolCall(engine, 'get_page', { slug }, { remote: true, sourceId });
  return { refused: r.isError === true, text: said(r) };
};
/** `gbrain beliefs open` as at a terminal, with this answer; `meanwhile` runs while the question is open. */
async function openAt(engine: BrainEngine, answer = 'open', meanwhile: () => Promise<unknown> = async () => {}): Promise<{ printed: string; asked: string[]; opened: string[] }> {
  const printed: string[] = [], asked: string[] = [];
  const { opened, text } = await openCli(engine, undefined, { interactive: () => true, print: t => { printed.push(t); }, ask: async prompt => {
    asked.push(`${printed.join('\n')}${prompt}`);
    await meanwhile();
    return answer;
  } });
  return { printed: [...printed, text].join('\n'), asked, opened };
}
/** The engine with `before` run ahead of each statement on the coverage rows, in a transaction too. */
const watching = (engine: BrainEngine, before: () => Promise<unknown>): BrainEngine => new Proxy(engine, { get: (of, name) => {
  const member = Reflect.get(of, name);
  if (name === 'executeRaw') return async (sql: string, params?: unknown[]) => { if (sql.includes('access_pending_coverage')) await before(); return of.executeRaw(sql, params); };
  if (name === 'transaction') return (run: (tx: BrainEngine) => Promise<unknown>) => of.transaction(tx => run(watching(tx, before)));
  return typeof member === 'function' ? member.bind(of) : member;
} });
const addSource = (engine: BrainEngine, id: string) => engine.executeRaw('INSERT INTO sources(id,name) VALUES($1,$1)', [id]);
const exported = (dir: string): string => existsSync(dir) ? readdirSync(dir, { recursive: true, withFileTypes: true }).filter(e => e.isFile()).map(e => readFileSync(join(e.parentPath, e.name), 'utf8')).join('\n') : '';

for (const kind of testBackends()) {
  describe(`a closed source and other callers (${kind})`, () => {
    let brain: CopyableBrain, restored: BrainEngine, devon: number, replay: PurgeReplayResult;
    const TEAM = 'notes/team-example', SUM = 'concepts/lockers', both = { remote: true as const, sourceId: 'team', auth: { token: 't', clientId: 'reader', scopes: ['read', 'write'], sourceId: 'team', allowedSources: ['default', 'team'] } as never };
    const stored = async () => (await restored.executeRaw<{ compiled_truth: string }>('SELECT compiled_truth FROM pages WHERE slug=$1', [DEVON]))[0]!.compiled_truth;
    const remote = async (name: string, params: Record<string, unknown>) => {
      const r = await dispatchToolCall(restored, name, { request_id: randomUUID(), ...params }, { remote: true, sourceId: 'default' });
      return { refused: r.isError === true, text: said(r) };
    };
    beforeAll(() => withEnv(env, async () => {
      brain = await openCopyableBrain(kind, root);
      await registerLocalWriter(brain.engine, 'cli');
      await addSource(brain.engine, 'team');
      await importFromContent(brain.engine, DEVON, page('Devon Example', [FACT, 'Likes tea.']), { noEmbed: true });
      await importFromContent(brain.engine, ELLIS, page('Ellis Example', ['Likes rain.']), { noEmbed: true });
      await runExtractFacts(brain.engine, { slugs: [DEVON, ELLIS] });
      devon = await idOf(brain.engine, FACT);
      await importFromContent(brain.engine, DAY, `---\ntype: note\ntitle: Day\n---\n# Day\n\n<!-- timeline -->\n\n- **2026-11-17** | event_fact — ${FACT} fact_id=${devon}\n`, { noEmbed: true });
      await importFromContent(brain.engine, TEAM, '---\ntype: note\ntitle: Team\n---\n# Team\n\nThe team meets on Fridays.\n', { noEmbed: true, sourceId: 'team' });
      // What a dream wrote in the other source from Devon's page, and a link from there.
      await importFromContent(brain.engine, SUM, `---\ntype: concept\ntitle: Lockers\nsynthesized_by: dream\n---\n# Lockers\n\nSummary: ${FACT}\n`, { noEmbed: true, sourceId: 'team' });
      await brain.engine.addLink(SUM, DEVON, 'input', 'synthesized_from', 'concept-provenance', undefined, undefined, { fromSourceId: 'team', toSourceId: 'default' });
      await brain.engine.addLink(DEVON, TEAM, `Devon ${FACT}`, 'mentions', 'manual', undefined, undefined, { fromSourceId: 'default', toSourceId: 'team' });
      // A long page is stored in pieces; its entry is in the last one.
      await brain.engine.setConfig('pages.segmented_storage', 'on');
      await importFromContent(brain.engine, LONG, `---\ntype: note\ntitle: Long\n---\n# Long\n\n${'Notes on launch planning and pricing.\n\n'.repeat(40_000)}Copied: ${FACT} fact_id=${devon}\n`, { noEmbed: true });
      await published(brain.engine);
      const archivedAt = new Date().toISOString();
      restored = await brain.copy();
      await registerLocalWriter(restored, 'cli');
      await purge(brain.engine, devon);
      // The brain was lost between the two lines of this purge.
      replay = await replayPurges(restored, { lines: (await purgeLinesFromDatabase(brain.engine)).filter(l => l.kind === 'intent'), archivedAt, apply: true });
    }), 240_000);
    afterAll(() => withEnv(env, () => brain?.close()), 120_000);

    test('search, page reads, lists, recall and every other read give a remote caller nothing but that the source is closed', () => withEnv(env, async () => {
      expect(devon).toBeGreaterThan(0);
      expect(replay.replays).toMatchObject([{ outcome: 'unverified', withheld: [devon] }]);
      expect((await restored.executeRaw('SELECT body_storage FROM pages WHERE slug=$1', [LONG]))).toEqual([{ body_storage: 'segmented' }]);
      for (const slug of [LONG, DEVON, DAY, ELLIS]) expect({ slug, refused: (await read(restored, slug)).refused }).toEqual({ slug, refused: true });
      // The brain the purge ran in still has the day's entry in that page's text, so the same calls find it there.
      expect(giving(await readAll(brain.engine, devon), devon)).toContain('get_page (day)');
      for (const hatch of [undefined, '1']) await withEnv({ GBRAIN_REMOTE_PRIVATE_PAGES: hatch }, async () => {
        const answers = await readAll(restored, devon);
        expect({ hatch, giving: giving(answers, devon) }).toEqual({ hatch, giving: [] });
        expect({ hatch, silent: [...answers].filter(([, text]) => !new RegExp(NOTICE, 'i').test(text) && !NOT_ASKED.test(text)).map(([name, text]) => `${name}: ${text.slice(0, 200)}`) }).toEqual({ hatch, silent: [] });
      });
      const empty = (await remote('search', { query: 'QUARTZTOKEN' })).text, list = (await remote('list_pages', {})).text, recall = (await remote('recall', { query: 'QUARTZTOKEN', include_expired: true })).text;
      for (const text of [empty, list, recall]) {
        expect(text).toContain('does not mean that there are no notes');
        expect(text).toContain('[gbrain degraded: ');
        expect(text).toContain('gbrain beliefs open');
        expect(text).not.toMatch(/true negative|access_policy_pending|Retry in a minute/);
        expect(text.replaceAll('QUARTZTOKEN', '')).not.toMatch(TELLS);
      }
    }), 600_000);

    test('a source the restore could tell is another one stays open, and shows nothing of the closed one through links or what was derived from it', () => withEnv(env, async () => {
      expect(await closedNow(restored)).toEqual(['default']);
      const own = await read(restored, TEAM, 'team');
      expect({ refused: own.refused, fridays: own.text.includes('on Fridays'), notice: own.text.includes(NOTICE) }).toEqual({ refused: false, fridays: true, notice: false });
      // The same calls on the brain before the restore show what a leak looks like.
      const calls: Array<[string, Record<string, unknown>]> = [['get_page', { slug: SUM }], ['search', { query: 'Lockers QUARTZTOKEN' }], ['get_backlinks', { slug: TEAM }], ['get_links', { slug: SUM }], ['traverse_graph', { slug: TEAM, direction: 'both' }], ['search', { query: 'QUARTZTOKEN', source_id: '__all__' }]];
      const shown = async (engine: BrainEngine) => (await Promise.all(calls.map(async ([name, params]) => said(await dispatchToolCall(engine, name, params, both)).replaceAll('Lockers QUARTZTOKEN', '')))).map(text => /blue locker|devon-example/i.test(text));
      expect(await shown(brain.engine)).toContain(true);
      expect(await shown(restored)).toEqual(calls.map(() => false));
      expect(said(await dispatchToolCall(restored, 'get_page', { slug: TEAM }, both))).toContain(NOTICE);
    }), 120_000);

    test('the search of another connection in an open source is reranked as before, and nothing of the closed source is sent', () => withEnv(env, async () => {
      const documents = new Map<BrainEngine, string>();
      let asking = restored;
      configureGateway({ embedding_model: 'openai:text-embedding-3-small', embedding_dimensions: 1536, reranker_model: 'voyage:rerank-2.5', env: { OPENAI_API_KEY: 'sk-test', VOYAGE_API_KEY: 'pa-test' } });
      __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({ embeddings: values.map(() => Array.from({ length: 1536 }, () => 0.1)), usage: { tokens: 1 } })) as never);
      __setRerankTransportForTests(async (_url, init) => {
        const body = JSON.parse(String(init.body)) as { documents: string[] };
        documents.set(asking, `${documents.get(asking) ?? ''}${body.documents.join('\n')}`);
        return Response.json({ data: body.documents.map((_, index) => ({ index, relevance_score: 1 - index / 100 })), usage: { total_tokens: 1 } });
      });
      try {
        for (asking of [restored, brain.engine]) {
          for (const day of ['Monday', 'Tuesday']) await importFromContent(asking, `notes/${day.toLowerCase()}`, `---\ntype: note\ntitle: ${day}\n---\nThe team keeps bikes and a locker on ${day}.\n`, { noEmbed: true, sourceId: 'team' });
          await asking.setConfig('search.reranker.enabled', 'true');
          await dispatchToolCall(asking, 'query', { query: 'locker', expand: false }, both);
        }
      } finally {
        __setEmbedTransportForTests(null);
        __setRerankTransportForTests(null);
        resetGateway();
      }
      expect(documents.get(brain.engine)).toMatch(/QUARTZTOKEN|devon/i);
      expect(documents.get(restored)).toContain('on Tuesday');
      expect(documents.get(restored)).not.toMatch(/QUARTZTOKEN|devon/i);
    }), 120_000);

    test('an agent with a terminal of its own cannot open it, whatever it sets to be asked, and no tool of another connection can', () => withEnv({ ...env, CI: undefined, GBRAIN_NON_INTERACTIVE: undefined, GBRAIN_INTERACTIVE: '1', GBRAIN_SESSION_AGENT: 'worker' }, async () => {
      const tty = [process.stdin, process.stdout].map(stream => [stream, Object.getOwnPropertyDescriptor(stream, 'isTTY')] as const), asked: string[] = [], ask = async (prompt: string) => {
        asked.push(prompt);
        return prompt.includes('no later purge') ? 'no later purge' : 'open';
      };
      for (const [stream] of tty) Object.defineProperty(stream, 'isTTY', { value: true, configurable: true });
      try {
        await expect(openCli(restored, undefined, { ask, print: t => { asked.push(t); } })).rejects.toMatchObject({ code: 'permission_denied' });
        const { text } = await hiddenCli(restored);
        expect(text).toContain('Only the owner opens');
        expect(text).not.toContain('QUARTZTOKEN');
        expect(operations.filter(o => /belief/.test(`${o.name} ${o.cliHints?.name ?? ''}`)).map(o => o.name)).toEqual([]);
        const path = join(mkdtempSync(join(root, 'record-')), PURGE_MIRROR_FILE);
        writeFileSync(path, readFileSync(join(env.GBRAIN_HOME, '.gbrain', PURGE_MIRROR_FILE)));
        expect(await ownerConfirmsRecord(path, { ask })).toBe(false);
      } finally {
        for (const [stream, was] of tty) if (was) Object.defineProperty(stream, 'isTTY', was); else delete (stream as { isTTY?: boolean }).isTTY;
      }
      expect({ asked, closed: await closedNow(restored) }).toEqual({ asked: [], closed: ['default'] });
    }), 60_000);

    test('gbrain export leaves the closed source out and says so, and refuses that source alone', () => withEnv(env, async () => {
      const dir = join(root, `export-${randomUUID()}`), lines: string[] = [], log = console.log;
      console.log = (...args: unknown[]) => {
        lines.push(args.join(' '));
      };
      let report;
      try {
        report = await runExport(restored, ['--dir', dir]);
      } finally {
        console.log = log;
      }
      expect(report?.closed_sources).toEqual(['default']);
      expect(lines.join('\n')).toContain('Source default was left out');
      const text = exported(dir);
      expect({ team: text.includes('on Fridays'), tea: text.includes('Likes tea.'), rain: text.includes('Likes rain.') }).toEqual({ team: true, tea: false, rain: false });
    }), 120_000);

    test('the owner at the machine still reads it, and the message says where and how to decide', () => withEnv(env, async () => {
      expect((await call(restored, 'get_page', { slug: DEVON })).compiled_truth).toContain(`~~${FACT}~~`);
      const [note] = purgeReplayNotes(replay);
      expect(note).toContain(`can still be read on ${DAY}, ${LONG}, ${DEVON}`);
      expect(note).toContain(`gbrain forget ${devon} --purge --dry-run`);
      const all = purgeReplayNotes(replay).join('\n');
      expect(all).toContain('Source default is closed until you open it');
      expect(all).toContain('run gbrain beliefs open at a terminal');
      expect(all).not.toContain('QUARTZTOKEN');
    }), 60_000);

    test('no remote write changes anything there, each says only that the source is closed, and an import that leaves the row out keeps it', () => withEnv(env, async () => {
      const before = await stored(), { revision: expected_revision } = await call(restored, 'get_page', { slug: DEVON });
      expect(expected_revision).toBeTruthy();
      for (const [name, params] of Object.entries({ put_page: { slug: DEVON, content: page('Devon Example', ['Likes tea.']) }, append_page: { slug: DEVON, text: 'More.' }, edit_page: { slug: DEVON, expected_revision, edits: [{ old_text: 'Likes tea.', new_text: 'Likes coffee.' }] }, delete_page: { slug: DEVON }, add_tag: { slug: DEVON, tag: 'seen' }, add_timeline_entry: { slug: DEVON, date: DATE, summary: 'Seen.' }, forget_fact: { id: devon }, forget: { id: String(devon) } }) as Array<[string, Record<string, unknown>]>) {
        if (!operations.some(o => o.name === name)) continue;
        const answer = await remote(name, params);
        expect({ name, refused: answer.refused, notice: answer.text.includes(NOTICE) ? '' : answer.text, says: /QUARTZTOKEN|\bpurg|withh|crossed|fact_id/i.test(answer.text) ? answer.text : '' }).toEqual({ name, refused: true, notice: '', says: '' });
      }
      expect(await stored()).toBe(before);
      await importFromContent(restored, DEVON, page('Devon Example', ['Likes tea.', 'Owns a bike.']), { noEmbed: true, sourcePath: `${DEVON}.md` });
      const after = await stored();
      expect(after).toContain(`~~${FACT}~~`);
      expect(after).toContain('Owns a bike.');
      expect((await restored.executeRaw('SELECT 1 FROM facts WHERE id=$1 AND expired_at IS NOT NULL', [devon])).length).toBe(1);
      const table = ['<!--- gbrain:facts:begin -->', 'My own note.', '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |', `|${'---|'.repeat(10)}`,
        '| 1 | Owns a kite. | fact | 0.734 | world | medium | 2026-01-01 |  | manual |  |', '<!--- gbrain:facts:end -->'].join('\n');
      await importFromContent(restored, DEVON, `---\ntype: person\ntitle: Devon Example\n---\n# Devon Example\n\nLikes tea.\n\n## Facts\n\n${table}\n`, { noEmbed: true, sourcePath: `${DEVON}.md` });
      const beside = await stored();
      expect(['My own note.', '| 1 | Owns a kite. | fact | 0.734 |', `~~${FACT}~~`].filter(part => !beside.includes(part))).toEqual([]);
      expect(await closedNow(restored)).toEqual(['default']);
    }), 120_000);

    test('an error in the folder rules of the source and what is undecided each keep it closed, whichever is settled first', () => withEnv(env, async () => {
      const rows = () => restored.executeRaw<{
        prefix: string;
        detail: Record<string, unknown>
      }>("SELECT prefix, detail FROM access_pending_coverage WHERE source_id='default' AND reason='invalid' ORDER BY prefix");
      const before = await rows();
      expect(before).toMatchObject([{ prefix: '', }]);
      expect(typeof before[0]!.detail.purge_replay).toBe('object');
      await markPolicyInvalid(restored, 'default', [''], { problems: [{ line: 4, message: 'bad' }] });
      expect(await coverageRows(restored, 'default')).toMatchObject([{ prefix: '', detail: { problems: [{ line: 4, message: 'bad' }] } }]);
      expect(JSON.stringify(await coverageRows(restored, 'default'))).not.toContain('purge');
      expect(await rows()).toMatchObject(before);
      await clearPolicyInvalid(restored, 'default');
      expect(await rows()).toEqual(before);
      expect(await coverageRows(restored, 'default')).toEqual([]);
      expect((await read(restored, ELLIS)).refused).toBe(true);
    }), 60_000);

    test('a restart, an upgrade and deleting what is listed open nothing; gbrain beliefs hidden lists it without its words, and only gbrain beliefs open opens it', () => withEnv(env, async () => {
      await restored.initSchema();
      await restored.setConfig('version', String(Number(await restored.readStoredConfigValue('version')) - 1));
      await runMigrations(restored);
      expect(await closedNow(restored)).toEqual(['default']);
      const listed = await hiddenCli(restored);
      expect(listed.value).toMatchObject({ closed_sources: ['default'], undecided: [{ kind: 'fact', id: devon, delete_argv: ['gbrain', 'forget', String(devon), '--purge', '--dry-run', '--source', 'default'] }] });
      expect(listed.text + JSON.stringify(listed.value)).not.toContain('QUARTZTOKEN');
      expect(listed.text).toContain('gbrain beliefs open at a terminal');
      const no = await openAt(restored, 'yes');
      expect(no.asked).toHaveLength(1);
      expect(no.asked[0]).toContain(FACT);
      expect({ opened: no.opened, closed: await closedNow(restored) }).toEqual({ opened: [], closed: ['default'] });
      // An agent at the machine deletes the last item.
      await asRestored(root, restored, () => purge(restored, devon));
      expect({ fact: await idOf(restored, FACT), closed: await closedNow(restored), refused: (await read(restored, DEVON)).refused }).toEqual({ fact: 0, closed: ['default'], refused: true });
      expect((await openAt(restored)).asked[0]).toContain(`fact ${devon} is no longer there`);
      expect(await closedNow(restored)).toEqual([]);
      const shown = await read(restored, DEVON);
      expect({ refused: shown.refused, tea: shown.text.includes('Likes tea.'), fact: shown.text.includes('QUARTZTOKEN'), notice: shown.text.includes(NOTICE) }).toEqual({ refused: false, tea: true, fact: false, notice: false });
    }), 240_000);
  });

  describe(`files imported into a closed source (${kind})`, () => {
    let brain: CopyableBrain, restored: BrainEngine, held: number;
    const header = `| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|${'---|'.repeat(10)}`;
    const table = (rows: Array<[number, string, string?, string?]>, note = '') => `<!--- gbrain:facts:begin -->\n${note}${header}\n${rows.map(([n, claim, source = 'manual', context = '']) => `| ${n} | ${claim} | fact | 1.0 | world | medium | ${DATE} |  | ${source} | ${context} |`).join('\n')}\n<!--- gbrain:facts:end -->`;
    const file = (body: string, timeline = '') => `---\ntype: person\ntitle: Devon Example\n---\n# Devon Example\n\n${body}\n${timeline && `\n<!-- timeline -->\n\n${timeline}\n`}`;
    const load = (content: string) => importFromContent(restored, DEVON, content, { noEmbed: true, sourcePath: `${DEVON}.md` });
    const now = async () => (await restored.executeRaw<{ body: string; tail: string }>('SELECT compiled_truth AS body, timeline AS tail FROM pages WHERE slug=$1', [DEVON]))[0]!;
    const rows = async () => Object.values(await now()).flatMap(text => parseAllFactsFencesFor(text ?? '').facts).map(f => ({ n: f.rowNum, claim: f.claim, source: f.source, by: f.supersededBy }));
    beforeAll(() => withEnv(env, async () => {
      brain = await openCopyableBrain(kind, root);
      await registerLocalWriter(brain.engine, 'cli');
      await importFromContent(brain.engine, DEVON, file(table([[1, FACT, 'phone call']])), { noEmbed: true });
      await runExtractFacts(brain.engine, { slugs: [DEVON] });
      const archivedAt = new Date().toISOString();
      held = await idOf(brain.engine, FACT);
      restored = await brain.copy();
      await registerLocalWriter(restored, 'cli');
      await purge(brain.engine, held);
      await replayPurges(restored, { lines: (await purgeLinesFromDatabase(brain.engine)).filter(l => l.kind === 'intent'), archivedAt, apply: true });
    }), 240_000);
    afterAll(() => withEnv(env, () => brain?.close()), 120_000);

    for (const note of ['', 'My own note.\n']) test(`the withheld row keeps its source beside a row with the same words, and no number is used twice${note ? ', in a table with a note' : ''}`, () => withEnv(env, async () => {
      expect(await rows()).toMatchObject([{ n: 1, claim: FACT, source: 'phone call' }]);
      for (const number of [7, 1]) {
        await load(file(table([[number, FACT, 'letter']], note)));
        expect((await rows()).filter(r => r.claim === FACT).map(r => r.source).sort()).toEqual(expect.arrayContaining(['letter', 'phone call']));
      }
      const content = file(table([[1, 'Owns a kite.']], note), table([[2, '~~Owned a bike.~~', 'manual', 'superseded by #1'], [8, 'Met Robin.']]));
      await load(content);
      await runExtractFacts(restored, { slugs: [DEVON] });
      const after = await rows();
      // The rows of the file keep their numbers, so what one says about another still holds.
      expect(after).toEqual(expect.arrayContaining([['Owns a kite.', 1], ['Owned a bike.', 2], ['Met Robin.', 8]].map(([claim, n]) => expect.objectContaining({ claim, n }))));
      expect(after.find(r => r.n === 2)!.by).toBe(1);
      expect(after.filter(r => r.source === 'phone call')).toHaveLength(1);
      expect(new Set(after.map(r => r.n)).size).toBe(after.length);
      if (note) expect((await now()).body).toContain(note.trim());
      // A later import of the same file changes nothing.
      const before = await now();
      await load(content);
      expect(await now()).toEqual(before);
      expect((await restored.executeRaw('SELECT expired_at IS NOT NULL AS hidden FROM facts WHERE id=$1', [held]))).toEqual([{ hidden: true }]);
      await load(file(table([[1, FACT, 'phone call'], [2, FACT, 'letter']])));
      expect((await rows()).map(r => [r.n, r.source])).toEqual([[1, 'phone call'], [2, 'letter']]);
      // Only the row the restore withheld, for the next case.
      await restored.executeRaw('UPDATE pages SET compiled_truth=$2 WHERE slug=$1', [DEVON, (await now()).body.split('\n').filter(line => !line.includes('letter')).join('\n')]);
    }), 120_000);

    test('a facts table that no row can go into refuses the file instead of losing the withheld row', () => withEnv(env, async () => {
      const before = await now();
      for (const body of [`${table([[1, 'Owns a kite.']], 'My own note.\n')}\n\n${table([[2, 'Owns a bike.']])}`, table([[1, 'Owns a kite.']]).replace('| # | claim |', '| # | remark |')]) {
        await expect(load(file(body))).rejects.toThrow(/^Fence (repeated_marker|no_header): /);
        expect(await now()).toEqual(before);
      }
      // Two tables gbrain can put together itself are no reason to refuse.
      await load(file(`${table([[1, 'Owns a kite.']])}\n\n${table([[2, 'Owns a bike.']])}`));
      expect((await rows()).map(r => r.source).sort()).toEqual(['manual', 'manual', 'phone call']);
    }), 120_000);

    test('a row that differs in a number that is zero or in its end date is another row', () => withEnv(env, async () => {
      const wide = `| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context | claim_metric | claim_value | claim_unit | claim_period |\n|${'---|'.repeat(14)}`;
      const one = (n: number, until: string, value: string) => file(`<!--- gbrain:facts:begin -->\n${wide}\n| ${n} | ${FACT} | fact | 1.0 | world | medium | ${DATE} | ${until} | count |  | lockers | ${value} | pcs |  |\n<!--- gbrain:facts:end -->`);
      const counted = async () => Object.values(await now()).flatMap(text => parseAllFactsFencesFor(text ?? '').facts).filter(f => f.source === 'count').map(f => `${f.claimValue ?? 'none'} until ${f.validUntil}`).sort();
      await load(one(1, '2025-06-01', '0'));
      expect(await counted()).toEqual(['0 until 2025-06-01']);
      await load(one(7, '2025-06-01', ''));
      expect(await counted()).toEqual(['0 until 2025-06-01', 'none until 2025-06-01']);
      await load(one(7, '', '0'));
      expect((await counted()).slice(0, 2)).toEqual(['0 until 2025-06-01', expect.stringMatching(/^0 until 202[6-9]/)]);
      const before = await now();
      await load(one(7, '', '0'));
      expect(await now()).toEqual(before);
    }), 120_000);

    test('a withheld row goes back as it was written, and still names the row that replaced it', () => withEnv(env, async () => {
      const wide = `| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context | claim_metric | claim_value | claim_unit | claim_period |\n|${'---|'.repeat(14)}`;
      const row = (n: number, claim: string, context: string, value: string, note = '') => `| ${n} | ${claim} | fact | 0.734 | world | medium | ${DATE} |  | invoice |  ${context} | total | ${value} |  |  |${note}`;
      const written = (...lines: string[]) => file(`<!--- gbrain:facts:begin -->\n${wide}\n${lines.join('\n')}\n<!--- gbrain:facts:end -->`);
      await load(written(row(1, FACT, '', '€1,200'), row(2, `~~${FACT}~~`, 'superseded by #1', '9007199254740993')));
      await load(written(row(1, 'Owns a kite.', '', '€15')));
      const body = (await now()).body, line = (value: string) => body.split('\n').find(l => l.includes(value)) ?? '';
      expect(line('€15')).toBe(row(1, 'Owns a kite.', '', '€15'));
      const kept = /^\| (\d+) \| ~~Keeps/.exec(line('€1,200'))?.[1];
      expect(line('€1,200')).toContain('| 0.734 |');
      expect(line('9007199254740993')).toContain(`superseded by #${kept}`);
      expect(new Set((await rows()).map(r => r.n)).size).toBe((await rows()).length);
      // The same row for another amount is another row.
      await load(written(row(1, FACT, '', '$1,200')));
      expect((await now()).body).toContain('€1,200');
      expect((await now()).body).toContain('$1,200');
      const before = await now();
      await load(written(row(1, FACT, '', '$1,200')));
      expect(await now()).toEqual(before);
    }), 120_000);

    test('a withheld row follows the ordinary fact that replaced it, or names none when that one is gone', () => withEnv(env, async () => {
      const NEWER = 'No more invoices.', KITE = 'Owns a kite.', NOTE = 'note: superseded by #7';
      type Row = [number, string, string?, string?];
      const start: Row[] = [[1, NEWER]];
      const kept = async () => (await now()).body.split('\n').find(line => line.includes(`~~${FACT}~~`));
      const cases: Array<{ stored?: Row[]; context?: string; body: Row[]; tail?: Row[]; says: string }> = [
        { body: [[1, KITE], [7, NEWER]], says: 'superseded by #7' },
        { body: [[1, KITE]], tail: [[7, NEWER]], says: 'superseded by #7' },
        { body: [[1, NEWER, 'letter']], says: 'superseded by #1' },
        { body: [[3, KITE]], says: 'superseded by #1' },
        { body: [[1, KITE]], says: 'superseded by #0' },
        // Another row with the same words is not the one it named.
        { body: [[1, KITE], [7, NEWER, 'letter']], says: 'superseded by #0' },
        { stored: [[1, NEWER], [8, NEWER, 'email']], body: [[1, KITE], [8, NEWER, 'email']], says: 'superseded by #0' },
        { stored: [[1, NEWER], [8, NEWER, 'email']], body: [[1, NEWER, 'email']], says: 'superseded by #0' },
        { stored: [[1, NEWER], [8, NEWER]], body: [[1, KITE], [9, NEWER]], says: 'superseded by #0' },
        // A later mention in a note never becomes the reference.
        { context: `superseded by #1 ; ${NOTE}`, body: [[1, KITE], [7, 'Met Robin.']], says: `superseded by #0 ; ${NOTE}` },
      ];
      for (const { stored = start, context = 'superseded by #1', body, tail, says } of cases) {
        await restored.executeRaw("UPDATE pages SET compiled_truth=$2, timeline='' WHERE slug=$1", [DEVON, table([...stored, [2, `~~${FACT}~~`, 'phone call', context]])]);
        const content = file(table(body), tail && table(tail));
        await load(content);
        expect(await kept()).toEndWith(` ${says} |`);
        const before = await now();
        await load(content);
        expect(await now()).toEqual(before);
      }
    }), 120_000);
  });

  describe(`what closes and opens a source (${kind})`, () => {
    let brain: CopyableBrain;
    const LOCKER = 'people/robin-example', MOVED = 'people/robin-moved', SYNC = 'notes/sync-example';
    const text = async (engine: BrainEngine, slug: string) => (await engine.executeRaw<{ body: string }>("SELECT compiled_truth || timeline AS body FROM pages WHERE slug=$1", [slug]))[0]?.body ?? '';
    const intents = async (requestOf: number) => (await purgeLinesFromDatabase(brain.engine)).filter((l): l is Extract<PurgeMirrorLine, { kind: 'intent' }> => l.kind === 'intent' && !!l.fact_ids?.includes(requestOf));
    const entry = (words: string) => `---\ntype: note\ntitle: Sync\n---\n# Sync\n\nAgenda.\n\n<!-- timeline -->\n\n- **2026-11-17** | meeting — Opened.${words}\n`;

    beforeEach(() => withEnv(env, async () => {
      brain = await openCopyableBrain(kind, root);
      await registerLocalWriter(brain.engine, 'cli');
    }), 120_000);
    afterEach(() => withEnv(env, () => brain?.close()), 120_000);

    /** A brain with `fact` on LOCKER and, in a brain restored from before, an unfinished purge of it replayed. `before`: more in the backup. `replayIt`: another way to replay. */
    async function withheldOn(fact: string, before: (id: number) => Promise<unknown> = async () => {}, replayIt?: (restored: BrainEngine, id: number, archivedAt: string) => Promise<PurgeReplayResult>) {
      await importFromContent(brain.engine, LOCKER, page('Robin Example', [fact, 'Likes rain.']), { noEmbed: true });
      await runExtractFacts(brain.engine, { slugs: [LOCKER] });
      const id = await idOf(brain.engine, fact);
      await before(id);
      await published(brain.engine);
      const archivedAt = new Date().toISOString(), restored = await brain.copy();
      await registerLocalWriter(restored, 'cli');
      await purge(brain.engine, id);
      const lines = await intents(id), again = () => replayPurges(restored, { lines, archivedAt, apply: true });
      const replay = await (replayIt ? replayIt(restored, id, archivedAt) : again());
      expect(purgeReplayExitCode(replay)).toBe(19);
      return { id, restored, again, replay, closed: async (slug: string) => (await read(restored, slug)).refused };
    }

    /** The record of one purge of this file's own brain home, changed by `change`, in a folder of its own. */
    async function recordWith(id: number, change: (line: string) => string): Promise<PurgeRecord> {
      const { request } = (await intents(id))[0]!, path = join(mkdtempSync(join(root, 'record-')), PURGE_MIRROR_FILE);
      writeFileSync(path, `${readFileSync(join(env.GBRAIN_HOME, '.gbrain', PURGE_MIRROR_FILE), 'utf8').split('\n').filter(line => line.includes(request)).map(change).join('\n')}\n`);
      return readPurgeRecord(path);
    }

    test('ordinary purges, syncs, retention and upgrades close nothing, also with a record from an earlier version, and neither does a replay that knows every purge', () => withEnv(env, async () => {
      await addSource(brain.engine, 'team');
      await importFromContent(brain.engine, LOCKER, page('Robin Example', ['Hides the TEAKTOKEN in a drum.', 'Likes rain.']), { noEmbed: true });
      await importFromContent(brain.engine, SYNC, entry(''), { noEmbed: true });
      await runExtractFacts(brain.engine, { slugs: [LOCKER] });
      const id = await idOf(brain.engine, 'Hides the TEAKTOKEN in a drum.');
      await published(brain.engine);
      const archivedAt = new Date().toISOString(), restored = await brain.copy(), known = await brain.copy();
      await purge(brain.engine, id);
      const recorded = readFileSync(join(env.GBRAIN_HOME, '.gbrain', PURGE_MIRROR_FILE), 'utf8');
      // An earlier version wrote no checksum.
      writeFileSync(join(env.GBRAIN_HOME, '.gbrain', PURGE_MIRROR_FILE), recorded.split('\n').map(line => {
        if (!line) return line;
        const rest = JSON.parse(line);
        delete rest.sum;
        return JSON.stringify(rest);
      }).join('\n'));
      try {
        await brain.engine.initSchema();
        await brain.engine.setConfig('version', String(Number(await brain.engine.readStoredConfigValue('version')) - 1));
        await runMigrations(brain.engine);
      } finally {
        writeFileSync(join(env.GBRAIN_HOME, '.gbrain', PURGE_MIRROR_FILE), recorded);
      }
      await importFromContent(brain.engine, LOCKER, page('Robin Example', ['Likes rain.', 'Likes snow.']), { noEmbed: true, sourcePath: `${LOCKER}.md` });
      await brain.engine.softDeletePage(SYNC, { sourceId: 'default' });
      expect(await closedNow(brain.engine)).toEqual([]);
      expect((await read(brain.engine, LOCKER)).refused).toBe(false);
      // The same purge, finished and with its record whole, replayed after a restore.
      await registerLocalWriter(known, 'cli');
      expect((await replayPurges(known, { lines: await purgeLinesFromDatabase(brain.engine), archivedAt, apply: true })).replays).toMatchObject([{ outcome: 'complete' }]);
      expect(await closedNow(known)).toEqual([]);
      // A preview closes nothing either.
      expect((await replayPurges(restored, { lines: await intents(id), archivedAt, apply: false })).replays).toMatchObject([{ withheld: [id] }]);
      expect(await closedNow(restored)).toEqual([]);
    }), 240_000);

    test('a damaged record cannot say which source it is, so every source closes, until the owner opens them with one answer', () => withEnv(env, async () => { for (const damage of [(line: string) => line.slice(0, -20), (line: string) => line.replace(/"kind":"committed"(.*?)"request":"\w/, '"kind":"committed"$1"request":"0'),
        // An earlier version's line, whole but for its source.
        (line: string) => { const { sum, source_id, source_incarnation, ...rest } = JSON.parse(line); return JSON.stringify(rest); }]) {
      const fact = `Hides the ZINCTOKEN${randomUUID().slice(0, 8)} in a boot.`;
      await addSource(brain.engine, 'team').catch(() => undefined);
      await importFromContent(brain.engine, 'notes/team-example', '---\ntype: note\ntitle: Team\n---\n# Team\n\nThe team meets.\n', { noEmbed: true, sourceId: 'team' });
      const { restored, replay } = await withheldOn(fact, undefined, async (to, id, archivedAt) => {
        const record = await recordWith(id, damage);
        return replayPurges(to, { lines: record.lines, record, archivedAt, apply: true });
      });
      expect(replay.record).toMatchObject({ state: 'incomplete', closed: true });
      expect(await closedNow(restored)).toEqual(['default', 'team']);
      expect((await read(restored, 'notes/team-example', 'team')).text).toContain(NOTICE);
      expect(purgeReplayNotes(replay).join('\n')).toContain('Nothing says in which source that text is');
      await runMigrations(restored);
      expect(await closedNow(restored)).toEqual(['default', 'team']);
      const { undecided } = await hiddenReport(restored);
      expect(undecided.filter(i => i.kind === 'unknown').map(i => i.source_id)).toEqual(['default', 'team']);
      expect(purgeReplayNotes(replay).join('\n')).toContain('run gbrain beliefs open at a terminal, also if you purged nothing');
      expect((await openAt(restored, 'later')).asked).toHaveLength(1);
      expect(await closedNow(restored)).toEqual(['default', 'team']);
      expect(await openAt(restored)).toMatchObject({ opened: ['default', 'team'] });
      expect(await closedNow(restored)).toEqual([]);
      await runMigrations(restored);
      expect({ closed: await closedNow(restored), asked: (await openAt(restored)).asked }).toEqual({ closed: [], asked: [] });
    } }), 240_000);

    test('without the file that counts its purges, a record cannot say that none is missing: every source closes, and the word of its owner at the next restore opens nothing that is closed', () => withEnv(env, async () => {
      await addSource(brain.engine, 'team');
      const never = await brain.copy(), fact = 'Hides the ZIRCONTOKEN in a crate.', reads: PurgeRecord[] = [];
      let at = '';
      const { restored, replay } = await withheldOn(fact, undefined, async (to, id, archivedAt) => {
        reads.push(await recordWith(id, line => line));
        at = archivedAt;
        return replayPurges(to, { lines: reads[0]!.lines, record: reads[0], archivedAt, apply: true });
      });
      expect({ fact: await idOf(restored, fact), record: replay.record }).toEqual({ fact: 0, record: { state: 'incomplete', unmarked: true, closed: true } });
      expect(await closedNow(restored)).toEqual(['default', 'team']);
      expect((await hiddenReport(restored)).undecided.map(i => [i.source_id, i.kind])).toEqual([['default', 'unknown'], ['team', 'unknown']]);
      expect(purgeReplayExitCode(await replayPurges(restored, { lines: reads[0]!.lines, record: reads[0], archivedAt: at, apply: true, confirmed: true }))).toBe(19);
      expect((await hiddenReport(restored)).undecided).toHaveLength(2);
      expect(await closedNow(restored)).toEqual(['default', 'team']);
      const vouched = await brain.copy();
      await registerLocalWriter(vouched, 'cli');
      expect(await replayPurges(vouched, { lines: reads[0]!.lines, record: reads[0], archivedAt: at, apply: true, confirmed: true })).toMatchObject({ record_confirmed: true });
      expect(await closedNow(vouched)).toEqual([]);
      // No record at all: it closes a brain that made a purge before the backup, and not one that shows none.
      const none = readPurgeRecord(join(mkdtempSync(join(root, 'record-')), PURGE_MIRROR_FILE));
      await registerLocalWriter(never, 'cli');
      await replayPurges(never, { lines: null, record: none, archivedAt: at, apply: true });
      expect(await closedNow(never)).toEqual([]);
      const later = await brain.copy();
      expect(purgeReplayExitCode(await replayPurges(later, { lines: null, record: none, archivedAt: new Date().toISOString(), apply: true }))).toBe(19);
      expect(await closedNow(later)).toEqual(['default', 'team']);
    }), 240_000);

    test('a page whose purge may not have finished closes its source until the owner opens it', () => withEnv(env, async () => {
      const PLAN = 'notes/plan-example', IDEA = 'notes/idea-example', note = (title: string, words: string) => `---\ntype: note\ntitle: ${title}\n---\n# ${title}\n\n${words}\n`;
      await importFromContent(brain.engine, PLAN, note('Plan', 'The plan has the AMBERTOKEN.'), { noEmbed: true });
      await importFromContent(brain.engine, IDEA, note('Idea', 'The idea has the JADETOKEN.'), { noEmbed: true });
      const archivedAt = new Date().toISOString(), restored = await brain.copy();
      await registerLocalWriter(restored, 'cli');
      for (const slug of [PLAN, IDEA]) {
        const { revision } = await call(brain.engine, 'get_page', { slug });
        await call(brain.engine, 'delete_page', { slug, purge: true, expected_revision: revision, request_id: randomUUID() });
      }
      // The brain was lost before either purge was known to have finished.
      const lines = (await purgeLinesFromDatabase(brain.engine)).filter(l => l.kind === 'intent' && (l.slug === PLAN || l.slug === IDEA)), again = () => replayPurges(restored, { lines, archivedAt, apply: true });
      const replay = await again(), notes = purgeReplayNotes(replay).join('\n');
      expect({ outcomes: replay.replays.map(r => r.outcome), exit: purgeReplayExitCode(replay), closed: await closedNow(restored) }).toEqual({ outcomes: ['unverified', 'unverified'], exit: 19, closed: ['default'] });
      expect(notes).toContain('gbrain beliefs open at a terminal');
      expect((await read(restored, PLAN)).text).toContain(NOTICE);
      expect((await read(restored, PLAN)).text).not.toContain('AMBERTOKEN');
      await runMigrations(restored);
      const { undecided } = await hiddenReport(restored);
      expect(undecided).toMatchObject([{ kind: 'page', slug: IDEA }, { kind: 'page', slug: PLAN, delete_argv: ['gbrain', 'delete', PLAN, '--source', 'default', '--purge', '--dry-run'] }]);
      const { revision } = await call(restored, 'get_page', { slug: PLAN });
      await asRestored(root, restored, () => call(restored, 'delete_page', { slug: PLAN, purge: true, expected_revision: revision, request_id: randomUUID() }));
      expect({ pages: (await restored.executeRaw<{ slug: string }>('SELECT slug FROM pages ORDER BY 1')).map(r => r.slug), closed: await closedNow(restored) }).toEqual({ pages: [IDEA], closed: ['default'] });
      const { asked } = await openAt(restored);
      expect(asked).toHaveLength(1);
      expect(asked[0]).toContain('Title: Idea');
      expect(asked[0]).toContain(`page ${PLAN} is no longer there`);
      expect(asked[0]).not.toMatch(/AMBERTOKEN|JADETOKEN/);
      expect({ closed: await closedNow(restored), idea: (await read(restored, IDEA)).text.includes('JADETOKEN'), state: (await again()).state }).toEqual({ closed: [], idea: true, state: 'none' });
    }), 240_000);

    test('every page with the text of a purged one is listed, however many there are', () => withEnv(env, async () => {
      const same = '---\ntype: note\ntitle: Note\n---\nEverybody has the PEARLTOKEN.\n', name = (n: number) => `notes/same-${String(n).padStart(2, '0')}`;
      for (let n = 0; n < 23; n++) await importFromContent(brain.engine, name(n), same, { noEmbed: true });
      const archivedAt = new Date().toISOString(), restored = await brain.copy();
      await registerLocalWriter(restored, 'cli');
      await importFromContent(brain.engine, 'notes/later', same, { noEmbed: true });
      const { revision } = await call(brain.engine, 'get_page', { slug: 'notes/later' });
      await call(brain.engine, 'delete_page', { slug: 'notes/later', purge: true, expected_revision: revision, request_id: randomUUID() });
      await replayPurges(restored, { lines: (await purgeLinesFromDatabase(brain.engine)).filter(l => l.kind !== 'intent' || l.slug === 'notes/later'), archivedAt, apply: true });
      const { undecided } = await hiddenReport(restored);
      expect(undecided.map(i => i.kind === 'page' && i.slug)).toEqual(Array.from({ length: 23 }, (_, n) => name(n)));
      const { asked } = await openAt(restored);
      expect(Array.from({ length: 23 }, (_, n) => n).filter(n => !asked[0]!.includes(`page ${name(n)} may be`))).toEqual([]);
      expect(await closedNow(restored)).toEqual([]);
    }), 240_000);

    test('the printed command deletes the take that was listed, not another one that is in its place by then', () => withEnv(env, async () => {
      const takes = (claim: string) => `---\ntype: person\ntitle: Robin\n---\n# Robin\n\n## Takes\n\n<!--- gbrain:takes:begin -->\n\n| # | claim | kind | who | weight | since | source |\n|---|-------|------|-----|--------|-------|--------|\n| 7 | ${claim} | fact | brain | 0.5 | | |\n<!--- gbrain:takes:end -->\n`;
      await importFromContent(brain.engine, LOCKER, takes('Robin hid the ONYXTOKEN.'), { noEmbed: true });
      await call(brain.engine, 'takes_rebuild', { slug: LOCKER });
      const archivedAt = new Date().toISOString(), restored = await brain.copy();
      await registerLocalWriter(restored, 'cli');
      const id = Number((await call(brain.engine, 'remember', { fact: 'Robin hid the ONYXTOKEN.', entity: LOCKER, provenance: 'test', visibility: 'world', request_id: randomUUID() })).id);
      await purge(brain.engine, id);
      await replayPurges(restored, { lines: await intents(id), archivedAt, apply: true });
      const argvs = async () => (await hiddenReport(restored)).undecided.flatMap(i => i.kind === 'take' && i.delete_argv ? [i.delete_argv.slice(1)] : []), [argv] = await argvs();
      expect(argv).toContain('--expected-revision');
      const remove = async (args: string[]) => {
        try { await runTakesMutation(restored, args.slice(1)); return 0; } catch (error) { return error; } finally { _resetCliExitVerdictForTests(); process.exitCode = 0; }
      };
      const claims = async () => (await restored.executeRaw<{ claim: string }>('SELECT claim FROM takes ORDER BY 1')).map(r => r.claim);
      await restored.executeRaw("UPDATE pages SET slug=slug || '-moved' WHERE slug=$1", [LOCKER]);
      await importFromContent(restored, LOCKER, takes('Robin likes boats.'), { noEmbed: true });
      await call(restored, 'takes_rebuild', { slug: LOCKER });
      await remove(argv!);
      expect(await claims()).toEqual(['Robin hid the ONYXTOKEN.', 'Robin likes boats.']);
      expect((await argvs())[0]).toContain(`${LOCKER}-moved`);
      await remove((await argvs())[0]!);
      expect({ claims: await claims(), closed: await closedNow(restored) }).toEqual({ claims: ['Robin likes boats.'], closed: ['default'] });
    }), 240_000);

    /** A closed source with one fact undecided, and a second replay that leaves another one undecided there. */
    async function twoReplays() {
      const more = 'Hides the MERCURYTOKEN in a flask.', OTHER = 'people/casey-example';
      let second = 0, at = '';
      const { id, restored } = await withheldOn('Hides the RADIUMTOKEN in a sock.', async () => {
        await importFromContent(brain.engine, OTHER, page('Casey', [more]), { noEmbed: true });
        await runExtractFacts(brain.engine, { slugs: [OTHER] });
        second = await idOf(brain.engine, more);
      }, async (to, first, archivedAt) => {
        at = archivedAt;
        return replayPurges(to, { lines: await intents(first), archivedAt, apply: true });
      });
      await purge(brain.engine, second);
      const lines = await intents(second);
      return { restored, id, second, add: async () => { await replayPurges(restored, { lines, archivedAt: at, apply: true }); }, left: async () => (await hiddenReport(restored)).undecided.map(i => i.kind === 'fact' && i.id) };
    }

    test('a replay that leaves something new undecided while the owner answers keeps the source closed, and the owner sees it next', () => withEnv(env, async () => {
      const { restored, id, second, add, left } = await twoReplays();
      expect(await openAt(restored, 'open', add)).toMatchObject({ opened: [] });
      expect({ closed: await closedNow(restored), left: (await left()).sort() }).toEqual({ closed: ['default'], left: [id, second].sort() });
      expect((await openAt(restored)).asked[0]).toContain('MERCURYTOKEN');
      expect(await closedNow(restored)).toEqual([]);
    }), 240_000);

    if (kind === 'postgres') test('a replay that commits between the owner\'s answer and the removal of the mark keeps the source closed', () => withEnv(env, async () => {
      const { restored, id, second, add, left } = await twoReplays();
      let armed = false, added = 0;
      const engine = watching(restored, async () => { if (armed) { armed = false; added += 1; await add(); } });
      const { asked } = await openAt(engine, 'open', async () => { armed = true; });
      expect({ added, shown: asked[0]!.includes('MERCURYTOKEN'), closed: await closedNow(restored), left: (await left()).sort() }).toEqual({ added: 1, shown: false, closed: ['default'], left: [id, second].sort() });
    }), 240_000);

    test('a stop in the middle of opening leaves everything as it was, and the owner can open it afterwards', () => withEnv(env, async () => {
      const { id, restored, again } = await withheldOn('Hides the THORIUMTOKEN in a clock.');
      let armed = false;
      const engine = watching(restored, async () => { if (armed) throw new Error('stopped here'); });
      await expect(openAt(engine, 'open', async () => { armed = true; })).rejects.toThrow('stopped here');
      expect({ closed: await closedNow(restored), left: (await hiddenReport(restored)).undecided, state: (await again()).state }).toMatchObject({ closed: ['default'], left: [{ kind: 'fact', id }], state: 'unverified' });
      await openAt(restored);
      expect({ closed: await closedNow(restored), state: (await again()).state }).toEqual({ closed: [], state: 'none' });
    }), 240_000);

    test('while nothing can say whether a source is closed it counts as closed, and a mark nobody understands closes it too', () => withEnv(env, async () => {
      const { restored } = await withheldOn('Hides the COBALTTOKEN in a pipe.');
      await restored.executeRaw('ALTER TABLE access_pending_coverage RENAME TO coverage_away');
      try {
        await expect(readClosedSources(restored)).rejects.toThrow('access_pending_coverage');
        const dir = join(root, `export-${randomUUID()}`), exit = process.exit;
        process.exit = (code => { throw new Error(`exit ${code}`); }) as typeof process.exit;
        try { await expect(runExport(restored, ['--dir', dir])).rejects.toThrow('exit 1'); } finally { process.exit = exit; }
        expect(exported(dir)).toBe('');
        await expect(openAt(restored)).rejects.toThrow('access_pending_coverage');
        await expect(runMigrateEngine(restored, ['--to', kind === 'pglite' ? 'postgres' : 'pglite'])).rejects.toThrow();
        const page = await dispatchToolCall(restored, 'get_page', { slug: LOCKER }, { remote: true, sourceId: 'default' }).catch(error => ({ content: [{ text: String(error) }] }));
        expect(said(page)).not.toMatch(/COBALTTOKEN|Likes rain/);
      } finally { await restored.executeRaw('ALTER TABLE coverage_away RENAME TO access_pending_coverage'); }
      expect(await closedNow(restored)).toEqual(['default']);
      // A copy into the other engine would not know that it is closed.
      await expect(runMigrateEngine(restored, ['--to', kind === 'pglite' ? 'postgres' : 'pglite'])).rejects.toMatchObject({ code: 'confirmation_required' });
      for (const mark of ['null', 'true', '{}', '{"a": 5}', '{"a": {"purges": {"b": {"withheld": 5}}}}']) {
        // The database lets only an opening take marks away, so writing one over the others needs what the opening sets.
        await restored.transaction(async tx => {
          await tx.executeRaw("SELECT set_config('gbrain.open_closed_source', 'on', true)");
          await tx.executeRaw("UPDATE access_pending_coverage SET detail = jsonb_build_object('purge_replay', $1::text::jsonb)", [mark]);
        });
        expect({ mark, closed: await closedNow(restored), refused: (await read(restored, LOCKER)).refused, left: (await hiddenReport(restored)).undecided.map(i => i.kind) }).toEqual({ mark, closed: ['default'], refused: true, left: ['unknown'] });
        await closeAfterReplay(restored, 'next', { default: { at: archived, purges: { p: { withheld: [1] } } } });
        expect({ mark, left: (await hiddenReport(restored)).undecided.map(i => i.kind) }).toEqual({ mark, left: mark === '{}' ? ['fact'] : ['fact', 'unknown'] });
      }
      await openAt(restored);
      expect(await closedNow(restored)).toEqual([]);
    }), 240_000);

    test('a restored brain from before sources could be closed is closed by its upgrade', () => withEnv(env, async () => {
      let latest: string | null = null;
      const { id, restored, replay } = await withheldOn('Hides the CERIUMTOKEN in a mug.', undefined, async (to, of, archivedAt) => {
        latest = await to.readStoredConfigValue('version');
        await to.executeRaw('DROP TABLE access_pending_coverage');
        await to.setConfig('version', '282');
        return replayPurges(to, { lines: await intents(of), archivedAt, apply: true });
      });
      expect({ closed: replay.closed_sources, now: await closedNow(restored) }).toEqual({ closed: ['default'], now: ['default'] });
      await runMigrations(restored);
      expect({ version: await restored.readStoredConfigValue('version'), closed: await closedNow(restored), refused: (await read(restored, LOCKER)).refused, waiting: await restored.executeRaw("SELECT key FROM config WHERE key LIKE 'purge_replay.mark.%'") }).toEqual({ version: latest, closed: ['default'], refused: true, waiting: [] });
      expect((await hiddenReport(restored)).undecided).toMatchObject([{ kind: 'fact', id }]);
      await openAt(restored);
      expect((await read(restored, LOCKER)).refused).toBe(false);
    }), 240_000);

    test('a page renamed onto another one, by a sync, keeps the source closed with nothing left where the restore found it, until the owner says so', () => withEnv(env, async () => {
      const fact = 'Hides the LEADTOKEN in a kettle.', { id, restored, again, closed } = await withheldOn(fact, () => importFromContent(brain.engine, MOVED, page('Robin Moved', ['Likes wind.']), { noEmbed: true }));
      const file = await text(restored, LOCKER);
      await importFromContent(restored, MOVED, `---\ntype: person\ntitle: Robin Example\n---\n${file}`, { noEmbed: true, sourcePath: `${MOVED}.md` });
      await carryRenameIdentity(restored, 'default', LOCKER, MOVED);
      await restored.softDeletePage(LOCKER, { sourceId: 'default' });
      await restored.executeRaw("UPDATE pages SET deleted_at = now() - interval '30 days' WHERE slug=$1", [LOCKER]);
      await purgeDeletedPagesCoordinated(restored, 72);
      await runMigrations(restored);
      expect({ closed: await closed(MOVED), state: (await again()).state }).toEqual({ closed: true, state: 'unverified' });
      const { undecided } = await hiddenReport(restored);
      expect(undecided).toMatchObject([{ kind: 'fact', id }]);
      await openAt(restored);
      expect(await closed(MOVED)).toBe(false);
    }), 240_000);

    test('a withheld take keeps the source closed when its page and row are gone, and when an agent removes it', () => withEnv(env, async () => {
      const take = 'Robin hid the TINTOKEN.', body = (claim: string) => `---\ntype: person\ntitle: Robin\n---\n# Robin\n\nLikes hail.\n\n## Takes\n\n<!--- gbrain:takes:begin -->\n\n| # | claim | kind | who | weight | since | source |\n|---|-------|------|-----|--------|-------|--------|\n| 7 | ${claim} | fact | brain | 0.5 | | |\n<!--- gbrain:takes:end -->\n`;
      await importFromContent(brain.engine, LOCKER, body(take), { noEmbed: true });
      // Another take has the same row number on the page the first one is renamed onto.
      await importFromContent(brain.engine, MOVED, body('Robin likes boats.'), { noEmbed: true });
      const row = async (engine: BrainEngine, claim: string) => (await engine.executeRaw<{
        id: number;
        slug: string
      }>('SELECT k.id::int AS id, p.slug FROM takes k JOIN pages p ON p.id=k.page_id WHERE k.claim=$1 ORDER BY 1', [claim]));
      for (const slug of [LOCKER, MOVED]) await call(brain.engine, 'takes_rebuild', { slug });
      await published(brain.engine);
      const archivedAt = new Date().toISOString(), restored = await brain.copy(), other = await brain.copy(), deleted = await brain.copy();
      const id = Number((await call(brain.engine, 'remember', { fact: take, entity: LOCKER, provenance: 'test', visibility: 'world', request_id: randomUUID() })).id);
      await purge(brain.engine, id);
      const lines = await intents(id);
      for (const engine of [restored, other, deleted]) {
        await registerLocalWriter(engine, 'cli');
        expect((await replayPurges(engine, { lines, archivedAt, apply: true })).replays).toMatchObject([{ outcome: 'unverified', withheld_takes: [{ slug: LOCKER, row: 7 }] }]);
      }
      // As a sync does it: the file under its new name first, then the old page, which goes for good after the retention time.
      await importFromContent(restored, MOVED, await text(restored, LOCKER), { noEmbed: true, sourcePath: `${MOVED}.md` });
      await carryRenameIdentity(restored, 'default', LOCKER, MOVED);
      for (const engine of [restored, deleted]) {
        await engine.softDeletePage(LOCKER, { sourceId: 'default' });
        await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '30 days' WHERE slug=$1", [LOCKER]);
        await purgeDeletedPagesCoordinated(engine, 72);
        await runMigrations(engine);
      }
      // A later replay with a fuller record knows that the purge finished. It no longer finds the take, and that decides nothing.
      const fuller = (await purgeLinesFromDatabase(brain.engine)).filter(l => l.request === lines[0]!.request);
      expect(fuller.map(l => l.kind)).toContain('committed');
      // The rename took the take along, so it is listed under the new name and the command is for its own row. Without a rename it went with its page.
      const now = await row(restored, take);
      expect(now).toEqual([{ id: now[0]!.id, slug: MOVED }]);
      for (const [engine, listed] of [[restored, { slug: MOVED, row: 7, id: now[0]!.id }], [deleted, { slug: LOCKER, row: 7, gone: true }]] as const) {
        const late = await replayPurges(engine, { lines: fuller, archivedAt, apply: true });
        expect({ exit: purgeReplayExitCode(late), state: late.state, closed: late.closed_sources, listed: (await hiddenReport(engine)).undecided }).toMatchObject({ exit: 19, state: 'partial', closed: ['default'], listed: [{ kind: 'take', ...listed }] });
        expect(await closedNow(engine)).toEqual(['default']);
      }
      expect(await row(deleted, take)).toEqual([]);
      expect({ closed: (await read(restored, MOVED)).refused, own: (await row(restored, 'Robin likes boats.')).length }).toEqual({ closed: true, own: 1 });
      await call(other, 'takes_remove', { slug: LOCKER, row_num: 7 });
      expect({ takes: await row(other, take), closed: await closedNow(other), refused: (await read(other, LOCKER)).refused }).toEqual({ takes: [], closed: ['default'], refused: true });
      await openAt(other);
      const shown = await read(other, LOCKER);
      expect({ refused: shown.refused, hail: shown.text.includes('Likes hail.'), take: shown.text.includes('TINTOKEN') }).toEqual({ refused: false, hail: true, take: false });
    }), 240_000);

    test('a page is closed however it comes to state the words: next to its own fact that was purged elsewhere, in its text, or in the title of a new file', () => withEnv(env, async () => {
      const OTHER = 'people/casey-example', BOTH = 'people/drew-example', NEW = 'notes/new-example', shared = 'Has the BRASSTOKEN.', fact = 'Hides the STEELTOKEN in a hat.';
      let first = 0;
      const { restored } = await withheldOn(fact, async () => {
        await importFromContent(brain.engine, OTHER, page('Casey', [shared]), { noEmbed: true });
        await importFromContent(brain.engine, BOTH, page('Drew', [shared], `Somebody said: ${fact}`), { noEmbed: true });
        await runExtractFacts(brain.engine, { slugs: [OTHER, BOTH] });
        first = Number((await brain.engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact=$1 AND source_markdown_slug=$2', [shared, OTHER]))[0]!.id);
      }, async (to, id, archivedAt) => {
        await purge(brain.engine, first);
        return replayPurges(to, { lines: [...await intents(first), ...await intents(id)], archivedAt, apply: true });
      });
      await importFromContent(restored, NEW, `---\ntype: note\ntitle: "${fact}"\n---\nNothing else.\n`, { noEmbed: true, sourcePath: `${NEW}.md` });
      for (const slug of [LOCKER, OTHER, BOTH, NEW]) expect({ slug, words: /(STEEL|BRASS)TOKEN/.test((await read(restored, slug)).text) }).toEqual({ slug, words: false });
    }), 240_000);

    test('a damaged "finished" line does not finish another purge that never did', () => withEnv(env, async () => {
      const fact = 'Hides the CHROMETOKEN in a tent.', OTHER = 'people/casey-example';
      let second = 0;
      const { id, restored, replay, closed } = await withheldOn(fact, async () => {
        await importFromContent(brain.engine, OTHER, page('Casey', ['Likes the COPPERTOKEN.']), { noEmbed: true });
        await runExtractFacts(brain.engine, { slugs: [OTHER] });
        second = await idOf(brain.engine, 'Likes the COPPERTOKEN.');
      }, async (to, first, archivedAt) => {
        await purge(brain.engine, second);
        const [unfinished, finished] = [(await intents(first))[0]!.request, (await intents(second))[0]!.request], path = join(mkdtempSync(join(root, 'record-')), PURGE_MIRROR_FILE);
        const lines = readFileSync(join(env.GBRAIN_HOME, '.gbrain', PURGE_MIRROR_FILE), 'utf8').split('\n').filter(line => line.includes(finished) || line.includes(unfinished) && line.includes('"kind":"intent"'));
        writeFileSync(path, `${lines.map(line => line.includes('"kind":"committed"') ? line.replace(finished, unfinished) : line).join('\n')}\n`);
        const record = readPurgeRecord(path);
        return replayPurges(to, { lines: record.lines, record, archivedAt, apply: true });
      });
      expect(replay.record).toMatchObject({ state: 'incomplete' });
      expect({ fact: await idOf(restored, fact), closed: await closed(LOCKER) }).toEqual({ fact: id, closed: true });
    }), 240_000);

    test('a page renamed onto another one deletes no take there, also when both say the same', () => withEnv(env, async () => {
      const take = '## Takes\n\n<!--- gbrain:takes:begin -->\n\n| # | claim | kind | who | weight | since | source |\n|---|-------|------|-----|--------|-------|--------|\n| 7 | It will rain. | bet | brain | 0.5 | | |\n<!--- gbrain:takes:end -->\n';
      const { restored } = await withheldOn('Hides the PEWTERTOKEN in a cup.', async () => {
        await importFromContent(brain.engine, MOVED, page('Robin Moved', ['Likes wind.'], take), { noEmbed: true });
        await importFromContent(brain.engine, LOCKER, page('Robin Example', ['Hides the PEWTERTOKEN in a cup.', 'Likes rain.'], take), { noEmbed: true });
        for (const slug of [LOCKER, MOVED]) await call(brain.engine, 'takes_rebuild', { slug });
        await brain.engine.executeRaw("UPDATE takes SET resolved_at=now(), resolved_quality='correct', resolved_outcome=true, resolved_by='owner' WHERE page_id=(SELECT id FROM pages WHERE slug=$1)", [MOVED]);
      });
      const resolved = () => restored.executeRaw('SELECT k.id::int AS id, p.slug FROM takes k JOIN pages p ON p.id=k.page_id WHERE k.resolved_quality IS NOT NULL');
      const before = await resolved();
      expect(before).toMatchObject([{ slug: MOVED }]);
      await carryRenameIdentity(restored, 'default', LOCKER, MOVED);
      expect(await resolved()).toEqual(before);
    }), 240_000);

    test('an entry that names a purged fact the backup lacks keeps the source closed, also once it is gone, until the owner opens it', () => withEnv(env, async () => {
      let gone = 0;
      const { id, restored, replay, closed } = await withheldOn('Keeps the NICKELTOKEN under a chair.', async known => {
        gone = known + 5_000;
        await importFromContent(brain.engine, SYNC, entry(`\n- **2026-11-18** | event_fact — Reworded NICKELTOKEN fact_id=${gone}`), { noEmbed: true });
      }, async (to, known, archivedAt) => replayPurges(to, { lines: (await intents(known)).map(l => ({ ...l, fact_ids: [...l.fact_ids!, gone], created: { ...l.created, facts: { ...l.created!.facts, [gone]: l.created!.facts![known]! } } })), archivedAt, apply: true }));
      expect(replay.replays).toMatchObject([{ outcome: 'unverified', withheld: [id], linked: [gone], linked_pages: [SYNC] }]);
      const notes = purgeReplayNotes(replay).join('\n');
      expect(notes).toContain(`${SYNC} has an entry that names a fact of purge`);
      expect(notes).not.toContain('NICKELTOKEN');
      await asRestored(root, restored, () => purge(restored, id));
      expect(await closed(SYNC)).toBe(true);
      await importFromContent(restored, SYNC, entry(''), { noEmbed: true, sourcePath: `${SYNC}.md` });
      await runMigrations(restored);
      expect({ closed: await closed(SYNC), undecided: (await hiddenReport(restored)).undecided }).toMatchObject({ closed: true, undecided: [{ kind: 'fact', id, gone: true }, { kind: 'entry', ids: [gone], pages: [] }] });
      await openAt(restored);
      expect(await closed(SYNC)).toBe(false);
    }), 240_000);

    test('a fact the owner leaves there is readable again but stays out of search and recall, and the replay is settled', () => withEnv(env, async () => {
      const fact = 'Hides the GOLDTOKEN in a drum.', { id, restored, again, closed } = await withheldOn(fact);
      const { asked } = await openAt(restored);
      expect(asked).toHaveLength(1);
      expect({ closed: await closed(LOCKER), fact: await idOf(restored, fact), state: (await again()).state }).toEqual({ closed: false, fact: id, state: 'none' });
      expect(said(await dispatchToolCall(restored, 'recall', { query: 'GOLDTOKEN' }, { remote: true, sourceId: 'default' })).replaceAll('"GOLDTOKEN', '')).not.toContain('Hides the GOLDTOKEN');
    }), 240_000);

    test('a record line without a checksum, as an earlier version wrote it, hides the fact and deletes nothing', () => withEnv(env, async () => {
      const fact = 'Hides the IRONTOKEN in a bucket.', reads: PurgeRecord[] = [];
      const { id, restored, closed } = await withheldOn(fact, undefined, async (to, of, archivedAt) => {
        const record = await recordWith(of, line => {
          const rest = JSON.parse(line);
          delete rest.sum;
          return JSON.stringify(rest);
        });
        reads.push(record);
        return replayPurges(to, { lines: record.lines, record, archivedAt, apply: true });
      });
      expect(reads[0]!.lines.map(line => [line.kind, 'fact_ids' in line])).toEqual([['intent', false], ['committed', false]]);
      expect({ fact: await idOf(restored, fact), closed: await closed(LOCKER) }).toEqual({ fact: id, closed: true });
    }), 240_000);
  });
}
