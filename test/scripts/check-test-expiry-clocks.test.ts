import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scanSource } from '../../scripts/check-test-expiry-clocks.ts';

const REPO = join(import.meta.dir, '../..');

function runGuardOnTree(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-expiry-guard-'));
  try {
    for (const [rel, body] of Object.entries(files)) {
      const full = join(root, rel);
      mkdirSync(join(full, '..'), { recursive: true });
      writeFileSync(full, body, 'utf8');
    }
    const r = spawnSync('bun', ['scripts/check-test-expiry-clocks.ts'], {
      cwd: REPO,
      encoding: 'utf8',
      env: { ...process.env, GBRAIN_GUARD_ROOT: root },
    });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe('check-test-expiry-clocks', () => {
  test('flags hardcoded 2026-/2027- literals on expiresAt, expires_at, undoable_until, and valid_until', () => {
    const src = `
      const a = { expiresAt: '2027-01-01T00:00:00.000Z' };
      const b = { expires_at: w.exp ?? '2026-12-21T22:40:00.000Z' };
      const c = { undoable_until: '2026-12-08T18:10:00.000Z' };
      const d = { valid_until: new Date('2027-01-01T00:00:00Z') };
    `;
    const hits = scanSource('test/sample.test.ts', src);
    expect(hits.map(h => [h.field, h.literal])).toEqual([
      ['expiresAt', '2027-01-01T00:00:00.000Z'],
      ['expires_at', '2026-12-21T22:40:00.000Z'],
      ['undoable_until', '2026-12-08T18:10:00.000Z'],
      ['valid_until', '2027-01-01T00:00:00Z'],
    ]);
  });

  test('still flags a hardcoded expiry when the file only uses live Date.now() or new Date()', () => {
    const src = `
      const started = Date.now();
      const now = new Date();
      const payload = { expires_at: '2026-12-21T22:40:00.000Z' };
    `;
    const hits = scanSource('test/live-clock.test.ts', src);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ field: 'expires_at', literal: '2026-12-21T22:40:00.000Z' });
  });

  test('still flags a hardcoded expiry passed inside the expect(...) subject', () => {
    const src = `
      expect(await openWakeWatch({ expiresAt: '2027-01-01T00:00:00.000Z' })).toBe(1);
    `;
    const hits = scanSource('test/subject.test.ts', src);
    expect(hits).toHaveLength(1);
    expect(hits[0]?.field).toBe('expiresAt');
  });

  test('allows relative offsets derived from Date.now()', () => {
    const src = `
      const exp = new Date(Date.now() + 30 * 86_400_000).toISOString();
      const a = { expiresAt: exp, expires_at: new Date(Date.now() + 60_000).toISOString() };
      const b = { undoable_until: new Date(Date.now() + 600_000).toISOString(), valid_until: exp };
    `;
    expect(scanSource('test/relative.test.ts', src)).toEqual([]);
  });

  test('does not let a fixed clock, as_of param, or bare numeric now in one test exempt a sibling test', () => {
    const src = `
      test('clocked', () => {
        const now = Date.parse('2026-12-07T20:00:00.000Z');
        check({ expires_at: '2026-12-08T00:00:00.000Z' }, now);
      });
      test('as_of query', () => {
        readPage({ slug: 'a', as_of: '2026-07-01' });
      });
      test('numeric zero now', () => {
        const opts = { now: 0 };
        openWakeWatch({ expiresAt: '2027-01-01T00:00:00.000Z' });
      });
      test('unguarded sibling', () => {
        openWakeWatch({ expires_at: '2026-12-21T22:40:00.000Z' });
      });
    `;
    const hits = scanSource('test/sibling.test.ts', src);
    expect(hits.map(h => [h.field, h.literal])).toEqual([
      ['expiresAt', '2027-01-01T00:00:00.000Z'],
      ['expires_at', '2026-12-21T22:40:00.000Z'],
    ]);
  });

  test('does not treat afterEach(() => setSystemTime()) cleanup or live-offset setSystemTime as a fixed clock', () => {
    const src = `
      afterEach(() => { setSystemTime(); });
      test('unguarded after cleanup hook', () => {
        open({ expiresAt: '2027-01-01T00:00:00.000Z' });
      });
      test('live-offset setSystemTime', () => {
        setSystemTime(new Date(Date.now() + 60_000));
        open({ expires_at: '2026-12-31T00:00:00.000Z' });
      });
      test('bare new Date() setSystemTime', () => {
        setSystemTime(new Date());
        open({ valid_until: '2027-02-01' });
      });
    `;
    const hits = scanSource('test/cleanup.test.ts', src);
    expect(hits.map(h => h.field)).toEqual(['expiresAt', 'expires_at', 'valid_until']);
  });

  test('flags method-chained hardcoded Date expiry literals like new Date(...).toISOString()', () => {
    const src = `
      const a = { expiresAt: new Date('2027-01-01T00:00:00Z').toISOString() };
      const b = { expires_at: new Date('2026-12-31T00:00:00Z').getTime() };
    `;
    const hits = scanSource('test/chained.test.ts', src);
    expect(hits.map(h => [h.field, h.literal])).toEqual([
      ['expiresAt', '2027-01-01T00:00:00Z'],
      ['expires_at', '2026-12-31T00:00:00Z'],
    ]);
  });

  test('allows hardcoded expiry fixtures when paired with an injected fixed clock', () => {
    const src = `
      const deps = { now: () => new Date('2026-12-07T20:00:00.000Z') };
      const entry = { expires_at: '2026-12-08T00:00:00.000Z', undoable_until: '2026-12-07T20:10:00.000Z' };
    `;
    expect(scanSource('test/injected-clock.test.ts', src)).toEqual([]);
  });

  test('allows expected-value matchers and explicit expiry-clock-ok annotations with a reason', () => {
    const src = `
      expect(row).toMatchObject({ valid_until: '2026-12-31' });
      expect(row).toEqual(expect.objectContaining({ expires_at: '2027-01-01T00:00:00.000Z' }));
      // expiry-clock-ok: pure serialization vector, never compared to wall clock
      const vec = { expires_at: '2026-12-21T22:40:00.000Z' };
    `;
    expect(scanSource('test/annotated.test.ts', src)).toEqual([]);
  });

  test('rejects bare expiry-clock-ok comment without a reason', () => {
    const src = `
      // expiry-clock-ok:
      const vec = { expires_at: '2026-12-21T22:40:00.000Z' };
    `;
    expect(scanSource('test/bare-allow.test.ts', src)).toHaveLength(1);
  });

  test('CLI exits 1 on unguarded future expiry and 0 on relative/injected clock trees', () => {
    const bad = runGuardOnTree({
      'test/bad.test.ts': `const x = { expiresAt: '2027-01-01T00:00:00.000Z' };\n`,
    });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain('test/bad.test.ts:1');
    expect(bad.stderr).toContain('expiresAt');

    const good = runGuardOnTree({
      'test/good.test.ts': `const x = { expiresAt: new Date(Date.now() + 86_400_000).toISOString() };\n`,
      'test/clocked.test.ts': `const FIXED_NOW = Date.parse('2026-12-07T20:00:00.000Z');\nconst y = { expires_at: '2026-12-08T00:00:00.000Z' };\n`,
    });
    expect(good.status, good.stderr).toBe(0);
  });
});
