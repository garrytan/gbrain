/**
 * `gbrain repair rename-identity` joins two pages only when nobody reads more of either afterwards. Everything here goes through a real
 * sync, doctor and the repair command, and what a reader gets is read as a remote caller; PGLite, and Postgres when
 * DATABASE_URL is set. Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renameIdentityDowngradesEntry } from '../src/commands/doctor/checks/rename-identity-downgrades.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import { runRepairCommand } from '../src/commands/repair.ts';
import { performSync } from '../src/commands/sync.ts';
import { proposeRevision } from '../src/core/access/policy.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { sameReaders } from '../src/core/persistence/same-readers.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

type Row = Record<string, any>;
const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const commit = (root: string, message: string) => { git(root, 'add', '-A'); git(root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', message); };
const BODY = Array.from({ length: 30 }, (_, i) => `- Shared meeting ${i}: discussed the project roadmap, hiring and next steps.`).join('\n');
const note = (front = '', tail = '') => `---\ntype: note\n${front}---\n\n${BODY}\n${tail}`;
const OLD = ['Old fact', 'Old take', 'Old timeline entry', 'Old version'], NEW = ['New fact', 'New take', 'New timeline entry', 'New version'];
const RULE = { id: 'closed', prefix: 'closed/', readable_by: ['member:owner-example'] };

for (const backend of testBackends()) describe(`rename-identity and who reads the two pages (${backend})`, () => {
  let engine: BrainEngine, close: (() => Promise<void>) | undefined;
  const home = mkdtempSync(join(tmpdir(), 'gbrain-identity-readers-'));
  const env = { GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: home, GBRAIN_INTERACTIVE: '0', CI: '1' };
  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  }, 120_000);
  afterAll(async () => { if (close) await close(); else await engine.disconnect(); rmSync(home, { recursive: true, force: true }); });

  const command = async (args: string[]): Promise<Row> => {
    let printed = '';
    const log = console.log;
    console.log = (...parts: unknown[]) => { printed += `${parts.map(String).join(' ')}\n`; };
    try { await runRepairCommand(engine, [...args, '--json']); } finally { console.log = log; }
    return JSON.parse(printed).results[0];
  };
  const refusal = async (run: () => Promise<unknown>): Promise<OperationError> => {
    try { await run(); } catch (error) { if (error instanceof OperationError) return error; throw error; }
    throw new Error('expected a refusal');
  };
  const doctor = async () => (await renameIdentityDowngradesEntry.run({ engine } as unknown as DoctorContext) as unknown as Row[])[0]!;

  /** What only the database holds of a page. */
  async function records(source: string, slug: string, name: 'Old' | 'New'): Promise<number> {
    const id = Number((await engine.executeRaw<Row>('SELECT id FROM pages WHERE source_id=$1 AND slug=$2', [source, slug]))[0]!.id);
    await engine.insertFact({ fact: `${name} fact`, entity_slug: slug, visibility: 'world', source: 'test' }, { source_id: source });
    await engine.executeRaw(`INSERT INTO takes (page_id, row_num, claim, kind, holder, weight) VALUES ($1, ${name === 'Old' ? 1 : 2}, '${name} take', 'bet', 'world', 0.7)`, [id]);
    await engine.executeRaw(`INSERT INTO timeline_entries (page_id, date, source, summary) VALUES ($1, '2026-01-05', 'test', '${name} timeline entry')`, [id]);
    await engine.executeRaw(`INSERT INTO page_versions (page_id, compiled_truth, frontmatter) VALUES ($1, '${name} version', '{}')`, [id]);
    await engine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, link_source) SELECT $1, id, '${name.toLowerCase()}_link', 'test' FROM pages WHERE source_id=$2 AND slug='open/peer'`, [id, source]);
    return id;
  }

  /** Everything a caller bound to no member gets about the two pages and the page both link to. */
  async function outside(source: string, slugs: string[]): Promise<string[]> {
    const caller = { remote: true, sourceId: source, takesHoldersAllowList: ['world'] } as never;
    let said = '';
    for (const slug of slugs) for (const [tool, params] of [['recall', { entity: slug }], ['takes_list', { page_slug: slug }], ['get_page', { slug, include_content: true }], ['get_timeline', { slug }], ['get_versions', { slug }],
      ['get_links', { slug }], ['get_backlinks', { slug }]] as const) said += JSON.stringify(await dispatchToolCall(engine, tool, params, caller));
    said += JSON.stringify(await dispatchToolCall(engine, 'get_backlinks', { slug: 'open/peer' }, caller));
    return [...OLD, ...NEW, 'old_link', 'new_link'].filter(words => said.includes(words));
  }

  /** `from` moved to `to` with an edit, so sync kept two pages, each with records of its own. */
  async function pair(from: string, to: string, opts: { front?: [string, string]; over?: boolean } = {}) {
    const source = `s${randomUUID().replace(/-/g, '').slice(0, 14)}`, root = join(home, source);
    for (const dir of ['open', 'closed', 'free', 'memory/members']) mkdirSync(join(root, dir), { recursive: true });
    git(root, 'init', '-q', '-b', 'main');
    const [oldFront, newFront] = opts.front ?? ['', ''];
    writeFileSync(join(root, `${from}.md`), note(oldFront)); writeFileSync(join(root, 'open/peer.md'), '---\ntype: note\ntitle: Peer\n---\n\nA different page.\n');
    if (opts.over) writeFileSync(join(root, `${to}.md`), '---\ntype: note\ntitle: Other\n---\n\nWhat was there before.\n');
    commit(root, 'initial');
    await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,'{}')", [source, root]);
    await proposeRevision(engine, source, [RULE], { origin: 'cli', store: 'database' });
    const sync = () => performSync(engine, { repoPath: root, sourceId: source, noPull: true, noEmbed: true, noExtract: true, concurrency: 1 });
    await sync();
    const old = await records(source, from, 'Old');
    renameSync(join(root, `${from}.md`), join(root, `${to}.md`));
    if (!opts.over) writeFileSync(join(root, `${to}.md`), note(newFront, 'An added paragraph.\n'));
    commit(root, 'move');
    const result = await sync();
    expect(result.identityDowngrades?.length).toBe(1);
    const fresh = await records(source, to, 'New');
    await engine.executeRaw("DELETE FROM op_checkpoints WHERE op='sync-identity-downgrade' AND completed_keys->0->>'source_id' <> $1", [source]);
    const preview = ['rename-identity', '--source', source, '--slug', to];
    const join_ = async () => {
      const { preview_hash } = await command(preview);
      expect(await command([...preview, '--apply', '--expect', preview_hash, '--yes'])).toMatchObject({ applied: 1, outcomes: { carried: 1 } });
    };
    return { source, root, sync, old, fresh, result, preview, join: join_, read: () => outside(source, [from, to]) };
  }

  for (const [name, from, to, opts] of [
    ['a folder', 'closed/plan', 'open/plan', {}],
    ['a folder, onto a page that was there', 'closed/plan', 'open/plan', { over: true }],
    ['a mark', 'open/plan', 'open/roadmap', { front: ['visibility: private\n', ''] }],
    ['named readers', 'open/plan', 'open/roadmap', { front: ['readable_by: ["member:owner-example"]\n', ''] }],
  ] as const) test(`the old page has fewer readers (${name}): its records stay with it`, () => withEnv(env, async () => {
    const s = await pair(from, to, opts as never);
    const before = await s.read();
    for (const words of [...OLD, 'old_link']) expect(before).not.toContain(words);
    const refused = await refusal(() => command(s.preview));
    expect(refused.code).toBe('rename_readers_differ');
    expect(refused.suggestion).toContain(`gbrain repair ${s.preview.join(' ')} --close`);
    if (backend === 'pglite') expect(refused.suggestion).toContain(`gbrain restore ${from} --source-id ${s.source} --force`);
    expect(await s.read()).toEqual(before);

    // The sync report and doctor offer to close the pair, and say what goes when it is closed.
    expect(s.result.identityDowngrades).toMatchObject([{ remedy: { disposition: 'close', carry_unavailable: 'rename_readers_differ' } }]);
    const finding = await doctor();
    expect(finding.fix.argv).toContain('--close');
    expect(finding.fix.user_message).toContain('would show the old page\'s records to other readers');
    expect(finding.fix.user_message).toContain(`so ${from} is purged with its history, timeline, takes, 1 fact(s) and 1 link(s)`);
    expect((await command(s.preview.concat('--close'))).preview_hash).toBe(finding.fix.plan_hash);
  }), 240_000);

  test('the old page gets other readers between the preview and the apply: nothing is joined', () => withEnv(env, async () => {
    const s = await pair('open/plan', 'free/plan');
    const { preview_hash } = await command(s.preview);
    await proposeRevision(engine, s.source, [RULE, { id: 'open', prefix: 'open/', readable_by: ['member:owner-example'] }], { origin: 'cli', store: 'database' });
    const before = await s.read();
    for (const words of OLD) expect(before).not.toContain(words);
    expect((await refusal(() => command([...s.preview, '--apply', '--expect', preview_hash, '--yes']))).code).toBe('rename_readers_differ');
    expect(await s.read()).toEqual(before);
  }), 240_000);

  test('the new page gets the old page\'s readers: the two pages join, and nobody else reads them', () => withEnv(env, async () => {
    const s = await pair('open/plan', 'open/roadmap', { front: ['visibility: private\n', ''] });
    writeFileSync(join(s.root, 'open/roadmap.md'), note('visibility: private\n', 'An added paragraph.\n')); commit(s.root, 'mark');
    await s.sync();
    await s.join();
    expect(await s.read()).toEqual([]);
  }), 240_000);

  for (const [name, from, to, opts] of [
    ['a folder', 'open/plan', 'closed/plan', {}],
    ['a mark', 'open/plan', 'open/roadmap', { front: ['', 'visibility: private\n'] }],
    ['the same readers', 'closed/plan', 'closed/roadmap', {}],
    ['both open', 'open/plan', 'open/roadmap', {}],
  ] as const) test(`the old page has as many readers or more (${name}): the two pages join`, () => withEnv(env, async () => {
    const s = await pair(from, to, opts as never);
    const question = (await doctor()).fix.user_message;
    expect(question).toContain(`its history, timeline, takes, 1 fact(s) and 1 link(s) go onto ${to}, and whoever may read ${to} then reads them`);
    await s.join();
    expect(await s.read()).toEqual(name === 'both open' ? ['Old fact', 'Old take', 'Old timeline entry', 'New fact', 'New take', 'New timeline entry', 'old_link', 'new_link'] : []);
    expect((await engine.executeRaw<Row>('SELECT claim FROM takes WHERE page_id=$1 ORDER BY claim', [s.old])).map(row => row.claim)).toEqual(['New take', 'Old take']);
  }), 240_000);

  const PRIVATE = 'visibility: private\n';
  for (const [name, from, to, front] of [
    ['a question kept from owner-level callers', 'open/plan', 'open/roadmap', [`${PRIVATE}pinned_question: true\n`, PRIVATE]],
    ['a member\'s own page', 'open/plan', 'memory/members/alice-example', [PRIVATE, PRIVATE]],
  ] as const) test(`two private pages that not the same people read (${name}): nothing is joined`, () => withEnv(env, async () => {
    const s = await pair(from, to, { front: [...front] });
    expect((await refusal(() => command(s.preview))).code).toBe('rename_readers_differ');
  }), 240_000);

  test('the old page was made from an owner-only source: its records stay with it', () => withEnv(env, async () => {
    const s = await pair('open/plan', 'open/roadmap'), mail = `m${s.source.slice(1)}`;
    await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"owner_only": true}')`, [mail]);
    try {
      await engine.executeRaw("INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter) VALUES ($1, 'mail/one', 'note', 'One', 'Text.', '', '{}')", [mail]);
      await engine.executeRaw("UPDATE pages SET type = 'concept' WHERE id = $1", [s.old]);
      await engine.executeRaw("INSERT INTO links (from_page_id, to_page_id, link_type, link_source) SELECT $1, id, 'synthesized_from', 'concept-provenance' FROM pages WHERE source_id = $2", [s.old, mail]);
      expect((await refusal(() => command(s.preview))).code).toBe('rename_readers_differ');
    } finally { await engine.executeRaw('DELETE FROM sources WHERE id = $1', [mail]); }
  }), 240_000);

  test('only what the new page was made from kept it private: its records are not opened by the join', () => withEnv(env, async () => {
    const s = await pair('open/plan', 'open/roadmap');
    await engine.executeRaw("UPDATE pages SET frontmatter = frontmatter || '{\"visibility\": \"private\"}' WHERE source_id = $1 AND slug = 'open/peer'", [s.source]);
    await engine.executeRaw("UPDATE pages SET type = 'concept', frontmatter = frontmatter || '{\"synthesized_by\": \"dream\", \"visibility\": \"world\"}' WHERE id = $1", [s.fresh]);
    await engine.executeRaw("INSERT INTO links (from_page_id, to_page_id, link_type, link_source) SELECT $1, id, 'synthesized_from', 'concept-provenance' FROM pages WHERE source_id = $2 AND slug = 'open/peer'", [s.fresh, s.source]);
    const before = await s.read();
    for (const words of NEW) expect(before).not.toContain(words);
    expect((await refusal(() => command(s.preview))).code).toBe('rename_readers_differ');
    expect(await s.read()).toEqual(before);
  }), 240_000);

  test('a rule for the new page by its own name: the two pages join, and nobody else reads them', () => withEnv(env, async () => {
    const s = await pair('open/plan', 'open/roadmap', { front: ['', PRIVATE] });
    await proposeRevision(engine, s.source, [RULE, { id: 'road', prefix: 'open/roadmap', readable_by: ['member:owner-example'] }], { origin: 'cli', store: 'database' });
    await s.join();
    expect(await s.read()).toEqual([]);
  }), 240_000);

  test('the same readers written another way: the two pages join', () => withEnv(env, async () => {
    const s = await pair('open/plan', 'open/roadmap', { front: ['readable_by: ["alice-example", "bob-example"]\n', 'readable_by: ["member:bob-example", "member:alice-example"]\n'] });
    await s.join();
    expect(await s.read()).toEqual([]);
  }), 240_000);

  test('a label this brain does not count as private: the records of a private page don\'t go onto it', () => withEnv(env, async () => {
    __resetPrivateVisibilityCacheForTests();
    await engine.setConfig('visibility.honor_aliases', 'false');
    try {
      const s = await pair('open/plan', 'open/roadmap', { front: [PRIVATE, 'access: confidential\n'] });
      expect((await refusal(() => command(s.preview))).code).toBe('rename_readers_differ');
      const labelled = await pair('open/plan', 'open/roadmap', { front: ['access: confidential\n', ''] });
      expect(await sameReaders(engine, labelled.old, labelled.fresh)).toBe(false);
    } finally { await engine.unsetConfig('visibility.honor_aliases'); __resetPrivateVisibilityCacheForTests(); }
  }), 240_000);

  test('a member who reads only what names him gets nothing more', () => withEnv(env, async () => {
    await engine.executeRaw("INSERT INTO access_members (id, labelled_only) VALUES ('labelled-example', true)");
    try {
      const s = await pair('open/plan', 'open/roadmap', { front: ['', 'readable_by: ["member:owner-example", "member:labelled-example"]\n'] });
      expect((await refusal(() => command(s.preview))).code).toBe('rename_readers_differ');
    } finally { await engine.executeRaw("DELETE FROM access_members WHERE id = 'labelled-example'"); }
  }), 240_000);
});
