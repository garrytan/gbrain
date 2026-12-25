/**
 * #12714: Claude Code and Codex write a resumed session to a new file that carries the id of the session it continues.
 * `transcripts ingest` keyed both files on that id, so each run overwrote one page with the other file's text. Each
 * file now has its own page, keyed by the file's own id, in either order; a re-run leaves both unchanged; status
 * counts a resumed file as imported only once its own page exists; the conversation archive still reads the files as
 * one conversation. PGLite, and Postgres with DATABASE_URL; synthetic sessions only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { fileArchiveReaders } from '../src/core/transcripts/archive-readers.ts';
import { buildStatusRows, discoverTranscriptFiles, indexImportedSessions } from '../src/core/transcripts/discover.ts';
import type { HarnessRoot } from '../src/core/transcripts/detect.ts';
import { runTranscriptsIngest } from '../src/core/transcripts/ingest.ts';
import { applyCodexRecovery, planCodexRecovery } from '../src/core/transcripts/recover.ts';
import { testBackends } from './helpers/test-backends.ts';
import { openTranscriptEngine } from './helpers/transcript-archive.ts';

const PARENT = '3f1b2c4d-0000-4000-8000-00000000000a';
const RESUMED = '7a9e8d6c-0000-4000-8000-00000000000b';
const THREAD = '0199aaaa-0000-7000-8000-00000000000c';
const ROLLOUT = '0199bbbb-0000-7000-8000-00000000000d';
const line = (o: unknown) => JSON.stringify(o) + '\n';
const claude = (sessionId: string, n: number, role: 'user' | 'assistant', text: string) => line({
  type: role, sessionId, uuid: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, parentUuid: null, isSidechain: false,
  timestamp: `2026-11-09T09:0${n}:00.000Z`, message: { role, content: role === 'user' ? text : [{ type: 'text', text }] },
});
const codex = (day: string, user: string | null, assistant: string) =>
  line({ timestamp: `${day}T08:00:00.000Z`, type: 'session_meta', payload: { id: THREAD, timestamp: `${day}T08:00:00.000Z`, cwd: '/home/alice-example/project', cli_version: '0.160.0', source: 'cli' } })
  + (user ? line({ timestamp: `${day}T08:01:00.000Z`, type: 'event_msg', payload: { type: 'user_message', message: user } }) : '')
  + line({ timestamp: `${day}T08:02:00.000Z`, type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: assistant }] } });

for (const backend of testBackends()) describe(`[${backend}] a resumed session written to a new file`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let reset: () => Promise<void>;
  let base: string;
  let claudeRoot: string;
  let codexRoot: string;
  let parentFile: string;
  let resumedFile: string;
  let firstRollout: string;
  let resumedRollout: string;

  beforeAll(async () => { ({ engine, close, reset } = await openTranscriptEngine(backend)); }, 180_000);
  afterAll(async () => { await close?.(); }, 120_000);
  beforeEach(async () => {
    await reset();
    base = mkdtempSync(join(tmpdir(), 'gbrain-resumed-'));
    claudeRoot = join(base, 'claude', 'projects');
    codexRoot = join(base, 'codex', 'sessions');
    parentFile = join(claudeRoot, 'proj', PARENT + '.jsonl');
    resumedFile = join(claudeRoot, 'proj', RESUMED + '.jsonl');
    firstRollout = join(codexRoot, '2026', '11', '09', `rollout-2026-11-09T08-00-00-${THREAD}.jsonl`);
    resumedRollout = join(codexRoot, '2026', '11', '10', `rollout-2026-11-10T08-00-00-${THREAD}_${ROLLOUT}.jsonl`);
    for (const f of [parentFile, firstRollout, resumedRollout]) mkdirSync(dirname(f), { recursive: true });
    const copied = claude(PARENT, 3, 'user', 'parent question two') + claude(PARENT, 4, 'assistant', 'parent answer two');
    writeFileSync(parentFile, claude(PARENT, 1, 'user', 'parent question one') + claude(PARENT, 2, 'assistant', 'parent answer one') + copied);
    writeFileSync(resumedFile, copied + claude(RESUMED, 5, 'user', 'question after the resume') + claude(RESUMED, 6, 'assistant', 'answer after the resume'));
    writeFileSync(firstRollout, codex('2026-11-09', 'rollout question before', 'rollout answer before'));
    writeFileSync(resumedRollout, codex('2026-11-10', 'rollout question after', 'rollout answer after'));
    return () => rmSync(base, { recursive: true, force: true });
  });

  const roots = (): HarnessRoot[] => [{ format: 'claude-code', root: claudeRoot, extension: '.jsonl' }, { format: 'codex', root: codexRoot, extension: '.jsonl' }];
  const ingest = (paths: string[]) => runTranscriptsIngest(engine, { paths, sourceId: 'default' });
  const pages = async () => new Map((await engine.executeRaw<{ id: string; body: string }>(
    "SELECT frontmatter->'transcript_import'->>'session_id' AS id, compiled_truth AS body FROM pages WHERE type = 'conversation' AND deleted_at IS NULL")).map(r => [r.id, r.body]));

  for (const order of ['parent first', 'resumed first'] as const) {
    test(`Claude Code: both files keep their own page (${order}) and a re-run changes nothing`, async () => {
      const paths = order === 'parent first' ? [parentFile, resumedFile] : [resumedFile, parentFile];
      expect((await ingest(paths)).pages).toMatchObject({ imported: 2, errored: 0 });
      const stored = await pages();
      expect([...stored.keys()].sort()).toEqual([PARENT, RESUMED]);
      expect(stored.get(PARENT)).toContain('parent question one');
      expect(stored.get(PARENT)).not.toContain('question after the resume');
      expect(stored.get(RESUMED)).toContain('question after the resume');
      expect((await ingest(paths)).pages).toMatchObject({ imported: 0, skipped: 2 });
    }, 120_000);

    test(`Codex: both rollouts keep their own page (${order}) and a re-run changes nothing`, async () => {
      const paths = order === 'parent first' ? [firstRollout, resumedRollout] : [resumedRollout, firstRollout];
      expect((await ingest(paths)).pages).toMatchObject({ imported: 2, errored: 0 });
      const stored = await pages();
      expect([...stored.keys()].sort()).toEqual([THREAD, ROLLOUT].sort());
      expect(stored.get(THREAD)).toContain('rollout question before');
      expect(stored.get(ROLLOUT)).toContain('rollout question after');
      expect((await ingest(paths)).pages).toMatchObject({ imported: 0, skipped: 2 });
    }, 120_000);
  }

  test('status lists a resumed file as not yet imported until its own page exists', async () => {
    const gap = async () => Object.fromEntries(buildStatusRows(discoverTranscriptFiles(roots()), await indexImportedSessions(engine, 'default'), roots())
      .filter(r => r.found > 0).map(r => [r.format, r.gapFiles]));
    await ingest([parentFile, firstRollout]);
    expect(await gap()).toEqual({ 'claude-code': 1, codex: 1 });
    await ingest([resumedFile, resumedRollout]);
    expect(await gap()).toEqual({ 'claude-code': 0, codex: 0 });
  }, 120_000);

  test('Codex recovery restores a resumed rollout from that rollout, not from the first one', async () => {
    writeFileSync(resumedRollout, codex('2026-11-10', null, 'rollout answer after'));
    await ingest([firstRollout, resumedRollout]);
    writeFileSync(resumedRollout, codex('2026-11-10', 'a user turn the earlier parser missed', 'rollout answer after'));
    const plan = await planCodexRecovery(engine, { sourceId: 'default', rolloutPaths: [firstRollout, resumedRollout] });
    expect(plan.recoverable.map(r => [r.session_id, r.rollout_path])).toEqual([[ROLLOUT, resumedRollout]]);
    await applyCodexRecovery(engine, plan);
    expect((await pages()).get(ROLLOUT)).toContain('a user turn the earlier parser missed');
  }, 120_000);

  test('a Claude Code file not named after a session keeps the id its records carry', async () => {
    const copy = join(claudeRoot, 'proj', 'exported-session.jsonl');
    writeFileSync(copy, claude(PARENT, 1, 'user', 'an exported copy'));
    await ingest([copy]);
    expect([...(await pages()).keys()]).toEqual([PARENT]);
  }, 120_000);

  test('the conversation archive still reads the files as one conversation, each message once', async () => {
    for (const [harness, root] of [['claude-code', roots()[0]!], ['codex', roots()[1]!]] as const) {
      const reader = fileArchiveReaders([root]).find(r => r.harness === harness)!;
      const found = [];
      for await (const entry of reader.scan!({ dayOf: ts => ts.slice(0, 10) })) found.push(entry);
      expect(found.map(e => e.conversationKey)).toEqual([harness === 'codex' ? THREAD : PARENT]);
      expect((await found[0]!.load())!.session.messages).toHaveLength(harness === 'codex' ? 4 : 6);
    }
  });
});
