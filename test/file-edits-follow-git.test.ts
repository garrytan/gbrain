/**
 * A line the owner takes out of a note in his Git folder goes from the brain with the next sync, also when an agent
 * wrote in that note before: a fact, a take, a timeline line and a tag. The nightly run and later agent writes don't
 * bring it back. What an agent saved stays when the file is only behind it.
 *
 * Protects: persistence/file-edit-evidence.ts (which missing lines a commit of a person took out of the file) and its use
 * by canonical-projections.ts, trust/fence-guard.ts and sync-prepare.ts. Seams: managedBrain on PGLite and Postgres, a
 * real Git repository, performSync, runCycle and remote agent calls.
 */
import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performSync } from '../src/commands/sync.ts';
import { runCycle } from '../src/core/cycle.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { withCoordinatedWrite, withTrustPromotion } from '../src/core/persistence/context.ts';
import { decideTrustProposal } from '../src/core/trust/decide.ts';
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
  /** Edits the note as its owner would and commits it. */
  edit(change: (text: string) => string, message?: string): void;
  sync(opts?: Record<string, unknown>): Promise<{ status: string; reason_notices?: Array<{ code: string; why: string }> }>;
  agent(op: string, params: Record<string, unknown>): Promise<void>;
  save(): Promise<void>;
  rows(): Promise<Rows>;
  night(): Promise<void>;
  kept(): Promise<string[]>;
}

const without = (pattern: RegExp) => (text: string) => text.split('\n').filter(line => !pattern.test(line)).join('\n');
const withoutBeta = (text: string) => text.replace('[alpha, beta]', '[alpha]').replace(/\n\s*- beta(?=\n)/, '');

