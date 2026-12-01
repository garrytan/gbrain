/**
 * Child process for the Rust owner-protocol tests. It opens a Rust engine on the real store through a napi addon and
 * connects, so it becomes the brain's owner or a client of the owner. Two ways to start it:
 *
 * 1. The failover and client tests (test/rust-owner-failover.test.ts, test/rust-owner-clients.test.ts,
 *    scripts/bench-rust-owner.ts) name the addon in GBRAIN_RUST_ENGINE_ADDON and pass a mode:
 *
 *      bun test/helpers/rust-owner-child.ts <mode> <databasePath> <worker> [count]
 *
 *    Modes (each prints one JSON line per event):
 *    - `writer`: prints `{ready, role}`, then puts pages `fo/w<worker>-<n>` one after another and prints
 *      `{acked: slug}` after each put resolves, until it is killed. The test kills it mid-write.
 *    - `mixed`: prints `{ready, role}`, waits for a line on stdin, then runs `count` operations, alternating a putPage of
 *      `mix/w<worker>-<n>` with a getPage of a page it already wrote. It prints `{done, latencies, errors}` with every
 *      operation's latency in ms and every error's code, then disconnects.
 *
 * 2. The backup tests (test/backup-rust-roundtrip.test.ts, test/backup-rust-preflight.test.ts) start a second process
 *    that OWNS a Rust brain, so `gbrain backup create` in the test process reaches the brain as a client of this owner:
 *
 *      bun test/helpers/rust-owner-child.ts <addon path> <brain dir>
 *
 *    It answers one command per stdin line with `ok`: `put <slug>` writes a page, `admit <uuid>` leaves a queued write
 *    request, `finish <uuid>` cancels it, `quit` exits.
 */
import { loadRustAddon } from '../../src/core/rust-engine/addon-loader.ts';
import { openRustEngine } from '../../src/core/rust-engine.ts';
import { processOrigin, startHostRegistration } from '../../src/core/persistence/host-registration.ts';
import type { RustStore } from '../../src/core/rust-engine/store.ts';

const [mode, databasePath, workerText, countText] = process.argv.slice(2);
const worker = Number(workerText ?? 0);
const count = Number(countText ?? 100);

function say(line: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(line)}\n`);
}

async function runModes(): Promise<void> {
  const addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: process.env.GBRAIN_RUST_ENGINE_ADDON } });
  const engine = openRustEngine({ addon, databasePath: databasePath! });
  await engine.connect({ engine: 'pglite', database_path: databasePath } as never);
  const hostId = process.env.GBRAIN_TEST_OWNER_HOST_ID;
  const fence = hostId && engine.ownerRole === 'owner'
    ? await startHostRegistration(engine, { hostId, origin: processOrigin(hostId, 'local_consumer:test') }).first
    : undefined;
  say({ ready: true, role: engine.ownerRole, pid: process.pid, ...(fence !== undefined ? { fence } : {}) });

  if (mode === 'writer') {
    for (let n = 0; ; n++) {
      const slug = `fo/w${worker}-${n}`;
      await engine.putPage(slug, { type: 'note', title: `Writer ${worker} page ${n}`, compiled_truth: `Page ${n}.` });
      say({ acked: slug });
    }
  }

  if (mode === 'mixed') {
    await new Promise<void>(resolve => process.stdin.once('data', () => resolve()));
    const latencies: number[] = [];
    const errors: string[] = [];
    let written = 0;
    const started = performance.now();
    for (let n = 0; n < count; n++) {
      const at = performance.now();
      try {
        if (n % 2 === 0) {
          await engine.putPage(`mix/w${worker}-${written}`, {
            type: 'note', title: `Mixed ${worker} ${written}`, compiled_truth: `Written by worker ${worker}.`,
          });
          written++;
        } else {
          const page = await engine.getPage(`mix/w${worker}-${Math.max(0, written - 1)}`);
          if (!page) errors.push('read_missing');
        }
      } catch (error) {
        errors.push(String((error as { code?: string }).code ?? (error as Error).name));
      }
      latencies.push(performance.now() - at);
    }
    say({ done: true, role: engine.ownerRole, ms: performance.now() - started, latencies, errors });
    await engine.disconnect();
    process.exit(0);
  }
  throw new Error(`unknown mode ${mode}`);
}

/** The backup tests' owner: `mode` is the addon path and `databasePath` the brain directory. */
async function runBackupOwner(addonPath: string, dir: string): Promise<void> {
  const addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: addonPath } });
  const engine = openRustEngine({ addon, databasePath: dir });
  await engine.connect({ engine: 'rust', database_path: dir } as never);
  if (engine.ownerRole !== 'owner') throw new Error(`expected to own the brain, got ${engine.ownerRole}`);
  const brain = (engine as unknown as { openStore(member: string): RustStore }).openStore('test').brain as unknown as { admitWrite(a: object): Promise<unknown>; finishWrite(p: object, id: string, f: object): Promise<unknown> };
  const principal = { kind: 'local_cli', id: 'writer-1' };
  process.stdout.write('ready\n');
  const decoder = new TextDecoder();
  let buffered = '';
  for await (const chunk of Bun.stdin.stream()) {
    buffered += decoder.decode(chunk);
    for (let at = buffered.indexOf('\n'); at >= 0; at = buffered.indexOf('\n')) {
      const [command, argument] = buffered.slice(0, at).split(' ');
      buffered = buffered.slice(at + 1);
      if (command === 'put') await engine.putPage(argument!, { type: 'note', title: argument!, compiled_truth: `written while a backup runs: ${argument}`, timeline: '' });
      else if (command === 'admit') await brain.admitWrite({ principal, operation: 'put_page', requestId: argument, slug: 'queued/x', callerIntent: {} });
      else if (command === 'finish') await brain.finishWrite(principal, argument!, { state: 'cancelled' });
      else if (command === 'quit') { await engine.disconnect(); process.exit(0); }
      process.stdout.write('ok\n');
    }
  }
}

const run = mode === 'writer' || mode === 'mixed' ? runModes() : runBackupOwner(mode!, databasePath!);
run.catch(error => {
  say({ fatal: String((error as { code?: string }).code ?? ''), message: (error as Error).message });
  process.exit(1);
});
