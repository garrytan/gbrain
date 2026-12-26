import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { custodyEntry } from '../src/commands/doctor/checks/custody.ts';
import { remoteCheckNames } from '../src/commands/doctor/registry.ts';
import { writeLastKnown } from '../src/commands/doctor/last-known.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import { CUSTODY_COMMANDS, parseCustodyArgs } from '../src/commands/custody.ts';
import { parseGlobalFlags } from '../src/core/cli-options.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { creationTime } from '../src/core/custody/recognition.ts';
import { cleanMachines, findLeaks, machine, piped, tree, type Machine } from './helpers/custody-home.ts';
import { withEnv } from './helpers/with-env.ts';

afterEach(cleanMachines);
const CLI = join(import.meta.dir, '..', 'src', 'cli.ts');
const SECRETS = ['AGE-SECRET-KEY-PQ-1CANARYCANARYCANARY', '-----BEGIN OPENSSH PRIVATE KEY-----CANARY', 'CANARY plain Password9'];

/** The real entry point in its own process, outside the test runner's mode. */
function cli(m: Machine, args: string[], more: Record<string, string> = {}, input = ''): { exit: number | null; out: string } {
  const env = Object.fromEntries(Object.entries({ ...process.env, ...m.env, NODE_ENV: undefined, ...more }).filter((item): item is [string, string] => item[1] !== undefined));
  const done = spawnSync(process.execPath, [CLI, ...args], { env, input, cwd: m.home });
  return { exit: done.status, out: `${done.stdout}${done.stderr}` };
}
const message = (run: () => unknown): string => { try { run(); } catch (error) { const e = error as { message: string; suggestion?: string; facts?: unknown }; return `${e.message} ${e.suggestion ?? ''} ${JSON.stringify(e.facts ?? '')}`; } throw new Error('was not refused'); };

describe('custody never repeats what was typed', () => {
  test('an extra argument, an unknown option and an invalid name', async () => {
    const m = machine(); await m.init();
    const before = tree(m.custody);
    for (const secret of SECRETS) for (const args of [[secret], ['list', secret], ['list', `--${secret}`], ['list', `--${secret}=1`], ['list', '--', secret], ['get', secret, '--out', 'x', secret], ['put', `Bad ${secret}`, '--type', 'secret_file', '--stdin'],
      ['put', 'a', '--type', secret, '--stdin'], ['recovery', secret], ['auto-backup', secret], ['accept', 'a', '--fingerprint', secret], ['accept', 'a', '--bundle-sha256', secret], ['put', 'a', '--type', 'secret_file', '--mode', secret, '--stdin'],
      ['restore', '--from-storage', secret, '--recovery-key-stdin'], ['remove', 'a', '--apply', '--expect', secret], ['remove', '--pending', secret], ['get', 'a', '--version', secret, '--out', join(m.root, 'x'), '--recovery-key-stdin']]) {
      for (const run of [m.run, m.text]) {
        const done = await run(args, piped('x'));
        expect([args[0], done.exit]).not.toEqual([args[0], 0]);
        expect(`${done.out}${done.err}`).not.toContain('CANARY');
      }
    }
    expect(tree(m.custody)).toBe(before);
    expect((await m.run(['list', SECRETS[0]!])).json.message).toContain('shell history');
    expect((await m.run(['put', 'good-name', '--type', 'secret_file', '--stdin'], piped('x'))).exit).toBe(0);
  });

  test('a value given to an option that takes none, and a repeated option', () => {
    for (const secret of SECRETS) {
      for (const args of [['list', `--json=${secret}`], ['get', 'a', `--replace=${secret}`], ['get', 'a', '--out', secret, '--out', secret], ['get', 'a', '-x', secret]]) expect(message(() => parseCustodyArgs(args))).not.toContain('CANARY');
    }
  });

  test('every global flag, before and after the command, in both spellings', () => {
    for (const command of [['custody', 'list'], ['backup', 'status']]) for (const secret of SECRETS) for (const flag of ['--brain', '--wait', '--timeout', '--progress-interval']) {
      for (const args of [[flag, secret, ...command], [`${flag}=${secret}`, ...command], [...command, flag, secret], [...command, `${flag}=${secret}`]]) {
        const text = args.includes(flag) && secret.startsWith('-') ? message(() => parseCustodyOrRefuse(args)) : message(() => parseGlobalFlags(args));
        expect(text).not.toContain('CANARY');
      }
    }
    expect(message(() => parseGlobalFlags(['search', 'x', '--brain', 'Not An Id']))).toContain('Not An Id');
    expect(parseGlobalFlags(['custody', 'list', '--timeout', '30s', '--quiet']).rest).toEqual(['custody', 'list']);
  });

  test('a key as the value of any option or as an argument is refused before anything is made', async () => {
    const m = machine();
    const before = tree(m.root);
    const keys = ['AGE-SECRET-KEY-PQ-1CANARY', 'age-secret-key-pq-1canary', join(m.root, 'AGE-SECRET-KEY-PQ-1CANARY', 'file'), SECRETS[1]!, ['ghp', 'Canary'.repeat(6)].join('_')];
    let tried = 0;
    for (const [command, { options, positionals }] of Object.entries(CUSTODY_COMMANDS)) for (const key of keys) {
      const values = Object.keys(options).filter(name => options[name] === 'value');
      for (const more of [...values.flatMap(name => [[`--${name}`, key], [`--${name}=${key}`]]), ...(positionals[1] ? [[key]] : [])]) {
        const done = await m.run([...command.split(' '), ...more], piped('x'));
        expect([command, more[0]!.split('=')[0], done.json.code, done.json.changed, /canary/i.test(`${done.out}${done.err}`)]).toEqual([command, more[0]!.split('=')[0], 'custody_input_invalid', 'nothing', false]);
        tried++;
      }
    }
    expect(tried).toBeGreaterThan(200);
    expect(tree(m.root)).toBe(before);
  }, 60_000);

  test('the real command refuses them too, starts nothing and says nothing else', () => {
    const m = machine();
    for (const args of [['--brain', 'CANARY secret', 'custody', 'list'], ['custody', 'list', '--timeout=CANARY'], ['--progress-interval=CANARY', 'custody', 'list', '--json'], ['custody', 'CANARY'], ['--as', 'CANARY', 'custody', 'list'],
      ['custody', 'init', '--recovery-out', join(m.root, 'AGE-SECRET-KEY-PQ-1CANARY')], ['custody', 'get', 'a', '--out=age-secret-key-pq-1canary'], ['--brain=AGE-SECRET-KEY-PQ-1CANARY', 'custody', 'list']]) {
      const done = cli(m, args);
      expect([args.join(' '), done.exit, /canary/i.test(done.out)]).toEqual([args.join(' '), 2, false]);
    }
    expect(existsSync(m.gbrain)).toBe(false);
    expect(cli(m, ['custody', 'list'])).toEqual({ exit: 0, out: 'No credentials are stored here.\n' });
  }, 60_000);
});
function parseCustodyOrRefuse(args: string[]): void {
  const { rest } = parseGlobalFlags(args);
  parseCustodyArgs(rest.slice(1));
}

