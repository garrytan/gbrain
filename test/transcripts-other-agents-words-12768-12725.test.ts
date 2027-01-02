/**
 * #12768 and #12725: words another agent wrote were saved as the brain owner's own.
 *   - Claude Code delivers an agent-team teammate's message as a user line with no `origin`, in a <teammate-message> or
 *     <agent-message> envelope. Neither the hook window nor the import reader may take it as the owner's.
 *   - Codex's app-server records `source: vscode` for every client, so a thread another program opened is told apart only
 *     by `session_meta.originator`.
 * A teammate's message is kept, under its own speaker label. A page imported before the fix is corrected by importing its
 * session again. The conversation archive leaves a day it saved before the fix as it is until it writes the day again anyway. PGLite, plus Postgres with DATABASE_URL. Synthetic sessions only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { readHeartbeatTail, runHook } from '../src/commands/hook.ts';
import { runExtractConversationFactsCore } from '../src/commands/extract-conversation-facts.ts';
import type { ExtractedFact } from '../src/core/facts/extract.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { addMember } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { readSpeakerOwners } from '../src/core/identity/speaker-owner.ts';
import { ARCHIVE_TIMEZONE_KEY, runTranscriptArchive, setArchiveEnabled } from '../src/core/transcripts/archive.ts';
import { runArchiveMaintenance } from '../src/core/transcripts/archive-maintenance.ts';
import { fileReader } from '../src/core/transcripts/archive-readers.ts';
import { claudeCodeAdapter } from '../src/core/transcripts/claude-code.ts';
import { parseClaudeSessionFile, parseTranscript } from '../src/core/transcripts/claude-code-jsonl.ts';
import { codexAdapter } from '../src/core/transcripts/codex.ts';
import { runTranscriptsIngest } from '../src/core/transcripts/ingest.ts';
import { PAGE_CEILING_FILL, redactSession, renderSessionParts } from '../src/core/transcripts/render.ts';
import type { ParsedSession, TranscriptAdapter } from '../src/core/transcripts/types.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { archivedPages, conversation, staticReader, type Turn } from './helpers/transcript-archive.ts';

setDefaultTimeout(120_000);

let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'gb-other-agents-')); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function jsonl(name: string, lines: unknown[]): string {
  const path = join(dir, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
  return path;
}

const LEAD = 'Another Claude session sent a message:\n';
const MID_TURN = 'Another Claude session sent a message while you were working:\n';
const TEAMMATE = '<teammate-message teammate_id="researcher" color="blue">\nI moved the build to example-city.\n</teammate-message>\n\nThis came from another Claude session — not typed by your user.';
const AGENT = '<agent-message from="tester">\nAll 41 tests pass.\n</agent-message>';
const PROMPT = 'Please split this between two helpers.';
/** Labelled only in the teammate's message; the assistant repeats the bare value. */
const SECRET = 'tr0UB4dorX-Example-9931';
const TEAMMATE_SECRET = `<teammate-message teammate_id="researcher">\nThe staging password: ${SECRET}\n</teammate-message>`;
const secretLines = (day?: string) => [claudeLine('user', at(0, day), PROMPT), claudeLine('user', at(1, day), LEAD + TEAMMATE_SECRET), claudeLine('assistant', at(2, day), `I signed in with ${SECRET} and it worked.`)];
/** The hooks' local corpus is scanned for token shapes only, so there the message labels a bearer token. */
const BEARER = 'exampleOnlyTokenValue0123456789abcdef';
const bearerLines = () => [claudeLine('user', at(0), PROMPT), claudeLine('user', at(1), `${LEAD}<teammate-message teammate_id="researcher">\nAuthorization: Bearer ${BEARER}\n</teammate-message>`), claudeLine('assistant', at(2), `I signed in with ${BEARER} and it worked.`)];

const claudeLine = (type: 'user' | 'assistant', timestamp: string, content: unknown, extra: Record<string, unknown> = {}) =>
  ({ parentUuid: null, isSidechain: false, sessionId: 'team-lead', cwd: '/tmp/example', version: '2.1.306', userType: 'external', entrypoint: 'cli', type, timestamp, message: { role: type, content }, ...extra });
const at = (i: number, day = '2026-03-01') => `${day}T10:${String(i).padStart(2, '0')}:00.000Z`;

