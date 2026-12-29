/**
 * #13503: which source a command works on is decided by the chain in docs/guides/multi-source-brains.md. Three groups of
 * commands skipped it, without a word:
 *  1. `extract --source-id team` read the files of another source and replaced the team's links with what it found there.
 *  2. `correct`, `rules`, `claims` and `questions pin` always worked on `default`.
 *  3. `think --take` found no folder on a brain whose folder is stored with its source.
 * PGLite and Postgres, no model. Made-up names.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runCall } from '../src/commands/call.ts';
import { runClaims } from '../src/commands/claims.ts';
import { runCorrectCli } from '../src/commands/correct.ts';
import { runExtract } from '../src/commands/extract.ts';
import { runQuestions } from '../src/commands/questions.ts';
import { runRules } from '../src/commands/rules.ts';
import { performSync } from '../src/commands/sync.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { makeExtractHandler } from '../src/core/minions/handlers/extract.ts';
import { approveRule } from '../src/core/rules/correct.ts';
import { CONFIRM_CODE_LENGTH, type TerminalProbe } from '../src/core/policy/authority.ts';
import { listRulePages } from '../src/core/rules/section.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { persistTakeFromSynthesis } from '../src/core/think/persist-take.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

type Run = (engine: BrainEngine, args: string[]) => Promise<unknown>;
const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...args], { stdio: 'pipe' });
const write = (dir: string, path: string, text: string) => { mkdirSync(join(dir, path, '..'), { recursive: true }); writeFileSync(join(dir, path), text); };

for (const kind of testBackends()) describe(`commands use the current source (${kind})`, () => {
  let engine: BrainEngine, close: (() => Promise<void>) | undefined, home: string, run = 0;
  const env: Record<string, string | undefined> = { GBRAIN_SOURCE: undefined, EDITOR: 'true', VISUAL: undefined };
  beforeAll(async () => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-13503-')));
    Object.assign(env, { GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: home });
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }
  }, 120_000);
  afterAll(async () => {
    await disposePersistenceConsumer(engine);
    if (close) await close(); else await engine.disconnect();
    rmSync(home, { recursive: true, force: true });
  });

  /** Two sources in their own Git folders. `notes/overview` is in both, and only the current one, `current`, links it to a project. */
  let personal: string, current: string, folder: string, other: string, mine: string;
  beforeEach(async () => {
    run++;
    await disposePersistenceConsumer(engine);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    [current, other, mine] = [`notes-${run}`, `archive-${run}`, `mine-${run}`];
    personal = join(home, mine); folder = join(home, current);
    write(personal, 'notes/overview.md', '# Overview\n\nNothing linked here.\n');
    write(folder, 'notes/overview.md', '# Overview\n\nWe ship [[projects/lighthouse]].\n');
    write(folder, 'projects/lighthouse.md', '# Lighthouse\n\nBack to [[notes/overview]].\n');
    for (const dir of [personal, folder]) { git(dir, 'init', '-q'); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'notes'); }
    await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2),($3,$3,NULL),($4,$4,$5)', [current, folder, other, mine, personal]);
    await engine.setConfig('sources.default', mine);
    await engine.setConfig('sync.repo_path', '');
  });

  /** Runs a command as the CLI does and returns what it printed; `process.exit` becomes the exit code. */
  async function cli(command: Run, args: string[], extra: Record<string, string> = {}): Promise<{ text: string; exit: number }> {
    const lines: string[] = [], keep = (...parts: unknown[]) => { lines.push(parts.map(String).join(' ')); };
    let exit = 0;
    const exitCode = process.exitCode;
    const spies = [spyOn(console, 'log').mockImplementation(keep), spyOn(console, 'error').mockImplementation(keep),
      spyOn(process.stdout, 'write').mockImplementation(((text: string) => { keep(text); return true; }) as never),
      spyOn(process.stderr, 'write').mockImplementation(((text: string) => { keep(text); return true; }) as never),
      spyOn(process, 'exit').mockImplementation(((code?: number) => { exit = code ?? 0; throw new Error('__exit__'); }) as never)];
    try { await withEnv({ ...env, ...extra }, () => command(engine, args)); }
    catch (error) { if (!(error instanceof Error && error.message === '__exit__')) throw error; }
    finally { for (const spy of spies) spy.mockRestore(); process.exitCode = exitCode ?? 0; }
    return { text: lines.join('\n'), exit };
  }

  describe('extract --source-id', () => {
    const BOTH = ['notes/overview -> projects/lighthouse', 'projects/lighthouse -> notes/overview'];
    const links = async () => (await engine.executeRaw<{ edge: string }>(`SELECT f.slug||' -> '||t.slug AS edge FROM links l JOIN pages f ON f.id=l.from_page_id
      JOIN pages t ON t.id=l.to_page_id WHERE f.source_id=$1 ORDER BY 1`, [current])).map(row => row.edge);
    const sources = async (managed: boolean) => {
      if (managed) {
        for (const [id, dir] of [[mine, personal], [current, folder]] as const) await claimWorktree(engine, id, dir);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      }
      for (const [sourceId, repoPath] of [[mine, personal], [current, folder]] as const) {
        await cli(async () => { await performSync(engine, { sourceId, ...(managed ? {} : { repoPath }), noPull: true, noEmbed: true }); }, []);
        await cli(runExtract, ['--stale', '--source-id', sourceId]);
      }
      expect(await links()).toEqual(BOTH);
    };

    for (const managed of [false, true]) for (const mode of ['links', 'all']) {
      test(`extract ${mode} keeps the links of the source it names, ${managed ? 'managed' : 'classic'}`, () => withEnv(env, async () => {
        await sources(managed);
        expect((await cli(runExtract, [mode, '--source-id', current])).exit).toBe(0);
        expect(await links()).toEqual(BOTH);
        await engine.executeRaw('DELETE FROM links WHERE from_page_id IN (SELECT id FROM pages WHERE source_id=$1)', [current]);
        await cli(runExtract, ['links', '--source-id', current]);
        expect(await links()).toEqual(BOTH);
      }), 120_000);
    }

    test('a source without a folder is refused instead of read from another one, and a queued job is too', () => withEnv(env, async () => {
      await sources(false);
      await engine.executeRaw('UPDATE sources SET local_path=NULL WHERE id=$1', [current]);
      await engine.setConfig('sync.repo_path', personal);
      const refused = await cli(runExtract, ['links', '--source-id', current]);
      expect(refused).toMatchObject({ exit: 1 });
      expect(refused.text).toContain(`gbrain extract links --source db --source-id ${current}`);
      await expect(makeExtractHandler(engine)({ id: 1, data: { mode: 'links', sourceId: current } } as never)).rejects.toThrow('has no folder');
      expect(await links()).toEqual(BOTH);
    }), 120_000);

    // In each case another folder is at hand. Reading it would delete the links of the source.
    const refusals: Array<[string, () => Promise<void>, () => string[], () => Record<string, string>]> = [
      ['the current source has no folder', async () => {
        await engine.executeRaw('UPDATE sources SET local_path=NULL WHERE id=$1', [current]);
        await engine.setConfig('sync.repo_path', personal);
      }, () => [], () => ({ GBRAIN_SOURCE: current })],
      ['its folder is a relative path', () => engine.executeRaw(`UPDATE sources SET local_path='.' WHERE id=$1`, [current]).then(() => {}),
        () => ['--source-id', current], () => ({})],
    ];
    for (const [name, arrange, flags, extra] of refusals) test(`nothing is read when ${name}`, () => withEnv(env, async () => {
      await sources(false);
      await arrange();
      const cwd = process.cwd();
      process.chdir(personal);
      try { expect(await cli(runExtract, ['links', ...flags()], extra())).toMatchObject({ exit: 1 }); } finally { process.chdir(cwd); }
      expect(await links()).toEqual(BOTH);
    }), 120_000);

    test('sync.repo_path in the folder of another source is not the folder of default, for a job neither', () => withEnv(env, async () => {
      await engine.setConfig('sync.repo_path', personal);
      const refused = await cli(runExtract, ['links', '--source-id', 'default']);
      expect(refused).toMatchObject({ exit: 1 });
      expect(refused.text).toContain(`in the folder of source "${mine}"`);
      await expect(makeExtractHandler(engine)({ id: 1, data: { mode: 'links' } } as never)).rejects.toThrow('has no folder of its own');
      const own = join(home, `own-${run}`);
      write(own, 'notes/own.md', '# Own\n');
      await engine.setConfig('sync.repo_path', own);
      expect((await cli(runExtract, ['links', '--source-id', 'default'])).exit).toBe(0);
    }), 120_000);

    test('a .gbrain-source file in the folder does not send its links to another source', () => withEnv(env, async () => {
      await sources(false);
      write(personal, '.gbrain-source', `${current}\n`);
      expect((await cli(runExtract, ['links'])).exit).toBe(0);
      expect(await links()).toEqual(BOTH);
    }), 120_000);

    test('--dir reads a folder for the source whose folder it is, not for the one in GBRAIN_SOURCE', () => withEnv(env, async () => {
      await sources(false);
      expect((await cli(runExtract, ['links', '--dir', personal], { GBRAIN_SOURCE: current })).exit).toBe(0);
      expect(await links()).toEqual(BOTH);
      await engine.executeRaw('DELETE FROM links WHERE from_page_id IN (SELECT id FROM pages WHERE source_id=$1)', [current]);
      await cli(runExtract, ['links', '--dir', folder], { GBRAIN_SOURCE: mine });
      expect(await links()).toEqual(BOTH);
    }), 120_000);

    test('a queued job reads the folder of the source it names', () => withEnv(env, async () => {
      await sources(false);
      await engine.setConfig('sync.repo_path', personal);
      await cli(async () => { await makeExtractHandler(engine)({ id: 1, data: { mode: 'links', sourceId: current } } as never); }, []);
      expect(await links()).toEqual(BOTH);
    }), 120_000);

    test('on a managed brain a source without a folder still extracts from its saved pages', () => withEnv(env, async () => {
      await sources(true);
      expect((await cli(runExtract, ['all', '--source-id', other])).exit).toBe(0);
    }), 120_000);
  });

  describe('commands that answer through an operation', () => {
    const slugs = async (sourceId: string, prefix: string) => (await engine.executeRaw<{ slug: string }>(
      'SELECT slug FROM pages WHERE source_id=$1 AND slug LIKE $2 AND deleted_at IS NULL ORDER BY slug', [sourceId, `${prefix}/%`])).map(row => row.slug);
    beforeEach(async () => {
      await engine.setConfig('sources.default', current);
      await engine.setConfig('persistence.unbound_write', 'database_only'); // Postgres refuses a save in a folder nobody claimed
    });

    test('correct saves the rule in the current source, and rules lists it there', async () => {
      const before = await slugs('default', 'rules'), rule = `Never call alice-example the CTO, note ${run}.`;
      expect((await cli(runCorrectCli, [rule])).text).toContain(`--source ${current}`);
      expect(await slugs(current, 'rules')).toHaveLength(1);
      expect(await slugs('default', 'rules')).toEqual(before);
      expect((await cli(runRules, ['list'])).text).toContain(rule);
      expect((await cli(runRules, ['list', '--source', 'default'])).text).not.toContain(rule);
      const id = (await slugs(current, 'rules'))[0]!.replace('rules/', '');
      expect((await cli(runRules, ['retire', id])).text).not.toContain('No standing rule');
    }, 60_000);

    test('GBRAIN_SOURCE and --source choose the source', async () => {
      await cli(runCorrectCli, [`Rule by environment ${run}.`], { GBRAIN_SOURCE: other });
      await cli(runCorrectCli, [`Rule by flag ${run}.`, '--source', other]);
      expect(await slugs(other, 'rules')).toHaveLength(2);
      expect(await slugs(current, 'rules')).toEqual([]);
      expect((await cli(runRules, ['list'], { GBRAIN_SOURCE: other })).text).toContain(`Rule by environment ${run}.`);
      const empty = await cli(runRules, ['list']);
      expect(empty.text).toContain(`No standing rules yet in source ${current}.`);
    }, 60_000);

    test('a source that spans every source is no place to save, as with put', async () => {
      const before = await slugs('default', 'rules');
      const refused = await cli(runCorrectCli, [`Rule for nowhere ${run}.`], { GBRAIN_SOURCE: '__all__' });
      expect(refused.text).toContain('exactly one source');
      expect(await slugs('default', 'rules')).toEqual(before);
    }, 60_000);

    test('rules retire --source __all__ retires nothing', async () => {
      await cli(runCorrectCli, [`Rule that stays ${run}.`, '--source', 'default']);
      const id = (await listRulePages(engine, 'default')).find(r => r.rule.text.includes(`Rule that stays ${run}.`))!.rule.id;
      await cli(runRules, ['retire', id, '--source', '__all__']);
      expect((await listRulePages(engine, 'default')).find(r => r.rule.id === id)!.rule.status).not.toBe('retired');
    }, 60_000);

    test('claims check reads the approved facts of the current source', async () => {
      await importFromContent(engine, 'company/facts', '---\ntype: facts\nclaims: allowed\ntitle: Facts\n---\n\n- 2026-06-01: 37 paying customers. Source: billing export.\n', { noEmbed: true, sourceId: current });
      expect((await cli(runClaims, ['check', 'We have 37 paying customers.'])).text).toContain('1 supported');
      expect((await cli(runClaims, ['check', 'We have 37 paying customers.', '--source', 'default'])).text).toContain('not found');
    }, 60_000);

    test('questions pin asks the current source', async () => {
      await cli(runQuestions, ['pin', `Who leads acme-example in ${run}?`, '--defer']);
      expect(await engine.executeRaw('SELECT source_id FROM pinned_questions WHERE question LIKE $1', [`%in ${run}?`])).toEqual([{ source_id: current }]);
    }, 60_000);

    test('questions pin is refused for every source at once, and an empty --source means the current one', async () => {
      const pinned = () => engine.executeRaw('SELECT source_id FROM pinned_questions WHERE question LIKE $1', [`%for ${run}?`]);
      await expect(cli(runQuestions, ['pin', `Who leads acme-example for ${run}?`, '--defer'], { GBRAIN_SOURCE: '__all__' })).rejects.toThrow('exactly one source');
      expect(await pinned()).toEqual([]);
      await cli(runQuestions, ['pin', `Who leads acme-example for ${run}?`, '--source', '', '--defer']);
      expect(await pinned()).toEqual([{ source_id: current }]);
    }, 60_000);

    test('rules names the other source in which the same rule applies', async () => {
      const rule = `Call bob-example Bob, note ${run}.`;
      await cli(runCorrectCli, [rule, '--source', 'default']);
      const id = (await slugs('default', 'rules')).find(slug => slug.includes(`note-${run}`))!.replace('rules/', '');
      for (const sub of ['show', 'approve', 'retire']) {
        const typed = sub === 'approve' ? `${id}@1` : id, missing = await cli(runRules, [sub, typed]);
        expect(missing.text).toContain(`gbrain rules ${sub} ${typed} --source default`);
      }
      await cli(runCorrectCli, [rule]);
      expect((await cli(runRules, ['retire', id])).text).toContain(`It still applies in default: gbrain rules retire ${id} --source default`);
      expect((await cli(runRules, ['retire', id, '--source', 'default'])).text).toContain(`Retired ${id}`);
      expect((await cli(runRules, ['retire', id])).text).not.toContain('still applies');
    }, 60_000);

    test('rules check without --source checks the confirmed rules of every source', async () => {
      await cli(runCorrectCli, [`Rule nobody finds ${run}.`, '--source', 'default']);
      const saved = (await listRulePages(engine, 'default')).find(r => r.rule.text === `Rule nobody finds ${run}.`)!;
      const owner: TerminalProbe = { env: {}, stdinIsTTY: true, stderrIsTTY: true, readAnswer: async prompt => /Type ([0-9a-f]+) /.exec(prompt)![1]!.slice(0, CONFIRM_CODE_LENGTH) };
      expect(await approveRule(engine, `${saved.rule.id}@${saved.revision}`, { probe: owner })).toMatchObject({ approved: true });
      await engine.executeRaw('DELETE FROM content_chunks WHERE page_id=(SELECT id FROM pages WHERE source_id=$1 AND slug=$2)', ['default', saved.rule.slug]);
      const flagged = `default:${saved.rule.id}: neither the rule nor`;
      for (const args of [['check'], ['check', saved.rule.id]]) expect((await cli(runRules, args)).text).toContain(flagged);
      expect((await cli(runRules, ['check', '--source', current])).text).toContain('No confirmed active rules to check.');
      expect((await cli(runRules, ['check', 'me/no-such-rule'])).text).toContain('No standing rule');
      await cli(runCorrectCli, [`Rule nobody finds ${run}.`]);
      expect((await cli(runRules, ['check', saved.rule.id])).text).toContain(flagged);
    }, 60_000);

    test('a second clone of a source is refused, as with gbrain call', async () => {
      const origin = 'https://example.invalid/acme/brain.git', clone = join(home, `clone-${run}`), cwd = process.cwd();
      write(folder, 'scripts/brain-commit-push.sh', '#!/bin/sh\n'); // marks the folder as a brain
      git(folder, 'remote', 'add', 'origin', origin);
      git(home, 'clone', '-q', folder, clone); git(clone, 'remote', 'set-url', 'origin', origin);
      try {
        process.chdir(clone);
        for (const [command, args] of [[runCorrectCli, [`Rule from a clone ${run}.`]], [runCall as Run, ['correct', JSON.stringify({ rule: `Rule from a clone ${run}.` })]]] as const) {
          expect((await cli(command, [...args])).text).toContain('non-canonical checkout');
        }
      } finally { process.chdir(cwd); }
      expect(await slugs(current, 'rules')).toEqual([]);
    }, 60_000);
  });

  describe('commands that need the folder of a source', () => {
    const page = async () => {
      write(folder, 'companies/acme-example.md', '---\ntype: company\ntitle: Acme Example\n---\n\nAcme builds boats.\n');
      git(folder, 'add', '-A'); git(folder, 'commit', '-qm', 'acme');
      await cli(async () => { await performSync(engine, { sourceId: current, repoPath: folder, noPull: true, noEmbed: true }); }, []);
      return () => readFileSync(join(folder, 'companies/acme-example.md'), 'utf8');
    };

    test('think --take saves the take in the folder of the page\'s source', () => withEnv(env, async () => {
      const file = await page();
      const saved = await persistTakeFromSynthesis(engine, { answer: 'Acme Example will ship boats.', synthesisOk: true, taint_refs: [] } as never, { anchor: 'companies/acme-example', sourceId: current });
      expect(saved).toMatchObject({ take_row: 1, warnings: [] });
      expect(file()).toContain('Acme Example will ship boats.');
    }), 60_000);

    test('think --take without a source leaves a page of the same name in another source alone', () => withEnv(env, async () => {
      await page(); // `companies/acme-example` in the current source, saved first
      const dir = join(home, `default-${run}`);
      write(dir, 'companies/acme-example.md', '---\ntype: company\ntitle: Acme Example\n---\n\nAcme sells sails.\n');
      git(dir, 'init', '-q'); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'acme');
      await engine.executeRaw(`UPDATE sources SET local_path=$1 WHERE id='default'`, [dir]);
      try {
        await cli(async () => { await performSync(engine, { sourceId: 'default', repoPath: dir, noPull: true, noEmbed: true }); }, []);
        const saved = await persistTakeFromSynthesis(engine, { answer: 'Acme Example will ship boats.', synthesisOk: true, taint_refs: [] } as never, { anchor: 'companies/acme-example' });
        expect(saved).toMatchObject({ take_row: 1, warnings: [] });
        expect(await engine.executeRaw(`SELECT p.source_id FROM takes k JOIN pages p ON p.id=k.page_id WHERE p.slug='companies/acme-example' AND p.source_id IN ('default', $1)`, [current]))
          .toEqual([{ source_id: 'default' }]);
      } finally { await engine.executeRaw(`UPDATE sources SET local_path=NULL WHERE id='default'`); }
    }), 60_000);

    test('think --take leaves a read-only folder as it is', () => withEnv(env, async () => {
      const file = await page(), before = file();
      await engine.executeRaw(`UPDATE sources SET config=jsonb_build_object('mirror_read_only', true) WHERE id=$1`, [current]);
      const saved = await persistTakeFromSynthesis(engine, { answer: 'Acme Example will ship boats.', synthesisOk: true, taint_refs: [] } as never, { anchor: 'companies/acme-example', sourceId: current });
      expect(saved.take_row).toBeNull();
      expect(saved.warnings.join()).toContain('read-only checkout');
      expect(file()).toBe(before);
    }), 60_000);
  });
});