/** One brain per backend; `commits`: gbrain commits what it writes. */
function onEach(name: string, run: (b: Brain) => Promise<void>, opts: { commits?: boolean } = {}): void {
  for (const backend of testBackends()) test(`${name} [${backend}]`, () => managedBrain(async ({ engine, root }) => {
    if (opts.commits) await engine.executeRaw("UPDATE persistence_host_bindings SET git_durability='enabled'");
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
      async save() {
        await b.agent('remember', { fact: 'Agent saved a giraffe', entity: SLUG, provenance: 'chat', visibility: 'world' });
        await b.agent('add_timeline_entry', { slug: SLUG, date: '2026-04-01', summary: 'Giraffe event', source: 'chat' });
        await b.agent('add_tag', { slug: SLUG, tag: 'giraffe' });
      },
      rows: async () => ({ facts: await column('SELECT fact t FROM facts WHERE expired_at IS NULL ORDER BY id'), takes: await column('SELECT claim t FROM takes WHERE active ORDER BY id'),
        timeline: await column('SELECT summary t FROM timeline_entries ORDER BY date, id'), tags: await column('SELECT tag t FROM tags ORDER BY tag') }),
      async night() { await runCycle(engine, { brainDir: root, sourceId: 'default', pull: false } as never); await settleManagedGitEffects(engine); },
      kept: () => column(`SELECT DISTINCT target_table t FROM trust_proposals WHERE status='pending' AND action='forget' AND before_state->>'from_file'='true' ORDER BY 1`),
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

const LEFT: Rows = { facts: ['She likes tea'], takes: ['Alice prefers mail'], timeline: ['Review'], tags: ['alpha'] };
const ALL: Rows = { facts: ['She likes tea', 'She likes zebras'], takes: ['Alice prefers mail', 'Alice prefers zebra mail'], timeline: ['Zebra visit', 'Review'], tags: ['alpha', 'beta'] };
const SAVED: Rows = { ...ALL, facts: [...ALL.facts, 'Agent saved a giraffe'], timeline: [...ALL.timeline, 'Giraffe event'], tags: ['alpha', 'beta', 'giraffe'] };
const aboutAlice = (text: string) => text.replace('About Alice.', 'About Alice Example.');

for (const commits of [false, true]) onEach(`lines the owner deletes go, after an agent wrote in the note (gbrain ${commits ? 'commits' : "doesn't commit"})`, async b => {
  await b.agent('append_page', { slug: SLUG, text: 'One more line.' });
  b.edit(text => withoutBeta(without(/zebra/i)(text)));
  await b.sync();
  expect(await b.rows()).toEqual(LEFT);
  await b.night();
  await b.agent('append_page', { slug: SLUG, text: 'Another line.' });
  expect(await b.rows()).toEqual(LEFT);
  expect(b.read()).not.toMatch(/zebra|beta/i);
}, { commits });

for (const commits of [false, true]) onEach(`a line the owner rewrites replaces the old one (gbrain ${commits ? 'commits' : "doesn't commit"})`, async b => {
  await b.agent('add_tag', { slug: SLUG, tag: 'giraffe' });
  b.edit(text => text.replace('She likes zebras', 'She likes horses').replace('zebra mail', 'horse mail').replace('Zebra visit', 'Horse visit'));
  await b.sync();
  expect(await b.rows()).toEqual({ facts: ['She likes tea', 'She likes horses'], takes: ['Alice prefers mail', 'Alice prefers horse mail'], timeline: ['Horse visit', 'Review'], tags: ['alpha', 'beta', 'giraffe'] });
}, { commits });

for (const wrote of [false, true]) onEach(`whole sections the owner deletes go with their lines (${wrote ? 'after an agent wrote in the note' : 'a note no agent wrote'})`, async b => {
  if (wrote) await b.agent('append_page', { slug: SLUG, text: 'One more line.' });
  b.edit(text => text.replace(/## Facts[\s\S]*/, ''));
  await b.sync();
  expect(await b.rows()).toEqual({ facts: [], takes: [], timeline: [], tags: ['alpha', 'beta'] });
  await b.night();
  expect(await b.rows()).toEqual({ facts: [], takes: [], timeline: [], tags: ['alpha', 'beta'] });
  expect(b.read()).not.toMatch(/zebra|She likes/i);
}, { commits: true });

onEach('a tag alone goes too, on a note no agent wrote', async b => {
  b.edit(withoutBeta);
  await b.sync();
  expect((await b.rows()).tags).toEqual(['alpha']);
  await b.night();
  expect(b.read()).not.toMatch(/beta/);
  expect((await b.rows()).tags).toEqual(['alpha']);
});

onEach('exactly what an agent saved goes when the owner deletes it', async b => {
  await b.agent('add_tag', { slug: SLUG, tag: 'early' });
  await b.sync();
  await b.save();
  expect(await b.rows()).toEqual({ ...SAVED, tags: ['alpha', 'beta', 'early', 'giraffe'] });
  b.edit(without(/giraffe/i));
  await b.sync();
  expect(await b.rows()).toEqual({ ...ALL, tags: ['alpha', 'beta', 'early'] });
  await b.night();
  expect(b.read()).not.toMatch(/giraffe/i);
}, { commits: true });

onEach('a deletion the owner has not committed yet is not lost when an agent writes and gbrain adopts it', async b => {
  await b.engine.setConfig('persistence.adopt_local_edits.source.default', 'true');
  await b.engine.setConfig('persistence.adopt_quiet_ms', '0');
  await b.agent('append_page', { slug: SLUG, text: 'One more line.' });
  writeFileSync(join(b.root, PATH), without(/zebra/i)(b.read()));
  await b.agent('add_timeline_entry', { slug: SLUG, date: '2026-04-01', summary: 'Giraffe event', source: 'chat' });
  await b.sync(); await b.night();
  expect(await b.rows()).toEqual({ ...LEFT, timeline: ['Review', 'Giraffe event'], tags: ['alpha', 'beta'] });
}, { commits: true });

onEach('a note moved in the same commit still loses the deleted lines', async b => {
  await b.agent('append_page', { slug: SLUG, text: 'One more line.' });
  git(b.root, 'commit', '-qam', 'keep'); await b.sync();
  writeFileSync(join(b.root, PATH), without(/zebra/i)(b.read()));
  git(b.root, 'mv', PATH, 'people/alice-moved.md'); git(b.root, 'commit', '-qam', 'move and trim');
  await b.sync();
  expect(await b.rows()).toEqual({ ...LEFT, tags: ['alpha', 'beta'] });
});

onEach('a checkout moved back to before a save keeps what the agent saved, and says so', async b => {
  await b.agent('add_tag', { slug: SLUG, tag: 'early' });
  git(b.root, 'commit', '-qam', 'keep'); await b.sync();
  await b.save();
  git(b.root, 'reset', '-q', '--hard', 'HEAD');
  await b.sync();
  b.edit(aboutAlice);
  const result = await b.sync();
  expect(await b.rows()).toEqual({ ...SAVED, tags: ['alpha', 'beta', 'early', 'giraffe'] });
  expect(await b.kept()).toEqual(['facts', 'timeline_entries']);
  expect(result.reason_notices?.map(notice => notice.code)).toEqual(['file_lines_kept']);
  const held = await b.rows();
  b.edit(text => text.replace('Alice Example.', 'Alice.'));
  await b.sync();
  expect(await b.rows()).toEqual(held);
  const pending = await b.engine.executeRaw<{ id: number; target_table: string }>("SELECT id, target_table FROM trust_proposals WHERE status='pending' AND before_state->>'from_file'='true' ORDER BY target_table");
  expect(pending.map(row => row.target_table)).toEqual(['facts', 'timeline_entries']);
  await decideTrustProposal(b.engine, Number(pending[0]!.id), 'reject', { confirmation: { via: 'tty' } });
  await decideTrustProposal(b.engine, Number(pending[1]!.id), 'accept', { confirmation: { via: 'tty' } });
  const decided = { ...held, timeline: ALL.timeline };
  expect(await b.rows()).toEqual(decided);
  b.edit(text => text.replace('About Alice.', 'About Alice again.'));
  await b.sync();
  expect(await b.rows()).toEqual(decided);
  await b.agent('append_page', { slug: SLUG, text: 'Another line.' });
  await b.night();
  expect(await b.rows()).toEqual(decided);
});

onEach('a save that never reached the file stays', async b => {
  await b.engine.setConfig('sync.write_through', 'false');
  await b.save();
  b.edit(text => aboutAlice(without(/zebra/i)(text)));
  await b.sync();
  expect(await b.rows()).toMatchObject({ facts: expect.arrayContaining(['Agent saved a giraffe']), timeline: expect.arrayContaining(['Giraffe event']), tags: SAVED.tags });
  b.edit(text => text.replace('Alice Example.', 'Alice.'));
  await b.sync();
  await b.night();
  expect(await b.rows()).toMatchObject({ facts: expect.arrayContaining(['Agent saved a giraffe']), timeline: expect.arrayContaining(['Giraffe event']), tags: SAVED.tags });
});

onEach('a half-written file takes nothing an agent saved for good', async b => {
  await b.save();
  const whole = b.read();
  writeFileSync(join(b.root, PATH), whole.slice(0, whole.indexOf('- **2026-02-01**')));
  await b.sync();
  expect(await b.rows()).toEqual(SAVED);
  await b.sync({ workingTree: true });
  expect(await b.rows()).toEqual(SAVED);
  writeFileSync(join(b.root, PATH), whole);
  await b.sync({ workingTree: true });
  expect(await b.rows()).toEqual(SAVED);
});

onEach('the end of a note the owner deletes goes once he commits it', async b => {
  await b.save();
  await b.sync();
  const text = b.read();
  writeFileSync(join(b.root, PATH), text.slice(0, text.indexOf('- **2026-02-01**')));
  await b.sync({ workingTree: true });
  expect(await b.rows()).toEqual(SAVED);
  git(b.root, 'commit', '-qam', 'my edit');
  await b.sync();
  expect(await b.rows()).toEqual({ ...SAVED, timeline: [] });
}, { commits: true });

onEach('an open merge conflict takes nothing, also when its markers are committed', async b => {
  await b.save();
  await b.sync();
  git(b.root, 'checkout', '-q', '-b', 'other', 'HEAD~3');
  b.edit(text => text.replace(/- \*\*2026-03-01.*Review/, '- **2026-03-02** | me — Second review'));
  git(b.root, 'checkout', '-q', 'main');
  expect(() => git(b.root, 'merge', 'other')).toThrow();
  expect(b.read()).toContain('<<<<<<<');
  for (const workingTree of [false, true]) {
    await b.sync({ workingTree }).catch(() => undefined);
    const { facts, takes, timeline } = await b.rows();
    expect({ facts, takes }).toEqual({ facts: SAVED.facts, takes: SAVED.takes });
    expect(timeline).toEqual(expect.arrayContaining(SAVED.timeline));
  }
  git(b.root, 'commit', '-qam', 'merge');
  await b.sync().catch(() => undefined);
  const { facts, takes, timeline } = await b.rows();
  expect({ facts, takes }).toEqual({ facts: SAVED.facts, takes: SAVED.takes });
  expect(timeline).toEqual(expect.arrayContaining(SAVED.timeline));
}, { commits: true });

for (const strict of [false, true]) onEach(`a file the owner brings back to its last synced version loses what the agent added (${strict ? 'Git-canonical' : 'ordinary'} source)`, async b => {
  if (strict) await b.engine.executeRaw(`UPDATE sources SET config = config || '{"canonical":"git"}'::jsonb WHERE id='default'`);
  await b.save();
  b.edit(() => NOTE);
  await b.sync();
  expect(await b.rows()).toEqual(ALL);
  await b.night();
  expect(await b.rows()).toEqual(ALL);
  expect(b.read()).not.toMatch(/giraffe/i);
}, { commits: true });

onEach('a line the owner had confirmed goes too', async b => {
  await b.agent('append_page', { slug: SLUG, text: 'One more line.' });
  await b.engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
    for (const table of ['facts', 'takes', 'timeline_entries']) await withTrustPromotion(tx, 'user_confirmed', () => tx.executeRaw(`UPDATE ${table} SET trust_tier='user_confirmed'`));
  }, TEST_WRITE_ATTRIBUTION));
  b.edit(without(/zebra/i));
  await b.sync();
  expect(await b.rows()).toEqual({ ...LEFT, tags: ['alpha', 'beta'] });
}, { commits: true });

onEach('a note stored in segments follows its file the same way', async b => {
  await b.engine.setConfig('pages.segmented_storage', 'on');
  const filler = Array.from({ length: 20_000 }, (_, i) => `Note line ${i} about the acme-example offsite and its agenda.`).join('\n');
  b.edit(text => text.replace('About Alice.', `About Alice.\n\n${filler}\n`));
  await b.sync();
  expect(await b.engine.executeRaw('SELECT body_storage FROM pages WHERE slug=$1', [SLUG])).toEqual([{ body_storage: 'segmented' }]);
  await b.save();
  expect(await b.rows()).toEqual(SAVED);
  const whole = b.read();
  writeFileSync(join(b.root, PATH), whole.slice(0, whole.indexOf('- **2026-02-01**')));
  await b.sync({ workingTree: true });
  expect(await b.rows()).toEqual(SAVED);
  writeFileSync(join(b.root, PATH), whole);
  await b.sync({ workingTree: true });
  b.edit(text => withoutBeta(without(/zebra/i)(text)));
  await b.sync();
  expect(await b.rows()).toEqual({ facts: [...LEFT.facts, 'Agent saved a giraffe'], takes: LEFT.takes, timeline: [...LEFT.timeline, 'Giraffe event'], tags: ['alpha', 'giraffe'] });
}, { commits: true });

onEach("a line another computer's gbrain took out keeps its trust rules", async b => {
  await b.agent('append_page', { slug: SLUG, text: 'One more line.' });
  b.edit(without(/zebra/i), 'gbrain: persist canonical memory update');
  await b.sync();
  expect(await b.rows()).toEqual(ALL);
  expect(await b.kept()).toEqual(['facts', 'takes', 'timeline_entries']);
});

onEach("an agent's own removal doesn't pass as the owner's when he commits the file", async b => {
  const page = await dispatchToolCall(b.engine, 'get_page', { slug: SLUG }, { remote: false, sourceId: 'default' } as never);
  const { revision } = JSON.parse(page.content[0]!.text as string);
  await b.agent('put_page', { slug: SLUG, content: without(/zebras|zebra visit/i)(b.read()), expected_revision: revision });
  expect((await b.rows()).facts).toEqual(ALL.facts);
  b.edit(aboutAlice);
  await b.sync();
  expect(await b.rows()).toEqual(ALL);
});

onEach('of several saves, those the checkout was moved back over stay', async b => {
  await b.save();
  const first = git(b.root, 'rev-parse', 'HEAD').trim();
  await b.agent('remember', { fact: 'Agent saved a hippo', entity: SLUG, provenance: 'chat', visibility: 'world' });
  await b.agent('add_timeline_entry', { slug: SLUG, date: '2026-05-01', summary: 'Hippo event', source: 'chat' });
  await b.agent('add_tag', { slug: SLUG, tag: 'hippo' });
  git(b.root, 'reset', '-q', '--hard', first);
  expect(b.read()).toMatch(/giraffe/);
  expect(b.read()).not.toMatch(/hippo/i);
  b.edit(aboutAlice);
  await b.sync();
  expect(await b.rows()).toEqual({ facts: [...SAVED.facts, 'Agent saved a hippo'], takes: ALL.takes, timeline: [...SAVED.timeline, 'Hippo event'], tags: [...SAVED.tags, 'hippo'] });
}, { commits: true });

onEach('a checkout moved back after a sync had read the saves keeps them', async b => {
  await b.save();
  await b.sync();
  git(b.root, 'reset', '-q', '--hard', git(b.root, 'rev-list', '--max-parents=0', 'HEAD').trim());
  await b.sync();
  expect(await b.rows()).toEqual(SAVED);
  b.edit(aboutAlice);
  await b.sync();
  expect(await b.rows()).toEqual(SAVED);
  expect(await b.kept()).toEqual(['facts', 'timeline_entries']);
}, { commits: true });

onEach('a rewritten history that no longer has the synced version takes nothing', async b => {
  await b.save();
  await b.sync();
  git(b.root, 'checkout', '-q', '--orphan', 'fresh');
  writeFileSync(join(b.root, PATH), aboutAlice(NOTE));
  git(b.root, 'add', '-A'); git(b.root, 'commit', '-qm', 'fresh start');
  await b.sync();
  expect(await b.rows()).toEqual(SAVED);
}, { commits: true });

onEach('a full sync takes the deleted lines out too', async b => {
  await b.save();
  await b.sync();
  b.edit(text => withoutBeta(without(/zebra/i)(text)));
  await b.sync({ full: true });
  expect(await b.rows()).toEqual({ facts: ['She likes tea', 'Agent saved a giraffe'], takes: LEFT.takes, timeline: ['Review', 'Giraffe event'], tags: ['alpha', 'giraffe'] });
}, { commits: true });

onEach('a line the owner took out and put back is his only until gbrain takes it out', async b => {
  await b.agent('append_page', { slug: SLUG, text: 'One more line.' });
  const whole = b.read();
  b.edit(without(/zebra/i));
  b.edit(() => whole);
  b.edit(without(/zebra/i), 'gbrain: persist canonical memory update');
  await b.sync();
  expect(await b.rows()).toEqual(ALL);
  expect(await b.kept()).toEqual(['facts', 'takes', 'timeline_entries']);
}, { commits: true });

onEach('a note moved twice since the last sync keeps what cannot be traced, and says so', async b => {
  await b.save();
  await b.sync();
  writeFileSync(join(b.root, PATH), without(/zebra/i)(b.read()));
  git(b.root, 'mv', PATH, 'people/alice-between.md'); git(b.root, 'commit', '-qam', 'move and trim');
  git(b.root, 'mv', 'people/alice-between.md', 'people/alice-moved.md'); git(b.root, 'commit', '-qam', 'move again');
  const result = await b.sync();
  expect(await b.rows()).toEqual(SAVED);
  expect(result.reason_notices?.map(notice => notice.code)).toEqual(['file_lines_kept']);
}, { commits: true });

onEach('a segmented note half written with other line endings keeps its lines', async b => {
  await b.engine.setConfig('pages.segmented_storage', 'on');
  const filler = Array.from({ length: 20_000 }, (_, i) => `Note line ${i} about the acme-example offsite and its agenda.`).join('\n');
  b.edit(text => text.replace('About Alice.', `About Alice.\n\n${filler}\n`));
  await b.sync();
  await b.save();
  await b.sync();
  const whole = b.read();
  writeFileSync(join(b.root, PATH), whole.slice(0, whole.indexOf('- **2026-02-01**')).replaceAll('\n', '\r\n'));
  await b.sync({ workingTree: true });
  expect(await b.rows()).toEqual(SAVED);
}, { commits: true });

for (const gone of [1, 3]) onEach(`of two rows with the same claim, the one the owner deletes goes (row ${gone})`, async b => {
  b.edit(text => text.replace('<!--- gbrain:facts:end -->', '| 3 | She likes tea | fact | 1.0 | world | high | 2026-02-01 |  | me |  |\n<!--- gbrain:facts:end -->'));
  await b.sync();
  expect((await b.rows()).facts).toEqual([...ALL.facts, 'She likes tea']);
  await b.agent('append_page', { slug: SLUG, text: 'One more line.' });
  b.edit(without(new RegExp(`^\\| ${gone} \\| She`)));
  await b.sync();
  expect((await b.rows()).facts.sort()).toEqual(ALL.facts);
}, { commits: true });

/** Merges a branch that only adds another file, and drops the lines of the note that match `drop` in the merge itself. */
const mergeDropping = (root: string, drop: RegExp, path = PATH) => {
  git(root, 'checkout', '-q', '-b', 'side', 'HEAD~1');
  writeFileSync(join(root, 'other.md'), 'Another note.\n'); git(root, 'add', 'other.md'); git(root, 'commit', '-qm', 'another note');
  git(root, 'checkout', '-q', 'main'); git(root, 'merge', '-q', '--no-ff', '--no-commit', 'side');
  writeFileSync(join(root, path), without(drop)(readFileSync(join(root, path), 'utf8')));
  git(root, 'commit', '-qam', 'merge');
};
const TEA_AGAIN = '| 3 | She likes tea | fact | 1.0 | world | high | 2026-02-01 |  | me |  |\n<!--- gbrain:facts:end -->';
const teaAgain = (text: string) => text.replace('<!--- gbrain:facts:end -->', TEA_AGAIN);
const teas = async (b: Brain) => (await b.rows()).facts.filter(fact => fact === 'She likes tea').length;

onEach('a line the owner took out and put back stays when only a merge drops it', async b => {
  await b.save();
  await b.sync();
  const whole = b.read();
  b.edit(without(/zebra/i));
  b.edit(() => whole);
  mergeDropping(b.root, /zebra/i);
  await b.sync();
  expect(await b.rows()).toEqual(SAVED);
}, { commits: true });

onEach('lines the owner deletes on another computer go when a merge brings his commit', async b => {
  await b.save();
  await b.sync();
  git(b.root, 'checkout', '-q', '-b', 'laptop');
  b.edit(text => withoutBeta(without(/zebra/i)(text)));
  git(b.root, 'checkout', '-q', 'main');
  b.edit(aboutAlice);
  git(b.root, 'merge', '-q', '--no-edit', 'laptop');
  await b.sync();
  expect(await b.rows()).toEqual({ facts: [...LEFT.facts, 'Agent saved a giraffe'], takes: LEFT.takes, timeline: [...LEFT.timeline, 'Giraffe event'], tags: ['alpha', 'giraffe'] });
}, { commits: true });

onEach('a deletion merged after the last read goes, though it was committed before that read', async b => {
  const start = git(b.root, 'rev-parse', 'HEAD').trim();
  git(b.root, 'checkout', '-q', '-b', 'laptop');
  b.edit(without(/zebra/i));
  git(b.root, 'checkout', '-q', 'main');
  await Bun.sleep(1100);
  b.edit(aboutAlice);
  await b.sync();
  await b.engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.executeRaw("UPDATE sources SET last_commit=$1 WHERE id='default'", [start]), TEST_WRITE_ATTRIBUTION));
  git(b.root, 'merge', '-q', '--no-edit', 'laptop');
  await b.sync();
  expect(await b.rows()).toMatchObject({ facts: ['She likes tea'], timeline: LEFT.timeline });
});

for (const working of [false, true]) onEach(`a take an agent replaced isn't replaced by the owner's edit of another line (${working ? 'uncommitted' : 'committed'})`, async b => {
  await b.engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => withTrustPromotion(tx, 'user_confirmed', () => tx.executeRaw("UPDATE takes SET trust_tier='user_confirmed'")), TEST_WRITE_ATTRIBUTION));
  const page = await dispatchToolCall(b.engine, 'get_page', { slug: SLUG }, { remote: false, sourceId: 'default' } as never);
  const { revision } = JSON.parse(page.content[0]!.text as string);
  const put = await dispatchToolCall(b.engine, 'put_page', { slug: SLUG, content: b.read().replace('prefers zebra mail', 'prefers horse mail'), expected_revision: revision, request_id: randomUUID() }, { remote: false, sourceId: 'default' } as never);
  expect(put.isError ? put.content : null).toBeNull();
  await settleManagedGitEffects(b.engine);
  expect(b.read()).toContain('prefers horse mail');
  expect((await b.rows()).takes).toEqual(ALL.takes);
  if (working) writeFileSync(join(b.root, PATH), aboutAlice(b.read())); else b.edit(aboutAlice);
  await b.sync({ workingTree: working });
  expect((await b.rows()).takes).toEqual(ALL.takes);
});

