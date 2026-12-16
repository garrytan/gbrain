import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';

let root = '';
let dir = '';
let engine: PGLiteEngine;
let error: unknown = null;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'gbrain-initdb-'));
  dir = join(root, 'brain.pglite');
  mkdirSync(join(dir, 'pg_wal'), { recursive: true });
  mkdirSync(join(dir, 'base'), { recursive: true });
  writeFileSync(`${dir}.gbrain-initdb`, '1');
  engine = new PGLiteEngine();
  try { await engine.connect({ database_path: dir }); } catch (e) { error = e; }
}, 60000);

afterAll(async () => {
  try { await engine.disconnect(); } catch { /* connect may have failed */ }
  rmSync(root, { recursive: true, force: true });
});

describe('interrupted first initdb', () => {
  test('a partial data dir with an initdb marker is moved aside and re-initialised', () => {
    expect(error).toBeNull();
    expect(existsSync(join(dir, 'PG_VERSION'))).toBe(true);
    expect(existsSync(`${dir}.gbrain-initdb`)).toBe(false);
    expect(readdirSync(root).some(n => n.startsWith('brain.pglite.incomplete-'))).toBe(true);
  });
});
