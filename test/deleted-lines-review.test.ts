/**
 * Lines the owner deletes in a note's file, that a sync keeps because they are more trusted than the file (a fact, a take, a
 * timeline line): they wait for his decision, stay out of the file, and go with one typed confirmation per note.
 *
 * Protects: trust/deleted-lines.ts and its use by trust/fence-guard.ts, facts/unfenced-facts.ts, cycle/extract-facts.ts,
 * persistence/canonical-projections.ts, trust/review.ts, trust/owner-actions.ts and commands/trust.ts. Seams: managedBrain
 * on PGLite and Postgres, a real Git repository, performSync, runCycle, remote agent calls and the trust commands.
 */
import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { performSync } from '../src/commands/sync.ts';
import { localTrustBackend, runTrustOwnerCommand } from '../src/commands/trust.ts';
import { runCycle } from '../src/core/cycle.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { withCoordinatedWrite, withTrustPromotion } from '../src/core/persistence/context.ts';
import { withRegisteredLocalWriter } from '../src/core/persistence/identity.ts';
import { __setConfirmationIoForTests } from '../src/core/trust/confirm.ts';
import { _resetCliExitVerdictForTests } from '../src/core/cli-force-exit.ts';
import { runTrustAdministration } from '../src/core/trust/owner-ipc.ts';
import { buildTrustReview, type TrustReview } from '../src/core/trust/review.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { testBackends } from './helpers/test-backends.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';

const SLUG = 'people/alice-example', PATH = `${SLUG}.md`;
const NOTE = `---
title: Alice Example
type: person
tags: [alpha, beta]
---
About Alice.

## Facts

<!--- gbrain:facts:begin -->
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|---|---|---|---|---|---|---|---|---|
| 1 | She likes tea | fact | 1.0 | world | high | 2026-01-01 |  | me |  |
| 2 | She likes zebras | fact | 1.0 | world | high | 2026-01-01 |  | me |  |
<!--- gbrain:facts:end -->

## Takes

<!--- gbrain:takes:begin -->
| # | claim | kind | who | weight | since | source |
|---|---|---|---|---|---|---|
| 1 | Alice prefers mail | take | brain | 0.7 | 2026-01 | me |
| 2 | Alice prefers zebra mail | take | brain | 0.7 | 2026-01 | me |
<!--- gbrain:takes:end -->

## Timeline

- **2026-02-01** | me — Zebra visit
- **2026-03-01** | me — Review
`;
const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

interface Rows { facts: string[]; takes: string[]; timeline: string[]; tags: string[] }
interface Brain {
  engine: BrainEngine; root: string;
  read(): string;
  /** Edits the note as its owner would and commits it, in a later second than what was saved before: Git keeps whole seconds. */
  edit(change: (text: string) => string, message?: string): void;
  sync(opts?: Record<string, unknown>): Promise<{ status: string; reason_notices?: Array<{ code: string; why: string }> }>;
  agent(op: string, params: Record<string, unknown>): Promise<void>;
  agentError(op: string, params: Record<string, unknown>): Promise<string>;
  rows(): Promise<Rows>;
  night(): Promise<void>;
  /** What waits for the owner, one entry per item. */
  kept(): Promise<string[]>;
  /** Puts the file back to its last commit: what was written to it since is only in the brain. */
  discard(): void;
  /** Commits the file as it is and syncs, so a sync has read it from a commit. */
  settle(): Promise<void>;
}

const without = (pattern: RegExp) => (text: string) => text.split('\n').filter(line => !pattern.test(line)).join('\n');

