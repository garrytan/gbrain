/**
 * Logins that gbrain hid in a saved chat, on the way to the rust-next engine and back, with made-up chats.
 *
 * 1. Protects: a login that is hidden on a chat's page stays hidden as the chat goes on: once the brain has moved, once it is back, and in a brain that
 *    moved before the move took along what is recorded of its chats.
 * 2. Fails when: `engine move` or `engine back` leaves that record behind, or the archive doesn't ask it.
 * 3. Needs the built program: GBRAIN_TEST_RUST_NEXT_BIN is its absolute path. The old brain is PGLite, or Postgres with GBRAIN_TEST_COPY_DATABASE_URL.
 * 4. No production seam: the commands run as their own processes.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { emptyDatabase } from './empty-database.ts';

const PROGRAM = process.env.GBRAIN_TEST_RUST_NEXT_BIN!, POSTGRES = process.env.GBRAIN_TEST_COPY_DATABASE_URL;
const home = realpathSync(mkdtempSync(join(tmpdir(), 'hc-')));
const { DATABASE_URL: _a, GBRAIN_DATABASE_URL: _b, GBRAIN_SOURCE: _c, GROK_HOME: _d, CODEX_HOME: _e, HERMES_HOME: _f, CLAUDE_CONFIG_DIR: _g, ...rest } = process.env as Record<string, string>;
const env = { ...rest, HOME: home, GBRAIN_HOME: home, TZ: 'UTC', GBRAIN_SEARCH_ARMS: 'keyword', GBRAIN_RUST_NEXT_BIN: PROGRAM };
const config = join(home, '.gbrain', 'config.json');

async function gbrain(args: string[]) {
  const p = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', ...args], { env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, code, all: out + err };
}
const ok = async (args: string[]) => { const r = await gbrain(args); expect(r.code, `gbrain ${args.join(' ')}\n${r.all}`).toBe(0); return r.out; };
const archive = () => ok(['transcripts', 'archive', 'backfill', '--from', '2026-11-01', '--to', '2026-11-30', '--json']);
const dirs: string[] = [];
const move = async () => { dirs.push(join(home, `r${dirs.length}`)); await ok(['engine', 'move', '--to', dirs.at(-1)!]); await ok(['transcripts', 'archive', 'on']); };

/** A chat about one login. `from`: the first day that its file has. */
interface Chat { id: string; login: string; named: number }
const chat = (n: number, named = 1): Chat => ({ named, id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, login: `Quag${n}${'whistle'}@harbour.example` });
function write({ id, login, named }: Chat, from: number, to: number) {
  const folder = join(home, '.claude', 'projects', 'work');
  mkdirSync(folder, { recursive: true });
  const said = Array.from({ length: to - from + 1 }, (_, i) => from + i).map(n => ({ at: `2026-11-${String(n + 1).padStart(2, '0')}T08:00:00.000Z`, text: n === named ? `The mail server's password is ${login}` : `Day ${n}: ${n < named ? 'Hello' : `${login} again`}, and write to charlie${n}@widget-co.example.` }));
  writeFileSync(join(folder, `${id}.jsonl`), said.map(({ at, text }, i) => `${JSON.stringify({ type: 'user', uuid: `${id}-${at}-${i}`, parentUuid: null, isSidechain: false, sessionId: id, cwd: '/home/alice-example/work', timestamp: at, version: '2.1.0', message: { role: 'user', content: text } })}\n`).join(''));
}
/** What the pages of that day say, of every chat. */
async function dayOf(n: number): Promise<string> {
  const on = `2026-11-${String(n + 1).padStart(2, '0')}`;
  const slugs = (await ok(['list', '--source', 'conversations', '--limit', '100'])).split('\n').map(l => l.split('\t')[0]!).filter(slug => slug.includes(`/${on}/`));
  return (await Promise.all(slugs.map(slug => ok(['get', slug, '--source', 'conversations'])))).join('\n');
}

describe.skipIf(!PROGRAM)('logins hidden in a chat, over to the Rust engine and back', () => {
  const [before, during, early, gone, late] = [chat(1), chat(2), chat(3), chat(4), chat(5, 3)];
  beforeAll(async () => {
    if (POSTGRES) await emptyDatabase(POSTGRES);
    await ok(['init', ...(POSTGRES ? ['--url', POSTGRES] : ['--pglite']), '--no-embedding', '--non-interactive']);
    for (const c of [before, early, gone, late]) write(c, 1, 2);
    await archive();
    expect(await dayOf(2)).toContain('charlie2@widget-co.example');
    for (const c of [before, early, gone]) expect(await dayOf(1) + await dayOf(2)).not.toContain(c.login);
  }, 180_000);
  afterAll(async () => { for (const dir of dirs) await Bun.spawn([PROGRAM, 'stop', dir], { stdout: 'ignore', stderr: 'ignore' }).exited; rmSync(home, { recursive: true, force: true }); });

  test('one that was hidden before the move stays hidden after it, and one that was hidden there stays so after the way back', async () => {
    await move();
    write(before, 2, 3);
    write(during, 1, 2);
    await archive();
    const third = await dayOf(3);
    expect(third).toContain('charlie3@widget-co.example');
    expect(third).not.toContain(before.login);
    expect(await dayOf(2)).not.toContain(during.login);
    const folder = join(dirs[0]!, 'chats.redacted'), records = readdirSync(folder);
    expect(records.length).toBe(5);
    for (const name of records) expect(readFileSync(join(folder, name), 'utf8')).not.toMatch(/Quag|whistle|harbour|charlie|widget/);

    await ok(['engine', 'back']);
    write(before, 3, 4);
    write(during, 2, 4);
    await archive();
    const fourth = await dayOf(4);
    expect(fourth.split('charlie4@widget-co.example').length).toBe(3);
    for (const { login } of [before, during]) expect(await dayOf(3) + fourth).not.toContain(login);
  }, 300_000);

  test('a brain that moved without the record gets it from the brain it was, and saves no chat while that one can\'t be opened', async () => {
    await move();
    // Named and hidden here by a gbrain that kept no record.
    write(late, 1, 4);
    await archive();
    rmSync(join(dirs[1]!, 'chats.redacted'), { recursive: true });
    write(early, 2, 5);
    write(late, 4, 5);
    const is = JSON.parse(readFileSync(config, 'utf8'));
    for (const moved_from of [{ engine: 'postgres', database_url: 'postgresql://nobody@127.0.0.1:1/none' }, { engine: 'pglite', database_path: join(home, 'elsewhere') }]) {
      writeFileSync(config, JSON.stringify({ ...is, moved_from }));
      const refused = await gbrain(['transcripts', 'archive', 'run']);
      expect([refused.code, refused.all]).toEqual([1, expect.stringContaining('take moved_from out of config.json')]);
    }
    writeFileSync(config, JSON.stringify(is));
    await archive();
    const fifth = await dayOf(5);
    expect(fifth).toContain('charlie5@widget-co.example');
    for (const { login } of [early, late]) expect(await dayOf(4) + fifth).not.toContain(login);

    // The brain it was is gone for good: what the pages hide decides, and no other address is shown that no page shows.
    rmSync(join(dirs[1]!, 'chats.redacted'), { recursive: true });
    const { moved_from: _, ...alone } = is;
    writeFileSync(config, JSON.stringify(alone));
    write(gone, 2, 6);
    await archive();
    const sixth = await dayOf(6);
    expect(sixth).toContain('Day 6:');
    expect(sixth).not.toContain(gone.login);
  }, 300_000);
});
