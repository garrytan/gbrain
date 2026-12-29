/**
 * What Claude Code's hooks bring from a running `gbrain serve` on the opt-in rust-next engine.
 *
 * 1. Protects: a session starts with what is known and what is new, and a prompt brings the pages it names; the owner's private pages reach only his own
 *    session, and its chat is then saved as a private page; and no copy of the chat is written, because `gbrain transcripts archive` reads the session's log.
 * 2. Fails when: a hook finds no serve; a private page or fact reaches a session that isn't the owner's; a common word brings a page; a page comes twice; a chat in which
 *    private notes were shown is saved for everybody; or a
 *    second serve doesn't take over from the first.
 * 3. Needs the built program: GBRAIN_TEST_RUST_NEXT_BIN is its absolute path. The Rust Next Engine workflow sets it.
 * 4. Production seams: `processAncestry` and `env` of `runHook` say who types, because no terminal starts these tests, and the deadlines are longer.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DELTA_COMMIT_LAG_MS } from '../src/core/context/delta-cursor.ts';
import { PRIVATE_NOTES_MARK_TEXT as SHOWN } from '../src/core/context/turn-context-envelope.ts';

const PROGRAM = process.env.GBRAIN_TEST_RUST_NEXT_BIN!;
if (!PROGRAM && process.env.GBRAIN_TEST_REQUIRE_RUST_NEXT === '1') throw new Error('GBRAIN_TEST_REQUIRE_RUST_NEXT=1 needs GBRAIN_TEST_RUST_NEXT_BIN');
const home = realpathSync(mkdtempSync(join(tmpdir(), 'hk-')));
const [dir, work, chats] = [join(home, 'b'), join(home, 'work'), join(home, '.claude', 'projects', 'work')];
const { DATABASE_URL: _a, GBRAIN_DATABASE_URL: _b, GBRAIN_RUST_NEXT_BIN: _c, GBRAIN_SOURCE: _d, CODEX_HOME: _e, CLAUDE_CONFIG_DIR: _f, CLAUDE_PROJECT_DIR: _g, ...rest } = process.env as Record<string, string>;
const env = { ...rest, GBRAIN_HOME: home, HOME: home, TZ: 'UTC', PATH: rest.PATH! };

async function run(command: string[], stdin = '') {
  const p = Bun.spawn(command, { env, stdin: new Blob([stdin]), stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  expect(code, out + err).toBe(0);
  return out;
}
const gbrain = (args: string[], stdin = '') => run(['bun', '--no-env-file', 'src/cli.ts', ...args], stdin);
const save = (source: string, slug: string, text: string) => gbrain(['put', slug, '--source', source], text);

/** One hook of a session that somebody types in a terminal, whose gbrain connection is bound to `member`. */
async function hook(event: string, input: object, member: string | null) {
  const connection = { command: 'gbrain', args: ['serve', ...(member === null ? [] : ['--stdio-member', member])] };
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ mcpServers: { gbrain: connection } }));
  const io = `{ env: { CLAUDE_CODE_ENTRYPOINT: 'cli' }, processAncestry: () => [{ pid: 20, args: ['claude'], terminal: true }, { pid: 10, args: ['-zsh'], terminal: true }, { pid: 5, args: ['gnome-terminal-server'], terminal: false }], turnRule: null, cwd: ${JSON.stringify(work)}, spawnBackupCheck() {}, serveAnswerTimeoutMs: 20000, userPromptDeadlineMs: 30000, sessionStartDeadlineMs: 30000, compactDeadlineMs: 30000 }`;
  return await run(['bun', '--no-env-file', '-e', `import { runHook } from ${JSON.stringify(resolve('src/commands/hook.ts'))}; process.exit(await runHook([${JSON.stringify(event)}], ${io}));`], JSON.stringify({ cwd: work, ...input }));
}
const prompt = async (said: string, member: string | null, more: object = {}) => {
  const out = await hook('user-prompt', { session_id: 's-prompt', prompt: said, ...more }, member);
  return out.trim() ? JSON.parse(out).hookSpecificOutput.additionalContext as string : '';
};
const begin = (session: string, member: string | null, source = 'startup') => hook('session-start', { session_id: session, source }, member);

/** A chat's log, as Claude Code keeps it. */
function log(session: string, lines: object[]) {
  mkdirSync(chats, { recursive: true });
  const path = join(chats, `${session}.jsonl`);
  writeFileSync(path, lines.map((l, i) => `${JSON.stringify({ uuid: `${session}-${i}`, parentUuid: null, isSidechain: false, sessionId: session, cwd: work, timestamp: `2026-11-09T08:0${i}:00.000Z`, version: '2.1.0', ...l })}\n`).join(''));
  return path;
}
const said = (text: string) => ({ type: 'user', message: { role: 'user', content: text } });

