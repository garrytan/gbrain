/**
 * The shadow's pool gate (src/shadow/statement-hold.ts `gatePool`) relies on postgres.js internals: every query sends itself through
 * `Query.prototype.handle`, which reads `this.executed` and calls `this.handler(this)`, and every query of one pool carries the pool's `canceller`.
 * These tests fail when the vendored postgres.js moves away from what the gate was written against (guard 3 of ruling EMBER-lane12:0523-PST), and pin
 * that the hook exists only while a sampler holds a reference (guard 1). Nothing here connects: a query that is built and never sent reaches no database.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from '#postgres';
import { acquirePoolGate, gatePool, POSTGRES_JS_PINNED } from '../src/shadow/statement-hold.ts';

const UNREACHABLE = 'postgres://gbrain@127.0.0.1:1/none';
const PROBE = Object.assign(['select 1'], { raw: ['select 1'] });
type Q = Promise<unknown> & { executed: unknown; handler: unknown; canceller: unknown };

describe('the pool gate pin', () => {
  test('the vendored postgres.js is the release the gate was written against', () => {
    const vendored = JSON.parse(readFileSync(new URL('../vendor/postgres/package.json', import.meta.url), 'utf8')) as { version: string };
    expect(vendored.version).toBe(POSTGRES_JS_PINNED);
  });

  test('an unsent query has the shape the gate reads, and the queries of one pool share one handler and one canceller', async () => {
    const sql = postgres(UNREACHABLE, { max: 1, connect_timeout: 1 });
    try {
      const q = (sql as unknown as (s: TemplateStringsArray) => Q)(PROBE as unknown as TemplateStringsArray);
      expect(q).toBeInstanceOf(Promise);
      expect(q.executed).toBe(false);
      expect(typeof q.handler).toBe('function');
      expect(typeof q.canceller).toBe('function');
      const proto = Object.getPrototypeOf(q) as object;
      const handle = Object.getOwnPropertyDescriptor(proto, 'handle')?.value as Function;
      expect(typeof handle).toBe('function');
      expect(String(handle)).toContain('this.executed');
      expect(String(handle)).toContain('this.handler(this)');
      for (const send of ['then', 'catch', 'finally', 'execute', 'forEach'])
        expect(String(Object.getOwnPropertyDescriptor(proto, send)?.value)).toContain('this.handle()');
      // A second query of the same pool: the same handler (the gate's own-call test) and the same canceller (the gate's key).
      const again = (sql as unknown as (s: TemplateStringsArray) => Q)(PROBE as unknown as TemplateStringsArray);
      expect(again.handler).toBe(q.handler);
      expect(again.canceller).toBe(q.canceller);
      const other = postgres(UNREACHABLE, { max: 1, connect_timeout: 1 });
      try {
        const foreign = (other as unknown as (s: TemplateStringsArray) => Q)(PROBE as unknown as TemplateStringsArray);
        expect(foreign.canceller).not.toBe(q.canceller);
      } finally { await other.end({ timeout: 0 }); }
    } finally { await sql.end({ timeout: 0 }); }
  });
});

describe('the pool gate lifecycle', () => {
  test('no hook without a sampler reference; the hook goes away when the last reference is released', () => {
    // In a process of its own: a sampler another test file made and never settled would still hold a reference in this one.
    const script = `
      import postgres from '#postgres';
      import { acquirePoolGate, gatePool, poolGateInstalled, poolGateRefs } from './src/shadow/statement-hold.ts';
      const sql = postgres('${UNREACHABLE}', { max: 1, connect_timeout: 1 });
      const PROBE = Object.assign(['select 1'], { raw: ['select 1'] });
      const proto = Object.getPrototypeOf(sql(PROBE));
      const original = Object.getOwnPropertyDescriptor(proto, 'handle').value;
      const now = () => ({ refs: poolGateRefs(), installed: poolGateInstalled(), original: Object.getOwnPropertyDescriptor(proto, 'handle').value === original });
      const steps = [];
      steps.push({ gated: gatePool({ sql }), ...now() });
      const a = acquirePoolGate(); const b = acquirePoolGate();
      steps.push({ gated: gatePool({ sql }), ...now() });
      a(); a();
      steps.push(now());
      b();
      steps.push(now());
      await sql.end({ timeout: 0 });
      console.log(JSON.stringify(steps));
    `;
    const out = Bun.spawnSync([process.execPath, '-e', script], { cwd: join(import.meta.dir, '..'), stderr: 'pipe' });
    expect(out.stderr.toString()).toBe('');
    expect(out.exitCode).toBe(0);
    expect(JSON.parse(out.stdout.toString().trim())).toEqual([
      { gated: false, refs: 0, installed: false, original: true }, // guard 1: never installed without a sampler
      { gated: true, refs: 2, installed: true, original: false },
      { refs: 1, installed: true, original: false }, // a release counts once
      { refs: 0, installed: false, original: true },
    ]);
  });

  test('an engine with no postgres.js pool needs no gate; one whose handle throws or has another shape is not gated', () => {
    const release = acquirePoolGate();
    try {
      expect(gatePool({ db: {} })).toBe(true); // PGLite: one connection, reached only through the wrapped engine
      expect(gatePool({ get sql() { throw new Error('not connected'); } })).toBe(false);
      const fake = Object.assign(() => Promise.resolve([]), {});
      expect(gatePool({ sql: fake })).toBe(false);
    } finally { release(); }
  });
});