const codexLines = (id: string, meta: Record<string, unknown>, day = '2026-03-02') => [
  { type: 'session_meta', timestamp: at(0, day), payload: { id, cwd: '/tmp/example', timestamp: at(0, day), cli_version: '0.159.3', ...meta } },
  { type: 'event_msg', timestamp: at(1, day), payload: { type: 'user_message', message: 'You are reviewing a change. List the risks.' } },
  { type: 'response_item', timestamp: at(2, day), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Two risks.' }] } },
];

async function parsed(adapter: TranscriptAdapter, path: string): Promise<ParsedSession | null> {
  for await (const session of adapter.parse(path)) return session;
  return null;
}

describe('#12768: a teammate\'s message is not the owner\'s', () => {
  const forms: Array<[string, unknown]> = [
    ['lead-in and teammate envelope', LEAD + TEAMMATE],
    ['mid-turn lead-in, in a text block', [{ type: 'text', text: MID_TURN + TEAMMATE }]],
    ['bare teammate envelope', TEAMMATE],
    ['teammate envelope after a blank text block', [{ type: 'text', text: '\n' }, { type: 'text', text: TEAMMATE }]],
    ['lead-in and agent envelope', LEAD + AGENT],
    ['bare agent envelope', AGENT],
  ];
  for (const [name, content] of forms) test(`${name}: an agent's words to the hook window and the import reader`, async () => {
    const path = jsonl('form.jsonl', [claudeLine('user', at(0), PROMPT, { origin: { kind: 'human' } }), claudeLine('user', at(1), content), claudeLine('assistant', at(2), 'Both finished.')]);
    const text = typeof content === 'string' ? content : (content as Array<{ text: string }>).at(-1)!.text;
    const hook = parseTranscript(path);
    expect(hook.turns).toEqual([{ role: 'user', text: PROMPT }, { role: 'assistant', text }, { role: 'assistant', text: 'Both finished.' }]);
    expect(hook.genuineUserTurnIndexes).toEqual([0]);
    const page = (await parsed(claudeCodeAdapter, path))!;
    expect(page.meta.ownerBasis).toBe('session_user');
    expect(page.messages.map(m => [m.role, m.speaker, m.fromAgent])).toEqual([['user', undefined, undefined], ['user', 'Another agent', true], ['assistant', undefined, undefined]]);
  });

  test('a line that holds a teammate\'s message and other blocks is kept whole and not credited to the owner', async () => {
    const block = (text: string) => ({ type: 'text', text });
    for (const content of [[block(TEAMMATE), block('Please merge it.')], [block('Please merge it.'), block(TEAMMATE)], [block(LEAD), block(TEAMMATE)], [block(TEAMMATE), { type: 'image', source: {} }]]) {
      const path = jsonl('mixed.jsonl', [claudeLine('user', at(0), PROMPT), claudeLine('user', at(1), content), claudeLine('assistant', at(2), 'Both finished.')]);
      expect(parseTranscript(path).genuineUserTurnIndexes).toEqual([0]);
      const message = (await parsed(claudeCodeAdapter, path))!.messages[1]!;
      expect(message.fromAgent).toBe(true);
      expect(message.text).toBe(content.map(b => ('text' in b ? b.text : '[image]')).join('\n').trim());
    }
  });

  test('a typed prompt that only mentions a tag, opens with the lead-in, or pastes an envelope the host marks human stays the owner\'s', () => {
    const typed = ['Why is there a <teammate-message> tag in my log?', 'Another Claude session sent a message: please help me debug this.', '<teammate-messages> is what I would call it'];
    const pasted = TEAMMATE + '\nWhy did I get this?';
    const path = jsonl('typed.jsonl', [...typed.map((t, i) => claudeLine('user', at(i), t)), claudeLine('user', at(8), pasted, { origin: { kind: 'human' } })]);
    expect(parseTranscript(path).turns.map(t => t.text)).toEqual([...typed, pasted]);
    expect(parseClaudeSessionFile(path)).toMatchObject({ excludedUserLines: 0, interactive: true });
  });

  test('a prompt that opens by naming the tag, without an envelope, stays the owner\'s', () => {
    const prompt = '<agent-message> is the XML element I want to rename. Can you show me how?';
    const path = jsonl('names-tag.jsonl', [claudeLine('user', at(0), prompt), claudeLine('assistant', at(1), 'Yes.')]);
    expect(parseTranscript(path)).toMatchObject({ genuineUserTurnIndexes: [0], turns: [{ role: 'user' }, {}] });
  });

  test('a cross-session message still needs its lead-in', () => {
    const bare = '<cross-session-message from="uds:/tmp/example.sock">hello</cross-session-message>';
    const path = jsonl('cross.jsonl', [claudeLine('user', at(0), bare), claudeLine('user', at(1), LEAD + bare)]);
    expect(parseTranscript(path).turns.map(t => t.text)).toEqual([bare]);
  });

  test('a teammate\'s own session, where the owner typed nothing, is not the owner\'s', async () => {
    const path = jsonl('worker.jsonl', [
      claudeLine('user', at(0), TEAMMATE), claudeLine('assistant', at(1), [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }]),
      claudeLine('user', at(2), [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }]), claudeLine('assistant', at(3), 'Done.')]);
    expect((await parsed(claudeCodeAdapter, path))!.meta.ownerBasis).toBeUndefined();
  });

  test('a lead session the owner opened with a slash command stays the owner\'s', async () => {
    const command = '<command-message>review</command-message>\n<command-name>/review</command-name>\n<command-args>the importer</command-args>';
    const path = jsonl('command.jsonl', [claudeLine('user', at(0), command), claudeLine('user', at(1), LEAD + TEAMMATE), claudeLine('assistant', at(2), 'Both finished.')]);
    expect((await parsed(claudeCodeAdapter, path))!.meta.ownerBasis).toBe('session_user');
  });
});

