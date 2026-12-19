/**
 * Ctrl-C on `gbrain sync` ends the process by SIGINT once the run has stopped cleanly and printed its summary.
 *
 * sync owns SIGINT (#1633 Part B): the handler aborts the run, which returns `partial` with its locks released. The CLI
 * then exited 0, the code of a `--timeout` partial, so a shell script running `gbrain sync && gbrain embed --stale` went on
 * to the next command after the user pressed Ctrl-C: a shell stops a script only when the child died by SIGINT. The run
 * now leaves an exit verdict of 130 with SIGINT as the signal to end by, and the CLI's exit seam raises it after the flush.
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSync } from '../src/commands/sync.ts';
import * as forceExit from '../src/core/cli-force-exit.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import { _resetForTests, installSignalHandlers } from '../src/core/process-cleanup.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const exitSignal = (): unknown => ('currentExitSignal' in forceExit ? (forceExit as { currentExitSignal(): unknown }).currentExitSignal() : null);
const seam = join(import.meta.dir, '../src/core/cli-force-exit.ts');

/** A child that handles SIGINT itself, as sync does, then ends through the CLI's exit seam with the verdict sync leaves. */
const CHILD = `
const { setCliExitSignal, setCliExitVerdict, flushThenExit } = await import(${JSON.stringify(seam)});
process.on('SIGINT', () => {
  process.stdout.write('stopped cleanly\\n');
  setCliExitVerdict(130);
  setCliExitSignal?.('SIGINT');
  flushThenExit(130);
});
process.stdout.write('ready\\n');
setInterval(() => {}, 1000);
`;
const childFile = join(mkdtempSync(join(tmpdir(), 'gbrain-sigint-exit-')), 'child.ts');
writeFileSync(childFile, CHILD);

function runChild(args: string[], detached: boolean): Promise<{ code: number | null; signal: NodeJS.Signals | null; out: string; pid: number }> {
  return new Promise(resolve => {
    const child = spawn(args[0]!, args.slice(1), { detached, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let sent = false;
    const onData = (d: Buffer) => {
      out += d.toString();
      if (!sent && out.includes('ready')) { sent = true; process.kill(detached ? -child.pid! : child.pid!, 'SIGINT'); }
    };
    child.stdout!.on('data', onData);
    child.stderr!.on('data', onData);
    child.on('close', (code, signal) => resolve({ code, signal, out, pid: child.pid! }));
  });
}

afterEach(() => { installFaultHook(undefined); _resetForTests(); _resetCliExitVerdictForTests(); process.exitCode = 0; });

describe('ending by the signal a command handled', () => {
  test('the exit seam ends the process by SIGINT after the output, with a SIGINT listener still installed', async () => {
    const r = await runChild([process.execPath, childFile], false);
    expect(r.out).toContain('stopped cleanly');
    expect({ code: r.code, signal: r.signal }).toEqual({ code: null, signal: 'SIGINT' });
  }, 30_000);

  test('Ctrl-C to a script (SIGINT to its process group) stops the script, not only the command', async () => {
    const script = `'${process.execPath}' '${childFile}' && echo NEXT-COMMAND; echo SCRIPT-WENT-ON`;
    const r = await runChild(['bash', '-c', script], true);
    expect(r.out).toContain('stopped cleanly');
    expect(r.out).not.toContain('NEXT-COMMAND');
    expect(r.out).not.toContain('SCRIPT-WENT-ON');
    expect(r.signal).toBe('SIGINT');
  }, 30_000);
});

const SYNC = ['--source', 'default', '--no-pull', '--no-embed', '--json'];
const git = (root: string, args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', '-c', 'commit.gpgsign=false', ...args],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const page = (i: number, tag: string) => `---\ntype: concept\ntitle: p${i}\n---\n\nNote ${i}${tag}.\n`;
const seed = ({ root }: { root: string }) => {
  git(root, ['init', '-q']);
  for (let i = 0; i < 40; i++) { mkdirSync(join(root, `d${i % 4}`), { recursive: true }); writeFileSync(join(root, `d${i % 4}/p${i}.md`), page(i, '')); }
  git(root, ['add', '-A']); git(root, ['commit', '-qm', 'init']);
};
const quiet = async <T>(run: () => Promise<T>): Promise<T> => {
  const out = spyOn(process.stdout, 'write').mockImplementation((() => true) as never);
  try { return await run(); } finally { out.mockRestore(); }
};

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  test(`[${backend}] gbrain sync stopped by Ctrl-C mid-pass leaves exit 130 by SIGINT, and the next sync completes`, () => managedBrain(async ({ engine }) => {
    const exit = spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const kill = spyOn(process, 'kill').mockImplementation((() => true) as never);
    try {
      installSignalHandlers();
      let sent = false;
      installFaultHook(point => { if (point === 'sync:round_start' && !sent) { sent = true; process.emit('SIGINT' as never); } });
      await quiet(() => runSync(engine, SYNC, { ownSignals: true }));
      installFaultHook(undefined);
      expect(sent).toBe(true);
      expect(currentExitCode()).toBe(130);
      expect(exitSignal()).toBe('SIGINT');
      expect(exit).not.toHaveBeenCalled();
      expect(kill).not.toHaveBeenCalled();

      _resetCliExitVerdictForTests();
      await quiet(() => runSync(engine, SYNC, { ownSignals: true }));
      expect(currentExitCode()).toBe(0);
      expect(exitSignal()).toBe(null);
    } finally { exit.mockRestore(); kill.mockRestore(); }
  }, { databaseUrl, setup: seed }), 120_000);
}
