/**
 * scripts/check-user-text-rewrites.ts: a new rewrite of a file that was read as text, or a new page erase, fails the build
 * until it goes through the shared path or a reader accepts a row that says why. The growth, stale-row and --prune rules of
 * the shared runner (scripts/lib/count-ratchet.ts) are covered in engine-raw-sql-ratchet.test.ts.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { countBypasses } from '../../scripts/check-user-text-rewrites.ts';

const GUARD = resolve(import.meta.dir, '..', '..', 'scripts', 'check-user-text-rewrites.ts');
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function run(rows: string, source: string) {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-user-text-rewrites-'));
  dirs.push(root);
  mkdirSync(join(root, 'src'));
  mkdirSync(join(root, 'scripts'));
  writeFileSync(join(root, 'src', 'a.ts'), source);
  writeFileSync(join(root, 'scripts', 'user-text-rewrites-baseline.tsv'), rows);
  const r = spawnSync('bun', [GUARD], { encoding: 'utf8', env: { ...process.env, GBRAIN_GUARD_ROOT: root } });
  return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
}

const rewrites = (body: string) => countBypasses(`function f(path: string, other: string) {\n${body}\n}`).text_rewrite;

describe('what counts as a rewrite', () => {
  test.each([
    ['read and write', "const t = readFileSync(path, 'utf8'); writeFileSync(path, t + 'x');"],
    ['an encoding option', "const t = readFileSync(path, { encoding: 'utf-8' }); fs.writeFileSync(path, t);"],
    ['decoded by hand', "const t = readFileSync(path).toString('utf8'); writeFileSync(path, t);"],
    ['promises', "const t = await readFile(path, 'utf8'); await writeFile(path, t);"],
    ['Bun', 'const t = await Bun.file(path).text(); await Bun.write(path, t);'],
    ['a temporary file renamed over it', "const t = readFileSync(path, 'utf8'); writeFileSync(tmp, t); renameSync(tmp, path);"],
    ['a helper that writes', "const t = readIfExists(path); atomicWriteTextFile(path, t + 'x');"],
    ['a read inside a callback', "const t = attempt(() => readFileSync(path, 'utf8')); writeFileSync(path, t);"],
  ])('%s', (_name, body) => { expect(rewrites(body)).toBe(1); });

  test.each([
    ['another path', "const t = readFileSync(path, 'utf8'); writeFileSync(other, t);"],
    ['an exact read', 'const b = readFileSync(path); writeFileSync(path, b);'],
    ['the shared entry point', 'const f = openUserFile(path); f.write(f.text);'],
    ['create-only', "if (!readFileSync(path, 'utf8')) return; writeFileSync(path, 'x', { flag: 'wx' });"],
    ['moving it away', "const t = readFileSync(path, 'utf8'); renameSync(path, other);"],
    ['a check that names a write', "const t = readFileSync(path, 'utf8'); assertManagedFilesystemWrite(path);"],
  ])('not %s', (_name, body) => { expect(rewrites(body)).toBe(0); });

  test('two functions do not add up to one rewrite', () => {
    expect(countBypasses("function r(p: string) { return readFileSync(p, 'utf8'); }\nfunction w(p: string, t: string) { writeFileSync(p, t); }").text_rewrite).toBe(0);
  });
});

test('page erases count, soft deletes do not', () => {
  expect(countBypasses('async function f() { await engine.deletePage(s); await tx.deletePages(l); await engine.softDeletePages(l); }').page_erase).toBe(2);
  expect(countBypasses(`async function f() { await run.deletePage(item, 'read_empty'); await run.deletePage(item, "service_deleted"); await engine.deletePage(s, 'default'); }`).page_erase).toBe(1);
});

describe('the baseline', () => {
  const source = "export function f(p: string) { const t = readFileSync(p, 'utf8'); writeFileSync(p, t); }\n";
  test('a new rewrite without a row fails and names the entry point', () => {
    const r = run('# none\n', source);
    expect(r.code).toBe(1);
    expect(r.out).toContain('src/a.ts text_rewrite: baseline 0, actual 1');
    expect(r.out).toContain('openUserFile');
  });
  test('a row passes only when its note says which kind it is', () => {
    expect(run('src/a.ts\ttext_rewrite\t1\town state: a cache\n', source).code).toBe(0);
    expect(run('src/a.ts\ttext_rewrite\t1\tto move: step 4\n', source).code).toBe(0);
    for (const note of ['', '\tbecause', '\town state:']) {
      const r = run(`src/a.ts\ttext_rewrite\t1${note}\n`, source);
      expect(r.code).toBe(1);
      expect(r.out).toContain('the note must start with');
    }
  });
  test('a row that no longer matches fails until it is lowered', () => {
    const r = run('src/a.ts\ttext_rewrite\t2\town state: a cache\n', source);
    expect(r.code).toBe(1);
    expect(r.out).toContain('stale row');
  });
});
