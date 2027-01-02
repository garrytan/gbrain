import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { performSync } from '../src/commands/sync.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import { runPersistenceEffects } from '../src/core/persistence/effects.ts';
import { localHostId } from '../src/core/persistence/identity.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { keepFrontmatter } from '../src/core/persistence/kept-frontmatter.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { parseMarkdown, serializeMarkdown } from '../src/core/markdown.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';

// #13043: every fact, timeline row, take and appended paragraph wrote the note's frontmatter again from the stored page:
// comments went, `02134` became `2134`, `1.10` became `1.1` and `2026-01-01` became a timestamp in quotes.

const HEAD = (title: string) => `---
# keep: a note to myself about this page
title: ${title}
type: person # as the family says it

zip: 02134
version: 1.10
account_id: 1234567890123456789
created: 2026-01-01
aliases: [ 'Al',  "Ali" ]
# people who know her
tags:
  - friend   # since school
  - Lisbon
---
`;
const FACTS = `
## Facts

<!--- gbrain:facts:begin -->
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|
| 1 | The badge code is 4321 | fact | 1.0 | world | medium | 2026-12-01 |  | chat |  |
<!--- gbrain:facts:end -->
`;

let home: string;
const ENGINES = process.env.DATABASE_URL ? ['pglite', 'postgres'] as const : ['pglite'] as const;
const engines: Partial<Record<typeof ENGINES[number], BrainEngine>> = {};
let closePostgres: (() => Promise<void>) | undefined;
const env = () => ({ GBRAIN_HOME: home, GBRAIN_AUDIT_DIR: join(home, 'audit'), GBRAIN_SOURCE: undefined, OPENAI_API_KEY: undefined, VOYAGE_API_KEY: undefined, ANTHROPIC_API_KEY: undefined, GEMINI_API_KEY: undefined });
beforeAll(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-13043-')));
  const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema(); engines.pglite = lite;
  if (process.env.DATABASE_URL) { const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL); engines.postgres = pg.engine; closePostgres = pg.close; }
}, 120_000);
afterEach(async () => { for (const engine of Object.values(engines)) await disposePersistenceConsumer(engine); });
afterAll(async () => {
  for (const engine of Object.values(engines)) await engine.disconnect();
  await closePostgres?.(); rmSync(home, { recursive: true, force: true });
});

const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
async function note(engine: BrainEngine, text: string, remote: boolean) {
  const id = `src-${randomUUID().slice(0, 12)}`, root = join(home, id), slug = 'people/alice-example', path = join(root, `${slug}.md`);
  mkdirSync(dirname(path), { recursive: true });
  git(root, 'init', '-q'); git(root, 'config', 'user.name', 'Example'); git(root, 'config', 'user.email', 'example@example.invalid');
  writeFileSync(path, text);
  git(root, 'add', '-A'); git(root, 'commit', '-qm', 'content');
  await disposePersistenceConsumer(engine);
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,'{}')", [id, root]);
  const sync = () => performSync(engine, { repoPath: root, sourceId: id, noPull: true, noEmbed: true, noExtract: true, concurrency: 1 } as Parameters<typeof performSync>[1]);
  await sync();
  await claimWorktree(engine, id, root);
  await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
  const clientId = `client-${id}`;
  await engine.executeRaw("INSERT INTO oauth_clients(client_id,client_name,client_secret_hash,scope,source_id) VALUES($1,'Example client','test-only','read write',$2)", [clientId, id]);
  const auth = { token: 'synthetic', clientId, principal: { kind: 'oauth_client', id: clientId }, scopes: ['read', 'write'], sourceId: id, allowedSources: [id] };
  const op = async (name: string, params: Record<string, unknown>) => {
    const out = await dispatchToolCall(engine, name, params, { remote, sourceId: id, ...(remote ? { auth } : {}) } as Parameters<typeof dispatchToolCall>[3]);
    if (out.isError) throw new Error(`${name} refused: ${out.content.map(c => c.text).join(' ')}`);
    return JSON.parse(out.content[0]!.text);
  };
  const read = () => readFileSync(path, 'utf8');
  return { id, root, slug, op, read, sync, head: () => { const text = read(); return text.slice(0, text.indexOf('\n---\n', 4) + 5); } };
}
type Note = Awaited<ReturnType<typeof note>>;
/** The key GBrain itself adds on an agent's first write. */
const withoutStamp = (head: string) => head.replace(/^trust_tier: .*\n/m, '');

