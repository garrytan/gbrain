/**
 * The vendored driver hands an idle connection out last-in-first-out: the connection that went idle most recently
 * takes the next statement. Stock postgres.js takes the oldest idle connection, so a pool that once opened N
 * connections and then serves one statement every few seconds touches each of them in turn and none reaches its
 * idle_timeout: an idle gbrain serve kept 4 to 5 of its 10 connections, and every connection of a small pool,
 * indefinitely. LIFO leaves one connection warm and lets the rest close (test/e2e/postgres-driver-idle-lifo-postgres.test.ts).
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

type Q = { length: number; push: (x: unknown) => unknown; shift: () => unknown; pop: () => unknown; remove: (x: unknown) => unknown; peek: () => unknown };
const esm = (path: string) => import(path).then(m => m.default as (initial?: unknown[]) => Q);
const EsmQueue = await esm('../vendor/postgres/src/queue.js');
const CfQueue = await esm('../vendor/postgres/cf/src/queue.js');
const CjsQueue = createRequire(import.meta.url)('../vendor/postgres/cjs/src/queue.js');
const copies: Array<[string, (initial?: unknown[]) => Q]> = [['src', EsmQueue], ['cjs/src', CjsQueue], ['cf/src', CfQueue]];

describe.each(copies)('vendored Queue (%s): pop', (_name, Queue) => {
  test('pop takes the newest entry and shift the oldest', () => {
    const q = Queue();
    for (const x of ['a', 'b', 'c']) q.push(x);
    expect(q.pop()).toBe('c');
    expect(q.shift()).toBe('a');
    expect(q.length).toBe(1);
    expect(q.pop()).toBe('b');
    expect(q.length).toBe(0);
    expect(q.pop()).toBeUndefined();
  });

  test('pop after shifts never returns a shifted entry, and the queue keeps working once emptied', () => {
    const q = Queue();
    for (const x of [1, 2, 3, 4]) q.push(x);
    expect(q.shift()).toBe(1);
    expect(q.shift()).toBe(2);
    expect(q.pop()).toBe(4);
    expect(q.pop()).toBe(3);
    expect(q.pop()).toBeUndefined();
    expect(q.length).toBe(0);
    q.push(5);
    expect(q.peek()).toBe(5);
    expect(q.pop()).toBe(5);
    expect(q.length).toBe(0);
  });

  test('remove then pop keeps the order of what is left', () => {
    const q = Queue();
    for (const x of ['a', 'b', 'c']) q.push(x);
    q.remove('c');
    expect(q.pop()).toBe('b');
    expect(q.length).toBe(1);
  });
});

describe('vendored driver hands idle connections out newest first', () => {
  test.each(['src', 'cjs/src', 'cf/src'])('%s/index.js takes open.pop() for a statement and for a reservation', (dir) => {
    const source = readFileSync(new URL(`../vendor/postgres/${dir}/index.js`, import.meta.url), 'utf8');
    expect(source).toContain('return go(open.pop(), query)');
    expect(source).toContain('? claim(open.pop())');
    expect(source).not.toContain('open.shift()');
  });
});
