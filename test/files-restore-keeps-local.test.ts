/**
 * `gbrain files restore <dir>` wrote the stored bytes over whatever file stood at each pointer's original path. A file
 * saved there after `files redirect` (a new version under the same name), or an `upload-raw` original edited after its
 * upload (upload-raw keeps the original beside its pointer), was replaced by the older stored copy, and the command
 * printed `Restored`.
 *
 * Runs `runFiles` in process against a real `local` backend; the backend comes from config.json under GBRAIN_HOME.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runFiles } from '../src/commands/files.ts';
import { envForFile } from './helpers/with-env.ts';

const root = mkdtempSync(join(tmpdir(), 'gbrain-files-restore-keep-'));
mkdirSync(join(root, 'home', '.gbrain'), { recursive: true });
writeFileSync(join(root, 'home', '.gbrain', 'config.json'),
  JSON.stringify({ engine: 'pglite', storage: { backend: 'local', bucket: 'brain-files', localPath: join(root, 'store') } }));
envForFile({ GBRAIN_HOME: join(root, 'home'), GBRAIN_SOURCE: undefined });

let engine: PGLiteEngine;
let dir: string;
let n = 0;

async function files(args: string[]): Promise<string> {
  const lines: string[] = [];
  const log = spyOn(console, 'log').mockImplementation((...a: unknown[]) => { lines.push(a.join(' ')); });
  const err = spyOn(console, 'error').mockImplementation((...a: unknown[]) => { lines.push(a.join(' ')); });
  const exit = spyOn(process, 'exit').mockImplementation(((c?: number) => { throw new Error(`EXIT:${c}\n${lines.join('\n')}`); }) as never);
  try {
    await runFiles(engine, args);
  } finally {
    log.mockRestore(); err.mockRestore(); exit.mockRestore();
  }
  return lines.join('\n');
}

const pointers = () => readdirSync(dir).filter(f => f.endsWith('.redirect.yaml')).sort();

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  dir = join(root, `folder-${++n}`);
  mkdirSync(dir, { recursive: true });
});

describe('files restore never overwrites a local file with other bytes', () => {
  test('a file saved under the redirected name after the redirect is kept, with its pointer', async () => {
    writeFileSync(join(dir, 'report.pdf'), `report v1 ${n}`);
    await files(['mirror', dir]);
    await files(['redirect', dir]);
    writeFileSync(join(dir, 'report.pdf'), `report v2 ${n}`);

    const out = await files(['restore', dir]);
    expect(readFileSync(join(dir, 'report.pdf'), 'utf8')).toBe(`report v2 ${n}`);
    expect(pointers()).toEqual(['report.pdf.redirect.yaml']);
    expect(out).toContain('Restored 0 files. 1 failed.');
    expect(out).toContain('report.pdf');
  });

  test('an upload-raw original edited after its upload is kept, with its pointer', async () => {
    writeFileSync(join(dir, 'talk.mp4'), `talk v1 ${n}`);
    await files(['upload-raw', join(dir, 'talk.mp4'), '--page', `media/talk-${n}`]);
    expect(pointers()).toEqual(['talk.mp4.redirect.yaml']);
    writeFileSync(join(dir, 'talk.mp4'), `talk v2, re-encoded ${n}`);

    await files(['restore', dir]);
    expect(readFileSync(join(dir, 'talk.mp4'), 'utf8')).toBe(`talk v2, re-encoded ${n}`);
    expect(pointers()).toEqual(['talk.mp4.redirect.yaml']);
  });

  test('control: a missing original is restored and its pointer removed', async () => {
    writeFileSync(join(dir, 'scan.png'), `scan ${n}`);
    await files(['mirror', dir]);
    await files(['redirect', dir]);
    expect(existsSync(join(dir, 'scan.png'))).toBe(false);

    expect(await files(['restore', dir])).toContain('Restored 1 files.');
    expect(readFileSync(join(dir, 'scan.png'), 'utf8')).toBe(`scan ${n}`);
    expect(pointers()).toEqual([]);
  });

  test('control: a local file identical to the stored copy is left as it is and its pointer removed', async () => {
    writeFileSync(join(dir, 'talk.mp4'), `talk ${n}`);
    await files(['upload-raw', join(dir, 'talk.mp4'), '--page', `media/same-${n}`]);

    expect(await files(['restore', dir])).toContain('Restored 1 files.');
    expect(readFileSync(join(dir, 'talk.mp4'), 'utf8')).toBe(`talk ${n}`);
    expect(pointers()).toEqual([]);
  });
});