onEach('a line saved again after the version last read stays, though an older commit had taken it out', async b => {
  const start = git(b.root, 'rev-parse', 'HEAD').trim();
  b.edit(without(/zebra/i));
  await b.sync();
  expect((await b.rows()).facts).toEqual(LEFT.facts);
  // A pass that read the note and stopped before it moved the source's bookmark.
  await b.engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.executeRaw("UPDATE sources SET last_commit=$1 WHERE id='default'", [start]), TEST_WRITE_ATTRIBUTION));
  await b.agent('remember', { fact: 'She likes zebras', entity: SLUG, provenance: 'chat', visibility: 'world' });
  await b.agent('add_timeline_entry', { slug: SLUG, date: '2026-02-01', summary: 'Zebra visit', source: 'me' });
  git(b.root, 'checkout', '-q', '--', PATH);
  b.edit(aboutAlice);
  await b.sync();
  const { facts, timeline } = await b.rows();
  expect({ facts, timeline }).toEqual({ facts: ALL.facts, timeline: ALL.timeline });
});

onEach('a history rewritten to before a save keeps it, though an older commit had taken the same line out', async b => {
  await b.save();
  b.edit(without(/giraffe/i));
  await b.sync();
  const before = git(b.root, 'rev-parse', 'HEAD').trim();
  await b.save();
  await b.sync();
  const saved = await b.rows();
  expect(saved.facts).toContain('Agent saved a giraffe');
  git(b.root, 'reset', '-q', '--hard', before);
  writeFileSync(join(b.root, PATH), aboutAlice(b.read()));
  git(b.root, 'commit', '-qa', '--amend', '-m', 'my edit');
  await b.sync();
  expect(await b.rows()).toEqual(saved);
}, { commits: true });

