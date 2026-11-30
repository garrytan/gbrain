/**
 * The in-transaction sampling switch is for tests only (write-capture.ts sampleTransactionWritesForTests).
 * 1. Protects: on PGLite a pilot write made inside a transaction ships unsampled (`in_transaction`); only tests turn the switch on, so a sampler scope
 *    is never opened in a production transaction. (A Postgres brain's in-transaction writes go through the write capture, not this switch.)
 * 2. Regression it catches: a src/ caller turning the test switch on in production.
 * 3. Existing coverage: test/shadow-write-compare.test.ts ("a write made inside a transaction ships unsampled") shows the switch is live.
 * 4. No production seam: the claim is about call sites, so it reads the source.
 */
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

describe('the in-transaction sampling switch is for tests only', () => {
  test('nothing in src/ turns the in-transaction sampling switch on: its setter is defined once, in write-capture.ts, and called nowhere', () => {
    const root = join(import.meta.dir, '..'); // paths are reported relative to the checkout, whatever directories hold it
    const hits: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.(ts|tsx|mjs|js)$/.test(name) && readFileSync(p, 'utf8').includes('sampleTransactionWritesForTests')) hits.push(relative(root, p).split(sep).join('/'));
      }
    };
    walk(join(root, 'src'));
    expect(hits).toEqual(['src/shadow/write-capture.ts']);
    // test-reads-source-ok[structural]: the claim is that no production code calls a test-only switch; no runtime probe can show a call site is absent.
    const own = readFileSync(join(root, 'src/shadow/write-capture.ts'), 'utf8');
    expect(own.match(/sampleTransactionWritesForTests\(/g)).toHaveLength(1); // its definition only
  });
});
