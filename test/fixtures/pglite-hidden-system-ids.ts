/** Opens argv[2] the way a container does whose /proc hides the boot id and the PID namespace; prints `opened` or the error code. */
import { mock } from 'bun:test';
import * as fs from 'node:fs';

const { readFileSync, readlinkSync } = fs;
const hidden = (path: unknown): void => {
  if (String(path).startsWith('/proc/')) throw Object.assign(new Error('hidden'), { code: 'EACCES' });
};
mock.module('node:fs', () => ({
  ...fs,
  readFileSync: (...args: Parameters<typeof readFileSync>) => { hidden(args[0]); return readFileSync(...args); },
  readlinkSync: (...args: Parameters<typeof readlinkSync>) => { hidden(args[0]); return readlinkSync(...args); },
}));
const { acquireLock, readBootId, releaseLock } = await import('../../src/core/pglite-lock.ts');
if (readBootId() !== null) throw new Error('the boot id is not hidden');
try {
  await releaseLock(await acquireLock(process.argv[2], { timeoutMs: 60 }));
  console.log('opened');
} catch (error) {
  console.log((error as { code?: string }).code);
}
