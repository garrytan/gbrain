import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { writeFileSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { importFile } from '../src/core/import-file.ts';
import type { BrainEngine } from '../src/core/engine.ts';

let dir: string;
let engine: BrainEngine;
let calls: string[];

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'gbrain-import-non-utf8-'));
  calls = [];
  engine = new Proxy({} as any, {
    get(_, prop: string) {
      if (prop === 'then') return undefined;
      return (...args: unknown[]) => { calls.push(prop); return Promise.resolve(['executeRaw','query'].includes(prop) ? [{ enabled: false }] : null); };
    },
  }) as BrainEngine;
});
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

describe('importFile with a file that is not UTF-8', () => {
  test('refuses a Windows-1252 file instead of importing U+FFFD text', async () => {
    const file = join(dir, 'menu.md');
    writeFileSync(file, Buffer.from('Cr\xe8me br\xfbl\xe9e au caf\xe9.\n', 'latin1'));
    let result: Awaited<ReturnType<typeof importFile>> | undefined;
    let thrown: unknown;
    try { result = await importFile(engine, file, 'menu.md', { noEmbed: true }); } catch (e) { thrown = e; }
    expect({ status: result?.status, utf8: result?.error?.includes('not valid UTF-8') ?? false, wrote: calls.includes('putPage') || calls.includes('transaction') })
      .toEqual({ status: 'error', utf8: true, wrote: false });
    expect(thrown).toBeUndefined();
  });
});
