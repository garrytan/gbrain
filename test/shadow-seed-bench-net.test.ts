/**
 * The benchmark's pgbouncer container handling (scripts/bench/shadow-seed-synthetic-net.ts), with a fake docker.
 *
 * Protects: a failed `docker run` removes only the container this call created. A container that already has the requested
 * name belongs to another benchmark's pooler: it is never removed, and the call stops with `pgbouncer_name_in_use`.
 * Regression it catches: a retry that force-removes by the requested name.
 */
import { describe, expect, test } from 'bun:test';
import { startPgbouncer } from '../scripts/bench/shadow-seed-synthetic-net.ts';

const upstream = { host: '127.0.0.1', port: 5432, user: 'postgres' };

describe('startPgbouncer container ownership', () => {
  test('a container that already has the name is left alone', async () => {
    const calls: string[][] = [];
    const run = async (args: string[]): Promise<string> => {
      calls.push(args);
      if (args[0] === 'run') throw new Error('docker_failed'); // the name is taken
      if (args[0] === 'ps' && args.join(' ').includes('name=')) return 'othercontainerid';
      if (args[0] === 'ps') return ''; // nothing carries this call's label
      return '';
    };
    await expect(startPgbouncer('r1', upstream, run)).rejects.toThrow('pgbouncer_name_in_use');
    expect(calls.filter(c => c[0] === 'rm')).toEqual([]);
    expect(calls.filter(c => c[0] === 'run')).toHaveLength(1);
  });

  test('a half-created container of this call is removed by its id, not by name', async () => {
    const calls: string[][] = [];
    let created = true;
    const run = async (args: string[]): Promise<string> => {
      calls.push(args);
      if (args[0] === 'run') throw new Error('docker_failed');
      if (args[0] === 'ps' && args.join(' ').includes('name=')) return created ? 'mine1' : '';
      if (args[0] === 'ps') return created ? 'mine1' : '';
      if (args[0] === 'rm') { created = false; return ''; }
      return '';
    };
    await expect(startPgbouncer('r2', upstream, run)).rejects.toThrow('docker_failed');
    const rms = calls.filter(c => c[0] === 'rm');
    expect(rms.length).toBeGreaterThan(0);
    for (const rm of rms) { expect(rm.slice(0, 2)).toEqual(['rm', '-f']); expect(rm.slice(2)).toEqual(['mine1']); }
    expect(calls.some(c => c[0] === 'rm' && c.includes('gbrain-seedbench-pgb-r2'))).toBe(false);
  });
});