describe('a secret typed in front of the command, or as the command', () => {
  test('is never shown, whatever option it was given to', () => {
    const m = machine(), key = SECRETS[1]!;
    for (const args of [...['custody', 'backup'].flatMap(command => [['--foo=CANARY pass', command, 'status'], ['--foo', 'CANARY-pass', command, 'status'], ['--room', key, command, 'status'], ['--brain', key, command, 'status'], ['--foo', key, command, 'status']]),
      [key], [SECRETS[0]!], [`${SECRETS[0]!}=x`], ['CANARY pass word'], ['--CANARY pass word'], ['CANARY/Pass+word==']]) {
      const done = cli(m, args);
      expect([args.join(' '), done.exit === 0, /canary/i.test(done.out)]).toEqual([args.join(' '), false, false]);
    }
    expect(findLeaks(m.home, [Buffer.from('CANARY')])).toEqual([]);
    expect(cli(m, ['no-such-command']).out).toContain('no-such-command');
  }, 120_000);
});

describe('settings and folders', () => {
  test('a recovery key inside any gbrain folder is not read, also the usual one when GBRAIN_HOME names another', async () => {
    const m = machine(); const { key } = await m.init();
    await m.run(['put', 'a', '--type', 'secret_file', '--stdin'], piped('x'));
    const usual = join(m.home, 'usual', '.gbrain'); mkdirSync(usual, { recursive: true });
    for (const [folder, env] of [[m.gbrain, {}], [usual, { HOME: join(m.home, 'usual') }]] as const) {
      const path = join(folder, 'saved.key'); writeFileSync(path, `${key}\n`, { mode: 0o600 });
      const done = cli(m, ['custody', 'get', 'a', '--recovery-key-file', path, '--out', join(m.root, 'out-file'), '--json'], { GBRAIN_HOME: dirname(m.gbrain), ...env });
      expect([done.exit, JSON.parse(done.out).reason, existsSync(join(m.root, 'out-file'))]).toEqual([2, 'key_in_gbrain_folder', false]);
      rmSync(path);
    }
  }, 60_000);

  test('settings that cannot be read stop a write that depends on them, and nothing else', async () => {
    const m = machine(); const { key } = await m.init();
    await m.run(['put', 'a', '--type', 'secret_file', '--stdin'], piped('x'));
    writeFileSync(join(m.gbrain, 'config.json'), '{ "storage": ');
    expect(cli(m, ['custody', 'list']).exit).toBe(0);
    const get = ['custody', 'get', 'a', '--recovery-key-stdin', '--out', join(m.root, 'out-file'), '--json'];
    const refused = cli(m, get, {}, key);
    expect([refused.exit === 0, existsSync(join(m.root, 'out-file'))]).toEqual([false, false]);
    expect(cli(m, [...get, '--allow-unchecked-destination'], {}, key).exit).toBe(0);
    const stored = JSON.parse(cli(m, ['custody', 'backup', '--to-storage', '--json']).out);
    expect([stored.code, stored.reason]).toEqual(['custody_storage_error', 'settings_unreadable']);
  }, 60_000);
});

