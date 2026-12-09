/**
 * #11278 (GST-5875): resolveIdleTimeoutSeconds — explicit, env-overridable
 * idle_timeout for all four postgres() call sites.
 *
 * Default stays 20 s to preserve #5370 (idle pool drain) and #9712
 * (scale-to-zero). GBRAIN_POOL_IDLE_TIMEOUT_S=N overrides in seconds;
 * 0 disables idle close (null in postgres.js).
 */

import { describe, expect, test, beforeEach } from 'bun:test';
import {
  DEFAULT_POOL_IDLE_TIMEOUT_S,
  MAX_POOL_IDLE_TIMEOUT_S,
  resolveIdleTimeoutSeconds,
  _resetIdleTimeoutWarningForTests,
} from '../src/core/db.ts';
import { buildSlimPostgresPoolOptions } from '../scripts/lib/openclaw-slim-postgres.ts';
import { withEnv } from './helpers/with-env.ts';

beforeEach(() => {
  _resetIdleTimeoutWarningForTests();
});

describe('resolveIdleTimeoutSeconds', () => {
  test('default (unset or empty): 20 seconds (preserves #5370 idle drain)', () => {
    expect(DEFAULT_POOL_IDLE_TIMEOUT_S).toBe(20);
    expect(resolveIdleTimeoutSeconds({})).toBe(20);
    expect(resolveIdleTimeoutSeconds({ GBRAIN_POOL_IDLE_TIMEOUT_S: '' })).toBe(20);
  });

  test('env override: positive integer seconds honored verbatim', () => {
    expect(resolveIdleTimeoutSeconds({ GBRAIN_POOL_IDLE_TIMEOUT_S: '300' })).toBe(300);
    expect(resolveIdleTimeoutSeconds({ GBRAIN_POOL_IDLE_TIMEOUT_S: '1' })).toBe(1);
  });

  test('env 0 disables idle close (null — postgres.js timer no-op)', () => {
    expect(resolveIdleTimeoutSeconds({ GBRAIN_POOL_IDLE_TIMEOUT_S: '0' })).toBeNull();
  });

  test('values above 32-bit setTimeout limit clamp to MAX_POOL_IDLE_TIMEOUT_S with one warning', () => {
    const writes: string[] = [];
    const realWrite = process.stderr.write.bind(process.stderr);
    (process.stderr as { write: unknown }).write = (chunk: string) => {
      writes.push(String(chunk));
      return true;
    };
    try {
      expect(resolveIdleTimeoutSeconds({ GBRAIN_POOL_IDLE_TIMEOUT_S: '2592000' })).toBe(MAX_POOL_IDLE_TIMEOUT_S);
      expect(resolveIdleTimeoutSeconds({ GBRAIN_POOL_IDLE_TIMEOUT_S: '999999999' })).toBe(MAX_POOL_IDLE_TIMEOUT_S);
    } finally {
      (process.stderr as { write: unknown }).write = realWrite;
    }
    expect(writes.filter((w) => w.includes('GBRAIN_POOL_IDLE_TIMEOUT_S')).length).toBe(1);
  });

  test('OpenClaw slim Postgres adapter honors GBRAIN_POOL_IDLE_TIMEOUT_S (including 0 and 32-bit clamp)', () => {
    const url = 'postgresql://user@127.0.0.1:5432/gbrain';
    expect(buildSlimPostgresPoolOptions(url, {}).idle_timeout).toBe(20);
    expect(buildSlimPostgresPoolOptions(url, { GBRAIN_POOL_IDLE_TIMEOUT_S: '300' }).idle_timeout).toBe(300);
    expect(buildSlimPostgresPoolOptions(url, { GBRAIN_POOL_IDLE_TIMEOUT_S: '0' }).idle_timeout).toBeNull();
    expect(buildSlimPostgresPoolOptions(url, { GBRAIN_POOL_IDLE_TIMEOUT_S: '2592000' }).idle_timeout).toBe(MAX_POOL_IDLE_TIMEOUT_S);
  });

  test('invalid values warn once on stderr and fall back to 20s', () => {
    const writes: string[] = [];
    const realWrite = process.stderr.write.bind(process.stderr);
    (process.stderr as { write: unknown }).write = (chunk: string) => {
      writes.push(String(chunk));
      return true;
    };
    try {
      for (const bad of ['abc', '-5', '3.5', 'NaN']) {
        expect(resolveIdleTimeoutSeconds({ GBRAIN_POOL_IDLE_TIMEOUT_S: bad })).toBe(20);
      }
    } finally {
      (process.stderr as { write: unknown }).write = realWrite;
    }
    const warnings = writes.filter((w) => w.includes('GBRAIN_POOL_IDLE_TIMEOUT_S'));
    expect(warnings.length).toBe(1);
  });

  test('wiring: GBRAIN_POOL_IDLE_TIMEOUT_S reaches a real constructed pool (ConnectionManager read pool)', async () => {
    const { ConnectionManager } = await import('../src/core/connection-manager.ts');
    const { endPoolBounded } = await import('../src/core/db.ts');
    await withEnv({ GBRAIN_POOL_IDLE_TIMEOUT_S: '300' }, async () => {
      const cm = new ConnectionManager({ url: 'postgresql://user@127.0.0.1:5/never-connected' });
      const pool = await cm.getReadPool();
      try {
        expect((pool as unknown as { options: { idle_timeout: number | null } }).options.idle_timeout).toBe(300);
      } finally {
        await endPoolBounded(pool);
      }
    });
    await withEnv({ GBRAIN_POOL_IDLE_TIMEOUT_S: '0' }, async () => {
      const cm = new ConnectionManager({ url: 'postgresql://user@127.0.0.1:5/never-connected' });
      const pool = await cm.getReadPool();
      try {
        expect((pool as unknown as { options: { idle_timeout: number | null } }).options.idle_timeout).toBeNull();
      } finally {
        await endPoolBounded(pool);
      }
    });
    await withEnv({ GBRAIN_POOL_IDLE_TIMEOUT_S: undefined }, async () => {
      const cm = new ConnectionManager({ url: 'postgresql://user@127.0.0.1:5/never-connected' });
      const pool = await cm.getReadPool();
      try {
        expect((pool as unknown as { options: { idle_timeout: number | null } }).options.idle_timeout).toBe(20);
      } finally {
        await endPoolBounded(pool);
      }
    });
  });
});