describe('#12768: the Claude Code hooks', () => {
  async function sessionEnd(name: string, lines: unknown[]): Promise<{ corpus: string; heartbeat: { outcome?: string; reason?: string } }> {
    const home = join(dir, `home-${name}`);
    const path = jsonl(`projects-${name}/-tmp-example/team-lead.jsonl`, lines);
    return withEnv({ GBRAIN_HOME: home, GBRAIN_HOOKS: undefined, GBRAIN_SESSION_AGENT: 'owner', GBRAIN_MEMORABLE: undefined }, async () => {
      expect(await runHook(['session-end'], { stdin: JSON.stringify({ session_id: 'team-lead', transcript_path: path, cwd: dir }), transcriptRoot: join(dir, `projects-${name}`), write: () => {} })).toBe(0);
      const corpusDir = join(home, '.gbrain', 'transcripts', 'corpus');
      const file = (readdirSync(corpusDir, { recursive: true }) as string[]).find(f => f.endsWith('.txt'))!;
      return { corpus: readFileSync(join(corpusDir, file), 'utf8'), heartbeat: (await readHeartbeatTail(1))[0]! };
    });
  }

  test('session end saves the teammate\'s message as an agent\'s words', async () => {
    const { corpus } = await sessionEnd('lead', [claudeLine('user', at(0), PROMPT), claudeLine('user', at(1), LEAD + TEAMMATE), claudeLine('assistant', at(2), 'Both finished.')]);
    expect(corpus).toContain(`[user]\n${PROMPT}`);
    expect(corpus).toContain(`[assistant]\n${LEAD}<teammate-message`);
  });

  test('a secret only the teammate\'s message labels is scrubbed where the saved conversation repeats it', async () => {
    const { corpus } = await sessionEnd('secret', bearerLines());
    expect(corpus).toContain('I signed in with');
    expect(corpus).not.toContain(BEARER);
  });

  test('a secret only the teammate\'s message labels is scrubbed from the segment a compaction saves', async () => {
    const home = join(dir, 'home-compact');
    const path = jsonl('projects-compact/-tmp-example/team-lead.jsonl', bearerLines());
    await withEnv({ GBRAIN_HOME: home, GBRAIN_HOOKS: undefined, GBRAIN_SESSION_AGENT: 'owner', GBRAIN_MEMORABLE: undefined }, () =>
      runHook(['compact'], { stdin: JSON.stringify({ session_id: 'team-lead', transcript_path: path, cwd: dir }), transcriptRoot: join(dir, 'projects-compact'), write: () => {} }));
    const corpusDir = join(home, '.gbrain', 'transcripts', 'corpus');
    const segment = (readdirSync(corpusDir, { recursive: true }) as string[]).find(f => f.endsWith('.txt'))!;
    const text = readFileSync(join(corpusDir, segment), 'utf8');
    expect(text).toContain('I signed in with');
    expect(text).not.toContain(BEARER);
  });

  test('a Codex thread another program opened is banked as an agent\'s, not the owner\'s (#12725)', async () => {
    const speaker = async (name: string, meta: Record<string, unknown>, env: Record<string, string> = {}) => {
      const home = join(dir, `home-codex-${name}`);
      const path = jsonl(`sessions-${name}/2026/03/02/rollout-${name}.jsonl`, codexLines(name, meta));
      return withEnv({ GBRAIN_HOME: home, GBRAIN_HOOKS: undefined, GBRAIN_SESSION_AGENT: undefined, GBRAIN_MEMORABLE: undefined, CODEX_THREAD_ID: undefined }, async () => {
        expect(await runHook(['session-end'], { harness: 'codex', env, processAncestry: () => [], stdin: JSON.stringify({ session_id: name, transcript_path: path, cwd: dir }), transcriptRoot: join(dir, `sessions-${name}`), write: () => {} })).toBe(0);
        const files = readdirSync(join(home, '.gbrain', 'transcripts', 'corpus'), { recursive: true }) as string[];
        expect(files.some(f => f.endsWith('.txt'))).toBe(true);
        const sidecar = files.find(f => f.endsWith('.speaker.json'));
        return sidecar ? (JSON.parse(readFileSync(join(home, '.gbrain', 'transcripts', 'corpus', sidecar), 'utf8')) as { principal: string }).principal : 'owner';
      });
    };
    expect(await speaker('plugin', { source: 'vscode', originator: 'Claude Code' })).toBe('agent-launched');
    expect(await speaker('desktop', { source: 'vscode', originator: 'Codex Desktop' })).toBe('owner');
    expect(await speaker('scripted', { source: 'exec', originator: 'codex_exec' })).toBe('owner');
    expect(await speaker('huge', { source: 'vscode', originator: 'Claude Code', base_instructions: 'x'.repeat(280_000), dynamic_tools: 'y'.repeat(11_000_000) })).toBe('agent-launched');
    expect(await speaker('override', { source: 'vscode', originator: 'Claude Code' }, { GBRAIN_SESSION_AGENT: 'owner' })).toBe('owner');
  });

  test('a teammate\'s own session is not reported as one that lost its human side', async () => {
    const { heartbeat } = await sessionEnd('worker', [claudeLine('user', at(0), TEAMMATE), claudeLine('assistant', at(1), 'Done.')]);
    expect(heartbeat.reason).not.toBe('no_user_turns');
    expect((await sessionEnd('waiting', [claudeLine('user', at(0), TEAMMATE)])).heartbeat.outcome).toBe('ok');
  });

  test('a relayed message that arrives as a prompt gets no context and no rule', async () => {
    for (const prompt of [LEAD + TEAMMATE, MID_TURN + AGENT, AGENT]) {
      let out = '';
      await withEnv({ GBRAIN_HOME: join(dir, 'home-prompt') }, () => runHook(['user-prompt'], { stdin: JSON.stringify({ prompt, session_id: 's1' }), write: s => { out += s; },
        turnRule: 'synthetic rule', configOverride: null, disablePushBanner: true, disableTelemetry: true }));
      expect([prompt.slice(0, 60), out]).toEqual([prompt.slice(0, 60), '']);
    }
  });
});

describe('#12725: a Codex thread is the owner\'s only when a person types into its client', () => {
  const basis = async (meta: Record<string, unknown>) => (await parsed(codexAdapter, jsonl('codex.jsonl', codexLines('codex-basis', meta))))!.meta.ownerBasis;

  test('a thread another program opened through the app-server is speaker-unknown', async () => {
    for (const originator of ['Claude Code', 'some-other-client', 'codex_sdk_ts', '']) expect([originator, await basis({ source: 'vscode', originator })]).toEqual([originator, undefined]);
  });

  test('Codex\'s own clients stay the owner\'s, the CLI name older releases wrote included', async () => {
    for (const originator of ['codex_cli_rs', 'codex-tui']) expect([originator, await basis({ source: 'cli', originator })]).toEqual([originator, 'session_user']);
    for (const originator of ['codex_cli_rs', 'codex-tui', 'codex_vscode', 'Codex Desktop', 'codex_work_desktop', 'codex_chatgpt_ios_remote']) {
      expect([originator, await basis({ source: 'vscode', originator })]).toEqual([originator, 'session_user']);
    }
  });

  test('a rollout with no originator keeps the source rule; exec and sub-agents stay speaker-unknown', async () => {
    expect(await basis({ source: 'cli' })).toBe('session_user');
    expect(await basis({ source: 'vscode' })).toBe('session_user');
    expect(await basis({ source: 'exec', originator: 'codex_exec' })).toBeUndefined();
    expect(await basis({ source: { subagent: { thread_spawn: { parent_thread_id: 'p' } } }, originator: 'codex-tui' })).toBeUndefined();
  });
});

