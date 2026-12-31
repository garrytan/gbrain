/**
 * Opens a file for writing as another program would. On Linux the kernel counts every handle, this process's own too. On macOS
 * gbrain asks which other processes have the file open (src/core/custody/alone.ts), so there one more holds it until `closeElsewhere`.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';

const holders = new Map<number, number>();
export function openElsewhere(path: string, flag: 'a' | 'r+'): number {
  const fd = openSync(path, flag);
  if (process.platform === 'darwin') holders.set(fd, Number(execFileSync('/bin/sh', ['-c', 'exec 3<"$1"; sleep 120 </dev/null >/dev/null 2>&1 & echo $!', 'sh', path], { encoding: 'utf8' })));
  return fd;
}
export function closeElsewhere(fd: number): void {
  closeSync(fd);
  const holder = holders.get(fd);
  if (holder === undefined) return;
  holders.delete(fd);
  process.kill(holder, 'SIGKILL');
  while (spawnSync('/bin/kill', ['-0', String(holder)], { stdio: 'ignore' }).status === 0) Bun.sleepSync(20);
}