function onEach(name: string, run: (b: Brain) => Promise<void>): void {
  for (const backend of testBackends()) test(`${name} [${backend}]`, () => managedBrain(async ({ engine, root }) => {
    await engine.executeRaw(`INSERT INTO oauth_clients(client_id, client_name, scope, source_id, federated_read) VALUES ('agent-x','agent-x','read write','default',ARRAY['default'])`);
    const file = join(root, PATH);
    const auth = { token: 't', clientId: 'agent-x', principal: { kind: 'oauth_client', id: 'agent-x' }, scopes: ['read', 'write'], sourceId: 'default', allowedSources: ['default'] };
    const column = async (sql: string) => (await engine.executeRaw<{ t: string }>(sql)).map(row => row.t);
    const b: Brain = {
      engine, root,
      read: () => readFileSync(file, 'utf8'),
      edit(change, message = 'my edit') {
        const before = b.read(), after = change(before);
        expect(after).not.toBe(before);
        Bun.sleepSync(1001 - Date.now() % 1000);
        writeFileSync(file, after); git(root, 'commit', '-qam', message);
      },
      async sync(extra = {}) {
        const result = await performSync(engine, { repoPath: root, sourceId: 'default', noPull: true, noEmbed: true, noExtract: true, ...extra } as never);
        await settleManagedGitEffects(engine);
        return result as never;
      },
      async agent(op, params) {
        const result = await dispatchToolCall(engine, op, { ...params, request_id: randomUUID() }, { remote: true, transport: 'http', sourceId: 'default', auth, takesHoldersAllowList: ['world'] } as never);
        expect({ op, error: result.isError ? result.content.map((c: { text?: string }) => c.text).join('\n') : null }).toEqual({ op, error: null });
        await settleManagedGitEffects(engine);
      },
      async agentError(op, params) {
        const result = await dispatchToolCall(engine, op, { ...params, request_id: randomUUID() }, { remote: true, transport: 'http', sourceId: 'default', auth, takesHoldersAllowList: ['world'] } as never);
        expect(result.isError).toBe(true);
        return result.content.map((c: { text?: string }) => c.text).join('\n');
      },
      rows: async () => ({ facts: await column('SELECT fact t FROM facts WHERE expired_at IS NULL ORDER BY id'), takes: await column('SELECT claim t FROM takes WHERE active ORDER BY id'),
        timeline: await column('SELECT summary t FROM timeline_entries ORDER BY date, id'), tags: await column('SELECT tag t FROM tags ORDER BY tag') }),
      async night() { await runCycle(engine, { brainDir: root, sourceId: 'default', pull: false } as never); await settleManagedGitEffects(engine); },
      kept: () => column(`SELECT target_table t FROM trust_proposals WHERE status='pending' AND action='forget' AND before_state->>'from_file'='true' ORDER BY 1`),
      discard: () => { git(root, 'checkout', '-q', '--', PATH); },
      async settle() { if (git(root, 'status', '--porcelain')) git(root, 'commit', '-qam', 'keep'); await b.sync(); },
    };
    await b.sync();
    await run(b);
  }, { databaseUrl: backend === 'postgres' ? process.env.DATABASE_URL : undefined, setup: ({ root }) => {
    mkdirSync(join(root, 'people')); writeFileSync(join(root, PATH), NOTE);
    execFileSync('git', ['init', '-q', '-b', 'main', root]);
    git(root, 'config', 'user.name', 'Example'); git(root, 'config', 'user.email', 'example@example.invalid'); git(root, 'config', 'commit.gpgsign', 'false');
    git(root, 'add', '-A'); git(root, 'commit', '-qm', 'notes');
  } }), 240_000);
}

const confirmAll = (b: Brain) => b.engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
  for (const table of ['facts', 'takes', 'timeline_entries']) await withTrustPromotion(tx, 'user_confirmed', () => tx.executeRaw(`UPDATE ${table} SET trust_tier='user_confirmed'`));
}, TEST_WRITE_ATTRIBUTION));
async function quietly(run: () => Promise<void>): Promise<void> {
  const log = console.log;
  console.log = () => {};
  try { await run(); } finally { console.log = log; }
}
/** `gbrain trust review --accept-all --waiting <note>`, with the owner typing the token; returns what he was shown. */
async function answered(b: Brain, args: [string, string[]]): Promise<string> {
  const input = new PassThrough(), output = new PassThrough();
  let prompt = '';
  output.on('data', chunk => { prompt += String(chunk); const token = /Type (\S+) to confirm/.exec(prompt)?.[1]; if (token) input.write(`${token}\n`); });
  __setConfirmationIoForTests({ probe: { stdinIsTTY: true, stdoutIsTTY: true, env: { GBRAIN_INTERACTIVE: '1' } }, input, output, timeoutMs: 3000 });
  try { await quietly(() => runTrustOwnerCommand(localTrustBackend(b.engine), ...args)); }
  finally { __setConfirmationIoForTests(null); process.exitCode = 0; _resetCliExitVerdictForTests(); }
  await settleManagedGitEffects(b.engine);
  return prompt;
}
async function acceptNote(b: Brain, slug = SLUG, asked = 1): Promise<string> {
  const prompt = await answered(b, ['review', ['--accept-all', '--waiting', slug]]);
  expect(prompt.match(/to confirm/g) ?? []).toHaveLength(asked);
  return prompt;
}

