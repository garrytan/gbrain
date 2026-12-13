/**
 * #11633: once the brain holds an owner-only source, a compile run under the CLI's local scope must still select
 * the world pages of other sources. Without the engine scope the owner-only test renders `closed` and hides every row.
 */
import { describe, test, expect, beforeAll, afterAll, spyOn } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runCompileContext } from '../src/commands/compile-context.ts';
import { withLocalScope } from '../src/core/engine-scope-store.ts';

let engine: PGLiteEngine;
let cwd: string;

beforeAll(async () => {
  cwd = mkdtempSync(join(tmpdir(), 'compile-owner-only-'));
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.putPage('people/ada-example', { type: 'note', title: 'Ada Example', compiled_truth: 'A collaborator profile used by the compile fixtures.' });
  await engine.executeRaw(
    `INSERT INTO sources (id, name, config) VALUES ('contacts', 'contacts', $1::jsonb)`,
    [JSON.stringify({ kind: 'apple-contacts', owner_only: true })],
  );
}, 60_000);

afterAll(async () => {
  await engine.disconnect();
  rmSync(cwd, { recursive: true, force: true });
});

describe('compile-context with an owner-only source present', () => {
  test('still selects world pages under the local scope', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const so = spyOn(process.stdout, 'write').mockImplementation(((c: unknown) => { out.push(String(c)); return true; }) as typeof process.stdout.write);
    const se = spyOn(process.stderr, 'write').mockImplementation(((c: unknown) => { err.push(String(c)); return true; }) as typeof process.stderr.write);
    let code = -1;
    try {
      code = await withLocalScope(() => runCompileContext(engine, ['--target', 'codex', '--source', 'default', '--stdout', '--json'], { cwd }));
    } finally { so.mockRestore(); se.mockRestore(); }
    expect(err.join('')).toBe('');
    expect(code).toBe(0);
    expect(out.join('')).toContain('people/ada-example');
  });
});