onEach('a second row with the same claim stays when the file is only behind it', async b => {
  const before = git(b.root, 'rev-parse', 'HEAD').trim();
  b.edit(teaAgain);
  await b.sync();
  expect(await teas(b)).toBe(2);
  git(b.root, 'reset', '-q', '--hard', before);
  b.edit(aboutAlice);
  await b.sync();
  expect(await teas(b)).toBe(2);
  expect(await b.kept()).toEqual(['facts']);
});

onEach('the owner deletes one of the rows with the same claim, and the one his file never had stays', async b => {
  b.edit(teaAgain);
  await b.sync();
  const page = await dispatchToolCall(b.engine, 'get_page', { slug: SLUG }, { remote: false, sourceId: 'default' } as never);
  const { revision } = JSON.parse(page.content[0]!.text as string);
  await b.agent('put_page', { slug: SLUG, content: b.read().replace('<!--- gbrain:facts:end -->', '| 4 | She likes tea | fact | 1.0 | world | high | 2026-03-01 |  | chat |  |\n<!--- gbrain:facts:end -->'), expected_revision: revision });
  expect(await teas(b)).toBe(3);
  git(b.root, 'checkout', '-q', '--', PATH);
  b.edit(without(/^\| 3 \| She/));
  await b.sync();
  expect(await teas(b)).toBe(2);
});

