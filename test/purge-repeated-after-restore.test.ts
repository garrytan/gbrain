/**
 * A purge command from before a restore deletes nothing when it is repeated after it.
 *
 * 1. Protects: after a backup is restored, a new page or fact can have the name or the number the purged one had. The old
 *    command, with its old request ID, is run again: before any replay of the purge record, and after it. Each time the new
 *    page and the new fact stay, in the database and as a file, and the command says what to do. On PostgreSQL, where a
 *    restore replays nothing by itself, it names the replay, and that command works as printed.
 * 2. Fails when: the new page or fact is gone, or the repeated command reports success.
 * 3. PGLite with real backup files, and PostgreSQL when DATABASE_URL is set (test/postgres-unit-arms.txt).
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { cliBrain, NOTES, type Cli, type CliBrain } from './helpers/purge-cli-brain.ts';
import { testBackends } from './helpers/test-backends.ts';

const SLUG = 'notes/plan', ALICE = 'people/alice-example';
const remember = (cli: Cli, fact: string) => { const r = cli(['remember', fact, '--entity', ALICE, '--provenance', 'test', ...NOTES, '--json']); return Number(r.answer.fact_id ?? r.answer.id); };
const knows = (cli: Cli, word: string) => cli(['recall', word, ...NOTES, '--json']).out.includes(word);
/** The replay command the refusal names, run as printed and then with --apply. */
const replay = (cli: Cli, refused: Record<string, any>) => { const argv = (refused.fix.argv as string[]).slice(1); return { preview: cli([...argv, '--json']), apply: cli([...argv, '--apply', '--json']) }; };