let serves: Array<ReturnType<typeof serve>> = [];
function serve() {
  const p = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', 'serve'], { env, stdin: 'pipe', stdout: 'ignore', stderr: 'ignore' });
  return { end: async () => { p.stdin.end(); await p.exited; } };
}
const sockets = () => { const at = join(home, '.gbrain', 'run'); return existsSync(at) ? readdirSync(at).filter(f => /^resolve-.*\.sock$/.test(f)) : []; };
async function until(good: () => boolean | Promise<boolean>, ms: number) {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(200)) if (await good()) return true;
  return false;
}

describe.skipIf(!PROGRAM)('hooks on the rust-next engine', () => {
  beforeAll(async () => {
    mkdirSync(join(home, '.gbrain'));
    mkdirSync(work);
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'rust-next', database_path: dir, rust_next_bin: PROGRAM }));
    const sources = ['team', 'olga'].map(source => ({ source, root: join(home, source), branch: 'main' }));
    for (const { root } of sources) await run(['git', 'init', '-q', '-b', 'main', root]);
    writeFileSync(join(home, 'sources.json'), JSON.stringify(sources));
    await run([PROGRAM, 'create', dir, '--columns', '{"tiny_4":4}', '--sources', join(home, 'sources.json')]);
    const changes = [{ PutSettings: { owner: 'olga' } }, ...['olga', 'alice'].map(m => ({ PutMember: { id: m, email: `${m}@example.com` } })), { PutSource: { id: 'team' } }, { PutSource: { id: 'olga', owner_only: true } }];
    writeFileSync(join(home, 'changes.jsonl'), changes.map(c => `${JSON.stringify({ change: c })}\n`).join(''));
    writeFileSync(join(home, 'vectors.jsonl'), '');
    await run([PROGRAM, 'load', dir, '--changes', join(home, 'changes.jsonl'), '--vectors', join(home, 'vectors.jsonl')]);
    await save('team', 'people/alice-example', '---\ntype: person\ntitle: Alice Example\n---\n# Alice Example\n\nAlice repairs quagswick kettles.\n');
    await save('team', 'notes/market', '---\ntype: note\ntitle: Market\n---\n# Market\n\nWhere to buy tea.\n');
    await save('olga', 'people/charlie-example', '---\ntype: person\ntitle: Charlie Example\n---\n# Charlie Example\n\nCharlie moves to Brimswale.\n');
    await save('team', 'people/dana-example', '---\ntype: person\ntitle: Dana Example\nvisibility: private\n---\n# Dana Example\n\nDana leaves the company.\n');
    await gbrain(['remember', 'The kettle is descaled on Mondays', '--provenance', 'she said so', '--source', 'team']);
    await gbrain(['remember', 'The key is under the third pot', '--provenance', 'she said so', '--source', 'olga']);
    serves = [serve()];
    expect(await until(() => sockets().length === 1, 30_000)).toBe(true);
  }, 120_000);
  afterAll(async () => {
    await Promise.all(serves.map(s => s.end()));
    await Bun.spawn([PROGRAM, 'stop', dir], { stdout: 'ignore' }).exited;
    rmSync(home, { recursive: true, force: true });
  }, 60_000);

  test('a prompt brings the pages it names, each only to who may read it, and none for a common word', async () => {
    const both = 'What do Alice Example, Dana Example and Charlie Example need?';
    const owner = await prompt(both, 'olga');
    expect(owner).toContain('people/alice-example');
    expect(owner).toContain('quagswick kettles');
    expect(owner).toContain('Charlie moves to Brimswale');
    expect(owner).toContain('Dana leaves the company');
    expect(owner).toContain(SHOWN);
    expect(await prompt('And Alice Example?', 'olga', { session_id: 's-open' })).not.toContain(SHOWN);
    for (const who of ['alice', 'nobody-known', null]) {
      const theirs = await prompt(both, who);
      if (who !== 'nobody-known') expect(theirs, String(who)).toContain('people/alice-example');
      expect(theirs, String(who)).not.toMatch(/charlie-example|Brimswale|dana-example|leaves/);
    }
    expect(await prompt('is the market open today?', 'olga')).toBe('');
    // What the session has already been given doesn't come again.
    await gbrain(['config', 'set', 'context.private_notes', 'false']);
    const less = await prompt(both, 'olga');
    await gbrain(['config', 'set', 'context.private_notes', 'true']);
    expect(less).toContain('people/alice-example');
    expect(less).not.toContain('dana-example');
    const block = { type: 'attachment', attachment: { type: 'hook_additional_context', hookEvent: 'UserPromptSubmit', content: [owner] } };
    const again = await prompt(both, 'olga', { session_id: 's-again', transcript_path: log('s-again', [said(both), block]) });
    expect(again).toBe('');
  }, 120_000);

  test('a session starts with the newest facts, and says what is new when it goes on', async () => {
    // What was saved a moment before a session starts counts as new in it.
    await Bun.sleep(DELTA_COMMIT_LAG_MS + 1500);
    const first = await begin('s-new', 'olga');
    expect(first).toContain('The kettle is descaled on Mondays');
    expect(first).not.toMatch(/key is under/);
    await save('team', 'notes/kettle-two', '# Kettle two\n\nA second kettle\n');
    const open = await begin('s-new', 'olga', 'resume');
    expect(open).toContain('notes/kettle-two');
    expect(open + first).not.toContain(SHOWN);
    await save('olga', 'notes/lamp', '# Lamp of olga\n\nA lamp\n');
    const on = await begin('s-new', 'olga', 'resume');
    expect(on).toContain('notes/lamp');
    expect(on).toContain(SHOWN);
    // A fact that everybody gets says to the owner alone that it's about a private page.
    await gbrain(['remember', 'The meeting is on Friday', '--provenance', 'she said so', '--source', 'team', '--entity', 'Dana Example']);
    const about = await begin('s-new', 'olga', 'resume');
    expect(about).toContain('The meeting is on Friday');
    expect(about).toContain('dana-example');
    expect(about).toContain(SHOWN);
    await begin('s-other', null);
    await save('team', 'notes/kettle-three', '# Kettle three\n\nA third kettle\n');
    await save('olga', 'notes/lamp-two', '# Second lamp of olga\n\nA lamp\n');
    const other = await begin('s-other', null, 'resume');
    expect(other).toContain('notes/kettle-three');
    expect(other).not.toMatch(/lamp/i);
    expect(other).toContain("can't tell whose session this is");
  }, 120_000);

  test('after its text was shortened a session gets the pages it was about, and no copy of the chat is made', async () => {
    const turns = [said('Alice Example and Charlie Example come on Friday.')];
    const input = { session_id: 's-short', transcript_path: log('s-short', turns) };
    await hook('compact', input, 'olga');
    const short = await begin('s-short', 'olga', 'compact');
    expect(short).toContain('Charlie moves to Brimswale');
    expect(short).toContain(SHOWN);
    const other = await begin('s-short', 'alice', 'compact');
    expect(other).toContain('people/alice-example');
    expect(other).not.toMatch(/Brimswale/);
    for (const event of ['stop', 'session-end']) await hook(event, input, 'olga');
    const texts = Array.from(new Bun.Glob('**/*').scanSync({ cwd: join(home, '.gbrain'), dot: true, onlyFiles: true }));
    for (const at of texts) if (!at.endsWith('.sock')) expect(await Bun.file(join(home, '.gbrain', at)).text(), at).not.toContain('come on Friday');
  }, 120_000);

  test('a chat in which private notes were shown is a private page, also where everybody reads the others', async () => {
    const answer = (text: string) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
    const block = { type: 'attachment', attachment: { type: 'hook_additional_context', hookEvent: 'UserPromptSubmit', content: [await prompt('What does Dana Example do?', 'olga', { session_id: 's-shown' })] } };
    log('s-shown', [said('What does Dana Example do?'), block, answer('She goes to another firm.')]);
    log('s-plain', [said('What does Alice Example do?'), answer('She repairs quagswick kettles.')]);
    await gbrain(['transcripts', 'archive', 'on', '--source', 'team']);
    const { days } = JSON.parse(await gbrain(['transcripts', 'archive', 'backfill', '--from', '2026-11-09', '--to', '2026-11-09', '--json'])) as { days: Array<{ slug: string; status: string }> };
    const pages = await Promise.all(days.map(d => gbrain(['get', d.slug, '--source', 'team'])));
    expect(pages.find(p => p.includes('another firm'))).toContain('visibility: private');
    const plain = pages.find(p => p.includes('She repairs quagswick'))!;
    expect(plain).toBeTruthy();
    expect(plain).not.toContain('visibility: private');
  }, 120_000);

  test('another serve answers once the first has ended', async () => {
    serves.push(serve());
    await Bun.sleep(3000);
    await serves.shift()!.end();
    expect(await until(async () => (await prompt('And Alice Example?', 'olga')).includes('alice-example'), 60_000)).toBe(true);
  }, 120_000);
});
