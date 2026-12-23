/**
 * GBRA-218 (PR A2): folder rules on a git-backed source.
 *
 * 1. Protects: `<source root>/.gbrain/access.yml` is read by sync from the synced
 *    commit (also when it is the only changed path) and applied before the
 *    commit's pages are imported; narrowing applies, widening is held until
 *    gbrain access apply, which commits `.gbrain/access.approved` through the
 *    door. A malformed file keeps the last applied rules and hides what it
 *    touches. A rebuilt database reaches the same rules from git alone. The
 *    persisted store survives a removed .git, and rule migrate moves rules
 *    between stores without a moment where one is missing.
 * 2. Fails when: a git commit alone widens access; sync skips a policy-only
 *    commit; a bad file opens or keeps open a folder; a rebuild loses rules;
 *    a migrate or a missing checkout drops rules.
 * 3. Existing coverage (access-folder-rules) pins the database store.
 * 4. Real seams: real git repositories (one with a bare remote), performSync,
 *    gbrain git commit-push through commitPolicyFile, the CLI module, PGLite.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { performSync } from '../src/commands/sync.ts';
import { runAccessRules } from '../src/commands/access-rules.ts';
import { policySeams, policyStatus, proposeRevision } from '../src/core/access/policy.ts';
import { migrateAccessStore, migrateSeams } from '../src/core/access/policy-migrate.ts';
import type { FolderRule } from '../src/core/access/folder-rules.ts';
import { readCommittedPolicy, syncAccessPolicyAt, commitPolicyFile, POLICY_FILE } from '../src/core/access/policy-git.ts';
import { acquireCommitLock } from '../src/core/git/commit-push.ts';
import { withEnv } from './helpers/with-env.ts';

const SRC = 'gt-src';
const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function writePage(root: string, slug: string, body = 'Notes.') {
  mkdirSync(join(root, slug, '..'), { recursive: true });
  writeFileSync(join(root, `${slug}.md`), `---\ntype: note\ntitle: ${slug}\n---\n# ${slug}\n\n${body}\n`);
}
function writePolicy(root: string, text: string, file = POLICY_FILE) {
  mkdirSync(join(root, '.gbrain'), { recursive: true });
  writeFileSync(join(root, file), text);
}
const POLICY = (rules: Array<[string, string, string]>) => ['version: 1', 'rules:', ...rules.flatMap(([id, prefix, readers]) => [`  - id: ${id}`, `    prefix: ${prefix}`, `    readable_by: [${readers}]`])].join('\n') + '\n';

async function seedBrain(engine: PGLiteEngine, root: string): Promise<PGLiteEngine> {
  await engine.executeRaw("INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, '{}')", [SRC, root]);
  for (const id of ['alice-example', 'bob-example']) await engine.executeRaw('INSERT INTO access_members (id) VALUES ($1)', [id]);
  return engine;
}

async function stamps(engine: PGLiteEngine): Promise<Record<string, string[] | null>> {
  const rows = await engine.executeRaw<{ slug: string; folder_rule_ids: string[] | null }>('SELECT slug, folder_rule_ids FROM pages WHERE source_id = $1 ORDER BY slug', [SRC]);
  return Object.fromEntries(rows.map(r => [r.slug, r.folder_rule_ids]));
}

async function cli(engine: PGLiteEngine, args: string[]): Promise<any> {
  const lines: string[] = [];
  const spy = spyOn(console, 'log').mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(' ')); });
  try { await runAccessRules(engine, args[0]!, [...args.slice(1), '--json'], true); } finally { spy.mockRestore(); }
  return JSON.parse(lines.join('\n'));
}

const sync = (engine: PGLiteEngine, root: string, full = false) => performSync(engine, { sourceId: SRC, repoPath: root, noPull: true, noEmbed: true, ...(full ? { full: true } : {}) });

describe('folder access rules, git store', () => {
  let root: string;
  let engine: PGLiteEngine;
  const spares: PGLiteEngine[] = [];

  beforeAll(async () => {
    for (let i = 0; i < 3; i++) {
      const e = new PGLiteEngine();
      await e.connect({ engine: 'pglite' } as never);
      await e.initSchema();
      spares.push(e);
    }
    root = mkdtempSync(join(tmpdir(), 'gbrain-frgit-'));
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'config', 'user.email', 't@t.co');
    git(root, 'config', 'user.name', 't');
    for (const s of ['notes/open', 'partners/alice-example/plan', 'partners/team/notes']) writePage(root, s);
    writePolicy(root, POLICY([['team', 'partners/', 'alice-example, bob-example']]));
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'pages and policy');
    engine = await seedBrain(spares[0]!, root);
  }, 120_000);

  afterAll(async () => {
    for (const e of spares) await e.disconnect();
    rmSync(root, { recursive: true, force: true });
  });

  test('the first sync reads the committed policy before importing, persists the git store and stamps pages', async () => {
    await sync(engine, root, true);
    const s = await policyStatus(engine, SRC);
    expect({ store: s.store, rules: s.rules.map(r => r.id) }).toEqual({ store: 'git', rules: ['team'] });
    expect(await stamps(engine)).toEqual({ 'notes/open': null, 'partners/alice-example/plan': [`${SRC}:team`], 'partners/team/notes': [`${SRC}:team`] });
  }, 120_000);

  test('a policy-only commit is applied by the next sync (narrowing at once)', async () => {
    writePolicy(root, POLICY([['team', 'partners/', 'alice-example, bob-example'], ['alice', 'partners/alice-example/', 'alice-example']]));
    git(root, 'commit', '-q', '-am', 'narrow');
    await sync(engine, root);
    expect((await stamps(engine))['partners/alice-example/plan']).toEqual([`${SRC}:alice`, `${SRC}:team`]);
    expect((await policyStatus(engine, SRC)).held).toEqual([]);
  }, 120_000);

  test('a committed widening is held; gbrain access apply commits access.approved through the door and applies it', async () => {
    writePolicy(root, POLICY([['team', 'partners/', 'alice-example, bob-example']]));
    git(root, 'commit', '-q', '-am', 'drop alice rule');
    await sync(engine, root);
    const held = await policyStatus(engine, SRC);
    expect({ rules: held.rules.map(r => r.id), held: held.held.map(h => `${h.rule}:${h.kind}`) }).toEqual({ rules: ['alice', 'team'], held: ['alice:removed'] });
    const preview = await cli(engine, ['apply', '--source', SRC]);
    expect(preview.widening[0].gains).toEqual(['bob-example']);
    const applied = await cli(engine, ['apply', '--source', SRC, '--yes', '--expect', preview.plan_hash]);
    expect({ outcome: applied.git.outcome, path: applied.git.path }).toEqual({ outcome: 'committed_local', path: '.gbrain/access.approved' });
    expect(git(root, 'log', '-1', '--format=%s')).toContain('approve folder rules');
    expect((await readCommittedPolicy(root)).approved).toContain('id: team');
    expect((await policyStatus(engine, SRC)).rules.map(r => r.id)).toEqual(['team']);
    expect((await stamps(engine))['partners/alice-example/plan']).toEqual([`${SRC}:team`]);
  }, 120_000);

  test('a hand-edited access.approved does not widen: the removal stays held and the file is reported', async () => {
    writePolicy(root, POLICY([]));
    writePolicy(root, POLICY([]), '.gbrain/access.approved');
    git(root, 'commit', '-q', '-am', 'remove everything by hand');
    const r = await syncAccessPolicyAt(engine, SRC, root);
    expect({ approved: r?.approved_file, held: r?.proposal?.held.map(h => h.rule) }).toEqual({ approved: 'untrusted', held: ['team'] });
    expect((await policyStatus(engine, SRC)).rules.map(r => r.id)).toEqual(['team']);
    writePolicy(root, POLICY([['team', 'partners/', 'alice-example, bob-example']]));
    writePolicy(root, POLICY([['team', 'partners/', 'alice-example, bob-example']]), '.gbrain/access.approved');
    git(root, 'commit', '-q', '-am', 'restore');
    await syncAccessPolicyAt(engine, SRC, root);
    expect((await policyStatus(engine, SRC)).held).toEqual([]);
  }, 120_000);

  test('a malformed file keeps the applied rules and hides the prefixes it names; an unparseable one hides the source', async () => {
    writePolicy(root, POLICY([['team', 'partners/', 'alice-example, bob-example'], ['hr', 'hr/', 'Not Valid']]));
    git(root, 'commit', '-q', '-am', 'bad readers');
    const r = await syncAccessPolicyAt(engine, SRC, root);
    expect(r?.state).toBe('invalid');
    let s = await policyStatus(engine, SRC);
    expect({ rules: s.rules.map(x => x.id), invalid: s.invalid.map(c => c.prefix) }).toEqual({ rules: ['team'], invalid: ['hr/', 'partners/'] });
    expect((s.invalid[0]!.detail as { problems: Array<{ line: number }> }).problems[0]!.line).toBe(6);
    writePolicy(root, 'version: 1\nrules: [\n');
    git(root, 'commit', '-q', '-am', 'broken yaml');
    await syncAccessPolicyAt(engine, SRC, root);
    s = await policyStatus(engine, SRC);
    expect(s.invalid.map(c => c.prefix)).toEqual(['']);
    writePolicy(root, POLICY([['team', 'partners/', 'alice-example, bob-example']]));
    git(root, 'commit', '-q', '-am', 'fixed');
    await syncAccessPolicyAt(engine, SRC, root);
    expect((await policyStatus(engine, SRC)).invalid).toEqual([]);
  }, 120_000);

  test('correcting an invalid file keeps its coverage until the replacement rules are installed: an interrupted sync reveals nothing', async () => {
    writePolicy(root, 'version: 1\nrules: [\n');
    git(root, 'commit', '-q', '-am', 'broken yaml again');
    await syncAccessPolicyAt(engine, SRC, root);
    expect((await policyStatus(engine, SRC)).invalid.map(c => c.prefix)).toEqual(['']);
    writePolicy(root, POLICY([['team', 'partners/', 'alice-example, bob-example'], ['hr', 'hr/', 'alice-example']]));
    git(root, 'commit', '-q', '-am', 'fixed with a new rule');
    await engine.executeRaw(`CREATE FUNCTION zz_refuse_revision() RETURNS trigger LANGUAGE plpgsql AS $fn$ BEGIN RAISE EXCEPTION 'interrupted install'; END $fn$`);
    await engine.executeRaw('CREATE TRIGGER zz_refuse_revision BEFORE INSERT ON access_policy_revisions FOR EACH ROW EXECUTE FUNCTION zz_refuse_revision()');
    try {
      await expect(syncAccessPolicyAt(engine, SRC, root)).rejects.toThrow('interrupted install');
      expect((await policyStatus(engine, SRC)).invalid.map(c => c.prefix)).toEqual(['']);
    } finally {
      await engine.executeRaw('DROP TRIGGER zz_refuse_revision ON access_policy_revisions');
      await engine.executeRaw('DROP FUNCTION zz_refuse_revision()');
    }
    writePolicy(root, POLICY([['team', 'partners/', 'alice-example, bob-example']]));
    git(root, 'commit', '-q', '-am', 'fixed');
    await syncAccessPolicyAt(engine, SRC, root);
    const s = await policyStatus(engine, SRC);
    expect({ rules: s.rules.map(r => r.id), invalid: s.invalid }).toEqual({ rules: ['team'], invalid: [] });
  }, 120_000);

  test('gbrain access rule add on a git source commits access.yml through the door and applies it at once', async () => {
    const r = await cli(engine, ['rule', 'add', '--source', SRC, '--prefix', 'partners/alice-example/', '--readers', 'alice-example', '--id', 'alice', '--yes']);
    expect({ store: r.store, state: r.state, outcome: r.git.outcome, path: r.git.path }).toEqual({ store: 'git', state: 'applied', outcome: 'committed_local', path: POLICY_FILE });
    expect((await readCommittedPolicy(root)).yml).toContain('id: alice');
    expect(git(root, 'status', '--porcelain')).toBe('');
    expect((await stamps(engine))['partners/alice-example/plan']).toEqual([`${SRC}:alice`, `${SRC}:team`]);
  }, 120_000);

  test('a busy commit lock refuses after one retry and leaves the file as it was', async () => {
    const lock = acquireCommitLock(root);
    try {
      await withEnv({ GBRAIN_COMMIT_LOCK_WAIT_SECONDS: '0' }, async () => {
        expect(() => commitPolicyFile(root, POLICY_FILE, () => 'version: 1\nrules: []\n', 'should not land')).toThrow(expect.objectContaining({ code: 'commit_lock_busy' }));
      });
    } finally { lock.release(); }
    expect((await readCommittedPolicy(root)).yml).toContain('id: alice');
    expect(git(root, 'status', '--porcelain')).toBe('');
  }, 60_000);

  test('a rebuilt database reaches the same applied rules from git alone, and holds the removal of a rule the live database never installed', async () => {
    const before = (await policyStatus(engine, SRC)).rules;
    const fresh = await seedBrain(spares[1]!, root);
    await sync(fresh, root, true);
    const rebuilt = await policyStatus(fresh, SRC);
    expect(rebuilt.rules.filter(r => r.id !== 'hr')).toEqual(before);
    expect({ hr: rebuilt.rules.find(r => r.id === 'hr'), held: rebuilt.held.map(h => `${h.rule}:${h.kind}`) })
      .toEqual({ hr: { id: 'hr', prefix: 'hr/', readable_by: ['member:alice-example'] }, held: ['hr:removed'] });
    expect(await stamps(fresh)).toEqual(await stamps(engine));
  }, 120_000);

  test('the persisted store survives a removed .git: rules stay applied and edits refuse access_policy_store_mismatch', async () => {
    renameSync(join(root, '.git'), join(root, '.git-away'));
    try {
      await expect(runAccessRules(engine, 'rule', ['add', '--source', SRC, '--prefix', 'x/', '--readers', 'alice-example', '--yes'], true)).rejects.toMatchObject({ code: 'access_policy_store_mismatch' });
      const s = await policyStatus(engine, SRC);
      expect({ store: s.store, rules: s.rules.map(r => r.id) }).toEqual({ store: 'git', rules: ['alice', 'team'] });
    } finally { renameSync(join(root, '.git-away'), join(root, '.git')); }
  }, 60_000);

  test('rule migrate moves the rules to the database and back with no rule missing at any phase', async () => {
    const rules = (await policyStatus(engine, SRC)).rules;
    const toDb = await cli(engine, ['rule', 'migrate', '--source', SRC, '--yes']);
    expect({ to: toDb.to, phase: toDb.phase }).toEqual({ to: 'database', phase: 'switched' });
    expect((await policyStatus(engine, SRC)).rules).toEqual(rules);
    writePolicy(root, POLICY([]));
    git(root, 'commit', '-q', '-am', 'ignored while the database is the record');
    expect((await syncAccessPolicyAt(engine, SRC, root))?.state).toBe('skipped');
    expect((await policyStatus(engine, SRC)).rules).toEqual(rules);
    const toGit = await cli(engine, ['rule', 'migrate', '--source', SRC, '--yes']);
    expect({ to: toGit.to, phase: toGit.phase, sync: toGit.receipts.sync }).toEqual({ to: 'git', phase: 'switched', sync: 'unchanged' });
    expect((await readCommittedPolicy(root)).yml).toContain('id: alice');
    expect((await policyStatus(engine, SRC)).rules).toEqual(rules);
  }, 120_000);

  test('a commit with a bare remote pushes, and two sources in one repo each read their own root', async () => {
    const bare = mkdtempSync(join(tmpdir(), 'gbrain-frgit-bare-'));
    const repo = mkdtempSync(join(tmpdir(), 'gbrain-frgit-two-'));
    try {
      git(bare, 'init', '-q', '--bare', '-b', 'main');
      git(repo, 'init', '-q', '-b', 'main');
      git(repo, 'config', 'user.email', 't@t.co');
      git(repo, 'config', 'user.name', 't');
      for (const sub of ['sub-a', 'sub-b']) writePage(join(repo, sub), 'partners/x/plan');
      writePolicy(join(repo, 'sub-a'), POLICY([['x', 'partners/x/', 'alice-example']]));
      git(repo, 'add', '-A');
      git(repo, 'commit', '-q', '-m', 'two sources');
      git(repo, 'remote', 'add', 'origin', bare);
      git(repo, 'push', '-q', '-u', 'origin', 'main');
      const e = await seedBrain(spares[2]!, join(repo, 'sub-a'));
      {
        await e.executeRaw("INSERT INTO sources (id, name, local_path, config) VALUES ('gt-b', 'gt-b', $1, '{}')", [join(repo, 'sub-b')]);
        expect((await syncAccessPolicyAt(e, SRC, join(repo, 'sub-a')))?.state).toBe('applied');
        expect((await syncAccessPolicyAt(e, 'gt-b', join(repo, 'sub-b')))?.state).toBe('skipped');
        const r = await cli(e, ['rule', 'add', '--source', 'gt-b', '--prefix', 'partners/x/', '--readers', 'bob-example', '--yes']);
        expect({ store: r.store, outcome: r.git.outcome }).toEqual({ store: 'git', outcome: 'pushed' });
        expect(existsSync(join(repo, 'sub-b', POLICY_FILE))).toBe(true);
        expect(git(bare, 'log', '-1', '--format=%s', 'main')).toContain('partners/x/');
        expect((await policyStatus(e, SRC)).rules.map(x => x.readable_by)).toEqual([['member:alice-example']]);
        expect((await policyStatus(e, 'gt-b')).rules.map(x => x.readable_by)).toEqual([['member:bob-example']]);
      }
    } finally { rmSync(bare, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
  }, 120_000);
});

describe('a moved prefix on a git source (L4)', () => {
  let root: string;
  let engine: PGLiteEngine;
  const hidden = async (slug: string) => {
    const [row] = await engine.executeRaw<{ hidden: boolean }>(
      `SELECT (folder_rule_ids IS NOT NULL OR gbrain_access_pending_covers(source_id, slug)) AS hidden FROM pages WHERE source_id = $1 AND slug = $2`, [SRC, slug]);
    return row?.hidden;
  };

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite' } as never);
    await engine.initSchema();
    root = mkdtempSync(join(tmpdir(), 'gbrain-frgit-move-'));
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'config', 'user.email', 't@t.co');
    git(root, 'config', 'user.name', 't');
    for (const s of ['projects/old-example/doc', 'projects/new-example/doc']) writePage(root, s);
    writePolicy(root, POLICY([['mv', 'projects/old-example/', 'alice-example']]));
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'pages and policy');
    await seedBrain(engine, root);
    await sync(engine, root, true);
  }, 120_000);

  afterAll(async () => {
    await engine.disconnect();
    rmSync(root, { recursive: true, force: true });
  });

  test('a committed move restricts the new folder at once; the old folder stays hidden until apply, then opens', async () => {
    expect({ old: await hidden('projects/old-example/doc'), new: await hidden('projects/new-example/doc') }).toEqual({ old: true, new: false });
    writePolicy(root, POLICY([['mv', 'projects/new-example/', 'alice-example']]));
    git(root, 'commit', '-q', '-am', 'move mv');
    await sync(engine, root);
    const status = await policyStatus(engine, SRC);
    expect(status.held.map(h => `${h.kind}:${h.prefix}`)).toEqual(['prefix_released:projects/old-example/']);
    expect({ old: await hidden('projects/old-example/doc'), new: await hidden('projects/new-example/doc') }).toEqual({ old: true, new: true });
    expect((await stamps(engine))['projects/new-example/doc']).toEqual([`${SRC}:mv`]);
    const preview = await cli(engine, ['apply', '--source', SRC]);
    expect(preview.widening.map((w: { change: { kind: string; prefix: string }; sample: string[] }) => ({ kind: w.change.kind, prefix: w.change.prefix, sample: w.sample })))
      .toEqual([{ kind: 'prefix_released', prefix: 'projects/old-example/', sample: ['projects/old-example/doc'] }]);
    const applied = await cli(engine, ['apply', '--source', SRC, '--yes', '--expect', preview.plan_hash]);
    expect(applied.git.path).toBe('.gbrain/access.approved');
    expect({ old: await hidden('projects/old-example/doc'), new: await hidden('projects/new-example/doc') }).toEqual({ old: false, new: true });
    expect((await policyStatus(engine, SRC)).rules.map(r => `${r.id}:${r.prefix}`)).toEqual(['mv:projects/new-example/']);
  }, 120_000);
});


describe('a rebuild keeps a held removal held (GBRA-218 Step 11)', () => {
  let root: string;
  const engines: PGLiteEngine[] = [];

  beforeAll(async () => {
    for (let i = 0; i < 2; i++) {
      const e = new PGLiteEngine();
      await e.connect({ engine: 'pglite' } as never);
      await e.initSchema();
      engines.push(e);
    }
    root = mkdtempSync(join(tmpdir(), 'gbrain-frgit-rebuild-'));
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'config', 'user.email', 't@t.co');
    git(root, 'config', 'user.name', 't');
    for (const s of ['notes/open', 'partners/alice-example/plan']) writePage(root, s);
    writePolicy(root, POLICY([['team', 'partners/', 'alice-example, bob-example']]));
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'pages and policy');
  }, 120_000);

  afterAll(async () => {
    for (const e of engines) await e.disconnect();
    rmSync(root, { recursive: true, force: true });
  });

  test('a rule committed and then removed by a plain commit stays applied on a rebuilt database', async () => {
    const live = await seedBrain(engines[0]!, root);
    await sync(live, root, true);
    writePolicy(root, POLICY([['team', 'partners/', 'alice-example, bob-example'], ['alice', 'partners/alice-example/', 'alice-example']]));
    git(root, 'commit', '-q', '-am', 'narrow');
    await sync(live, root);
    writePolicy(root, POLICY([['team', 'partners/', 'alice-example, bob-example']]));
    git(root, 'commit', '-q', '-am', 'drop alice rule');
    await sync(live, root);
    const view = async (e: PGLiteEngine) => {
      const s = await policyStatus(e, SRC);
      return { rules: s.rules.map(r => r.id), held: s.held.map(h => `${h.rule}:${h.kind}`) };
    };
    expect(await view(live)).toEqual({ rules: ['alice', 'team'], held: ['alice:removed'] });
    const fresh = await seedBrain(engines[1]!, root);
    await sync(fresh, root, true);
    expect(await view(fresh)).toEqual({ rules: ['alice', 'team'], held: ['alice:removed'] });
    expect((await stamps(fresh))['partners/alice-example/plan']).toEqual([`${SRC}:alice`, `${SRC}:team`]);
  }, 120_000);
});



describe('a rebuild keeps a deletion or a pre-approval narrowing held (GBRA-218 fix-check)', () => {
  const engines: PGLiteEngine[] = [];
  const roots: string[] = [];
  const view = async (e: PGLiteEngine) => {
    const s = await policyStatus(e, SRC);
    return { rules: s.rules.map(r => r.id), held: s.held.map(h => `${h.rule}:${h.kind}`).sort() };
  };
  const repo = () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-frgit-replay-'));
    roots.push(root);
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'config', 'user.email', 't@t.co');
    git(root, 'config', 'user.name', 't');
    for (const s of ['notes/open', 'partners/alice-example/plan']) writePage(root, s);
    return root;
  };

  beforeAll(async () => {
    for (let i = 0; i < 8; i++) {
      const e = new PGLiteEngine();
      await e.connect({ engine: 'pglite' } as never);
      await e.initSchema();
      engines.push(e);
    }
  }, 180_000);

  const opened: PGLiteEngine[] = [];
  const open = async (root: string) => {
    const e = new PGLiteEngine();
    opened.push(e);
    await e.connect({ engine: 'pglite' } as never);
    await e.initSchema();
    return seedBrain(e, root);
  };
  afterEach(async () => { for (const e of opened.splice(0)) await e.disconnect(); });

  afterAll(async () => {
    for (const e of engines) await e.disconnect();
    for (const r of roots) rmSync(r, { recursive: true, force: true });
  });

  const narrowThenRemove = async (engine: PGLiteEngine) => {
    const root = repo();
    writePolicy(root, POLICY([['team', 'partners/', 'alice-example, bob-example']]));
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'pages and policy');
    const live = await seedBrain(engine, root);
    await sync(live, root, true);
    writePolicy(root, POLICY([['team', 'partners/', 'alice-example, bob-example'], ['alice', 'partners/alice-example/', 'alice-example']]));
    git(root, 'commit', '-q', '-am', 'narrow');
    await sync(live, root);
    writePolicy(root, POLICY([['team', 'partners/', 'alice-example, bob-example']]));
    git(root, 'commit', '-q', '-am', 'drop alice rule');
    await sync(live, root);
    expect(await view(live)).toEqual({ rules: ['alice', 'team'], held: ['alice:removed'] });
    return root;
  };

  test('a rebuilt database reaches the same rules after an approval of any revision', async () => {
    const root = repo();
    const steps: Array<Array<[string, string, string]>> = [
      [['plans', 'plans/', 'alice-example']],
      [['plans', 'plans/', 'alice-example, bob-example']],
      [['plans', 'plans/', 'alice-example, bob-example'], ['pay', 'pay/', 'alice-example'], ['desk', 'desk/', 'alice-example']],
      [['plans', 'plans/', 'alice-example, bob-example'], ['pay', 'pay/', 'alice-example']]];
    const live = await open(root);
    for (const [i, rules] of steps.entries()) {
      writePolicy(root, POLICY(rules));
      git(root, 'add', '-A');
      git(root, 'commit', '-q', '-m', `policy ${i + 1}`);
      await sync(live, root, i === 0);
    }
    const preview = await cli(live, ['apply', '--source', SRC, '--revision', '2']);
    await cli(live, ['apply', '--source', SRC, '--revision', '2', '--yes', '--expect', preview.plan_hash]);
    expect(await view(live)).toEqual({ rules: ['desk', 'pay', 'plans'], held: ['desk:removed'] });
    expect((await syncAccessPolicyAt(live, SRC, root))?.approved_file).toBe('matches');
    const fresh = await open(root);
    await sync(fresh, root, true);
    expect((await policyStatus(fresh, SRC)).rules).toEqual((await policyStatus(live, SRC)).rules);
    expect(await view(fresh)).toEqual(await view(live));
  }, 180_000);

  test('a rebuilt database reaches the same rules after a move of the rules to git', async () => {
    const root = repo();
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'pages');
    const live = await open(root);
    const both = ['member:alice-example', 'member:bob-example'], alice = ['member:alice-example'];
    const solo = (readers: string[]) => ({ id: 'solo', prefix: 'three/', readable_by: readers });
    for (const [prefix, readers, more] of [['one/', both, [solo(alice)]], ['two/', both, [solo(['member:bob-example'])]], ['one/', alice, []], ['two/', alice, []]] as const) {
      await proposeRevision(live, SRC, [{ id: 'mv', prefix, readable_by: [...readers] }, ...more], { origin: 'cli', store: 'database' });
    }
    const rules = (await policyStatus(live, SRC)).rules;
    expect(rules.map(r => r.prefix).sort()).toEqual(['one/', 'one/', 'three/', 'two/', 'two/']);
    expect(rules.find(r => r.id === 'solo')).toEqual(solo([]));
    expect((await cli(live, ['rule', 'migrate', '--source', SRC, '--yes'])).receipts.sync).toBe('recorded');
    expect((await policyStatus(live, SRC)).rules).toEqual(rules);
    const kept = (await policyStatus(live, SRC)).approved_revision!;
    await expect(runAccessRules(live, 'rule', ['revert', '--source', SRC, '--to', String(kept), '--yes'], true)).rejects.toMatchObject({ code: 'invalid_params' });
    expect((await readCommittedPolicy(root)).yml).not.toContain('three/');
    const fresh = await open(root);
    await sync(fresh, root, true);
    expect((await policyStatus(fresh, SRC)).rules).toEqual(rules);
    expect(await view(fresh)).toEqual(await view(live));
  }, 180_000);

  test('a move of the rules to git that stopped halfway writes the rules as they stand when it runs again', async () => {
    const root = repo();
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'pages');
    const live = await open(root);
    const two = { id: 'two', prefix: 'two/', readable_by: ['member:alice-example'] }, desk = { id: 'desk', prefix: 'desk/', readable_by: ['member:alice-example'] };
    const propose = (rules: FolderRule[]) => proposeRevision(live, SRC, rules, { origin: 'cli', store: 'database' });
    await propose([two]);
    try {
      migrateSeams.afterPhase = () => { throw new Error('stopped'); };
      await expect(migrateAccessStore(live, SRC, 'git')).rejects.toThrow('stopped');
      await propose([two, desk]);
      await propose([two]);
      migrateSeams.afterPhase = async phase => { if (phase === 'committed') { migrateSeams.afterPhase = undefined; await propose([desk]); } };
      await expect(migrateAccessStore(live, SRC, 'git')).rejects.toMatchObject({ code: 'preview_changed' });
    } finally { migrateSeams.afterPhase = undefined; }
    expect((await policyStatus(live, SRC)).store).toBe('database');
    expect(await migrateAccessStore(live, SRC, 'git')).toMatchObject({ to: 'git', phase: 'switched' });
    const rules = (await policyStatus(live, SRC)).rules;
    expect(rules).toEqual([desk, two]);
    const fresh = await open(root);
    await sync(fresh, root, true);
    expect((await policyStatus(fresh, SRC)).rules).toEqual(rules);
    expect(await view(fresh)).toEqual(await view(live));
  }, 180_000);

  test('a move of the rules to git refuses the switch when a rule changes right after they were read', async () => {
    const root = repo();
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'pages');
    const live = await open(root);
    const plans = (who: string) => ({ id: 'plans', prefix: 'plans/', readable_by: ['member:' + who] }), desk = { id: 'desk', prefix: 'desk/', readable_by: ['member:alice-example'] };
    const propose = (rules: FolderRule[]) => proposeRevision(live, SRC, rules, { origin: 'cli', store: 'database' });
    await propose([plans('alice-example')]);
    await propose([plans('bob-example'), desk]);
    const transaction = live.transaction;
    live.transaction = (async (...args: Parameters<typeof transaction>) => {
      live.transaction = transaction;
      const out = await transaction.apply(live, args);
      await propose([plans('bob-example')]);
      return out;
    }) as typeof transaction;
    try {
      await expect(migrateAccessStore(live, SRC, 'git')).rejects.toMatchObject({ code: 'preview_changed' });
    } finally { live.transaction = transaction; }
    expect(await migrateAccessStore(live, SRC, 'git')).toMatchObject({ to: 'git', phase: 'switched' });
    const fresh = await open(root);
    await sync(fresh, root, true);
    expect((await policyStatus(fresh, SRC)).rules).toEqual((await policyStatus(live, SRC)).rules);
    expect((await policyStatus(fresh, SRC)).rules.map(r => r.id)).toEqual(['desk', 'plans']);
  }, 180_000);

  test('an interrupted rebuild reads as nobody and the next sync finishes the replay', async () => {
    const root = await narrowThenRemove(engines[4]!);
    const fresh = await seedBrain(engines[5]!, root);
    let installs = 0;
    policySeams.afterInstall = () => { if (++installs === 1) throw new Error('interrupted rebuild'); };
    try {
      await expect(sync(fresh, root, true)).rejects.toThrow('interrupted rebuild');
    } finally { policySeams.afterInstall = undefined; }
    expect((await policyStatus(fresh, SRC)).invalid.map(c => c.prefix)).toEqual(['']);
    await sync(fresh, root, true);
    const s = await policyStatus(fresh, SRC);
    expect({ ...(await view(fresh)), invalid: s.invalid }).toEqual({ rules: ['alice', 'team'], held: ['alice:removed'], invalid: [] });
  }, 120_000);

  test('a shallow checkout cannot be rebuilt: the source reads as nobody until its history is fetched', async () => {
    const root = await narrowThenRemove(engines[6]!);
    const shallow = mkdtempSync(join(tmpdir(), 'gbrain-frgit-shallow-'));
    roots.push(shallow);
    execFileSync('git', ['clone', '-q', '--depth', '1', `file://${root}`, shallow], { stdio: 'ignore' });
    const fresh = await seedBrain(engines[7]!, shallow);
    expect((await syncAccessPolicyAt(fresh, SRC, shallow))?.state).toBe('invalid');
    expect((await policyStatus(fresh, SRC)).invalid.map(c => c.prefix)).toEqual(['']);
  }, 120_000);

  test('access.yml deleted by a plain commit keeps its rules held on a rebuilt database', async () => {
    const root = repo();
    writePolicy(root, POLICY([['alice', 'partners/alice-example/', 'alice-example']]));
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'pages and policy');
    const live = await seedBrain(engines[0]!, root);
    await sync(live, root, true);
    git(root, 'rm', '-q', POLICY_FILE);
    git(root, 'commit', '-q', '-m', 'remove the policy file');
    await sync(live, root);
    expect(await view(live)).toEqual({ rules: ['alice'], held: ['alice:removed'] });
    const fresh = await seedBrain(engines[1]!, root);
    await sync(fresh, root, true);
    expect(await view(fresh)).toEqual({ rules: ['alice'], held: ['alice:removed'] });
    expect((await stamps(fresh))['partners/alice-example/plan']).toEqual([`${SRC}:alice`]);
  }, 120_000);

  test('a narrowing already in access.yml when an older rulebook was approved stays applied on a rebuilt database', async () => {
    const root = repo();
    writePolicy(root, POLICY([['team', 'partners/', 'alice-example, bob-example'], ['alice', 'partners/alice-example/', 'alice-example']]));
    writePolicy(root, POLICY([['team', 'partners/', 'alice-example, bob-example']]), '.gbrain/access.approved');
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'pages, policy and an older approved rulebook');
    const live = await seedBrain(engines[2]!, root);
    await sync(live, root, true);
    writePolicy(root, POLICY([['team', 'partners/', 'alice-example, bob-example']]));
    git(root, 'commit', '-q', '-am', 'drop alice rule');
    await sync(live, root);
    expect(await view(live)).toEqual({ rules: ['alice', 'team'], held: ['alice:removed'] });
    const fresh = await seedBrain(engines[3]!, root);
    await sync(fresh, root, true);
    expect(await view(fresh)).toEqual({ rules: ['alice', 'team'], held: ['alice:removed'] });
  }, 120_000);
});

