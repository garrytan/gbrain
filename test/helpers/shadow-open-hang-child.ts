/**
 * A real shadow child process whose Rust store never finishes opening (test/rust-engine-shadow.test.ts): argv is `<shadow dir> <open deadline ms> <pid log>`.
 * It writes its pid to the log, then runs the real child loop with the real `process.exit`, so the supervisor sees the real exit status.
 */
import { appendFileSync } from 'node:fs';
import { pipeControlWriter, runShadowChild } from '../../src/shadow/child.ts';

const [dir, deadline, pidLog] = process.argv.slice(2);
appendFileSync(pidLog!, `${process.pid}\n`);
await runShadowChild(dir!, {
  input: process.stdin,
  writeControl: pipeControlWriter(process.stdout),
  exit: (code) => process.exit(code),
  loadAddon: async () => ({ ok: true as const, addon: { target: 'linux-x64-glibc', engineAbi: 1, engineBuild: 'b1', catalogVersion: 3 } as never }),
  openEngine: () => ({ connect: () => new Promise<void>(() => {}), disconnect: async () => {} }) as never,
  openDeadlineMs: Number(deadline),
  heartbeatMs: 25,
});