onEach('of two rows with the same claim, only the one gbrain took out follows the trust rules', async b => {
  b.edit(teaAgain);
  await b.sync();
  b.edit(without(/^\| 3 \| She/), 'gbrain: persist canonical memory update');
  mergeDropping(b.root, /^\| 1 \| She/);
  await b.sync();
  expect(await teas(b)).toBe(1);
});

for (const segmented of [false, true]) onEach(`an edited file that is only half written keeps its lines (${segmented ? 'segmented' : 'ordinary'} note)`, async b => {
  if (segmented) {
    await b.engine.setConfig('pages.segmented_storage', 'on');
    const filler = Array.from({ length: 20_000 }, (_, i) => `Note line ${i} about the acme-example offsite and its agenda.`).join('\n');
    b.edit(text => text.replace('About Alice.', `About Alice.\n\n${filler}\n`));
    await b.sync();
  }
  const saved = await b.rows(), whole = aboutAlice(b.read());
  for (const cut of ['- **2026-02-01**', '— Zebra visit', '| 2 | Alice prefers']) {
    writeFileSync(join(b.root, PATH), whole.slice(0, whole.indexOf(cut)));
    await b.sync({ workingTree: true });
    expect({ cut, ...await b.rows() }).toEqual({ cut, ...saved });
  }
});

onEach('a note moved over a new file of another kind keeps its lines', async b => {
  await b.save();
  await b.sync();
  git(b.root, 'mv', PATH, 'people/alice-between.md');
  writeFileSync(join(b.root, 'people/alice-moved.md'), 'A draft.\n'); git(b.root, 'add', '-A'); git(b.root, 'commit', '-qm', 'a draft');
  git(b.root, 'mv', '-f', 'people/alice-between.md', 'people/alice-moved.md');
  git(b.root, 'commit', '-qm', 'move');
  mergeDropping(b.root, /zebra/i, 'people/alice-moved.md');
  await b.sync();
  expect(await b.rows()).toEqual(SAVED);
}, { commits: true });

const BOB = 'people/bob-example', bobNote = (facts: string[]) => `---
title: Bob Example
type: person
---
About Bob.

## Facts

<!--- gbrain:facts:begin -->
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|---|---|---|---|---|---|---|---|---|
${facts.map((fact, i) => `| ${i + 1} | ${fact} | fact | 1.0 | world | high | 2026-01-01 |  | me |  |`).join('\n')}
<!--- gbrain:facts:end -->
`;
const bobs = async (b: Brain) => (await b.engine.executeRaw<{ fact: string }>('SELECT fact FROM facts WHERE source_markdown_slug=$1 AND expired_at IS NULL ORDER BY row_num', [BOB])).map(row => row.fact);

onEach('a line the owner deletes from a note an agent has just created goes, before any sync has read that note', async b => {
  await b.agent('put_page', { slug: BOB, content: bobNote(['He likes tea', 'He likes zebras']) });
  expect(await bobs(b)).toEqual(['He likes tea', 'He likes zebras']);
  const file = join(b.root, `${BOB}.md`);
  writeFileSync(file, without(/zebras/)(readFileSync(file, 'utf8')));
  git(b.root, 'commit', '-qam', 'my edit');
  await b.sync();
  expect(await bobs(b)).toEqual(['He likes tea']);
}, { commits: true });

