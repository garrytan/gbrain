import { expect, test } from 'bun:test';
import { consumerIdentity, consumerProvablyDead } from '../src/core/persistence/consumer-heartbeat.ts';
import { deadPid } from './helpers/dead-pid.ts';

const start = 'Tue Dec  8 20:00:00 2026';
const self = { pid: process.pid, nonce: 'self', pid_ns: 'darwin', boot_id: '12345678-1234-1234-1234-123456789abc', start };
test('a Darwin-shaped holder with portable boot/start markers and a positively absent PID is dead without procfs', () => {
  const calls: unknown[] = [];
  const local = (consumerIdentity as (...args: unknown[]) => typeof self)('darwin', (file: string, _args: string[], opts: unknown) => {
    calls.push(opts); return file.endsWith('sysctl') ? self.boot_id : start;
  });
  expect(consumerProvablyDead({ ...self, pid: deadPid(), nonce: 'old' }, local)).toBe(true);
  expect(local.pid_ns).toBe('darwin');
  expect(calls).toHaveLength(2);
});
test('a live Darwin PID, foreign boot, missing start and missing namespace never authorize takeover', () => {
  expect(consumerProvablyDead({ ...self, nonce: 'different' }, self)).toBe(false);
  expect(consumerProvablyDead({ ...self, pid: deadPid(), boot_id: 'foreign' }, self)).toBe(false);
  expect(consumerProvablyDead({ ...self, pid: deadPid(), start: null }, self)).toBe(false);
  expect(consumerProvablyDead({ ...self, pid: deadPid(), pid_ns: null }, self)).toBe(false);
});

test('Darwin probes pin timezone/locale and fail closed on missing boot or unreadable start', () => {
  for (const fail of ['none', 'boot', 'start']) {
    const local = (consumerIdentity as (...args: unknown[]) => typeof self)('darwin', (file: string, _args: string[], opts: { env: unknown; timeout: number }) => {
      expect(opts.env).toMatchObject({ TZ: 'UTC', LC_ALL: 'C' });
      expect(opts.timeout).toBe(200);
      if (fail === 'boot') return '';
      if (fail === 'start' && file.endsWith('ps')) throw new Error('unknown');
      return file.endsWith('sysctl') ? self.boot_id : start;
    });
    expect(consumerProvablyDead({ ...self, pid: deadPid() }, local)).toBe(fail === 'none');
    }
});

test('without portable proof a live lease is not taken over; acquisition waits for expiry', async () => {
  const { startHostRegistration, processOrigin, originProcess } = await import('../src/core/persistence/host-registration.ts');
  expect(originProcess(processOrigin('host', 'test', self))).toMatchObject(self);
  let expired = false, takeovers = 0;
  const handle = startHostRegistration({}, { hostId: 'host', origin: processOrigin('host', 'test', self), self: { ...self, start: null }, everyMs: 60000,
    leases: {
      acquire: async () => expired ? { name: 'consumer:host', epoch: 2, token: 'new' } : null,
      read: async () => ({ name: 'consumer:host', epoch: 1, live: true, holder: processOrigin('host', 'test', { ...self, pid: deadPid() }) }) as never,
      takeOver: async () => { takeovers++; return null; }, renew: async () => {}, release: async () => {}, assert: async () => {},
    } });
  try {
    expect(await handle.first).toBeNull();
    expect(takeovers).toBe(0);
    expired = true; await handle.renew();
    expect(handle.fence?.epoch).toBe(2);
    expect(takeovers).toBe(0);
  } finally { await handle.stop(); }
});

test('failed Darwin probes and subsequent successful probes retain this process nonce', () => {
  const read = consumerIdentity as (...args: unknown[]) => typeof self;
  const fail = () => { throw new Error('unreadable'); };
  const a = read('darwin', fail), b = read('darwin', fail);
  const c = read('darwin', (file: string) => file.endsWith('sysctl') ? self.boot_id : start);
  expect([a.nonce, b.nonce, c.nonce]).toEqual([consumerIdentity().nonce, consumerIdentity().nonce, consumerIdentity().nonce]);
});