const WRITES: Record<string, { marker: string; write(n: Note, engine: BrainEngine): Promise<unknown> }> = {
  append_page: { marker: 'moved to Lisbon', write: n => n.op('append_page', { slug: n.slug, text: 'She moved to Lisbon.', request_id: randomUUID() }) },
  remember: { marker: 'prefers tea', write: n => n.op('remember', { fact: 'Alice prefers tea', entity: n.slug, provenance: 'synthetic test' }) },
  add_timeline_entry: { marker: 'joined Acme', write: n => n.op('add_timeline_entry', { slug: n.slug, date: '2026-12-01', summary: 'Alice joined Acme Example' }) },
  takes_add: { marker: 'will lead', write: n => n.op('takes_add', { slug: n.slug, claim: 'Alice will lead the project', kind: 'take', holder: 'world', weight: 0.7 }) },
  forget: { marker: '~~The badge code is 4321~~', write: async (n, engine) => {
    await runExtractFacts(engine, { slugs: [n.slug], sourceId: n.id } as Parameters<typeof runExtractFacts>[1]);
    const [row] = await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE source_id=$1 AND source_markdown_slug=$2 AND expired_at IS NULL', [n.id, n.slug]);
    return n.op('forget', { id: String(row!.id) });
  } },
};

for (const kind of ENGINES) describe(kind, () => {
  const run = (name: string, fn: (engine: BrainEngine) => Promise<void>) => test(name, () => withEnv(env(), () => fn(engines[kind]!)), 180_000);

  for (const remote of [false, true]) for (const [name, { marker, write }] of Object.entries(WRITES)) {
    // Another person's fact is forgotten by its owner on the brain's own machine.
    if (remote && name === 'forget') continue;
    run(`${name}${remote ? ' over MCP' : ''} leaves the frontmatter as it was written`, async engine => {
      const n = await note(engine, `${HEAD('Alice Example')}\nAlice works at Acme Example.\n${FACTS}`, remote);
      await write(n, engine);
      expect(n.read()).toContain(marker);
      expect(withoutStamp(n.head())).toBe(HEAD('Alice Example'));
      const written = n.read();
      git(n.root, 'commit', '-qam', 'write'); await n.sync();
      await n.op('get_page', { slug: n.slug });
      expect(n.read()).toBe(written);
    });
  }

  for (const inFile of ['1234567890123456789', '1234567890123456800']) for (const [name, { marker, write }] of Object.entries(WRITES)) run(`${name} keeps the file's ${inFile} when an earlier gbrain stored it rounded`, async engine => {
    const head = HEAD('Alice Example').replace('1234567890123456789', inFile);
    const n = await note(engine, `${head}\nAlice works at Acme Example.\n${FACTS}`, false);
    // As that version left it: the page still counts as imported from exactly this file.
    await engine.transaction(async tx => {
      await tx.executeRaw('SET LOCAL session_replication_role = replica');
      await tx.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"account_id": 1234567890123456800}'::jsonb WHERE source_id=$1`, [n.id]);
    });
    await write(n, engine);
    expect(n.read()).toContain(marker);
    expect(withoutStamp(n.head())).toBe(head);
    await n.op('append_page', { slug: n.slug, text: 'One more line.', request_id: randomUUID() });
    expect(withoutStamp(n.head())).toBe(head);
  });

  const TOKEN = 'ghp_' + 'Zt4q'.repeat(9);
  const backup = async (engine: BrainEngine) => {
    const n = await note(engine, `${HEAD('Alice Example')}\nAlice works at Acme Example.\n${FACTS}`, false), remote = `${n.root}.git`, path = join(n.root, `${n.slug}.md`);
    git(home, 'init', '-q', '--bare', '-b', 'main', remote);
    git(n.root, 'branch', '-M', 'main'); git(n.root, 'remote', 'add', 'origin', remote); git(n.root, 'push', '-q', '-u', 'origin', 'main');
    await engine.executeRaw("UPDATE persistence_host_bindings SET git_durability='enabled'");
    const effects = () => runPersistenceEffects(engine, { engine: engine.kind } as Parameters<typeof runPersistenceEffects>[1], { hostId: localHostId() });
    const append = (text: string) => n.op('append_page', { slug: n.slug, text, request_id: randomUUID() });
    return { ...n, path, append, effects, pushed: () => git(remote, 'show', `main:${n.slug}.md`) };
  };
  const pushes = { GBRAIN_SECRETS_ON_PUSH: 'refuse', GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1' };

  run('the backup to Git commits that file as GBrain\'s own write, so a value in the page that looks like a key does not hold it', engine => withEnv(pushes, async () => {
    const n = await backup(engine);
    await n.append(`The old test token was ${TOKEN}.`);
    for (let i = 0; i < 40 && n.pushed() !== n.read().trim(); i++) { await n.effects(); await Bun.sleep(250); }
    expect(n.pushed()).toBe(n.read().trim());
    expect(withoutStamp(n.head())).toBe(HEAD('Alice Example'));
  }));

  for (const byHand of [false, true]) run(`the backup after a forget over several pages ${byHand ? 'checks a token the owner put into the frontmatter by hand' : 'commits such a file as GBrain\'s own write'}`, engine => withEnv(pushes, async () => {
    const n = await backup(engine);
    await engine.executeRaw("UPDATE persistence_host_bindings SET git_durability='disabled'");
    await n.append(byHand ? 'She moved to Lisbon.' : `The old test token was ${TOKEN}.`);
    await engine.executeRaw("UPDATE persistence_effects SET state='committed' WHERE source_id=$1 AND kind='git'", [n.id]);
    if (byHand) writeFileSync(n.path, n.read().replace('zip: 02134\n', `zip: 02134\napi_token: ${TOKEN}\n`));
    const snapshot = (await engine.readPageSnapshot(n.slug, { sourceId: n.id }))!;
    await engine.executeRaw("UPDATE persistence_host_bindings SET git_durability='enabled'");
    await engine.executeRaw(`UPDATE persistence_effects SET state='queued',next_attempt_at=now(),data=$2::text::jsonb WHERE source_id=$1 AND kind='git'`,
      [n.id, JSON.stringify({ version: 2, facts_in_place: true, targets: [{ slug: n.slug, page_id: Number(snapshot.page.id), revision: snapshot.revision }] })]);
    for (let i = 0; i < (byHand ? 12 : 40) && n.pushed() !== n.read().trim(); i++) { await n.effects(); await Bun.sleep(250); }
    expect(git(n.root, 'show', `HEAD:${n.slug}.md`)).toBe(n.read().trim());
    if (byHand) expect(n.pushed()).not.toContain(TOKEN); else expect(n.pushed()).toBe(n.read().trim());
  }));

  run('a comment with a token that the owner adds to the file by hand does not reach the backup', engine => withEnv(pushes, async () => {
    const n = await backup(engine);
    writeFileSync(n.path, n.read().replace('zip: 02134\n', `zip: 02134\n# token ${TOKEN}\n`));
    await n.append('She moved to Lisbon.');
    for (let i = 0; i < 40 && n.pushed() !== n.read().trim(); i++) { await n.effects(); await Bun.sleep(250); }
    expect(n.pushed()).toContain('moved to Lisbon');
    expect(n.pushed()).not.toContain(TOKEN);
  }));

  run('a new tag changes only the tags', async engine => {
    const n = await note(engine, `${HEAD('Alice Example')}\nAlice works at Acme Example.\n`, false);
    await n.op('add_tag', { slug: n.slug, tag: 'chess' });
    expect(parseMarkdown(n.read(), n.slug).tags.sort()).toEqual(['Lisbon', 'chess', 'friend']);
    const above = (head: string) => head.slice(0, head.indexOf('tags:'));
    expect(above(withoutStamp(n.head()))).toBe(above(HEAD('Alice Example')));
  });

  run('a file with Windows line endings does not end up with both kinds', async engine => {
    const n = await note(engine, `${HEAD('Alice Example')}\nAlice works at Acme Example.\n`.replace(/\n/g, '\r\n'), false);
    await WRITES.append_page!.write(n, engine);
    expect(n.read()).toContain('moved to Lisbon');
    expect(n.read()).not.toContain('\r');
    expect(withoutStamp(n.head())).toBe(HEAD('Alice Example'));
  });
});

