/**
 * #13131: gbrain v0.60.817.0 and later cut what the user typed after a slash command out of a session file and then
 * recorded the file as extracted, so retention would delete the only copy after 30 days.
 *
 * Protects: retention keeps such a file (finished, resumed, or impossible to check) at any age until the text was
 * read or the owner let it go, and deletes every other file exactly as before; `gbrain sweep --read-dropped-commands`
 * shows files, model calls and an estimate without a model call, and with --apply sends only the dropped messages,
 * once; a failed read, or one whose facts a page refused, marks nothing; a file resumed or being extracted meanwhile
 * is left to its sweep; no sweep pays for them by itself; text this build reads is never listed; doctor
 * counts the files and prints the command. The conversation archive holds the same text.
 *
 * Imports only modules that predate the fix, so it runs against the old tree. Both engines: PGLite always, Postgres
 * with DATABASE_URL (test/postgres-unit-arms.txt).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from '#postgres';
import { buildMemoryWritebackCheck } from '../src/commands/doctor/checks/memory-writeback.ts';
import { runSweep } from '../src/commands/sweep.ts';
import { performSync } from '../src/commands/sync.ts';
import { __setChatTransportForTests, configureGateway, resetGateway, type ChatResult } from '../src/core/ai/gateway.ts';
import type { CapabilityReport } from '../src/core/capability.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { ensureCorpusSpoolDir, gcCorpusTurnFiles, sessionCorpusFileName, wbFileName } from '../src/core/context/corpus-segments.ts';
import { parseCorpusTurns } from '../src/core/context/corpus-turns.ts';
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END } from '../src/core/facts-fence.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { operationsByName } from '../src/core/operations.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { runMaintenanceSweep } from '../src/core/sweep.ts';
import { ARCHIVE_TIMEZONE_KEY, runTranscriptArchive, setArchiveEnabled } from '../src/core/transcripts/archive.ts';
import { fileReader } from '../src/core/transcripts/archive-readers.ts';
import { parseTranscript, toCorpusText } from '../src/core/transcripts/claude-code-jsonl.ts';
import { assertSafeE2eDatabaseUrl } from './helpers/db-guard.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { archivedPages } from './helpers/transcript-archive.ts';
import { withEnv } from './helpers/with-env.ts';

const KEYED: CapabilityReport = { embeddings: { available: false }, extraction: { available: true, provider: 'anthropic' }, search: 'keyword-only', mode: 'keyed' };
const DAY = 86_400_000;
const RETENTION = 30 * DAY;
const SAID = 'Alice Example moved to Acme Example as finance lead in March.';
const slash = (name: string, args: string) => `<command-message>${name}</command-message>\n<command-name>/${name}</command-name>\n<command-args>${args}</command-args>`;
const session = (...user: string[]) => toCorpusText(user.flatMap((text) => [{ role: 'user' as const, text }, { role: 'assistant' as const, text: `Reply to message ${text.length}.` }]));

for (const kind of testBackends()) {
  describe(`dropped slash-command text in finished session files (${kind})`, () => {
    let engine: PGLiteEngine | PostgresEngine;
    let admin: ReturnType<typeof postgres> | undefined;
    let dbName = '';
    let home: string;
    let dir: string;
    let sent: string[];
    let during: (() => void | Promise<void>) | null;
    let entity: string | null;
    let err: string[] = [];

    beforeAll(async () => {
      if (kind === 'pglite') {
        engine = new PGLiteEngine();
        await engine.connect({});
      } else {
        assertSafeE2eDatabaseUrl(process.env.DATABASE_URL!);
        admin = postgres(process.env.DATABASE_URL!, { max: 1, prepare: false });
        dbName = `gbrain_test_dropped_cmd_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
        await admin.unsafe(`CREATE DATABASE ${dbName}`);
        const u = new URL(process.env.DATABASE_URL!);
        u.pathname = `/${dbName}`;
        engine = new PostgresEngine();
        await engine.connect({ database_url: u.toString(), poolSize: 4 });
      }
      await engine.initSchema();
    }, 300_000);

    afterAll(async () => {
      await engine.disconnect().catch(() => {});
      if (admin && dbName) {
        await admin.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => {});
        await admin.end();
      }
    });

    beforeEach(async () => {
      await engine.executeRaw('DELETE FROM facts');
      home = mkdtempSync(join(tmpdir(), 'gbrain-dropped-cmd-'));
      dir = join(home, '.gbrain', 'transcripts', 'corpus'); // gbrain's own folder, the only one it deletes from (#13401)
      mkdirSync(dir, { recursive: true });
      await engine.setConfig('dream.synthesize.session_corpus_dir', dir);
      configureGateway({ env: { ANTHROPIC_API_KEY: 'test-key' } });
      sent = [];
      during = null;
      entity = null;
      __setChatTransportForTests(async (request): Promise<ChatResult> => {
        const text = String(request.messages[0]?.content ?? '');
        sent.push(text);
        await during?.();
        const facts = text.includes(SAID) ? [{ fact: SAID, kind: 'event', entity, confidence: 0.9, notability: 'high' }] : [];
        return {
          text: JSON.stringify({ facts }), blocks: [], stopReason: 'end', model: 'anthropic:test-stub', providerId: 'anthropic',
          usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 },
        };
      });
    });

    afterEach(async () => {
      __setChatTransportForTests(null);
      resetGateway();
      await engine.unsetConfig('memory.auto_writeback');
      rmSync(home, { recursive: true, force: true });
    });

    const inHome = <T>(fn: () => Promise<T>): Promise<T> => withEnv({ GBRAIN_HOME: home, ANTHROPIC_API_KEY: 'test-key' }, fn);
    const sweep = () => inHome(() => runMaintenanceSweep(engine, { sourceId: 'default', capabilities: KEYED, budgetMs: 60_000, batchLimit: 20 }));
    const doctor = () => inHome(() => buildMemoryWritebackCheck(engine));
    const facts = async () => (await engine.executeRaw<{ fact: string }>('SELECT fact FROM facts WHERE expired_at IS NULL')).map((r) => r.fact);
    const gc = () => gcCorpusTurnFiles(dir, RETENTION);

    async function cli(...args: string[]): Promise<{ json: any }> {
      return inHome(() => cliOn(engine, ...args));
    }

    /** `cli` on another brain, in the caller's environment. */
    async function cliOn(target: BrainEngine, ...args: string[]): Promise<{ json: any }> {
      const out: string[] = [];
      err = [];
      const [log, error, write] = [console.log, console.error, process.stderr.write];
      process.stderr.write = ((line: string) => { err.push(line); return true; }) as typeof process.stderr.write;
      console.log = (...a: unknown[]) => { out.push(a.join(' ')); };
      console.error = (...a: unknown[]) => { err.push(a.join(' ')); };
      try {
        await runSweep(target, [...args, '--json']);
      } finally {
        [console.log, console.error] = [log, error];
        process.stderr.write = write;
        process.exitCode = 0;
      }
      return { json: JSON.parse(out.join('\n')) };
    }

    function age(file: string, days: number): void {
      const t = new Date(Date.now() - days * DAY);
      utimesSync(file, t, t);
    }

    /** What the affected build left: every turn (or the first `recorded`) done, the text itself never sent. */
    function oldBuild(name: string, text: string, o: { days?: number; progress?: boolean; recorded?: number; finished?: boolean; sidecar?: Record<string, unknown> | null; continuation?: { turn: number; offset: number } } = {}): string {
      const file = join(dir, name);
      writeFileSync(file, text);
      age(file, o.days ?? 40);
      const st = statSync(file);
      const turns = parseCorpusTurns(text);
      if (o.progress !== false) {
        writeFileSync(file + '.progress', JSON.stringify({
          version: 1, generation: 3, turns: turns.slice(0, o.recorded ?? turns.length).map(({ start, end, sha256 }) => ({ start, end, sha256 })),
          continuation: o.continuation ? { turn_sha256: turns[o.continuation.turn].sha256, stripped_offset: o.continuation.offset } : null,
          windows_done: 1, finished: o.finished === false ? null : { size: st.size, mtime_ms: st.mtimeMs, ino: st.ino },
          totals: { inserted: 0, duplicate: 0, superseded: 0 }, entity_slugs: [], lease: null,
        }) + '\n');
      }
      if (o.sidecar !== null) writeFileSync(file + '.ingested', JSON.stringify(o.sidecar ?? { ingested_at: '2026-12-10T10:00:00.000Z', facts_inserted: 0, facts_duplicate: 0 }) + '\n');
      return file;
    }

    test('retention keeps a finished file with dropped text at any age and deletes the others as before', async () => {
      const kept = [
        oldBuild('held.txt', session(slash('note', SAID))),
        oldBuild('held-years.txt', session(slash('note', SAID)), { days: 900 }),
        oldBuild('held-no-progress.txt', session(slash('note', SAID)), { progress: false }),
        oldBuild('held-no-date.txt', session(slash('note', SAID)), { sidecar: {} }),
        oldBuild('fresh.txt', session('A plain question.'), { days: 2 }),
      ];
      const deleted = [
        oldBuild('plain.txt', session('A plain question.')),
        oldBuild('clear.txt', session(slash('clear', ''), 'A plain question.')),
        oldBuild('quoted.txt', session(`What does ${slash('note', SAID)} mean?`)),
        oldBuild('before-the-bug.txt', session(slash('note', SAID)), { sidecar: { ingested_at: '2026-12-01T10:00:00.000Z' } }),
        oldBuild('writeback-off.txt', session(slash('note', SAID)), { sidecar: { ingested_at: '2026-12-10T10:00:00.000Z', skipped: 'writeback_off' } }),
        oldBuild('own-session.txt', session(slash('note', SAID)), { sidecar: { ingested_at: '2026-12-10T10:00:00.000Z', skipped: 'self_capture' } }),
        oldBuild(wbFileName('s-turn', 'a'.repeat(24)), 'A single banked turn.\n', { progress: false }),
      ];
      gc();
      expect(kept.map(existsSync)).toEqual(kept.map(() => true));
      expect(deleted.map(existsSync)).toEqual(deleted.map(() => false));
    });

    test('a resumed file is kept past the longer limit once reading started, and listed only for text the old build already passed over', async () => {
      const passedOver = oldBuild('resumed.txt', session(slash('note', SAID), 'A later question.'), { days: 95, recorded: 2, finished: false, sidecar: null });
      const cutMidway = oldBuild('midway.txt', session(slash('note', `${'long detail words '.repeat(600)}${SAID}`)), { days: 95, recorded: 0, finished: false, sidecar: null, continuation: { turn: 0, offset: 7900 } });
      const stillWaiting = oldBuild('waiting.txt', session('A first question.', slash('note', SAID)), { days: 95, recorded: 2, finished: false, sidecar: null });
      const neverRead = oldBuild('never.txt', session(slash('note', SAID)), { days: 95, progress: false, sidecar: null });
      gc();
      expect([passedOver, cutMidway, stillWaiting, neverRead].map(existsSync)).toEqual([true, true, true, false]);
      expect((await cli('--read-dropped-commands')).json.files.map((f: { file: string }) => f.file)).toEqual(['midway.txt', 'resumed.txt']);
    });

    test.skipIf(process.getuid?.() === 0)('a finished file that cannot be read is kept, counted by doctor and named by the command', async () => {
      const file = oldBuild('locked.txt', session('A plain question.'));
      chmodSync(file, 0o000);
      gc();
      expect(existsSync(file)).toBe(true);
      expect((await doctor()).details?.corpus_dropped_commands).toEqual({ files: 0, messages: 0, unchecked: 1 });
      expect((await cli('--read-dropped-commands')).json.unchecked).toEqual(['locked.txt']);
      chmodSync(file, 0o600);
      gc();
      expect(existsSync(file)).toBe(false);
    });

    test('the command shows files, calls and an estimate first, then reads only the dropped messages, once', async () => {
      const spool = ensureCorpusSpoolDir(dir);
      const spooled = join('sourced', sessionCorpusFileName('s-spool', 'default'));
      const files = [oldBuild('a.txt', session('A plain question.', slash('note', SAID), 'Another plain question.')), oldBuild(spooled, session(slash('todo', 'Call Bob Example on Friday.')), { progress: false })];
      const ingested = files.map((f) => readFileSync(f + '.ingested', 'utf8'));
      await sweep();
      expect(sent).toEqual([]);

      const preview = await cli('--read-dropped-commands');
      expect(preview.json).toMatchObject({ action: 'read', applied: false, turns: 2, model_calls: 2, files: [{ file: spooled, turns: 1, model_calls: 1 }, { file: 'a.txt', turns: 1, model_calls: 1 }] });
      expect(preview.json.estimated_max_usd).toBeGreaterThan(0);
      expect(sent).toEqual([]);

      let shownBeforeFirstCall: string | null = null;
      during = () => { shownBeforeFirstCall ??= err.join('\n'); };
      const applied = await cli('--read-dropped-commands', '--apply');
      expect(shownBeforeFirstCall!).toContain('2 session file(s) hold 2 slash-command message(s)');
      expect(shownBeforeFirstCall!).toMatch(/2 model call\(s\), at most about \$\d+\.\d\d/);
      expect(applied.json.outcome).toEqual({ turns: 2, model_calls: 2, facts_inserted: 1, facts_duplicate: 0, left: [] });
      expect(sent).toHaveLength(2);
      expect(sent.join('\n')).not.toMatch(/plain question|command-|Reply to message/);
      expect(await facts()).toEqual([SAID]);
      expect(files.map((f) => readFileSync(f + '.ingested', 'utf8'))).toEqual(ingested);

      expect((await cli('--read-dropped-commands', '--apply')).json).toMatchObject({ files: [], turns: 0, model_calls: 0 });
      await sweep();
      expect(sent).toHaveLength(2);
      gcCorpusTurnFiles(spool, RETENTION);
      gc();
      expect(files.map(existsSync)).toEqual([false, false]);
    }, 60_000);

    test('a read that fails marks nothing: the file stays, and the next run reads it', async () => {
      const file = oldBuild('a.txt', session(slash('note', SAID)));
      during = () => { throw new Error('provider down'); };
      const failed = await cli('--read-dropped-commands', '--apply');
      expect(failed.json.outcome).toMatchObject({ turns: 0, facts_inserted: 0, left: [{ file: 'a.txt' }] });
      gc();
      expect(existsSync(file)).toBe(true);
      expect(existsSync(file + '.in-progress')).toBe(false);
      during = null;
      expect((await cli('--read-dropped-commands', '--apply')).json.outcome).toMatchObject({ turns: 1, facts_inserted: 1, left: [] });
      expect(await facts()).toEqual([SAID]);
    }, 60_000);

    test('facts a page refuses to store leave the message unread: the file stays, and the next run after the repair saves them', async () => {
      const file = oldBuild('a.txt', session(slash('note', SAID)));
      const page = join(home, 'people', 'alice-example.md');
      const header = '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|---|---|---|---|---|---|---|---|---|';
      const body = (row: string) => `---\ntitle: Alice\ntype: person\n---\n# Alice\n\n## Facts\n\n${FACTS_FENCE_BEGIN}\n${header}\n${row}\n${FACTS_FENCE_END}\n`;
      mkdirSync(join(home, 'people'));
      writeFileSync(page, body('| 1 | Alice likes tea | fact | 1.0 | world | medium | 2026-01-02 |'));
      entity = 'people/alice-example';
      await engine.putPage(entity, { type: 'person', title: 'Alice', compiled_truth: '# Alice', timeline: '', frontmatter: {} });
      await engine.executeRaw("UPDATE sources SET local_path = $1 WHERE id = 'default'", [home]);
      try {
        expect((await cli('--read-dropped-commands', '--apply')).json.outcome).toEqual({ turns: 0, model_calls: 1, facts_inserted: 0, facts_duplicate: 0, left: [{ file: 'a.txt', reason: 'facts_refused' }] });
        gc();
        expect(existsSync(file)).toBe(true);
        writeFileSync(page, body('| 1 | Alice likes tea | fact | 1.0 | world | medium | 2026-01-02 |  | manual |  |'));
        expect((await cli('--read-dropped-commands', '--apply')).json.outcome).toMatchObject({ turns: 1, facts_inserted: 1, left: [] });
        expect(await facts()).toContain(SAID);
      } finally {
        await engine.executeRaw("UPDATE sources SET local_path = NULL WHERE id = 'default'");
        await engine.executeRaw('DELETE FROM pages WHERE slug = $1', [entity]);
      }
    }, 60_000);

    test('on a managed brain a refused fact is paid for once, and holds the message only while its page is there', async () => {
      entity = 'people/alice-example';
      const page = `---\ntitle: Alice\ntype: person\n---\n# Alice\n\n## Facts\n\n${FACTS_FENCE_BEGIN}\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|---|---|---|---|---|---|---|---|---|\n| 1 | Alice likes tea | fact | 1.0 | world | medium | 2026-01-02 |\n${FACTS_FENCE_END}\n`;
      await managedBrain(async (brain) => {
        await performSync(brain.engine, { sourceId: 'default', noPull: true, noEmbed: true });
        await brain.engine.setConfig('dream.synthesize.session_corpus_dir', dir);
        const file = oldBuild('a.txt', session(slash('note', SAID)));
        const refused = { turns: 0, facts_inserted: 0, left: [{ file: 'a.txt', reason: 'facts_refused' }] };
        for (const _ of [1, 2]) expect((await cliOn(brain.engine, '--read-dropped-commands', '--apply')).json.outcome).toMatchObject(refused);
        expect(err.join('\n')).toContain('repair people/alice-example');
        gc();
        expect([existsSync(file), sent.length]).toEqual([true, 1]);
        const { revision } = (await brain.engine.readPageSnapshot(entity!, { sourceId: 'default' }))!;
        await operationsByName.delete_page!.handler(brain.ctx, { slug: entity!, expected_revision: revision, request_id: randomUUID() });
        expect((await cliOn(brain.engine, '--read-dropped-commands', '--apply')).json.outcome).toMatchObject({ turns: 1, left: [] });
        expect(sent).toHaveLength(1);
      }, { databaseUrl: kind === 'postgres' ? requirePostgresTestDatabase() : undefined, setup: async ({ engine: fresh, root }) => {
        mkdirSync(join(root, 'people'));
        writeFileSync(join(root, `${entity}.md`), page);
        await importFromContent(fresh, entity!, page, { noEmbed: true, sourceId: 'default', sourcePath: `${entity}.md` });
        for (const args of [['init', '-q'], ['add', '-A'], ['commit', '-qm', 'content']]) execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...args], { stdio: 'pipe' });
      } });
    }, 180_000);

    test('a file resumed after it was listed is left to the sweep, which reads the new messages', async () => {
      oldBuild('a.txt', session(slash('note', 'Bob Example prefers mornings.')));
      const resumed = oldBuild('b.txt', session(slash('note', SAID)), { progress: false });
      during = () => {
        during = null;
        writeFileSync(resumed, session(slash('note', SAID), 'A later plain question.'));
        rmSync(resumed + '.ingested');
      };
      expect((await cli('--read-dropped-commands', '--apply')).json.outcome).toMatchObject({ turns: 1, left: [{ file: 'b.txt', reason: 'corpus_changed' }] });
      await sweep();
      expect(sent.join('\n')).toContain('A later plain question.');
      expect(await facts()).toContain(SAID);
    }, 60_000);

    test('when a resumed session removed the claim, a running sweep or read still keeps a second reader out', async () => {
      const file = oldBuild('a.txt', session(slash('note', SAID), 'A later plain question.'), { recorded: 2, finished: false, sidecar: null });
      const second: any[] = [];
      const secondReader = async () => {
        during = null;
        rmSync(file + '.in-progress');
        second.push((await cli('--read-dropped-commands', '--apply')).json.outcome);
      };
      const refused = { turns: 0, model_calls: 0, left: [{ file: 'a.txt', reason: 'corpus_in_progress' }] };
      during = secondReader;
      await sweep();
      await sweep();
      expect(second).toMatchObject([refused]);
      expect(sent.filter((t) => t.includes('A later plain question.'))).toHaveLength(1);
      during = secondReader;
      expect((await cli('--read-dropped-commands', '--apply')).json.outcome).toMatchObject({ turns: 1, facts_inserted: 1, left: [] });
      expect(second).toMatchObject([refused, refused]);
      expect(sent).toHaveLength(2);
      expect(JSON.parse(readFileSync(file + '.progress', 'utf8')).lease).toBeNull();
    }, 60_000);

    test('discarding calls no model and deletes nothing itself; retention then treats the file as any other', async () => {
      const file = oldBuild('a.txt', session(slash('note', SAID)));
      expect((await cli('--discard-dropped-commands')).json).toMatchObject({ action: 'discard', applied: false, turns: 1 });
      gc();
      expect(existsSync(file)).toBe(true);
      expect((await cli('--discard-dropped-commands', '--apply')).json.outcome).toEqual({ turns: 1, left: [] });
      expect(existsSync(file)).toBe(true);
      expect(sent).toEqual([]);
      gc();
      expect(existsSync(file)).toBe(false);
    });

    test('with writeback or extraction off the command reads nothing and the file stays', async () => {
      const file = oldBuild('a.txt', session(slash('note', SAID)));
      await engine.setConfig('memory.auto_writeback', 'off');
      expect((await cli('--read-dropped-commands', '--apply')).json.outcome).toMatchObject({ turns: 0, model_calls: 0, left: [{ file: 'a.txt' }] });
      expect((await doctor()).message).toContain('gbrain sweep --read-dropped-commands');
      await engine.unsetConfig('memory.auto_writeback');
      await engine.setConfig('facts.extraction_enabled', 'false');
      expect((await cli('--read-dropped-commands', '--apply')).json.refused).toBe('extraction_disabled');
      await engine.unsetConfig('facts.extraction_enabled');
      gc();
      expect([existsSync(file), sent.length]).toEqual([true, 0]);
    });

    test('with extraction off the sweep deletes started files at the longer limit, but not one with dropped text until it is let go', async () => {
      const [{ incarnation }] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation::text AS incarnation FROM sources WHERE id = 'default'") as [{ incarnation: string }];
      const file = (name: string, text: string, o = {}) => {
        const full = oldBuild(name, text, { days: 100, ...o });
        const p = JSON.parse(readFileSync(full + '.progress', 'utf8'));
        writeFileSync(full + '.progress', JSON.stringify({ ...p, source: { id: 'default', incarnation } }));
        return full;
      };
      const plain = file('plain.txt', session('A plain question.'));
      const held = [file('finished.txt', session(slash('note', SAID))), file('resumed.txt', session(slash('note', SAID), 'A later question.'), { recorded: 2, finished: false, sidecar: null })];
      mkdirSync(join(home, '.gbrain'), { recursive: true });
      writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: kind, dream: { synthesize: { session_corpus_dir: dir } } }));
      await engine.setConfig('facts.extraction_enabled', 'false');
      try {
        await sweep();
        expect([plain, ...held].map(existsSync)).toEqual([false, true, true]);
        expect((await cli('--discard-dropped-commands', '--apply')).json.outcome).toEqual({ turns: 2, left: [] });
        await sweep();
        expect(held.map(existsSync)).toEqual([false, false]);
        expect(sent).toEqual([]);
      } finally {
        await engine.unsetConfig('facts.extraction_enabled');
      }
    }, 60_000);

    test('text this build reads is never listed, also when one message spans two windows; a message the old build began is', async () => {
      const long = slash('note', `${'long detail words '.repeat(600)}${SAID}`);
      const read = [join(dir, 'short.txt'), join(dir, 'long.txt')];
      writeFileSync(read[0], session(slash('note', SAID)));
      writeFileSync(read[1], session(long));
      const begun = oldBuild('begun.txt', session(long), { recorded: 0, finished: false, sidecar: null, continuation: { turn: 0, offset: 7900 } });
      await sweep();
      await sweep();
      expect([...read, begun].map((f) => existsSync(f + '.ingested'))).toEqual([true, true, true]);
      expect((await cli('--read-dropped-commands')).json.files).toEqual([{ file: 'begun.txt', turns: 1, model_calls: 2 }]);
      for (const f of read) {
        // Aging a file changes its stat; the finished record must keep matching it.
        age(f, 40);
        const p = JSON.parse(readFileSync(f + '.progress', 'utf8'));
        writeFileSync(f + '.progress', JSON.stringify({ ...p, finished: { ...p.finished, mtime_ms: statSync(f).mtimeMs } }));
      }
      gc();
      expect([...read, begun].map(existsSync)).toEqual([false, false, true]);
    }, 60_000);

    test('doctor counts the kept files, says why and prints the paid command; it is quiet once they are read or discarded', async () => {
      oldBuild('a.txt', session(slash('note', SAID), slash('todo', 'Call Bob Example on Friday.')), { days: 3 });
      const check = await doctor();
      expect(check.status).toBe('warn');
      expect(check.details?.corpus_dropped_commands).toEqual({ files: 1, messages: 2, unchecked: 0 });
      expect(check.message).toContain('1 session file(s) hold 2 message(s) typed after a slash command');
      expect(check.message).toContain('gbrain sweep --read-dropped-commands');
      expect(check.message).toContain('kept past the corpus retention');
      expect((check as { fix?: unknown }).fix).toMatchObject({ argv: ['gbrain', 'sweep', '--read-dropped-commands', '--apply'], consent: ['paid'] });
      expect(sent).toEqual([]);
      await cli('--discard-dropped-commands', '--apply');
      const after = await doctor();
      expect([after.status, after.details?.corpus_dropped_commands]).toEqual(['ok', undefined]);
    });

    test('in a folder the user chose, doctor counts such files without calling them kept, and the command reads them', async () => {
      dir = join(home, 'my-notes');
      mkdirSync(dir);
      await engine.setConfig('dream.synthesize.session_corpus_dir', dir);
      const file = oldBuild('a.txt', session(slash('note', SAID)));
      const check = await doctor();
      expect(check.details?.corpus_dropped_commands).toEqual({ files: 1, messages: 1, unchecked: 0 });
      expect(check.message).toContain('gbrain sweep --read-dropped-commands');
      expect(check.message).not.toContain('kept past the corpus retention');
      expect((await cli('--read-dropped-commands', '--apply')).json.outcome).toMatchObject({ turns: 1, facts_inserted: 1, left: [] });
      expect(existsSync(file)).toBe(true);
    });

    test('the conversation archive page of the same session holds the dropped text, but saves no fact from it', async () => {
      const root = join(home, 'projects');
      mkdirSync(join(root, 'p1'), { recursive: true });
      const transcript = join(root, 'p1', 'a1b2c3d4-0000-4000-8000-000000000001.jsonl');
      const rec = (type: 'user' | 'assistant', content: unknown, at: string) => JSON.stringify({ type, uuid: randomUUID(), sessionId: 'a1b2c3d4-0000-4000-8000-000000000001', cwd: '/work/example', timestamp: at, message: { role: type, content } });
      writeFileSync(transcript, [
        rec('user', slash('note', SAID), '2026-12-10T10:00:00.000Z'),
        rec('assistant', [{ type: 'text', text: 'I will check the schedule next.' }], '2026-12-10T10:00:05.000Z'),
      ].join('\n') + '\n');
      oldBuild('a.txt', toCorpusText(parseTranscript(transcript).turns));

      await engine.setConfig('brain.audience', 'personal');
      await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
      await setArchiveEnabled(engine, true);
      await inHome(() => runTranscriptArchive(engine, { mode: 'backfill', from: '2026-12-10', to: '2026-12-10', readers: [fileReader({ format: 'claude-code', root, extension: '.jsonl' })], now: new Date('2026-12-15T00:00:00Z') }));
      expect((await archivedPages(engine)).some((p) => p.body.includes(SAID))).toBe(true);
      expect(await facts()).toEqual([]);
      expect((await cli('--read-dropped-commands')).json.turns).toBe(1);
    }, 120_000);
  });
}