for (const kind of testBackends()) {
  describe(`an old purge repeated after a restore (${kind})`, () => {
    const run = (name: string, fn: (brain: CliBrain) => Promise<void>) => test(name, async () => { const brain = await cliBrain(kind); try { await fn(brain); } finally { await brain.close(); } }, 600_000);

    for (const withRevision of [false, true]) run(`a page purge ${withRevision ? 'bound to a revision' : 'with --force'}: the new page of that name stays`, async brain => {
      brain.put(SLUG, 'OLDWORDS here.');
      const restore = await brain.backup();
      const revision = String(brain.cli(['get', SLUG, ...NOTES, '--json']).answer.revision);
      const request_id = randomUUID(), old = ['delete', SLUG, '--purge', ...(withRevision ? ['--expected-revision', revision] : ['--force']), '--request-id', request_id, ...NOTES, '--json'];
      if (withRevision) expect(brain.cli(old)).toMatchObject({ exit: 19, answer: { page_deleted: true, completion: 'incomplete' } });
      else {
        // An earlier version ran this command; this one asks for the revision and deletes nothing.
        expect({ code: brain.cli(old).answer.code, page: brain.hasPage(SLUG, 'OLDWORDS') }).toEqual({ code: 'revision_required', page: true });
        await brain.open(engine => submitPageMutation({ engine, config: {}, sourceId: 'notes', remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as never, { operation: 'delete_page', params: { slug: SLUG, purge: true, force: true, request_id } }));
      }
      const restored = await restore(), stays = () => ({ page: brain.hasPage(SLUG, 'REPLACEMENT', restored.cli), file: existsSync(join(restored.folder, `${SLUG}.md`)) });
      expect(brain.put(SLUG, 'REPLACEMENT words.', restored.cli).exit).toBe(0);
      const kept = stays(), before = restored.cli(old);
      expect(kept.page).toBe(true);
      expect({ failed: before.exit !== 0, deleted: before.answer.page_deleted, ...stays() }).toEqual({ failed: true, deleted: undefined, ...kept });
      if (kind === 'postgres') {
        expect(before.answer.code ?? before.answer.canonical).toBe(withRevision ? 'purge_replay_required' : 'revision_required');
        const other = restored.cli(['delete', 'notes/none', '--purge', '--force', ...NOTES, '--json']);
        expect(other.answer.code).toBe('purge_replay_required');
        const done = replay(restored.cli, other.answer);
        expect([done.preview.exit, done.apply.exit]).toEqual([0, 19]);
      }
      const after = restored.cli(old);
      expect({ code: after.answer.code, failed: after.exit !== 0, ...stays() }).toEqual({ code: 'idempotency_conflict', failed: true, ...kept });
    });

    run('a fact purge: the new fact with the old number stays', async brain => {
      brain.put(ALICE, 'Body.');
      const restore = await brain.backup(), id = remember(brain.cli, 'Acme Example stored the OLDCRATE.');
      const dry = brain.cli(['forget', String(id), '--purge', '--dry-run', ...NOTES, '--json']).answer;
      const old = ['forget', String(id), '--purge', '--yes', '--request-id', randomUUID(), '--expected-revision', String(dry.expected_revision), ...NOTES, '--json'], bare = old.filter((arg, i) => arg !== '--expected-revision' && old[i - 1] !== '--expected-revision');
      expect(brain.cli(bare)).toMatchObject({ exit: 3 });
      expect(knows(brain.cli, 'OLDCRATE')).toBe(true);
      expect(brain.cli(old)).toMatchObject({ exit: 19, answer: { fact_deleted: true } });
      // Without the record nothing keeps the old number from being given again.
      const restored = await restore({ withoutRecord: true }), next = remember(restored.cli, 'Acme Example bought the NEWCRATE.');
      expect(next).toBe(id);
      for (const args of [old, bare]) {
        const again = restored.cli(args);
        expect({ failed: again.exit !== 0, deleted: again.answer.fact_deleted, kept: knows(restored.cli, 'NEWCRATE') }).toEqual({ failed: true, deleted: undefined, kept: true });
      }
      if (kind === 'postgres') expect(replay(restored.cli, restored.cli(old).answer).apply.exit).toBe(19);
      expect({ exit: restored.cli(old).exit === 0, kept: knows(restored.cli, 'NEWCRATE') }).toEqual({ exit: false, kept: true });
      // A purge the owner previews now works.
      const seen = restored.cli(['forget', String(next), '--purge', '--dry-run', ...NOTES, '--json']).answer;
      expect(restored.cli(['forget', String(next), '--purge', '--yes', '--request-id', randomUUID(), '--expected-revision', String(seen.expected_revision), ...NOTES, '--json'])).toMatchObject({ exit: 19, answer: { fact_deleted: true } });
      expect(knows(restored.cli, 'NEWCRATE')).toBe(false);
    });

    // `purge_fact` itself, with the confirmation of its dry run: that is only the text, and somebody else can have the same one.
    run('the purge_fact call of an old dry run: the same statement about somebody else, under the old number, stays', async brain => {
      const FACT = 'Moved to the OLDCRATE.', BOB = 'people/bob-example', about = (cli: Cli, entity: string) => Number(cli(['remember', FACT, '--entity', entity, '--provenance', 'test', ...NOTES, '--json']).answer.id);
      for (const slug of [ALICE, BOB]) brain.put(slug, 'Body.');
      const restore = await brain.backup(), id = about(brain.cli, ALICE), purge = (cli: Cli, params: Record<string, unknown>) => cli(['call', 'purge_fact', JSON.stringify({ id, source_id: 'notes', ...params })], { GBRAIN_SOURCE: 'notes' });
      const dry = purge(brain.cli, { dry_run: true }).answer;
      expect([typeof dry.confirm_token, typeof dry.expected_revision]).toEqual(['string', 'string']);
      const restored = await restore({ withoutRecord: true });
      expect(about(restored.cli, BOB)).toBe(id);
      const request_id = randomUUID(), confirm = dry.confirm_token;
      const tried = [{ request_id, confirm }, { request_id, confirm, expected_revision: dry.expected_revision }].map(params => { const { exit } = purge(restored.cli, params); return { failed: exit !== 0, kept: knows(restored.cli, 'OLDCRATE') }; });
      expect(tried).toEqual([{ failed: true, kept: true }, { failed: true, kept: true }]);
      const now = purge(restored.cli, { dry_run: true }).answer;
      expect(now.confirm_token).toBe(confirm);
      expect(purge(restored.cli, { request_id, confirm, expected_revision: now.expected_revision }).answer).toMatchObject({ fact_deleted: true });
      expect(knows(restored.cli, 'OLDCRATE')).toBe(false);
    });

    // The brain never purged anything, so neither the restored database nor a record says that it was restored. Only what the command carries can tell.
    run('a purge command made before the restore of a backup from before any purge: the new page and the new fact stay', async brain => {
      const argvOf = (line: string) => [...line.matchAll(/'([^']*)'|(\S+)/g)].map(m => m[1] ?? m[2]!).slice(1);
      const restore = await brain.backup();
      brain.put(SLUG, 'OLDWORDS here.');
      const note = (cli: Cli, fact: string) => Number(cli(['remember', fact, '--provenance', 'test', ...NOTES, '--json']).answer.id), id = note(brain.cli, 'Acme Example stored the OLDCRATE.');
      expect(id).toBeGreaterThan(0);
      const seen = brain.cli(['delete', SLUG, '--purge', '--dry-run', ...NOTES, '--json']).answer, dry = brain.cli(['forget', String(id), '--purge', '--dry-run', ...NOTES, '--json']).answer;
      const commands = { forced: ['delete', SLUG, '--purge', '--force', ...NOTES], bare: ['delete', SLUG, '--purge', ...NOTES], bound: seen.command ? argvOf(String(seen.command)) : [], fact: ['forget', String(id), '--purge', '--yes', '--request-id', String(dry.request_id), '--expected-revision', String(dry.expected_revision), ...NOTES] };
      const restored = await restore({ withoutRecord: true });
      expect(brain.put(SLUG, 'REPLACEMENT words.', restored.cli).exit).toBe(0);
      expect(note(restored.cli, 'Acme Example bought the NEWCRATE.')).toBe(id);
      const stays = () => ({ page: brain.hasPage(SLUG, 'REPLACEMENT', restored.cli), file: existsSync(join(restored.folder, `${SLUG}.md`)), fact: knows(restored.cli, 'NEWCRATE') }), kept = stays();
      expect(kept).toMatchObject({ page: true, fact: true });
      const ran = Object.fromEntries(Object.entries(commands).map(([name, argv]) => { const { exit, answer } = restored.cli([...argv, '--json']); return [name, { exit, code: answer.code, ...stays() }]; }));
      expect(ran).toEqual({
        forced: { exit: 1, code: 'revision_required', ...kept }, bare: { exit: 1, code: 'revision_required', ...kept },
        bound: { exit: 1, code: 'revision_conflict', ...kept }, fact: { exit: 3, code: 'revision_conflict', ...kept } });
      expect(argvOf(String((dry.next as string[]).at(-1)).replace(/^[^:]*: /, ''))).toEqual(['--brain', 'host', ...commands.fact]);
      // The preview the refusal names prints a command that purges the page which is there now.
      const now = restored.cli([...(restored.cli([...commands.bare, '--json']).answer.fix.argv as string[]).slice(1), '--json']);
      expect(now).toMatchObject({ exit: 0, answer: { slug: SLUG, source_id: 'notes', deleted: false } });
      expect(stays()).toEqual(kept);
      expect(restored.cli([...argvOf(now.answer.command), '--json'])).toMatchObject({ exit: 19, answer: { page_deleted: true } });
      expect(stays()).toMatchObject({ page: false, fact: true });
    });
  });
}