describe('keepFrontmatter', () => {
  const SLUG = 'people/alice-example';
  const rendered = (text: string, change: Record<string, unknown> = {}, meta: Partial<{ type: string; title: string; tags: string[] }> = {}, body?: string) => {
    const page = parseMarkdown(text, SLUG), frontmatter = { ...page.frontmatter, ...change };
    for (const [key, value] of Object.entries(change)) if (value === undefined) delete frontmatter[key];
    return serializeMarkdown(frontmatter, body ?? page.compiled_truth, page.timeline ?? '', { type: page.type, title: page.title, tags: page.tags, ...meta });
  };
  const text = `${HEAD('Alice Example')}\nAlice works at Acme Example.\n`;
  const lines = (from: string, to: string) => ({ gone: from.split('\n').filter(line => !to.split('\n').includes(line)), added: to.split('\n').filter(line => !from.split('\n').includes(line)) });

  test('only the lines of a changed, added or removed key differ, and the comments around it stay', () => {
    for (const [change, gone, added] of [
      [{ zip: '10115' }, ['zip: 02134'], ["zip: '10115'"]],
      [{ zip: undefined }, ['zip: 02134'], []],
      [{ role: 'lead' }, [], ['role: lead']],
      [{ aliases: ['Al'] }, [`aliases: [ 'Al',  "Ali" ]`], ['aliases:', '  - Al']],
    ] as [Record<string, unknown>, string[], string[]][]) {
      expect(lines(text, keepFrontmatter(SLUG, text, rendered(text, change)))).toEqual({ gone, added });
    }
    expect(lines(text, keepFrontmatter(SLUG, text, rendered(text, {}, { title: 'Alice B. Example' })))).toEqual({ gone: ['title: Alice Example'], added: ['title: Alice B. Example'] });
  });

  test('the same write over its own result changes nothing', () => {
    for (const change of [{}, { zip: '10115', role: 'lead' }, { version: undefined }]) {
      const content = rendered(text, change, {}, 'Another body.'), once = keepFrontmatter(SLUG, text, content);
      expect(once).toContain('# people who know her');
      expect(keepFrontmatter(SLUG, once, content)).toBe(once);
    }
  });

  test('a value over several lines goes and comes as a whole', () => {
    const long = `---\ntitle: Alice Example\ntype: person\nbio: |\n  First line.\n\n  # not a comment\nlinks:\n- one\n- two\n# last\nzip: 02134\n---\n\nBody.\n`;
    expect(keepFrontmatter(SLUG, long, rendered(long, { bio: 'Short.', links: undefined }))).toBe('---\ntitle: Alice Example\ntype: person\nbio: Short.\n# last\nzip: 02134\n---\n\nBody.\n');
  });

  test('the rendering is written when the lines cannot be edited one key at a time', () => {
    const anchored = `---\ntitle: Alice Example\ntype: person\nhome: &a\n  city: Lisbon\nwork: *a\n---\n\nBody.\n`, change = rendered(anchored, { home: 'Porto' });
    expect(keepFrontmatter(SLUG, anchored, change)).toBe(change);
    const bare = 'Body.\n', first = rendered(bare);
    expect(keepFrontmatter(SLUG, bare, first)).toBe(first);
  });

  test('a comment that holds what looks like a key is not kept', () => {
    const key = `# ${'AKIA'}${'Q3EGRFKZ7HXW2MNB'}`, secret = text.replace('# people who know her', key), content = rendered(secret, {}, {}, 'Another body.');
    expect(keepFrontmatter(SLUG, secret, content)).toBe(content);
  });
});