const TRIMMED = { facts: ['She likes tea'], takes: ['Alice prefers mail'], timeline: ['Review'] };
const WHOLE = { facts: ['She likes tea', 'She likes zebras'], takes: ['Alice prefers mail', 'Alice prefers zebra mail'], timeline: ['Zebra visit', 'Review'] };
const lines = async (b: Brain) => { const { facts, takes, timeline } = await b.rows(); return { facts, takes, timeline }; };
const trim = without(/zebra/i);
const LINES = ['facts', 'takes', 'timeline_entries'];
const factId = async (b: Brain, claim: string) => Number((await b.engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact=$1 AND expired_at IS NULL ORDER BY id LIMIT 1', [claim]))[0]!.id);
const proposals = (b: Brain) => b.engine.executeRaw<{ id: number; target_table: string; status: string }>('SELECT id::int AS id, target_table, status FROM trust_proposals ORDER BY id');
/** The note after an agent wrote in it, so its lines are more trusted than its file; then the owner deletes three of them. */
async function deleteThree(b: Brain) {
  await b.agent('append_page', { slug: SLUG, text: 'One more line.' });
  await b.settle();
  b.edit(trim);
  return b.sync();
}

onEach('deleted lines wait, are named, stay out of the file and go with one confirmation', async b => {
  const synced = await deleteThree(b);
  expect(await lines(b)).toEqual(WHOLE);
  expect(await b.kept()).toEqual(LINES);
  const notice = synced.reason_notices?.find(n => n.code === 'file_lines_kept');
  expect(notice?.why).toContain(`3 lines you no longer have in ${SLUG} (3)`);
  expect(notice?.why).toContain(`gbrain trust review --accept-all --from default --waiting ${SLUG}`);
  const summaries = (await buildTrustReview(b.engine, { kind: 'forget' })).items.map(item => item.summary).join('\n');
  for (const text of ['the fact "She likes zebras"', 'the take "Alice prefers zebra mail"', 'the timeline line "2026-02-01 Zebra visit"']) expect(summaries).toContain(text);

  await b.night();
  await b.agent('append_page', { slug: SLUG, text: 'Another line.' });
  await b.agent('remember', { fact: 'Agent saved a giraffe', entity: SLUG, provenance: 'chat', visibility: 'world' });
  await b.agent('add_timeline_entry', { slug: SLUG, date: '2026-04-01', summary: 'Giraffe event', source: 'chat' });
  await b.night();
  expect(b.read()).not.toMatch(/zebra/i);
  expect(await b.kept()).toEqual(LINES);
  expect(await lines(b)).toEqual({ ...WHOLE, facts: [...WHOLE.facts, 'Agent saved a giraffe'], timeline: [...WHOLE.timeline, 'Giraffe event'] });

  const shown = await acceptNote(b);
  for (const text of ['Accept 3 item(s)', '"She likes zebras"', '"Alice prefers zebra mail"', 'Zebra visit']) expect(shown).toContain(text);
  const after = { ...TRIMMED, facts: [...TRIMMED.facts, 'Agent saved a giraffe'], timeline: [...TRIMMED.timeline, 'Giraffe event'] };
  expect(await lines(b)).toEqual(after);
  await b.settle();
  await b.night();
  expect(await lines(b)).toEqual(after);
  expect(b.read()).not.toMatch(/zebra/i);
  expect(await b.kept()).toEqual([]);
});

const saved = (b: Brain) => b.engine.executeRaw<{ id: number; row_num: number | null; fact: string; visibility: string; trust_tier: string }>('SELECT id::int AS id, row_num, fact, visibility, trust_tier FROM facts WHERE expired_at IS NULL ORDER BY id');
/** An agent wrote in the note; the owner then deletes the line about tea, syncs, and types it again as `line`. */
async function deleteAndRetype(b: Brain, line: string): Promise<void> {
  await b.agent('append_page', { slug: SLUG, text: 'One more line.' });
  await b.settle();
  const whole = b.read(), tea = /^\| 1 \| She likes tea.*$/m;
  b.edit(without(/^\| 1 \| She likes tea/));
  await b.sync();
  expect(await b.kept()).toEqual(['facts']);
  b.edit(() => whole.replace(tea, line));
  await b.sync();
}

for (const visibility of ['world', 'private']) onEach(`a deleted line typed again as ${visibility} is the same fact, not a second one`, async b => {
  const before = await saved(b);
  await deleteAndRetype(b, `| 1 | She likes tea | fact | 1.0 | ${visibility} | high | 2026-01-01 |  | me |  |`);
  const now = [{ ...before[0]!, visibility, trust_tier: expect.anything() }, { ...before[1]!, trust_tier: expect.anything() }];
  expect(await saved(b)).toEqual(now);
  await acceptNote(b, SLUG, 0); // the line is in the note again, so its deletion can't be confirmed
  await b.night();
  expect(await saved(b)).toEqual(now);
  expect(b.read().match(/She likes tea/g)).toHaveLength(1);
});

onEach('a deleted line typed again as private in another spelling leaves no open copy', async b => {
  await deleteAndRetype(b, '| 1 | she likes tea. | fact | 1.0 | private | high | 2026-01-01 |  | me |  |');
  expect((await saved(b)).filter(f => /tea/.test(f.fact)).map(f => f.visibility)).toEqual(['private', 'private']);
  await b.night();
  expect((await saved(b)).filter(f => /tea/.test(f.fact) && f.visibility !== 'private')).toEqual([]);
});

onEach('a deleted line typed again both open and private stays open', async b => {
  await deleteAndRetype(b, '| 1 | She likes tea | fact | 1.0 | world | high | 2026-01-01 |  | me |  |\n| 3 | she likes tea. | fact | 1.0 | private | high | 2026-01-01 |  | me |  |');
  expect((await saved(b)).filter(f => /tea/.test(f.fact)).map(f => [f.fact, f.visibility])).toEqual([['She likes tea', 'world'], ['she likes tea.', 'private']]);
});

onEach("one note's confirmation covers neither its other items nor another note", async b => {
  await deleteThree(b);
  const other = 'people/charlie-example', kept = await factId(b, 'She likes tea');
  const file = join(b.root, `${other}.md`);
  writeFileSync(file, NOTE.replaceAll('Alice', 'Charlie').replaceAll('zebra', 'yak').replace('Zebra', 'Yak'));
  git(b.root, 'add', '-A');
  git(b.root, 'commit', '-qm', 'another note');
  await b.sync();
  await b.agent('append_page', { slug: other, text: 'One more line.' });
  await b.settle();
  writeFileSync(file, without(/yak/i)(readFileSync(file, 'utf8')));
  await b.settle();
  await confirmAll(b);
  expect(await b.kept()).toEqual(LINES.flatMap(table => [table, table]));
  expect((await b.agentError('forget', { id: String(kept) }))).toContain('forget_requires_owner');
  const listed = await withRegisteredLocalWriter(b.engine, 'cli', async () => await runTrustAdministration(b.engine, 'trust_read', { view: 'review', filter: { waiting: SLUG } })) as unknown as TrustReview;
  expect(listed.items.map(item => [item.page, item.deleted_in_file])).toEqual(LINES.map(() => [`p:default/${SLUG}`, true]));
  const before = await proposals(b), asked = before.filter(p => p.target_table === 'facts').at(-1)!;
  const shown = await acceptNote(b);
  expect(shown).toContain('Accept 3 item(s)');
  expect(shown).not.toMatch(/She likes tea|yak/);
  expect((await proposals(b)).find(p => p.id === asked.id)!.status).toBe('pending');
  expect((await lines(b)).facts).toContain('She likes tea');
  expect((await proposals(b)).filter(p => p.status === 'accepted')).toHaveLength(3);
});

onEach('a fact reworded in the file does not come back in its old words while its item waits', async b => {
  await b.agent('append_page', { slug: SLUG, text: 'One more line.' });
  await b.settle();
  b.edit(text => text.replace('She likes zebras', 'She likes okapis'));
  await b.sync();
  await b.night();
  await b.agent('remember', { fact: 'Agent saved a giraffe', entity: SLUG, provenance: 'chat', visibility: 'world' });
  await b.night();
  expect(b.read()).toContain('She likes okapis');
  expect(b.read()).not.toMatch(/zebras/);
  expect((await b.rows()).facts.sort()).toEqual(['Agent saved a giraffe', 'She likes okapis', 'She likes tea', 'She likes zebras']);
  const item = (await proposals(b)).find(p => p.status === 'pending' && p.target_table === 'facts');
  await quietly(() => runTrustOwnerCommand(localTrustBackend(b.engine), 'drop', [`tp${item!.id}`]));
  await b.night();
  expect(b.read()).toContain('She likes zebras');
});

onEach('a deleted line typed again as struck out is not that fact', async b => {
  await deleteAndRetype(b, '| 1 | ~~She likes tea~~ | fact | 1.0 | world | high | 2026-01-01 |  | me |  |');
  expect((await saved(b)).filter(f => /tea/.test(f.fact)).map(f => [f.fact, f.visibility])).toEqual([['She likes tea', 'world']]);
  expect(await b.kept()).toEqual(['facts']);
});

onEach('a deleted line typed again as private turns its fact private beside an old line that is struck out', async b => {
  await deleteAndRetype(b, '| 1 | She likes tea | fact | 1.0 | private | high | 2026-01-01 |  | me |  |\n| 3 | ~~she likes tea.~~ | fact | 1.0 | world | high | 2026-01-01 |  | me |  |');
  expect((await saved(b)).filter(f => /tea/.test(f.fact)).map(f => [f.fact, f.visibility])).toEqual([['She likes tea', 'private']]);
});

onEach('the same words about somebody else are another fact', async b => {
  const file = join(b.root, 'memory/unattributed.md'), row = (n: number, visibility: string, entity: string) => `| ${n} | Prefers mornings | fact | 1.0 | ${visibility} | high | 2026-01-01 |  | me |  | ${entity} |`;
  const note = (...rows: string[]) => `---\ntitle: Unattributed\ntype: note\n---\n\n## Facts\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context | entity |\n|---|---|---|---|---|---|---|---|---|---|---|\n${rows.map(r => `${r}\n`).join('')}<!--- gbrain:facts:end -->\n`;
  const save = async (...rows: string[]) => { mkdirSync(join(b.root, 'memory'), { recursive: true }); Bun.sleepSync(1001 - Date.now() % 1000); writeFileSync(file, note(...rows)); git(b.root, 'add', '-A'); git(b.root, 'commit', '-qm', 'my edit'); await b.sync(); };
  const mornings = () => b.engine.executeRaw<{ fact: string; entity_slug: string | null; visibility: string }>(`SELECT entity_slug, visibility FROM facts WHERE fact = 'Prefers mornings' AND expired_at IS NULL ORDER BY id`);
  await save(row(1, 'world', ''));
  await confirmAll(b);
  await save();
  expect(await mornings()).toEqual([{ entity_slug: null, visibility: 'world' }] as never);
  await save(row(1, 'private', 'people/charlie-example'));
  expect(await mornings()).toEqual([{ entity_slug: null, visibility: 'world' }, { entity_slug: 'people/charlie-example', visibility: 'private' }] as never);
});

onEach('a line reworded in the file and then put back is the same fact, and accepting its item afterwards does not lose it', async b => {
  await b.agent('append_page', { slug: SLUG, text: 'One more line.' });
  await b.settle();
  const [, zebras] = await saved(b);
  b.edit(text => text.replace('She likes zebras', 'She likes okapis'));
  await b.sync();
  b.edit(text => text.replace('She likes okapis', 'She likes zebras'));
  await b.sync();
  expect((await saved(b)).filter(f => /zebras|okapis/.test(f.fact)).map(f => [f.id, f.fact, f.row_num])).toEqual([[zebras!.id, 'She likes zebras', 2]]);
  const waiting = (await proposals(b)).filter(p => p.status === 'pending' && p.target_table === 'facts');
  for (const item of waiting) await answered(b, ['confirm', [`tp${item.id}`]]);
  await b.night();
  expect((await saved(b)).filter(f => /zebras|okapis/.test(f.fact)).map(f => f.fact)).toEqual(['She likes zebras']);
  expect(b.read()).toContain('She likes zebras');
});

onEach('a dropped item keeps its line, and the nightly run may write it back', async b => {
  await deleteThree(b);
  for (const p of (await proposals(b)).filter(x => x.status === 'pending' && LINES.includes(x.target_table))) await quietly(() => runTrustOwnerCommand(localTrustBackend(b.engine), 'drop', [`tp${p.id}`]));
  await b.night();
  await b.agent('append_page', { slug: SLUG, text: 'Another line.' });
  expect(await lines(b)).toEqual(WHOLE);
  expect(b.read()).toContain('She likes zebras');
  expect(b.read()).toContain('Zebra visit');
});

onEach('a line put back in the file survives a confirmation', async b => {
  await deleteThree(b);
  const whole = NOTE.split('\n').filter(line => /zebra/i.test(line));
  b.edit(text => text.replace('<!--- gbrain:facts:end -->', `${whole[0]}\n<!--- gbrain:facts:end -->`).replace('<!--- gbrain:takes:end -->', `${whole[1]}\n<!--- gbrain:takes:end -->`)
    .replace('- **2026-03-01**', `${whole[2]}\n- **2026-03-01**`));
  await b.sync();
  const shown = await acceptNote(b);
  expect(shown).toMatch(/tp\d+ +skipped/);
  await b.settle();
  await b.night();
  expect(await b.rows()).toMatchObject({ facts: expect.arrayContaining(['She likes tea', 'She likes zebras']), takes: WHOLE.takes });
  expect((await b.rows()).timeline.sort()).toEqual([...WHOLE.timeline].sort());
  for (const text of ['She likes zebras', 'Alice prefers zebra mail', 'Zebra visit']) expect(b.read()).toContain(text);
  expect(b.read()).not.toContain('~~');
});

onEach('a sync never settles a confirmed fact that waits, whatever it reads later', async b => {
  b.edit(() => '---\ntitle: Alice Example\ntype: person\n---\nAbout Alice.\n');
  await b.sync();
  await b.agent('remember', { fact: 'Agent saved a giraffe', entity: SLUG, provenance: 'chat', visibility: 'world' });
  await confirmAll(b);
  b.discard();
  b.edit(text => text.replace('About Alice.', 'About Alice Example.'));
  await b.sync();
  const facts = '\n## Facts\n\n' + NOTE.slice(NOTE.indexOf('<!--- gbrain:facts:begin'), NOTE.indexOf('<!--- gbrain:facts:end -->')) + '<!--- gbrain:facts:end -->\n';
  writeFileSync(join(b.root, PATH), b.read() + facts);
  await b.sync({ workingTree: true });
  git(b.root, 'commit', '-qam', 'my edit');
  await b.sync();
  await b.night();
  expect((await b.rows()).facts).toContain('Agent saved a giraffe');
});

onEach('a fact without a subject that another note also holds is not deleted there', async b => {
  await b.agent('remember', { fact: 'She likes zebras', provenance: 'chat', visibility: 'world' });
  const [{ slug }] = await b.engine.executeRaw<{ slug: string }>('SELECT source_markdown_slug AS slug FROM facts WHERE entity_slug IS NULL AND expired_at IS NULL') as [{ slug: string }];
  const file = join(b.root, `${slug}.md`);
  git(b.root, 'add', '-A');
  await b.settle();
  await confirmAll(b);
  writeFileSync(file, trim(readFileSync(file, 'utf8')));
  await b.settle();
  expect(await b.kept()).toEqual(['facts']);
  await acceptNote(b, slug, 0); // its only item is refused, so there is nothing to confirm
  expect(await b.kept()).toEqual(['facts']);
  expect(b.read()).toContain('| She likes zebras |');
  expect((await lines(b)).facts.filter(fact => fact === 'She likes zebras')).toHaveLength(2);
});