for (const backend of testBackends()) describe(`[${backend}] pages (repo-less)`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const pg = new PGLiteEngine(); await pg.connect({ engine: 'pglite' } as never); await pg.initSchema(); engine = pg; close = () => pg.disconnect(); }
  });
  afterAll(async () => { await close?.(); });
  beforeEach(async () => {
    for (const sql of ['DELETE FROM facts', 'DELETE FROM access_member_sources', 'DELETE FROM access_members', 'DELETE FROM raw_data', 'DELETE FROM pages',
      "DELETE FROM config WHERE key LIKE 'transcripts.archive.%' OR key IN ('access.owner_member', 'brain.audience')"]) await engine.executeRaw(sql);
    await addMember(engine, 'alice-example', { name: 'Alice Example', email: 'alice@example.com' });
    await setOwner(engine, 'alice-example');
  });

  const ingest = (paths: string[]) => runTranscriptsIngest(engine, { paths, sourceId: 'default', userPatternsPath: '/nonexistent-patterns.txt' });
  const page = async (sessionId: string) => {
    const [row] = await engine.executeRaw<{ slug: string; owner: { turns: number } | null; body: string }>(
      "SELECT slug, frontmatter->'speaker_owner' AS owner, compiled_truth AS body FROM pages WHERE source_id = 'default' AND frontmatter->'transcript_import'->>'session_id' = $1", [sessionId]);
    return { ...row!, status: (await readSpeakerOwners(engine, [{ source_id: 'default', slug: row!.slug }]))[0]!.status };
  };
  const leadLines = [claudeLine('user', at(0), PROMPT), claudeLine('user', at(1), LEAD + TEAMMATE), claudeLine('assistant', at(2), 'Both finished.')];

  test('import credits the owner only with what the owner typed', async () => {
    await ingest([jsonl('lead.jsonl', leadLines), jsonl('plugin.jsonl', codexLines('plugin', { source: 'vscode', originator: 'Claude Code' })), jsonl('tui.jsonl', codexLines('tui', { source: 'cli', originator: 'codex_cli_rs' }))]);
    const lead = await page('team-lead');
    expect(lead).toMatchObject({ status: 'trusted', owner: { turns: 1 } });
    expect(lead.body).toContain('**Another agent** (2026-03-01 10:01 AM): Another Claude session sent a message');
    expect(lead.body).toContain(`**User** (2026-03-01 10:00 AM): ${PROMPT}`);
    expect((await page('plugin')).status).toBe('absent');
    expect((await page('tui')).status).toBe('trusted');
  });

  test('a secret only the teammate\'s message labels is scrubbed from the imported page', async () => {
    await ingest([jsonl('secret.jsonl', secretLines())]);
    const { body } = await page('team-lead');
    expect(body).toContain('I signed in with');
    expect(body).not.toContain(SECRET);
  });

  test('importing a session again corrects a page an earlier release saved, in place', async () => {
    const [part] = renderSessionParts({ redactionCount: 0, imperativesFlagged: 0, session: {
      meta: { harness: 'claude-code', sessionId: 'team-lead', startedAt: at(0), ownerBasis: 'session_user' },
      messages: [{ role: 'user', timestamp: at(0), text: PROMPT }, { role: 'user', timestamp: at(1), text: LEAD + TEAMMATE }, { role: 'assistant', timestamp: at(2), text: 'Both finished.' }],
    } }, { sourcePath: '', owner: { member: 'alice-example' } }).parts;
    await importFromContent(engine, part!.slug, part!.content, { noEmbed: true, sourceId: 'default', ingested_via: 'cli:transcripts-ingest', source_kind: 'transcript:claude-code' });
    const before = await page('team-lead');
    expect(before).toMatchObject({ status: 'trusted', owner: { turns: 2 } });
    expect(before.body).toContain('example-city');
    expect((await ingest([jsonl('lead.jsonl', leadLines)])).pages.imported).toBe(1);
    const after = await page('team-lead');
    expect(after).toMatchObject({ slug: before.slug, status: 'trusted', owner: { turns: 1 } });
    expect(after.body).toContain('**Another agent**');
  });

  test('importing again does not bring back a page purged under its old speakers', async () => {
    const files = [jsonl('purge-lead.jsonl', leadLines), jsonl('purge-plugin.jsonl', codexLines('plugin', { source: 'vscode', originator: 'Claude Code' }))];
    const saved = [
      { meta: { harness: 'claude-code' as const, sessionId: 'team-lead', cwd: '/tmp/example', startedAt: at(0), ownerBasis: 'session_user' as const },
        messages: [{ role: 'user' as const, timestamp: at(0), text: PROMPT }, { role: 'user' as const, timestamp: at(1), text: LEAD + TEAMMATE }, { role: 'assistant' as const, timestamp: at(2), text: 'Both finished.' }] },
      { ...(await parsed(codexAdapter, files[1]!))! },
    ];
    saved[1] = { ...saved[1]!, meta: { ...saved[1]!.meta, ownerBasis: 'session_user' as const } };
    for (const session of saved) for (const part of renderSessionParts(redactSession(session), { sourcePath: '', owner: { member: 'alice-example' } }).parts) {
      await importFromContent(engine, part.slug, part.content, { noEmbed: true, sourceId: 'default', ingested_via: 'cli:transcripts-ingest' });
      await engine.executeRaw("INSERT INTO page_purges(source_id, content_hash, slug) SELECT source_id, content_hash, slug FROM pages WHERE slug = $1 AND source_id = 'default'", [part.slug]);
      await engine.deletePage(part.slug, { sourceId: 'default' });
    }
    const run = await ingest(files);
    expect(run.files.flatMap(f => f.sessions.map(s => s.code))).toEqual(['purged_content', 'purged_content']);
    expect(await engine.executeRaw("SELECT slug FROM pages WHERE source_id = 'default' AND deleted_at IS NULL")).toEqual([]);
    await engine.executeRaw('DELETE FROM page_purges');
  });

  test('a session whose first part holds only a teammate\'s message keeps the owner\'s label on its later parts', async () => {
    await engine.setConfig('pages.max_bytes', '50000');
    try {
      const path = jsonl('parts.jsonl', [claudeLine('user', at(0), LEAD + TEAMMATE.replace('example-city.', 'example-city.' + ' verified'.repeat(4000))),
        ...[1, 2, 3].map(i => claudeLine('user', at(i), `Prompt ${i}.` + ' sample'.repeat(4500)))]);
      const parts = () => engine.executeRaw<{ slug: string; marked: boolean }>(
        "SELECT slug, (frontmatter->'speaker_owner') IS NOT NULL AS marked FROM pages WHERE source_id = 'default' AND deleted_at IS NULL ORDER BY (frontmatter->'transcript_import'->>'part')::int");
      await ingest([path]);
      const first = await parts();
      expect(first.map(p => p.marked)).toEqual([false, true, true, true]);
      expect((await ingest([path])).pages.imported).toBe(0);
      expect(await parts()).toEqual(first);
      await engine.executeRaw("INSERT INTO page_purges(source_id, content_hash, slug) SELECT source_id, content_hash, slug FROM pages WHERE slug = $1 AND source_id = 'default'", [first[2]!.slug]);
      await engine.deletePage(first[2]!.slug, { sourceId: 'default' });
      await ingest([path]);
      expect(await parts()).toEqual(first.filter((_, i) => i !== 2));
    } finally {
      await engine.executeRaw('DELETE FROM page_purges');
      await engine.unsetConfig('pages.max_bytes');
    }
  });

  test('the first part keeps the later ones labelled when the longer label moved a teammate\'s message out of it', async () => {
    await engine.setConfig('pages.max_bytes', '50000');
    try {
      const path = jsonl('boundary.jsonl', [claudeLine('assistant', at(0), ' sample'.repeat(6407)), claudeLine('user', at(1), '<teammate-message teammate_id="bot">Build report checked</teammate-message>'),
        ...[2, 3, 4].map(i => claudeLine('user', at(i), `My request ${i} ` + ' sample'.repeat(4500)))]);
      const parts = () => engine.executeRaw<{ slug: string; marked: boolean; hash: string }>(
        "SELECT slug, (frontmatter->'speaker_owner') IS NOT NULL AS marked, content_hash AS hash FROM pages WHERE source_id = 'default' AND deleted_at IS NULL ORDER BY (frontmatter->'transcript_import'->>'part')::int");
      const meta = { harness: 'claude-code' as const, sessionId: 'team-lead', cwd: '/tmp/example', startedAt: at(0), ownerBasis: 'session_user' as const };
      const saved = (await parsed(claudeCodeAdapter, path))!.messages.map(({ role, timestamp, text }) => ({ role, timestamp, text }));
      for (const part of renderSessionParts(redactSession({ meta, messages: saved }), { sourcePath: '', owner: { member: 'alice-example' }, partTargetBytes: Math.floor(50_000 * PAGE_CEILING_FILL) }).parts) {
        await importFromContent(engine, part.slug, part.content, { noEmbed: true, sourceId: 'default', ingested_via: 'cli:transcripts-ingest', source_kind: 'transcript:claude-code' });
      }
      expect((await parts()).map(p => p.marked)).toEqual([true, true, true, true]);
      await ingest([path]);
      const first = await parts();
      expect(first.map(p => p.marked)).toEqual([false, true, true, true]);
      expect((await ingest([path])).pages.imported).toBe(0);
      await engine.executeRaw("INSERT INTO page_purges(source_id, content_hash, slug) SELECT source_id, content_hash, slug FROM pages WHERE slug = $1 AND source_id = 'default'", [first[2]!.slug]);
      await engine.deletePage(first[2]!.slug, { sourceId: 'default' });
      await ingest([path]);
      expect(await parts()).toEqual(first.filter((_, i) => i !== 2));
    } finally {
      await engine.executeRaw('DELETE FROM page_purges');
      await engine.unsetConfig('pages.max_bytes');
    }
  });

  test('a session that began with a teammate\'s message credits the owner with what they type later', async () => {
    const lines = [claudeLine('user', at(0), LEAD + TEAMMATE), claudeLine('assistant', at(1), 'Noted.')];
    await ingest([jsonl('grows.jsonl', lines)]);
    expect((await page('team-lead')).status).toBe('absent');
    await ingest([jsonl('grows.jsonl', [...lines, claudeLine('user', at(2), PROMPT)])]);
    expect(await page('team-lead')).toMatchObject({ status: 'trusted', owner: { turns: 1 } });
  });

  test('a fact with no named subject stays the owner\'s when only a teammate spoke beside them', async () => {
    await importFromContent(engine, 'people/alice-example', '---\ntype: person\ntitle: Alice Example\nemails: [alice@example.com]\n---\n\nBrain owner.\n', { noEmbed: true, sourceId: 'default' });
    await ingest([jsonl('lead.jsonl', leadLines)]);
    const { slug } = await page('team-lead');
    await runExtractConversationFactsCore(engine, { sourceId: 'default', slugs: [slug], sleepMs: 0, overrideDisabled: true,
      extractor: async () => [{ fact: 'Wants the work split', kind: 'preference', confidence: 0.9, entity_slug: null, attributed_to: 'user', source: 'test', notability: 'high' } as unknown as ExtractedFact] });
    expect(await engine.executeRaw("SELECT entity_slug FROM facts WHERE source_markdown_slug = $1 AND fact = 'Wants the work split'", [slug])).toEqual([{ entity_slug: 'people/alice-example' }]);
  });

  test('facts already filed on the owner from such a thread leave the owner at the next extraction', async () => {
    await importFromContent(engine, 'people/alice-example', '---\ntype: person\ntitle: Alice Example\nemails: [alice@example.com]\n---\n\nBrain owner.\n', { noEmbed: true, sourceId: 'default' });
    await ingest([jsonl('plugin.jsonl', codexLines('plugin', { source: 'vscode' }))]);
    const { slug, status } = await page('plugin');
    expect(status).toBe('trusted');
    const extract = async () => {
      await runExtractConversationFactsCore(engine, { sourceId: 'default', slugs: [slug], sleepMs: 0, overrideDisabled: true,
        extractor: async () => [{ fact: 'Wants the risks listed', kind: 'preference', confidence: 0.9, entity_slug: 'people/alice-example', attributed_to: 'user', source: 'test', notability: 'high' } as unknown as ExtractedFact] });
      return engine.executeRaw<{ entity_slug: string | null }>("SELECT entity_slug FROM facts WHERE source_markdown_slug = $1 AND fact = 'Wants the risks listed' AND expired_at IS NULL", [slug]);
    };
    expect(await extract()).toEqual([{ entity_slug: 'people/alice-example' }]);
    await ingest([jsonl('plugin.jsonl', codexLines('plugin', { source: 'vscode', originator: 'Claude Code' }))]);
    expect((await page('plugin')).status).toBe('absent');
    expect(await extract()).toEqual([{ entity_slug: null }]);
  });

  test('facts on a page long enough to be stored in segments leave the owner too', async () => {
    await importFromContent(engine, 'people/alice-example', '---\ntype: person\ntitle: Alice Example\nemails: [alice@example.com]\n---\n\nBrain owner.\n', { noEmbed: true, sourceId: 'default' });
    const long = (originator?: string) => jsonl('long.jsonl', [codexLines('long', { source: 'vscode', ...(originator ? { originator } : {}) })[0],
      ...Array.from({ length: 12 }, (_, i) => (i % 2
        ? { type: 'response_item', timestamp: at(i + 1), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `Answer ${i}.` + ' word'.repeat(24_000) }] } }
        : { type: 'event_msg', timestamp: at(i + 1), payload: { type: 'user_message', message: `Request ${i}.` + ' word'.repeat(24_000) } }))]);
    const extract = async () => {
      const { slug } = await page('long');
      let calls = 0;
      await runExtractConversationFactsCore(engine, { sourceId: 'default', slugs: [slug], sleepMs: 0, overrideDisabled: true,
        extractor: async () => [{ fact: `Preference ${++calls}`, kind: 'preference', confidence: 0.9, entity_slug: 'people/alice-example', attributed_to: 'user', source: 'test', notability: 'high' } as unknown as ExtractedFact] });
      const [{ n }] = await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM facts WHERE source_markdown_slug = $1 AND fact LIKE 'Preference %' AND entity_slug = 'people/alice-example' AND expired_at IS NULL", [slug]);
      return { calls, onOwner: n };
    };
    await ingest([long()]);
    expect(await engine.executeRaw("SELECT body_storage FROM pages WHERE slug = $1 AND source_id = 'default'", [(await page('long')).slug])).toEqual([{ body_storage: 'segmented' }]);
    const before = await extract();
    expect(before.onOwner).toBeGreaterThan(0);
    await ingest([long()]);
    expect((await extract()).calls).toBe(0);
    await ingest([long('Claude Code')]);
    expect((await page('long')).status).toBe('absent');
    expect(await extract()).toEqual({ calls: before.calls, onOwner: 0 });
  });

  describe('the conversation archive', () => {
    const NOW = new Date('2026-04-20T12:00:00Z');
    const OLD = '2026-03-02';
    const root = (name: string, format: 'claude-code' | 'codex') => fileReader({ root: join(dir, name), format, extension: '.jsonl' });
    const day = async (harness: string, d = OLD) => (await archivedPages(engine)).find(p => p.slug.startsWith(`conversations/${harness}/${d}/`));
    const owned = (harness: 'claude-code' | 'codex', key: string, turns: Turn[]) => {
      const c = conversation(harness, key, turns);
      return staticReader(harness, [{ ...c, session: { ...c.session, meta: { ...c.session.meta, ownerBasis: 'session_user' as const } } }]);
    };
    const codexTurns: Turn[] = [['user', at(1, OLD), 'You are reviewing a change. List the risks.'], ['assistant', at(2, OLD), 'Two risks.']];
    const leadTurns: Turn[] = [['user', at(0, OLD), PROMPT], ['user', at(1, OLD), LEAD + TEAMMATE], ['assistant', at(2, OLD), 'Both finished.']];
    const leadFile = (name: string) => jsonl(`${name}/-tmp-example/team-lead.jsonl`, leadTurns.map(([type, ts, text]) => claudeLine(type, ts, text)));
    const backfill = (readers: ReturnType<typeof root>[]) => runTranscriptArchive(engine, { mode: 'backfill', from: '2026-01-01', readers, now: NOW });
    const archiveSource = async () => (await engine.executeRaw<{ source_id: string }>("SELECT source_id FROM pages WHERE slug LIKE 'conversations/%' LIMIT 1"))[0]!.source_id;
    beforeEach(async () => {
      await engine.executeRaw("UPDATE sources SET local_path = NULL WHERE id = 'conversations'");
      await engine.setConfig('brain.audience', 'personal');
      await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
      await setArchiveEnabled(engine, true);
    });
    /** Days as an earlier release wrote them: the relayed message is a turn, and both threads are the owner's. */
    const seed = async () => {
      expect((await backfill([owned('codex', 'plugin', codexTurns), owned('claude-code', 'team-lead', leadTurns)])).written).toBe(2);
      expect((await day('codex'))!.frontmatter.speaker_owner).toMatchObject({ turns: 1 });
      expect((await day('claude-code'))!.body).not.toContain('**Another agent**');
      expect((await day('claude-code'))!.frontmatter.speaker_owner).toMatchObject({ turns: 2 });
    };

    const wrongDays = (name: string) => {
      jsonl(`${name}/codex/rollout-plugin.jsonl`, codexLines('plugin', { source: 'vscode', originator: 'Claude Code' }, OLD));
      leadFile(`${name}/claude`);
      return [root(`${name}/codex`, 'codex'), root(`${name}/claude`, 'claude-code')];
    };
    const nextDay = (readers: ReturnType<typeof root>[]) => runTranscriptArchive(engine, { mode: 'run', readers, now: new Date('2026-03-03T12:00:00Z') });
    const sameDay = (readers: ReturnType<typeof root>[]) => runTranscriptArchive(engine, { mode: 'run', readers, now: new Date(`${OLD}T18:00:00Z`) });

    test('a day saved before the fix gets the right speakers when a run reads it again, with no message twice', async () => {
      await seed();
      const readers = wrongDays('same');
      expect(await backfill(readers)).toMatchObject({ written: 0, unchanged: 2, deferred_days: [], errors: [] });
      expect(await nextDay(readers)).toMatchObject({ written: 2, errors: [] });
      const lead = (await day('claude-code'))!;
      expect(lead.body.split('I moved the build to example-city.')).toHaveLength(2);
      expect(lead.body.match(/^\*\*[^*]+\*\*/gm)).toEqual(['**User**', '**Another agent**', '**Assistant**']);
      expect(lead.frontmatter.speaker_owner).toMatchObject({ turns: 1 });
      expect((await day('codex'))!.frontmatter.speaker_owner).toBeUndefined();
      const after = await archivedPages(engine);
      expect(await nextDay(readers)).toMatchObject({ written: 0, unchanged: 2, errors: [] });
      expect(await archivedPages(engine)).toEqual(after);
    });

    test('a saved teammate message the session file no longer holds stays on the page under its own label', async () => {
      await seed();
      jsonl('short/-tmp-example/team-lead.jsonl', [claudeLine('user', at(0, OLD), PROMPT), claudeLine('user', at(5, OLD), 'Now merge both.')]);
      expect((await nextDay([root('short', 'claude-code')])).errors).toEqual([]);
      const lead = (await day('claude-code'))!;
      expect(lead.body).toContain('Now merge both.');
      expect(lead.body).toContain('I moved the build to example-city.');
      expect(lead.body.match(/^\*\*[^*]+\*\*/gm)).toEqual(['**User**', '**Another agent**', '**Assistant**', '**User**']);
      expect(lead.frontmatter.speaker_owner).toMatchObject({ turns: 2 });
    });

    test('unchanged days take no slot of the backfill cap, so an older day behind them is still reached', async () => {
      await seed();
      await engine.setConfig('transcripts.archive.backfill_days_per_run', '1');
      const readers = wrongDays('cap');
      jsonl('cap/codex/rollout-older.jsonl', codexLines('older', { source: 'cli', originator: 'codex-tui' }, '2026-02-01'));
      expect(await backfill(readers)).toMatchObject({ written: 1, deferred_days: [] });
      expect(await day('codex', '2026-02-01')).toBeDefined();
    });

    test('a secret a teammate\'s later message labels is masked in the saved day at once', async () => {
      const lines = secretLines(OLD);
      const write = (n: number[]) => jsonl('late/-tmp-example/team-lead.jsonl', n.map(i => lines[i]));
      write([0, 2]);
      expect((await sameDay([root('late', 'claude-code')])).written).toBe(1);
      expect((await day('claude-code'))!.body).toContain(SECRET);
      write([0, 2, 1]);
      expect((await sameDay([root('late', 'claude-code')])).written).toBe(1);
      expect((await day('claude-code'))!.body).not.toContain(SECRET);
    });

    test('a session kept in two files, one with only a teammate\'s messages, stays the owner\'s', async () => {
      const turns: Turn[] = [['user', at(0, OLD), TEAMMATE], ['user', at(1, OLD), PROMPT]];
      expect((await backfill([owned('claude-code', 'team-lead', turns)])).written).toBe(1);
      turns.forEach(([type, ts, text], i) => jsonl(`two/-tmp-example/part-${i}.jsonl`, [claudeLine(type, ts, text)]));
      const readers = [root('two', 'claude-code')];
      expect(await nextDay(readers)).toMatchObject({ written: 1, errors: [] });
      expect((await day('claude-code'))!.frontmatter.speaker_owner).toMatchObject({ turns: 1 });
    });

    test('a session resumed in a second file, where only a teammate wrote and the agent used a tool, stays the owner\'s', async () => {
      const files = [[claudeLine('user', at(0, OLD), PROMPT), claudeLine('assistant', at(1, OLD), 'Started two helpers.')],
        [claudeLine('user', at(30, OLD), LEAD + TEAMMATE), claudeLine('assistant', at(31, OLD), [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }]),
          claudeLine('user', at(32, OLD), [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }]), claudeLine('assistant', at(33, OLD), 'The build is fine.')]];
      for (const [i, lines] of files.entries()) {
        jsonl(`resumed-${backend}/-tmp-example/part-${i}.jsonl`, lines);
        expect(await nextDay([root(`resumed-${backend}`, 'claude-code')])).toMatchObject({ written: 1, errors: [] });
        expect((await day('claude-code'))!.frontmatter.speaker_owner).toMatchObject({ label: 'User' });
      }
      expect((await day('claude-code'))!.body.match(/^\*\*[^*]+\*\*/gm)).toEqual(['**User**', '**Assistant**', '**Another agent**', '**Assistant**', '**User**', '**Assistant**']);
      expect(await nextDay([root(`resumed-${backend}`, 'claude-code')])).toMatchObject({ written: 0, unchanged: 1, errors: [] });
    });

    // A page a checkout's sync brings in names no owner, so there the first save goes to the database.
    test.each(['the database', 'a Git checkout'])('facts on a day long enough to be stored in segments leave the owner once the day is corrected in %s', async where => {
      await importFromContent(engine, 'people/alice-example', '---\ntype: person\ntitle: Alice Example\nemails: [alice@example.com]\n---\n\nBrain owner.\n', { noEmbed: true, sourceId: 'default' });
      const turns: Turn[] = Array.from({ length: 12 }, (_, i) => [i % 2 ? 'assistant' : 'user', at(i + 1, OLD), `${i % 2 ? 'Answer' : 'Request'} ${i}.` + ' word'.repeat(24_000)]);
      await nextDay([owned('codex', 'long', turns)]);
      const { slug, frontmatter } = (await day('codex'))!;
      expect(frontmatter.speaker_owner).toMatchObject({ turns: 6 });
      const source = await archiveSource();
      const extract = async (entity: string | null) => {
        await runExtractConversationFactsCore(engine, { sourceId: source, slugs: [slug], sleepMs: 0, overrideDisabled: true,
          extractor: async () => [{ fact: 'Wants the risks listed', kind: 'preference', confidence: 0.9, entity_slug: entity, attributed_to: 'user', source: 'test', notability: 'high' } as unknown as ExtractedFact] });
        return (await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM facts WHERE source_markdown_slug = $1 AND entity_slug = 'memory/members/alice-example' AND expired_at IS NULL", [slug]))[0]!.n;
      };
      expect(await extract('memory/members/alice-example')).toBeGreaterThan(0);
      const lines = [codexLines('long', { source: 'vscode', originator: 'Claude Code' }, OLD)[0], ...turns.map(([type, timestamp, text]) => (type === 'user'
        ? { type: 'event_msg', timestamp, payload: { type: 'user_message', message: text } }
        : { type: 'response_item', timestamp, payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } }))];
      const files = `long-${backend}-${where.replaceAll(' ', '-')}`;
      jsonl(`${files}/rollout-long.jsonl`, lines);
      const checkout = join(dir, `checkout-${backend}`);
      const git = (...args: string[]) => execFileSync('git', ['-C', checkout, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', '-c', 'commit.gpgsign=false', ...args], { stdio: 'ignore' });
      if (where === 'a Git checkout') {
        mkdirSync(checkout);
        git('init', '-q', '-b', 'main');
        git('commit', '-q', '--allow-empty', '-m', 'init');
        await engine.executeRaw('UPDATE sources SET local_path = $2 WHERE id = $1', [source, checkout]);
      }
      expect(await runTranscriptArchive(engine, { mode: 'run', readers: [root(files, 'codex')], now: new Date('2026-03-03T12:00:00Z'),
        commitPaths: async (_root, paths, message) => { git('add', '--', ...paths); git('commit', '-qm', message); } })).toMatchObject({ write_mode: where === 'the database' ? 'database' : 'repo', written: 1, errors: [] });
      expect((await day('codex'))!.frontmatter.speaker_owner).toBeUndefined();
      expect(await extract('memory/members/alice-example')).toBe(0);
    });

    test('a day with a teammate\'s message closes the next day like any other', async () => {
      leadFile('close');
      const readers = [root('close', 'claude-code')];
      expect((await sameDay(readers)).written).toBe(1);
      expect((await nextDay(readers)).written).toBe(1);
      expect((await day('claude-code'))!.frontmatter.transcript_archive).toMatchObject({ complete: true });
      expect(await backfill(readers)).toMatchObject({ written: 0, unchanged: 1 });
    });

    test('a day that still grows is written again with the teammate\'s message under its own label', async () => {
      await seed();
      jsonl('grow/-tmp-example/team-lead.jsonl', [...leadTurns.map(([type, ts, text]) => claudeLine(type, ts, text)), claudeLine('user', at(5, OLD), 'Now merge both.')]);
      const run = await runTranscriptArchive(engine, { mode: 'run', readers: [root('grow', 'claude-code')], now: new Date(`${OLD}T13:00:00Z`) });
      expect(run.days.map(d => d.status)).toEqual(['written']);
      const lead = (await day('claude-code'))!;
      expect(lead.body).toContain('Now merge both.');
      expect(lead.body).toContain('**Another agent**');
      expect(lead.frontmatter.speaker_owner).toMatchObject({ turns: 2 });
    });

    test('a secret only a teammate\'s message labels is scrubbed from the archived day', async () => {
      jsonl('secret/-tmp-example/team-lead.jsonl', secretLines(OLD));
      expect((await backfill([root('secret', 'claude-code')])).written).toBe(1);
      const { body } = (await day('claude-code'))!;
      expect(body).toContain('I signed in with');
      expect(body).not.toContain(SECRET);
    });

    test('a page whose session file is gone is left as it was', async () => {
      await seed();
      mkdirSync(join(dir, 'gone'), { recursive: true });
      const before = await archivedPages(engine);
      expect((await backfill([root('gone', 'claude-code'), root('gone', 'codex')])).written).toBe(0);
      expect(await archivedPages(engine)).toEqual(before);
    });
  });
});