onEach('a note saved for the first time after the owner had written and trimmed one there keeps its lines', async b => {
  const file = join(b.root, `${BOB}.md`);
  writeFileSync(file, bobNote(['He likes tea', 'He likes zebras'])); git(b.root, 'add', '-A'); git(b.root, 'commit', '-qm', 'my note');
  const written = readFileSync(file, 'utf8');
  git(b.root, 'rm', '-q', `${BOB}.md`);
  await b.agent('put_page', { slug: BOB, content: bobNote(['He likes tea', 'He likes zebras']).replace('About Bob.', 'About Bob Example.') });
  expect(await bobs(b)).toEqual(['He likes tea', 'He likes zebras']);
  mkdirSync(join(b.root, 'people'), { recursive: true });
  writeFileSync(file, written); git(b.root, 'reset', '-q');
  writeFileSync(file, without(/zebras/)(written)); git(b.root, 'commit', '-qam', 'my edit');
  await b.sync();
  expect(await bobs(b)).toEqual(['He likes tea', 'He likes zebras']);
});

onEach('a line saved again stays when the file was back at an earlier version when last read', async b => {
  const start = git(b.root, 'rev-parse', 'HEAD').trim(), whole = b.read();
  b.edit(text => text.replace('<!--- gbrain:facts:end -->', '| 3 | She likes yaks | fact | 1.0 | world | high | 2026-01-01 |  | me |  |\n<!--- gbrain:facts:end -->'));
  await b.sync();
  b.edit(() => whole);
  await b.sync();
  expect((await b.rows()).facts).toEqual(ALL.facts);
  await b.engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.executeRaw("UPDATE sources SET last_commit=$1 WHERE id='default'", [start]), TEST_WRITE_ATTRIBUTION));
  await b.agent('remember', { fact: 'She likes yaks', entity: SLUG, provenance: 'chat', visibility: 'world' });
  git(b.root, 'checkout', '-q', '--', PATH);
  b.edit(aboutAlice);
  await b.sync();
  expect((await b.rows()).facts).toEqual([...ALL.facts, 'She likes yaks']);
});

onEach('a line put back without a commit stays when the file is moved back to before that', async b => {
  const whole = b.read();
  b.edit(without(/zebra/i));
  await b.sync();
  writeFileSync(join(b.root, PATH), whole);
  await b.sync({ workingTree: true });
  expect((await b.rows()).facts).toEqual(ALL.facts);
  git(b.root, 'checkout', '-q', '--', PATH);
  b.edit(aboutAlice);
  await b.sync();
  expect((await b.rows()).facts).toEqual(ALL.facts);
});

onEach('a struck row the owner tidies away takes no live fact with it', async b => {
  b.edit(text => text.replace('| 2 | She likes zebras |', '| 2 | ~~She likes zebras~~ |'));
  await b.sync();
  expect((await b.rows()).facts).toEqual(['She likes tea']);
  const page = await dispatchToolCall(b.engine, 'get_page', { slug: SLUG }, { remote: false, sourceId: 'default' } as never);
  const { revision } = JSON.parse(page.content[0]!.text as string);
  await b.agent('put_page', { slug: SLUG, content: b.read().replace('<!--- gbrain:facts:end -->', '| 3 | She likes zebras | fact | 1.0 | world | high | 2026-03-01 |  | chat |  |\n<!--- gbrain:facts:end -->'), expected_revision: revision });
  expect((await b.rows()).facts).toEqual(ALL.facts);
  git(b.root, 'checkout', '-q', '--', PATH);
  b.edit(without(/~~She likes zebras/));
  await b.sync();
  expect((await b.rows()).facts).toEqual(ALL.facts);
});

onEach('a private and a public row with the same claim both stay when the file has only one', async b => {
  const before = git(b.root, 'rev-parse', 'HEAD').trim();
  b.edit(text => teaAgain(text).replace('| 1 | She likes tea | fact | 1.0 | world |', '| 1 | She likes tea | fact | 1.0 | private |'));
  await b.sync();
  expect(await teas(b)).toBe(2);
  git(b.root, 'reset', '-q', '--hard', before);
  b.edit(aboutAlice);
  await b.sync();
  expect(await teas(b)).toBe(2);
});

onEach('an edited file cut off inside a changed line keeps its lines', async b => {
  await b.sync();
  const whole = b.read().replace('Zebra visit', 'A visit to the zebras');
  writeFileSync(join(b.root, PATH), aboutAlice(whole).slice(0, aboutAlice(whole).indexOf(' to the zebras')));
  await b.sync({ workingTree: true });
  expect(await b.rows()).toEqual(ALL);
});

onEach('a note moved over a draft keeps what only the draft had lost', async b => {
  writeFileSync(join(b.root, 'people/alice-moved.md'), '---\ntags: [vip]\n---\nA draft.\n'); git(b.root, 'add', '-A'); git(b.root, 'commit', '-qm', 'a draft');
  await b.agent('add_tag', { slug: SLUG, tag: 'vip' });
  git(b.root, 'checkout', '-q', '--', PATH);
  git(b.root, 'mv', '-f', PATH, 'people/alice-moved.md'); git(b.root, 'commit', '-qm', 'move');
  await b.sync();
  expect(await b.engine.executeRaw('SELECT slug FROM pages WHERE deleted_at IS NULL')).toEqual([{ slug: 'people/alice-moved' }]);
  expect((await b.rows()).tags).toEqual([...ALL.tags, 'vip']);
});

const giraffe = (text: string) => text.replace('<!--- gbrain:facts:end -->', '| 3 | Agent saved a giraffe | fact | 1.0 | world | high | 2026-01-01 |  | me |  |\n<!--- gbrain:facts:end -->');
const bookmark = (b: Brain, commit: string) => b.engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.executeRaw("UPDATE sources SET last_commit=$1 WHERE id='default'", [commit]), TEST_WRITE_ATTRIBUTION));

for (const recorded of [false, true]) onEach(`a line an agent saves stays when the owner had put the same one in and out before (${recorded ? 'read since' : 'not read since'})`, async b => {
  const start = git(b.root, 'rev-parse', 'HEAD').trim();
  b.edit(giraffe);
  b.edit(without(/giraffe/));
  if (recorded) { await b.sync(); await bookmark(b, start); }
  await b.agent('remember', { fact: 'Agent saved a giraffe', entity: SLUG, provenance: 'chat', visibility: 'world' });
  git(b.root, 'checkout', '-q', '--', PATH);
  b.edit(aboutAlice);
  await b.sync();
  expect((await b.rows()).facts).toEqual(SAVED.facts);
});

