/**
 * A message the person sends while Claude Code is mid-turn is recorded as a `queued_command` attachment line, never as
 * a `user` line, and the import reader skipped it: the session page and the conversation archive lost the person's
 * words and kept the reply they caused. Pinned here: the reader takes a person's queued prompt (a string, or blocks
 * with an image; with or without an origin, as older versions wrote it) as a user turn in file order with the line's
 * time, and leaves out task notifications, other origins, relayed wrappers and sidechain lines; the session stays the
 * owner's own; ingest and the archive write the message, and a day archived before is completed on the next pass.
 * PGLite, and Postgres with DATABASE_URL; synthetic sessions only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { parseClaudeSessionFile } from '../src/core/transcripts/claude-code-jsonl.ts';
import { claudeCodeAdapter } from '../src/core/transcripts/claude-code.ts';
import { runTranscriptsIngest } from '../src/core/transcripts/ingest.ts';
import { ARCHIVE_TIMEZONE_KEY, runTranscriptArchive, setArchiveEnabled } from '../src/core/transcripts/archive.ts';
import { fileArchiveReaders } from '../src/core/transcripts/archive-readers.ts';
import { resetPgliteState, truncateCascade } from './helpers/reset-pglite.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { archivedPages } from './helpers/transcript-archive.ts';

const SID = '5d2e7c1a-9b3f-4e8d-a6c2-1f0e9d8c7b6a';
const envelope = { isSidechain: false, userType: 'external', cwd: '/home/alice-example/project', sessionId: SID, version: '2.1.293' };
const line = (o: Record<string, unknown>) => JSON.stringify(o) + '\n';
const queued = (uuid: string, timestamp: string, attachment: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  line({ ...envelope, parentUuid: null, type: 'attachment', attachment: { type: 'queued_command', ...attachment }, uuid, timestamp, ...extra });

// Typed while the clone ran: the enqueue, the tool result, then the attachment line stamped with the enqueue time.
const MID_TURN = queued('q1', '2026-11-10T09:00:20.000Z', { prompt: 'Use the staging branch, not main', commandMode: 'prompt', origin: { kind: 'human' } });
const SESSION = [
  line({ type: 'queue-operation', operation: 'enqueue', timestamp: '2026-11-10T09:00:00.000Z', sessionId: SID, content: 'Clone the repo and run the tests' }),
  line({ type: 'queue-operation', operation: 'dequeue', timestamp: '2026-11-10T09:00:00.010Z', sessionId: SID }),
  line({ ...envelope, parentUuid: null, entrypoint: 'cli', type: 'user', message: { role: 'user', content: 'Clone the repo and run the tests' }, uuid: 'u1', timestamp: '2026-11-10T09:00:00.020Z' }),
  line({ ...envelope, parentUuid: 'u1', type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'git clone https://example.invalid/repo.git' } }] }, uuid: 'a1', timestamp: '2026-11-10T09:00:05.000Z' }),
  line({ type: 'queue-operation', operation: 'enqueue', timestamp: '2026-11-10T09:00:20.000Z', sessionId: SID, content: 'Use the staging branch, not main' }),
  line({ ...envelope, parentUuid: 'a1', entrypoint: 'cli', type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'Cloned' }] }, uuid: 'r1', timestamp: '2026-11-10T09:00:30.000Z' }),
  line({ type: 'queue-operation', operation: 'remove', reason: 'absorbed_mid_turn', timestamp: '2026-11-10T09:00:30.100Z', sessionId: SID }),
  MID_TURN,
  line({ ...envelope, parentUuid: 'q1', type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Switching to the staging branch.' }] }, uuid: 'a2', timestamp: '2026-11-10T09:00:35.000Z' }),
];

describe('Claude Code: messages sent while a turn runs', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'gbrain-queued-'));
    return () => rmSync(dir, { recursive: true, force: true });
  });
  const write = (lines: string[]) => {
    const path = join(dir, SID + '.jsonl');
    writeFileSync(path, lines.join(''));
    return path;
  };

  test("the import reader takes the person's queued prompts as user turns, in file order, with the line's time", async () => {
    const path = write([
      ...SESSION,
      queued('q2', '2026-11-10T09:01:00.000Z', { prompt: 'and keep the old config', commandMode: 'prompt' }),
      queued('q3', '2026-11-10T09:01:10.000Z', { prompt: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } }, { type: 'text', text: 'this error on the staging page' }], commandMode: 'prompt', origin: { kind: 'human' } }),
      queued('q4', '2026-11-10T09:01:20.000Z', { prompt: '<task-notification>build finished</task-notification>', commandMode: 'task-notification' }),
      queued('q5', '2026-11-10T09:01:30.000Z', { prompt: 'status update from another session', commandMode: 'prompt', origin: { kind: 'peer' } }),
      queued('q6', '2026-11-10T09:01:40.000Z', { prompt: '<task-notification>tests passed</task-notification>', commandMode: 'prompt' }),
      queued('q7', '2026-11-10T09:01:50.000Z', { prompt: 'a subagent line', commandMode: 'prompt', origin: { kind: 'human' } }, { isSidechain: true }),
    ]);
    const expected: Array<{ role: 'user' | 'assistant'; text: string; timestamp: string }> = [
      { role: 'user', text: 'Clone the repo and run the tests', timestamp: '2026-11-10T09:00:00.020Z' },
      { role: 'assistant', text: '[tool: Bash]', timestamp: '2026-11-10T09:00:05.000Z' },
      { role: 'user', text: '[tool result]', timestamp: '2026-11-10T09:00:30.000Z' },
      { role: 'user', text: 'Use the staging branch, not main', timestamp: '2026-11-10T09:00:20.000Z' },
      { role: 'assistant', text: 'Switching to the staging branch.', timestamp: '2026-11-10T09:00:35.000Z' },
      { role: 'user', text: 'and keep the old config', timestamp: '2026-11-10T09:01:00.000Z' },
      { role: 'user', text: '[image]\nthis error on the staging page', timestamp: '2026-11-10T09:01:10.000Z' },
    ];
    expect(parseClaudeSessionFile(path).turns).toEqual(expected);
    const parsed = await claudeCodeAdapter.parse(path).next();
    expect(parsed.done).toBe(false);
    if (parsed.done) return;
    expect(parsed.value.messages.map(({ role, text }) => ({ role, text }))).toEqual(expected.map(({ role, text }) => ({ role, text })));
    expect(parsed.value.meta.ownerBasis).toBe('session_user');
  });

  test("a queued prompt does not change whose session it is, and an SDK session's stays speaker-unknown", async () => {
    const cli = parseClaudeSessionFile(write([...SESSION.slice(0, 7), queued('q1', '2026-11-10T09:00:20.000Z', { prompt: 'Use the staging branch, not main', commandMode: 'prompt', origin: { kind: 'human' } }, { entrypoint: 'cli' })]));
    expect(cli.interactive).toBe(true);
    const sdk = parseClaudeSessionFile(write(SESSION.map(l => l.replace('"entrypoint":"cli"', '"entrypoint":"sdk-ts"'))));
    expect(sdk.interactive).toBe(false);
    expect(sdk.turns.some(t => t.text === 'Use the staging branch, not main')).toBe(true);
  });
});

for (const backend of testBackends()) describe(`[${backend}] a message sent mid-turn reaches the session page and the archive`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let reset: () => Promise<void>;
  let home: string;
  let root: string;
  let file: string;
  const sessionPages = async () => engine.executeRaw<{ body: string }>(
    "SELECT compiled_truth AS body FROM pages WHERE type = 'conversation' AND deleted_at IS NULL AND source_id = 'default' AND slug LIKE 'conversations/sessions/%'");
  const archive = async (now: string) => {
    const readers = fileArchiveReaders([{ format: 'claude-code', root, extension: '.jsonl' }])
      .filter(r => r.harness === 'claude-code').filter(r => !r.name.includes('gateway'));
    return runTranscriptArchive(engine, { mode: 'run', now: new Date(now), readers });
  };
  const days = async () => (await archivedPages(engine)).filter(p => p.slug.startsWith('conversations/claude-code/'));

  beforeAll(async () => {
    if (backend === 'postgres') {
      ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      reset = async () => {
        await truncateCascade(engine, ['sources']);
        await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('default', 'default', '{"federated": true}'::jsonb) ON CONFLICT (id) DO NOTHING`);
        await engine.executeRaw(`DELETE FROM config WHERE key LIKE 'transcripts.archive.%'`);
      };
    } else {
      const pg = new PGLiteEngine();
      await pg.connect({ engine: 'pglite' } as never);
      await pg.initSchema();
      engine = pg;
      close = () => pg.disconnect();
      reset = () => resetPgliteState(pg);
    }
  }, 180_000);

  afterAll(async () => { await close?.(); }, 120_000);

  beforeEach(async () => {
    await reset();
    home = mkdtempSync(join(tmpdir(), 'gbrain-queued-db-'));
    root = join(home, 'claude-projects');
    mkdirSync(join(root, '-home-alice-example-project'), { recursive: true });
    file = join(root, '-home-alice-example-project', SID + '.jsonl');
    writeFileSync(file, SESSION.join(''));
    return () => rmSync(home, { recursive: true, force: true });
  });

  test('transcripts ingest writes the message on the session page, before the reply it caused', async () => {
    const result = await runTranscriptsIngest(engine, { paths: [file], sourceId: 'default' });
    expect(result.pages.imported).toBe(1);
    const [page] = await sessionPages();
    expect(page!.body).toContain('Use the staging branch, not main');
    expect(page!.body.indexOf('Use the staging branch, not main')).toBeLessThan(page!.body.indexOf('Switching to the staging branch.'));
  }, 120_000);

  test('the archive writes the message, and a day archived without it is completed on the next pass', async () => {
    await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
    await setArchiveEnabled(engine, true);
    writeFileSync(file, SESSION.filter(l => l !== MID_TURN).join(''));
    expect((await archive('2026-11-10T09:00:40Z')).errors).toEqual([]);
    expect((await days()).map(d => d.body).join('\n')).not.toContain('Use the staging branch, not main');
    writeFileSync(file, SESSION.join(''));
    const second = await archive('2026-11-10T12:00:00Z');
    expect(second.errors).toEqual([]);
    expect(second.days.filter(d => d.harness === 'claude-code').map(d => d.status)).toEqual(['written']);
    const [day] = await days();
    expect(day!.body).toContain('Use the staging branch, not main');
    expect(day!.body).toContain('Switching to the staging branch.');
  }, 120_000);
});
