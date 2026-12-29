import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanMachines, findLeaks, machine, piped, type Machine } from './helpers/custody-home.ts';

afterEach(cleanMachines);
const CHILD = join(import.meta.dir, 'helpers', 'custody-kill-child.ts');

function runKilled(m: Machine, at: number, args: string[], stdin = ''): { killed: boolean; seen: number; exit: number } {
  const env = Object.fromEntries(Object.entries({ ...process.env, ...m.env }).filter((item): item is [string, string] => item[1] !== undefined));
  const done = spawnSync(process.execPath, [CHILD, String(at), ...args], { env, input: stdin });
  if (done.signal === 'SIGKILL') return { killed: true, seen: at, exit: -1 };
  return { killed: false, ...JSON.parse(done.stdout.toString()) };
}

/** Kills the command at every step in turn, each time on a fresh machine, then checks what is left. */
async function atEveryStep(prepare: () => Promise<{ m: Machine; args: string[]; stdin?: string; key: string }>, check: (m: Machine, key: string, step: number, args: string[]) => Promise<void>): Promise<number> {
  for (let step = 1; ; step++) {
    const { m, args, stdin, key } = await prepare();
    const done = runKilled(m, step, args, stdin);
    if (!done.killed) { expect(done.exit).toBe(0); expect(step).toBeGreaterThan(3); return step - 1; }
    await check(m, key, step, args);
    cleanMachines();
  }
}
async function get(m: Machine, id: string, key: string, more: string[] = []): Promise<string> {
  const out = join(m.root, `r-${Math.random().toString(16).slice(2)}`);
  const done = await m.run(['get', id, '--recovery-key-stdin', '--out', out, ...more], piped(key));
  return done.exit === 0 ? readFileSync(out, 'latin1') : done.json.code;
}
/** Unfinished work, and any encrypted file that no record names. */
const leftovers = (m: Machine): string[] => {
  const { credentials, unverified } = m.state();
  const kept = new Set([...credentials.flatMap((entry: any) => entry.previous), ...unverified].map((record: any) => `${record.version_id}.age`));
  return [...readdirSync(m.gbrain), ...readdirSync(m.custody), ...(existsSync(m.creds) ? readdirSync(m.creds) : [])].filter(name => /^(custody\.new-|\.staged-|custody-switch|staged$|set-aside$)/.test(name)).concat(readdirSync(join(m.custody, 'versions')).filter(name => !kept.has(name)));
};