onEach('a note an agent saves again just as the owner once had it keeps its lines', async b => {
  const file = join(b.root, `${BOB}.md`), page = bobNote(['He likes tea', 'He likes zebras']);
  await b.agent('put_page', { slug: BOB, content: page });
  const written = readFileSync(file, 'utf8');
  git(b.root, 'add', '-A'); git(b.root, 'commit', '-qm', 'my note', '--date=2026-01-01T00:00:00Z');
  writeFileSync(file, without(/zebras/)(written)); git(b.root, 'commit', '-qam', 'my edit', '--date=2026-01-02T00:00:00Z');
  await b.sync();
  expect(await bobs(b)).toEqual(['He likes tea', 'He likes zebras']);
});

onEach('a note moved over a draft without a commit keeps what only the draft had', async b => {
  writeFileSync(join(b.root, 'people/alice-moved.md'), '---\ntags: [vip]\n---\nA draft.\n'); git(b.root, 'add', '-A'); git(b.root, 'commit', '-qm', 'a draft');
  await b.agent('add_tag', { slug: SLUG, tag: 'vip' });
  git(b.root, 'checkout', '-q', '--', PATH);
  renameSync(join(b.root, PATH), join(b.root, 'people/alice-moved.md'));
  await b.sync({ workingTree: true });
  expect((await b.engine.executeRaw<{ tag: string }>("SELECT t.tag FROM tags t JOIN pages p ON p.id=t.page_id WHERE p.deleted_at IS NULL ORDER BY 1")).map(row => row.tag)).toEqual([...ALL.tags, 'vip']);
});

onEach('an edited file cut off after a changed line keeps its lines, and lists them', async b => {
  const whole = b.read(), cut = whole.slice(0, whole.indexOf('## Takes')) + 'A line of my own.\n';
  writeFileSync(join(b.root, PATH), aboutAlice(cut));
  await b.sync({ workingTree: true });
  expect(await b.rows()).toEqual(ALL);
  expect(await b.kept()).toEqual(['takes', 'timeline_entries']);
});

onEach('lines the owner deletes go without a commit when he also changed the end of the note', async b => {
  writeFileSync(join(b.root, PATH), withoutBeta(without(/likes zebras|zebra mail/)(b.read())).replace('Review', 'Second review'));
  await b.sync({ workingTree: true });
  expect(await b.rows()).toMatchObject({ facts: LEFT.facts, takes: LEFT.takes, tags: LEFT.tags });
});

onEach('a line the owner deletes in a commit that was passed over goes with the next one', async b => {
  b.edit(withoutBeta);
  await bookmark(b, git(b.root, 'rev-parse', 'HEAD').trim());
  b.edit(aboutAlice);
  await b.sync();
  expect((await b.rows()).tags).toEqual(['alpha']);
});

for (const wrote of [false, true]) onEach(`a table that loses only the comment lines around it keeps its rows (${wrote ? 'after an agent wrote in the note' : 'no agent wrote'})`, async b => {
  if (wrote) await b.agent('append_page', { slug: SLUG, text: 'One more line.' });
  b.edit(without(/^<!--- gbrain:/));
  await b.sync();
  expect(await b.rows()).toEqual(ALL);
});

onEach('timeline lines that get another bullet are not deleted', async b => {
  await b.agent('append_page', { slug: SLUG, text: 'One more line.' });
  b.edit(text => text.replace(/^- \*\*/gm, '* **'));
  await b.sync();
  expect((await b.rows()).timeline).toEqual(ALL.timeline);
});

for (const way of ['commits and deletes it', 'confirms the listed line']) onEach(`a line an agent saved that no commit had stays when the owner deletes it, and goes once he ${way}`, async b => {
  await b.save();
  const prune = without(/saved a giraffe/);
  for (const workingTree of [true, false]) {
    writeFileSync(join(b.root, PATH), prune(aboutAlice(b.read())));
    if (!workingTree) git(b.root, 'commit', '-qam', 'my edit');
    const result = await b.sync({ workingTree });
    expect(await b.rows()).toEqual(SAVED);
    if (workingTree) expect(result.reason_notices?.map(notice => notice.code)).toEqual(['file_lines_kept']);
  }
  expect(await b.kept()).toEqual(['facts']);
  const [item] = await b.engine.executeRaw<{ id: number }>("SELECT id FROM trust_proposals WHERE status='pending' AND before_state->>'from_file'='true'");
  const confirm = () => decideTrustProposal(b.engine, Number(item!.id), 'accept', { confirmation: { via: 'tty' } });
  if (way.startsWith('confirms')) await confirm();
  else {
    await b.night();
    expect(b.read()).toContain('saved a giraffe');
    await Bun.sleep(1100);
    git(b.root, 'commit', '-qam', 'all of today');
    b.edit(prune);
    await b.sync();
  }
  const gone = { ...SAVED, facts: ALL.facts };
  expect(await b.rows()).toEqual(gone);
  await b.agent('append_page', { slug: SLUG, text: 'One more line.' });
  await b.night();
  await b.sync();
  expect(await b.rows()).toEqual(gone);
  expect(b.read()).not.toContain('saved a giraffe');
  if (!way.startsWith('confirms')) await confirm();
  expect(await b.kept()).toEqual([]);
  expect(await b.rows()).toEqual(gone);
});

onEach('a line an agent saved goes when the owner commits it himself and deletes it later, without a sync in between', async b => {
  await b.save();
  await Bun.sleep(1100);
  git(b.root, 'commit', '-qam', 'all of today');
  b.edit(without(/saved a giraffe/));
  await b.sync();
  expect(await b.rows()).toEqual({ ...SAVED, facts: ALL.facts });
});

onEach('a note an agent creates loses the lines the owner deletes after he first commits it, without a sync in between', async b => {
  await b.agent('put_page', { slug: BOB, content: bobNote(['He likes tea', 'He likes zebras']) });
  const file = join(b.root, `${BOB}.md`);
  await Bun.sleep(1100);
  git(b.root, 'add', '-A'); git(b.root, 'commit', '-qm', 'a new note');
  writeFileSync(file, without(/zebras/)(readFileSync(file, 'utf8'))); git(b.root, 'commit', '-qam', 'my edit');
  await b.sync();
  expect(await bobs(b)).toEqual(['He likes tea']);
});

