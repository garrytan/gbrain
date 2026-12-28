import { afterEach, beforeAll, afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';
import { detectAdapter, harnessRoots, transcriptAdapters } from '../src/core/transcripts/detect.ts';
import { buildStatusRows, discoverTranscriptFiles, indexImportedSessions } from '../src/core/transcripts/discover.ts';
import { runTranscriptsIngest } from '../src/core/transcripts/ingest.ts';
import { fileArchiveReaders } from '../src/core/transcripts/archive-readers.ts';
import { adoptLegacyArchive, ARCHIVE_TIMEZONE_KEY, runTranscriptArchive, setArchiveEnabled } from '../src/core/transcripts/archive.ts';
import { geminiCliAdapter, geminiConfigRoot, geminiTmpRoot, isGeminiCliSessionFile } from '../src/core/transcripts/gemini-cli.ts';
import type { FileDiagnostics, ParsedSession } from '../src/core/transcripts/types.ts';

let dirs: string[] = [];
function makeTmp(prefix = 'gb-gemini-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

async function drain(gen: AsyncGenerator<ParsedSession, FileDiagnostics>) {
  const sessions: ParsedSession[] = [];
  let r = await gen.next();
  while (!r.done) {
    sessions.push(r.value);
    r = await gen.next();
  }
  return { sessions, diag: r.value };
}

describe('GST-5928: Gemini CLI transcript adapter & discovery', () => {
  test('geminiConfigRoot & harnessRoots honor GEMINI_CONFIG_DIR > GEMINI_CLI_HOME > HOME', () => {
    withEnv({ GEMINI_CONFIG_DIR: '/custom/gemini-cfg', GEMINI_CLI_HOME: '/ignored/home' }, () => {
      expect(geminiConfigRoot(process.env)).toBe('/custom/gemini-cfg');
      expect(geminiTmpRoot(process.env)).toBe('/custom/gemini-cfg/tmp');
      const root = harnessRoots().find((r) => r.format === 'gemini-cli');
      expect(root?.root).toBe('/custom/gemini-cfg/tmp');
    });
    withEnv({ GEMINI_CONFIG_DIR: '', GEMINI_CLI_HOME: '/alt/cli-home' }, () => {
      expect(geminiConfigRoot(process.env)).toBe('/alt/cli-home/.gemini');
      expect(geminiTmpRoot(process.env)).toBe('/alt/cli-home/.gemini/tmp');
    });
    expect(transcriptAdapters().some((a) => a.format === 'gemini-cli')).toBe(true);
  });

  test('discovers JSONL, legacy JSON, and subagent sessions under ~/.gemini/tmp while enforcing path & symlink confinement', () => {
    const base = makeTmp();
    const geminiRoot = join(base, '.gemini');
    const tmpRoot = join(geminiRoot, 'tmp');
    const chatsDir = join(tmpRoot, 'proj-acme', 'chats');
    const subDir = join(chatsDir, 'parent-001');
    const deepDir = join(subDir, 'too-deep');
    const hiddenDir = join(tmpRoot, '.hidden', 'chats');
    const outsideDir = join(base, 'outside');
    mkdirSync(deepDir, { recursive: true });
    mkdirSync(hiddenDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    mkdirSync(join(tmpRoot, 'proj-acme', 'checkpoints'), { recursive: true });

    const jsonlFile = join(chatsDir, 'session-2026-12-08T10-00-aaa11111.jsonl');
    const jsonFile = join(chatsDir, 'session-2026-12-08T09-00-bbb22222.json');
    const subFile = join(subDir, 'sub-ccc33333.jsonl');
    const deepFile = join(deepDir, 'ignored.jsonl');
    const hiddenFile = join(hiddenDir, 'session-hidden.jsonl');
    const sidecarFile = join(tmpRoot, 'proj-acme', 'logs.json');
    const checkpointFile = join(tmpRoot, 'proj-acme', 'checkpoints', 'cp.json');
    const outsideFile = join(outsideDir, 'secret.jsonl');
    const symlinkFile = join(chatsDir, 'session-link.jsonl');

    for (const f of [jsonlFile, jsonFile, subFile, deepFile, hiddenFile, sidecarFile, checkpointFile, outsideFile]) {
      writeFileSync(f, '{}\n');
    }
    symlinkSync(outsideFile, symlinkFile);
    symlinkSync(outsideDir, join(tmpRoot, 'proj-link'));

    expect(isGeminiCliSessionFile(jsonlFile, tmpRoot)).toBe(true);
    expect(isGeminiCliSessionFile(jsonFile, tmpRoot)).toBe(true);
    expect(isGeminiCliSessionFile(subFile, tmpRoot)).toBe(true);
    expect(isGeminiCliSessionFile(deepFile, tmpRoot)).toBe(false);
    expect(isGeminiCliSessionFile(sidecarFile, tmpRoot)).toBe(false);
    expect(isGeminiCliSessionFile(checkpointFile, tmpRoot)).toBe(false);
    expect(isGeminiCliSessionFile(hiddenFile, tmpRoot)).toBe(false);

    const found = discoverTranscriptFiles([{ format: 'gemini-cli', root: tmpRoot, extension: '.jsonl', extensions: ['.jsonl', '.json'] }]);
    expect(found.map((f) => f.path).sort()).toEqual([jsonFile, jsonlFile, subFile].sort());
  });

  test('parses streaming JSONL with $set, $patch, $rewindTo, thought filtering, displayContent, and truncated tail', async () => {
    const base = makeTmp();
    const geminiRoot = join(base, '.gemini');
    const projDir = join(geminiRoot, 'tmp', 'proj-acme');
    const chatsDir = join(projDir, 'chats');
    mkdirSync(chatsDir, { recursive: true });
    writeFileSync(join(projDir, '.project_root'), '/work/acme-example\n');

    const file = join(chatsDir, 'session-2026-12-08T10-00-abcd1234.jsonl');
    const lines = [
      JSON.stringify({ sessionId: 'abcd1234-1111-2222-3333-444455556666', projectHash: 'proj-acme', startTime: '2026-12-08T10:00:00.000Z' }),
      JSON.stringify({ id: 'm1', timestamp: '2026-12-08T10:00:01-08:00', type: 'user', content: [{ text: 'Check acme-example billing.' }] }),
      JSON.stringify({ id: 'm2', timestamp: '2026-12-08T10:00:05.000Z', type: 'gemini', content: [{ text: 'internal reasoning', thought: true }, { text: 'Initial answer.' }], toolCalls: [{ id: 't1', name: 'read_file' }] }),
      JSON.stringify({ id: 'm3', timestamp: '2026-12-08T10:00:06.000Z', type: 'info', content: 'Compacted context' }),
      JSON.stringify({ id: 'm4', timestamp: '2026-12-08T10:00:07.000Z', type: 'gemini', content: [{ functionCall: { name: 'grep' } }] }),
      JSON.stringify({ $patch: { id: 'm2', content: [{ text: 'internal reasoning', thought: true }, { text: 'Patched answer for acme-example.' }] } }),
      JSON.stringify({ id: 'm5', timestamp: '2026-12-08T10:00:10.000Z', type: 'user', content: '', displayContent: 'Second turn via displayContent.' }),
      JSON.stringify({ id: 'm6', timestamp: '2026-12-08T10:00:12.000Z', type: 'user', content: 'Will be rewound.' }),
      JSON.stringify({ $rewindTo: 'm6' }),
      JSON.stringify({ $patch: { removeIds: ['m3'] } }),
      JSON.stringify({ $set: { lastUpdated: '2026-12-08T10:01:00.000Z' } }),
      '{"id":"m7","truncated":',
    ];
    writeFileSync(file, lines.join('\n'));

    const detected = detectAdapter(file);
    expect(detected.ok).toBe(true);
    if (detected.ok) expect(detected.adapter.format).toBe('gemini-cli');

    const { sessions, diag } = await drain(geminiCliAdapter.parse(file));
    expect(diag.sessions).toBe(1);
    expect(diag.skippedLines).toBe(1);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.meta.harness).toBe('gemini-cli');
    expect(sessions[0]!.meta.sessionId).toBe('abcd1234-1111-2222-3333-444455556666');
    expect(sessions[0]!.meta.cwd).toBe('/work/acme-example');
    expect(sessions[0]!.meta.ownerBasis).toBe('session_user');
    expect(sessions[0]!.messages).toEqual([
      { role: 'user', timestamp: '2026-12-08T18:00:01.000Z', text: 'Check acme-example billing.' },
      { role: 'assistant', timestamp: '2026-12-08T10:00:05.000Z', text: 'Patched answer for acme-example.' },
      { role: 'user', timestamp: '2026-12-08T10:00:10.000Z', text: 'Second turn via displayContent.' },
    ]);
  });

  test('parses legacy single-JSON format, resolves projects.json, and blocks symlinked .project_root escapes', async () => {
    const base = makeTmp();
    const geminiRoot = join(base, '.gemini');
    const projDir = join(geminiRoot, 'tmp', 'proj-widget');
    const chatsDir = join(projDir, 'chats');
    const outside = join(base, 'outside.txt');
    mkdirSync(chatsDir, { recursive: true });
    writeFileSync(outside, '/etc/escape\n');
    symlinkSync(outside, join(projDir, '.project_root'));
    writeFileSync(join(geminiRoot, 'projects.json'), JSON.stringify({ projects: { '/work/widget-co': 'proj-widget' } }));

    const file = join(chatsDir, 'session-2026-12-08T11-00-ef123456.json');
    writeFileSync(file, JSON.stringify({
      sessionId: 'ef123456-aaaa-bbbb-cccc-ddddeeeeffff',
      projectHash: 'proj-widget',
      startTime: '2026-12-08T11:00:00.000Z',
      lastUpdated: '2026-12-08T11:05:00.000Z',
      messages: [
        { id: 'u1', timestamp: '2026-12-08T11:00:01.000Z', type: 'user', content: 'Summarize widget-co roadmap.' },
        { id: 'g1', timestamp: '2026-12-08T11:00:09.000Z', type: 'gemini', content: 'Milestone 1 ships next week.' },
      ],
    }));

    const detected = detectAdapter(file);
    expect(detected.ok).toBe(true);
    if (detected.ok) expect(detected.adapter.format).toBe('gemini-cli');

    const { sessions, diag } = await drain(geminiCliAdapter.parse(file));
    expect(diag.sessions).toBe(1);
    expect(sessions[0]!.meta.cwd).toBe('/work/widget-co');
    expect(sessions[0]!.messages).toHaveLength(2);
    expect(sessions[0]!.messages[1]!.text).toBe('Milestone 1 ships next week.');
  });

  test('gracefully skips malformed files, marks thought/tool-only turns expectedEmpty, and throws on symlink/over-cap/symlinked-root', async () => {
    const base = makeTmp();
    const badJson = join(base, 'session-bad.json');
    const badJsonl = join(base, 'session-bad.jsonl');
    const thoughtOnly = join(base, 'session-thought.jsonl');
    const target = join(base, 'real.jsonl');
    const link = join(base, 'link.jsonl');
    writeFileSync(badJson, '{not valid json');
    writeFileSync(badJsonl, 'not json at all\n{{{');
    writeFileSync(thoughtOnly, [
      JSON.stringify({ sessionId: 's-thought', projectHash: 'p1', startTime: '2026-12-08T10:00:00.000Z' }),
      JSON.stringify({ id: 'g1', timestamp: '2026-12-08T10:00:01.000Z', type: 'gemini', content: [{ text: 'hidden', thought: true }, { functionCall: { name: 'search', args: {} } }] }),
    ].join('\n'));
    writeFileSync(target, JSON.stringify({ sessionId: 's1', startTime: '2026-12-08T10:00:00.000Z' }) + '\n');
    symlinkSync(target, link);

    expect(detectAdapter(link)).toMatchObject({ ok: false, reason: 'symlink' });
    const r1 = await drain(geminiCliAdapter.parse(badJson));
    expect(r1.sessions).toEqual([]);
    expect(r1.diag.sessions).toBe(0);
    const r2 = await drain(geminiCliAdapter.parse(badJsonl));
    expect(r2.sessions).toEqual([]);
    expect(r2.diag.skippedLines).toBe(2);
    const rThought = await drain(geminiCliAdapter.parse(thoughtOnly));
    expect(rThought.sessions).toEqual([]);
    expect(rThought.diag.expectedEmpty).toBe(true);
    await expect(drain(geminiCliAdapter.parse(link))).rejects.toThrow(/symlink/);
    await expect(drain(geminiCliAdapter.parse(target, { maxBytes: 10 }))).rejects.toThrow(/byte cap/);

    // Symlinked tmp root is refused by both discovery and direct parse.
    const outside = makeTmp('gb-gem-out-');
    const outsideChats = join(outside, 'proj', 'chats');
    mkdirSync(outsideChats, { recursive: true });
    const outsideSession = join(outsideChats, 'session-2026-12-08T10-00-aaaa1111.jsonl');
    writeFileSync(outsideSession, JSON.stringify({ sessionId: 'aaaa1111', startTime: '2026-12-08T10:00:00.000Z' }) + '\n');
    const gemHome = join(base, '.gemini');
    mkdirSync(gemHome, { recursive: true });
    const linkedTmp = join(gemHome, 'tmp');
    symlinkSync(outside, linkedTmp);
    const roots = [{ format: 'gemini-cli' as const, root: linkedTmp, extension: '.jsonl' as const, extensions: ['.jsonl', '.json'] }];
    expect(discoverTranscriptFiles(roots)).toEqual([]);
    await expect(drain(geminiCliAdapter.parse(join(linkedTmp, 'proj', 'chats', 'session-2026-12-08T10-00-aaaa1111.jsonl')))).rejects.toThrow(/symlink/);

    // Non-gemini harnesses (e.g. symlinked ~/.codex/sessions) still follow symlinked roots as before.
    const codexReal = makeTmp('gb-codex-real-');
    mkdirSync(join(codexReal, '2026', '12', '08'), { recursive: true });
    writeFileSync(join(codexReal, '2026', '12', '08', 'rollout-abc.jsonl'), JSON.stringify({ type: 'session_meta', timestamp: '2026-12-08T10:00:00Z', payload: { id: 'abc' } }) + '\n');
    const codexLink = join(base, 'codex-sessions-link');
    symlinkSync(codexReal, codexLink);
    const codexFiles = discoverTranscriptFiles([{ format: 'codex', root: codexLink, extension: '.jsonl' }]);
    expect(codexFiles).toHaveLength(1);
  });

  test('does not misclassify Claude Code, Codex, ChatGPT export, or Claude.ai export files', () => {
    const base = makeTmp();
    const claudeFile = join(base, 'c.jsonl');
    const codexFile = join(base, 'x.jsonl');
    const chatgptFile = join(base, 'chatgpt.json');
    const claudeExpFile = join(base, 'claude-exp.json');
    writeFileSync(claudeFile, JSON.stringify({ type: 'user', uuid: 'u1', parentUuid: null, sessionId: 's1', message: { role: 'user', content: 'hi' }, timestamp: '2026-12-08T00:00:00Z' }) + '\n');
    writeFileSync(codexFile, JSON.stringify({ type: 'session_meta', timestamp: '2026-12-08T00:00:00Z', payload: { id: 'c1' } }) + '\n');
    writeFileSync(chatgptFile, JSON.stringify([{ id: 't1', title: 'Hi', current_node: 'n1', mapping: {} }]));
    writeFileSync(claudeExpFile, JSON.stringify([{ uuid: 'e1', name: 'Hi', chat_messages: [] }]));

    expect(detectAdapter(claudeFile)).toMatchObject({ ok: true, adapter: { format: 'claude-code' } });
    expect(detectAdapter(codexFile)).toMatchObject({ ok: true, adapter: { format: 'codex' } });
    expect(detectAdapter(chatgptFile)).toMatchObject({ ok: true, adapter: { format: 'chatgpt' } });
    expect(detectAdapter(claudeExpFile)).toMatchObject({ ok: true, adapter: { format: 'claude-export' } });
  });
});

describe('GST-5928: Gemini CLI end-to-end ingest & archive on PGLite', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  });
  afterAll(async () => { await engine.disconnect(); });

  test('ingests and archives Gemini CLI sessions and clears status gap', async () => {
    await resetPgliteState(engine);
    const base = makeTmp();
    const tmpRoot = join(base, '.gemini', 'tmp');
    const chatsDir = join(tmpRoot, 'proj-alpha', 'chats');
    mkdirSync(chatsDir, { recursive: true });
    const file = join(chatsDir, 'session-2026-12-08T12-00-deadbeef.jsonl');
    writeFileSync(file, [
      JSON.stringify({ sessionId: 'deadbeef-0000-4000-8000-000000000001', projectHash: 'proj-alpha', startTime: '2026-12-08T12:00:00.000Z' }),
      JSON.stringify({ id: 'u1', timestamp: '2026-12-08T12:00:01.000Z', type: 'user', content: 'Remember alice-example joined fund-a.' }),
      JSON.stringify({ id: 'g1', timestamp: '2026-12-08T12:00:05.000Z', type: 'gemini', content: 'Noted for alice-example at fund-a.' }),
    ].join('\n'));

    const roots = [{ format: 'gemini-cli' as const, root: tmpRoot, extension: '.jsonl' as const, extensions: ['.jsonl', '.json'] }];
    const discovered = discoverTranscriptFiles(roots);
    expect(discovered).toHaveLength(1);

    const ingestRes = await runTranscriptsIngest(engine, { paths: [file], sourceId: 'default' });
    expect(ingestRes.sessionsImported).toBe(1);

    // Add an unimported subagent chat under chats/<parentId>/<childId>.jsonl to verify gapFiles counts it separately.
    const subDir = join(chatsDir, 'deadbeef-0000-4000-8000-000000000001');
    mkdirSync(subDir, { recursive: true });
    const subFile = join(subDir, 'child-subagent-99.jsonl');
    writeFileSync(subFile, [
      JSON.stringify({ sessionId: 'child-subagent-99', kind: 'subagent', startTime: '2026-12-08T12:01:00.000Z' }),
      JSON.stringify({ id: 'u1', timestamp: '2026-12-08T12:01:01.000Z', type: 'user', content: 'Subagent task.' }),
    ].join('\n'));
    const discoveredWithSub = discoverTranscriptFiles(roots);
    expect(discoveredWithSub).toHaveLength(2);

    const imported = await indexImportedSessions(engine, 'default');
    const rows = buildStatusRows(discoveredWithSub, imported, roots);
    expect(rows).toEqual([{ format: 'gemini-cli', found: 2, importedSessions: 1, gapFiles: 1 }]);

    // Over-cap session fails ingest and holds cleanScan=false so --since last never skips it.
    const overCap = await runTranscriptsIngest(engine, { paths: [subFile], sourceId: 'default', maxBytes: 10 });
    expect(overCap.cleanScan).toBe(false);
    expect(overCap.files[0]?.error).toMatch(/byte cap/);

    await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
    await setArchiveEnabled(engine, true);
    const readers = fileArchiveReaders(roots).filter((r) => r.harness === 'gemini-cli');
    const archRes = await runTranscriptArchive(engine, { mode: 'run', readers, now: new Date('2026-12-08T13:00:00Z') });
    expect(archRes.written).toBe(2);
    expect(archRes.days.every((d) => d.harness === 'gemini-cli')).toBe(true);

    // Gemini CLI $rewindTo + new message updates the day archive instead of freezing in 'kept'.
    writeFileSync(file, [
      JSON.stringify({ sessionId: 'deadbeef-0000-4000-8000-000000000001', projectHash: 'proj-alpha', startTime: '2026-12-08T12:00:00.000Z' }),
      JSON.stringify({ id: 'u1', timestamp: '2026-12-08T12:00:01.000Z', type: 'user', content: 'Remember alice-example joined fund-a.' }),
      JSON.stringify({ id: 'g1', timestamp: '2026-12-08T12:00:05.000Z', type: 'gemini', content: 'Noted for alice-example at fund-a.' }),
      JSON.stringify({ $rewindTo: 'g1' }),
      JSON.stringify({ id: 'g2', timestamp: '2026-12-08T12:00:10.000Z', type: 'gemini', content: 'Updated note after rewind for widget-co.' }),
    ].join('\n'));
    const rewindArch = await runTranscriptArchive(engine, { mode: 'run', readers, now: new Date('2026-12-08T13:05:00Z') });
    expect(rewindArch.days.some((d) => d.status === 'written')).toBe(true);
    expect(rewindArch.days.some((d) => d.status === 'kept')).toBe(false);

    // Partial/corrupted Gemini JSONL (malformed line alongside $rewindTo) must NOT shrink the durable archive.
    writeFileSync(file, [
      JSON.stringify({ sessionId: 'deadbeef-0000-4000-8000-000000000001', projectHash: 'proj-alpha', startTime: '2026-12-08T12:00:00.000Z' }),
      JSON.stringify({ id: 'u1', timestamp: '2026-12-08T12:00:01.000Z', type: 'user', content: 'Remember alice-example joined fund-a.' }),
      '{corrupt truncated json line',
      JSON.stringify({ $rewindTo: 'g2' }),
    ].join('\n'));
    const corruptArch = await runTranscriptArchive(engine, { mode: 'run', readers, now: new Date('2026-12-08T13:10:00Z') });
    expect(corruptArch.days.some((d) => d.status === 'kept')).toBe(true);
    expect(corruptArch.days.some((d) => d.status === 'written')).toBe(false);

    const legacyDir = join(base, 'legacy-archive');
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(join(legacyDir, 'gemini-cli-2026-12-01.md'), '---\nharness: gemini-cli\n---\nLegacy note\n');
    const adopted = await adoptLegacyArchive(engine, { dir: legacyDir, apply: false });
    expect(adopted.by_harness).toEqual({ 'gemini-cli': 1 });
    expect(adopted.covered[0]!.harness).toBe('gemini-cli');
  }, 60_000);
});