describe('a real kill at every step', () => {
  test('put --replace keeps the old version or the new one, and never loses a byte', async () => {
    let kept = 0;
    await atEveryStep(async () => {
      const m = machine(); const { key } = await m.init();
      await m.run(['put', 'a', '--type', 'secret_file', '--stdin'], piped('first value that is long'));
      return { m, key, args: ['put', 'a', '--type', 'secret_file', '--stdin', '--replace', '--accept-loss', '--json'], stdin: 'second value that is long' };
    }, async (m, key, step) => {
      const read = await get(m, 'a', key);
      expect(['first value that is long', 'second value that is long', 'custody_entry_damaged']).toContain(read);
      expect((await m.run(['auto-backup', 'off'])).exit).toBe(0);
      const after = await get(m, 'a', key);
      expect([step, ['first value that is long', 'second value that is long'].includes(after)]).toEqual([step, true]);
      if (after.startsWith('second')) expect(await get(m, 'a', key, ['--previous'])).toBe('first value that is long');
      // The new value can be in no other place when it was staged and not recorded, so it stays, and every look names it.
      const left = leftovers(m), named = (await m.run(['status'])).json.leftovers;
      expect([step, left.length > 0 && after.startsWith('second')]).toEqual([step, false]);
      expect(named).toEqual(left.map(name => ({ kind: 'encrypted_files', path: join(m.creds, name), keep: null })));
      if (left.length > 0) kept++;
      expect(findLeaks(m.gbrain, [Buffer.from('first value that is long'), Buffer.from('second value that is long')])).toEqual([]);
    });
    expect(kept).toBeGreaterThan(0);
  }, 120_000);

  test('init never deletes a key that something else put where its own would have gone', async () => {
    const other = machine(); await other.init();
    const foreign = readFileSync(other.state().machine_key.path);
    let swapped = 0;
    await atEveryStep(async () => {
      const m = machine();
      return { m, key: '', args: ['init', '--recovery-out', join(m.root, 'recovery.key'), '--machine-key', join(m.root, 'mine.key'), '--json'] };
    }, async (m, _key, step) => {
      const path = join(m.root, 'mine.key');
      const placed = existsSync(m.custody) ? false : (writeFileSync(path, foreign, { mode: 0o600 }), true);
      const next = await m.run(['init', '--recovery-out', join(m.root, 'second.key')]);
      if (!placed) return;
      swapped++;
      expect([step, next.exit, existsSync(path) && readFileSync(path).equals(foreign)]).toEqual([step, 0, true]);
      expect(readdirSync(m.gbrain).filter(name => name.startsWith('custody.new-'))).toEqual([]);
    });
    expect(swapped).toBeGreaterThan(0);
  }, 120_000);

  test('a credentials folder with only an old set in it is damaged, not new', async () => {
    const m = machine();
    mkdirSync(join(m.creds, '.old-20260101T000000Z'), { recursive: true, mode: 0o700 });
    const done = await m.run(['init', '--recovery-out', join(m.root, 'recovery.key')]);
    expect([done.exit === 0, existsSync(m.custody), existsSync(join(m.root, 'recovery.key'))]).toEqual([false, false, false]);
  });

  test('a first restore leaves no store or the whole store', async () => {
    const a = machine(); const { key } = await a.init();
    for (const id of ['one', 'two']) await a.run(['put', id, '--type', 'secret_file', '--stdin'], piped(id));
    const bundle = join(a.root, 'out', 'b.age');
    const { json } = await a.run(['backup', '--out', bundle]);
    const bytes = readFileSync(bundle);
    cleanMachines();
    await atEveryStep(async () => {
      const m = machine(); const file = join(m.root, 'b.age');
      await Bun.write(file, bytes);
      const args = ['restore', file, '--recovery-key-stdin', '--bundle-sha256', json.bundle_sha256];
      const plan = await m.run(args, piped(key));
      return { m, key, args: [...args, '--apply', '--expect', plan.json.hash, '--json'], stdin: key };
    }, async (m, _key, step, args) => {
      const list = await m.run(['list']);
      expect([step, [0, 2].includes(list.json.credentials?.length ?? 0)]).toEqual([step, true]);
      const again = args.slice(0, args.indexOf('--apply'));
      const plan = await m.run(again, piped(key));
      expect((await m.run([...again, '--apply', '--expect', plan.json.hash], piped(key))).exit).toBe(0);
      expect([await get(m, 'one', key), await get(m, 'two', key)]).toEqual(['one', 'two']);
      expect(leftovers(m)).toEqual([]);
    });
  }, 120_000);

  test('start-over leaves the old store whole and ends with one working store', async () => {
    const outcomes = new Set<boolean>();
    await atEveryStep(async () => {
      const m = machine(); const { key } = await m.init();
      for (const id of ['one', 'two']) await m.run(['put', id, '--type', 'secret_file', '--stdin'], piped(id));
      cpSync(m.creds, join(m.root, 'before'), { recursive: true });
      return { m, key, args: ['init', '--start-over', '--recovery-out', join(m.root, 'new.key'), '--json'] };
    }, async (m, _key, step) => {
      expect((await m.run(['auto-backup', 'off'])).exit).toBe(0);
      const old = readdirSync(m.gbrain).filter(name => name.startsWith('custody.old-'));
      // Before the switch is recorded nothing has moved, and the store in use is the old one.
      const recorded = existsSync(join(m.root, 'new.key')) && m.state().recovery.written_to === join(m.root, 'new.key');
      expect([step, old.length]).toEqual([step, recorded ? 1 : 0]);
      outcomes.add(recorded);
      for (const name of readdirSync(join(m.root, 'before'))) expect(readFileSync(join(recorded ? join(m.gbrain, old[0]!, 'creds') : m.creds, name)).equals(readFileSync(join(m.root, 'before', name)))).toBe(true);
      expect(leftovers(m)).toEqual([]);
      if (!recorded) return;
      expect((await m.run(['put', 'new', '--type', 'secret_file', '--stdin'], piped('new'))).exit).toBe(0);
      expect(await get(m, 'new', readFileSync(join(m.root, 'new.key'), 'utf8').trim())).toBe('new');
    });
    expect(outcomes.size).toBe(2);
  }, 120_000);
});