describe('who may use it', () => {
  test('a restricted member is refused every command, even with the right key', async () => {
    const m = machine(); const { key } = await m.init();
    await m.run(['put', 'a', '--type', 'secret_file', '--stdin'], piped('CANARY value'));
    const before = tree(m.gbrain);
    const member = { GBRAIN_ENFORCED_MEMBER: 'alice-example' };
    for (const args of [['list'], ['status'], ['doctor'], ['get', 'a', '--recovery-key-stdin', '--out', join(m.root, 'x')], ['backup', '--out', join(m.root, 'out', 'b.age')], ['remove', 'a']]) {
      const done = cli(m, ['custody', ...args], member, key);
      expect([args[0], done.exit === 0, done.out.includes('CANARY'), done.out.includes('rk_')]).toEqual([args[0], false, false, false]);
    }
    expect(tree(m.gbrain)).toBe(before);
    expect(cli(m, ['custody', 'get', 'a', '--recovery-key-stdin', '--out', join(m.root, 'y')], {}, key).exit).toBe(0);
  }, 60_000);
});

describe('the local doctor', () => {
  const ask = async (m: Machine, more: Partial<DoctorContext> = {}, member?: string) => withEnv({ ...m.env, GBRAIN_ENFORCED_MEMBER: member }, async () => {
    const ctx = more as DoctorContext;
    return { applies: custodyEntry.appliesTo!(ctx), checks: await custodyEntry.run(ctx) as Array<{ name: string; status: string; message: string }> };
  });

  test('warns the owner by count, and tells a remote caller and a member nothing', async () => {
    const m = machine();
    expect((await ask(m)).checks).toEqual([]);
    await m.init();
    await m.run(['put', 'very-private-name', '--type', 'secret_file', '--stdin'], piped('x'));
    const { checks } = await ask(m);
    expect(checks.map(check => check.status)).toEqual(['warn']);
    expect(checks[0]!.message).toContain('custody_key_on_machine');
    expect(JSON.stringify(checks)).not.toContain('very-private-name');
    expect(await ask(m, { remote: true })).toEqual({ applies: false, checks: [] });
    expect([remoteCheckNames().has('custody'), remoteCheckNames().size > 20]).toEqual([false, true]);
    expect(await ask(m, {}, 'alice-example')).toEqual({ applies: false, checks: [] });
    rmSync(join(m.custody, 'state.json'));
    expect((await ask(m)).checks[0]).toMatchObject({ status: 'warn' });
  });

  test('its result is never stored in the brain', async () => {
    const stored: string[] = [];
    const engine = { executeRaw: async (_sql: string, values: unknown[]) => { stored.push(JSON.stringify(values)); return []; } } as unknown as BrainEngine;
    const done = (name: string, entry: object) => ({ entry: { name, emits: [name], run: async () => [], ...entry }, state: 'done' as const, checks: [{ name, status: 'ok' as const, message: name }], elapsed_ms: 1 });
    await writeLastKnown(engine, [done('other_example', {}), done('custody', custodyEntry)]);
    expect(stored.length).toBe(1);
    expect(stored[0]).toContain('other_example');
    expect(stored[0]).not.toContain('custody');
  });
});

describe('telling two files apart', () => {
  test('a creation time is used only when the disk really has one', () => {
    const m = machine(); const folder = join(m.root, 'd'); mkdirSync(folder); const path = join(folder, 'f');
    writeFileSync(path, 'x');
    const real = statSync(path, { bigint: true });
    const fake = (birthtimeNs: bigint, ctimeNs: bigint) => Object.assign(Object.create(Object.getPrototypeOf(real)), real, { birthtimeNs, ctimeNs });
    expect(creationTime(path, fake(0n, 5n))).toBeNull();
    expect(creationTime(path, fake(3n, 5n))).toBe('3');
    expect(creationTime(join(m.root, 'missing', 'f'), fake(5n, 5n))).toBeNull();
    linkSync(path, join(folder, 'g')); renameSync(path, join(folder, 'h'));
    const moved = statSync(join(folder, 'h'), { bigint: true });
    if (real.birthtimeNs > 0n && moved.birthtimeNs !== moved.ctimeNs) expect(creationTime(join(folder, 'h'), moved)).toBe(String(real.birthtimeNs));
  });
});