onEach('a save discarded from the file stays, though an older commit has lines of the save before it', async b => {
  await b.agent('append_page', { slug: SLUG, text: 'One more line.' });
  git(b.root, 'commit', '-qam', 'all of today');
  await Bun.sleep(1100);
  await b.save();
  git(b.root, 'checkout', '-q', '--', PATH);
  b.edit(aboutAlice);
  await b.sync();
  expect(await b.rows()).toEqual(SAVED);
});

onEach('a line saved again after an uncommitted deletion was read stays when the file is only behind it', async b => {
  writeFileSync(join(b.root, PATH), without(/likes zebras/)(b.read()));
  await b.sync({ workingTree: true });
  expect((await b.rows()).facts).toEqual(LEFT.facts);
  const read = b.read();
  await b.agent('remember', { fact: 'She likes zebras', entity: SLUG, provenance: 'chat', visibility: 'world' });
  writeFileSync(join(b.root, PATH), aboutAlice(read));
  git(b.root, 'commit', '-qam', 'my edit');
  await b.sync();
  expect((await b.rows()).facts).toEqual(ALL.facts);
});

onEach('a line saved again stays when a merge brings an older deletion of it', async b => {
  git(b.root, 'checkout', '-q', '-b', 'laptop');
  b.edit(text => aboutAlice(without(/likes zebras/)(text)));
  git(b.root, 'checkout', '-q', 'main');
  b.edit(without(/likes zebras/));
  await b.sync();
  await b.agent('remember', { fact: 'She likes zebras', entity: SLUG, provenance: 'chat', visibility: 'world' });
  git(b.root, 'checkout', '-q', '--', PATH);
  git(b.root, 'merge', '-q', '--no-edit', 'laptop');
  await b.sync();
  expect((await b.rows()).facts).toEqual(ALL.facts);
});

onEach('a line read from an uncommitted note goes when a later commit deletes it', async b => {
  writeFileSync(join(b.root, PATH), giraffe(b.read()));
  await b.sync({ workingTree: true });
  expect((await b.rows()).facts).toEqual(SAVED.facts);
  b.edit(aboutAlice);
  b.edit(without(/giraffe/));
  await b.sync();
  expect((await b.rows()).facts).toEqual(ALL.facts);
});

onEach('a file cut off inside a code block the owner is adding keeps its lines', async b => {
  writeFileSync(join(b.root, PATH), b.read().split('## Facts')[0] + '```ts\nconst x = 1;\n');
  await b.sync({ workingTree: true });
  expect(await b.rows()).toEqual(ALL);
});

onEach('a save discarded from the file stays when the owner adds a section, a tag and a date of his own', async b => {
  const file = join(b.root, `${BOB}.md`), plain = '---\ntitle: Bob Example\ntype: person\n---\nAbout Bob.\n';
  writeFileSync(file, plain); git(b.root, 'add', '-A'); git(b.root, 'commit', '-qm', 'my note');
  await b.sync();
  await b.agent('remember', { fact: 'He likes tea', entity: BOB, provenance: 'chat', visibility: 'world' });
  await b.agent('add_timeline_entry', { slug: BOB, date: '2026-04-01', summary: 'Giraffe event', source: 'chat' });
  await b.agent('add_tag', { slug: BOB, tag: 'giraffe' });
  git(b.root, 'checkout', '-q', '--', `${BOB}.md`);
  writeFileSync(file, `${bobNote(['He likes coffee']).replace('type: person', 'type: person\ntags:\n  - friend')}\n## Timeline\n\n- **2026-05-01** | me — Lunch\n`);
  git(b.root, 'commit', '-qam', 'my edit');
  await b.sync();
  expect((await b.rows()).facts).toEqual([...ALL.facts, 'He likes tea', 'He likes coffee']);
  const { timeline, tags } = await b.rows();
  expect([timeline.includes('Giraffe event'), tags.includes('giraffe')]).toEqual([true, true]);
});

onEach('a save discarded from the file stays when the owner takes an old line out and puts it back', async b => {
  await b.save();
  git(b.root, 'checkout', '-q', '--', PATH);
  const whole = b.read();
  b.edit(without(/Review/));
  b.edit(() => aboutAlice(whole));
  await b.sync();
  expect(await b.rows()).toEqual(SAVED);
});

onEach('a file cut off after the end of a code block keeps its lines, though the note ends with one', async b => {
  b.edit(text => `${text}\n\`\`\`sh\nls\n\`\`\`\n`);
  await b.sync();
  writeFileSync(join(b.root, PATH), aboutAlice(b.read()).split('## Facts')[0] + '```ts\nconst x = 1;\n```\n');
  await b.sync({ workingTree: true });
  expect(await b.rows()).toEqual(ALL);
});

for (const confirmed of [false, true]) onEach(`a file cut off before its tables keeps their rows, though a line above them also ends the note (${confirmed ? 'confirmed' : 'ordinary'} lines)`, async b => {
  b.edit(text => `${text}\nTBD\n`);
  await b.sync();
  if (confirmed) await b.engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
    for (const table of ['facts', 'takes', 'timeline_entries']) await withTrustPromotion(tx, 'user_confirmed', () => tx.executeRaw(`UPDATE ${table} SET trust_tier='user_confirmed'`));
  }, TEST_WRITE_ATTRIBUTION));
  const tiers = () => b.engine.executeRaw('SELECT fact, trust_tier FROM facts WHERE expired_at IS NULL ORDER BY id'), before = await tiers();
  const whole = aboutAlice(b.read()).replace('## Facts', 'TBD\n\n## Facts');
  for (const text of [whole.split('## Facts')[0]!, whole]) {
    writeFileSync(join(b.root, PATH), text);
    await b.sync({ workingTree: true });
    expect(await b.rows()).toEqual(ALL);
    expect(await tiers()).toEqual(before);
  }
});

for (const saved of [false, true]) onEach(`lines the owner deletes go when the first sync stopped before it moved its bookmark${saved ? ', and what an agent saved outside the file stays' : ''}`, async b => {
  if (saved) { await b.save(); git(b.root, 'checkout', '--', PATH); }
  await b.engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.executeRaw("UPDATE sources SET last_commit=NULL WHERE id='default'"), TEST_WRITE_ATTRIBUTION));
  b.edit(text => withoutBeta(without(/zebra/i)(text)));
  await b.sync();
  expect(await b.rows()).toEqual(saved ? { ...LEFT, facts: [...LEFT.facts, 'Agent saved a giraffe'], timeline: [...LEFT.timeline, 'Giraffe event'], tags: ['alpha', 'giraffe'] } : LEFT);
});
