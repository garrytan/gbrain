/**
 * A serve process on a Rust store an engine swap fences (src/core/persistence/provider.ts `registerServeLocalWriters`).
 *
 * The swap run's route probe checks this very server, so the server must start while the store refuses writes: it
 * skips the local writer registrations the fence refuses and makes them once the fence lifts. Fails on: a serve that
 * exits on the refusal (the probe then never reaches it and the swap gives authority back), a registration that never
 * lands after the fence lifts, another error swallowed as if it were the fence, a retryable error after the fence that
 * drops the lane for good, a retry loop that logs every attempt, or one that keeps writing after the engine disconnects.
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerServeLocalWriters } from '../src/core/persistence/provider.ts';
import * as identity from '../src/core/persistence/identity.ts';
import { opError } from '../src/core/ops/contract.ts';
import { withEnv } from './helpers/with-env.ts';

const BRAIN = '00000000-0000-4000-8000-0000000000aa';
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** A brain whose writer rows refuse while `fenced` is true; `refusal` replaces the fence error when set. */
function fakeBrain(refusal?: () => Error) {
  const rows = new Map<string, { id: string; lane: string; credential_hash: string; revoked_at: null }>();
  /** `transient`: how many unfenced attempts fail with a retryable owner_unavailable before one lands. */
  const state = { fenced: true, inserts: 0, attempts: 0, transient: 0 };
  const stops: Array<() => Promise<void>> = [];
  const engine = {
    readPersistenceBrainId: async () => BRAIN,
    readLocalWriterRow: async (id: string) => rows.get(id) ?? null,
    insertLocalWriterRow: async (row: { id: string; lane: string; credentialHash: string }) => {
      state.attempts++;
      if (refusal) throw refusal();
      if (state.fenced) throw opError('engine_swap_write_fenced', 'An engine swap fences this store.', 'Wait for the swap.');
      if (state.transient > 0) { state.transient--; throw opError('owner_unavailable', 'busy for a moment', 'retry'); }
      state.inserts++;
      rows.set(row.id, { id: row.id, lane: row.lane, credential_hash: row.credentialHash, revoked_at: null });
      return true;
    },
    registerBeforeDisconnect: (stop: () => Promise<void>) => { stops.push(stop); return () => { const at = stops.indexOf(stop); if (at >= 0) stops.splice(at, 1); }; },
  };
  /** What RustEngine.disconnect does first: run the stop hooks. */
  const disconnect = async () => { for (const stop of stops.splice(0)) await stop(); };
  return { engine, rows, state, stops, disconnect };
}

const home = () => { const d = mkdtempSync(join(tmpdir(), 'gbrain-serve-fence-')); dirs.push(d); return d; };
const until = async (done: () => boolean) => { const deadline = Date.now() + 5_000; while (!done() && Date.now() < deadline) await Bun.sleep(5); };

describe('serve local writer registration under the engine swap fence', () => {
  test('the serve starts while fenced, then registers both lanes once the fence lifts', async () => {
    const b = fakeBrain();
    await withEnv({ GBRAIN_HOME: home() }, async () => {
      await registerServeLocalWriters(b.engine as never, 5);
      expect(b.rows.size).toBe(0);
      b.state.fenced = false;
      await until(() => b.rows.size >= 2);
    });
    expect([...b.rows.values()].map(r => r.lane).sort()).toEqual(['cli', 'stdio']);
    expect(b.state.inserts).toBe(2);
  });

  test('another error still stops the serve', async () => {
    const b = fakeBrain(() => opError('owner_unavailable', 'gone', 'retry'));
    await withEnv({ GBRAIN_HOME: home() }, async () => {
      const code = await registerServeLocalWriters(b.engine as never, 5).then(() => null, (e: { code?: string }) => e.code);
      expect(code).toBe('owner_unavailable');
    });
  });

  test('the retry logs once when fenced and once when registered, not on every attempt', async () => {
    const b = fakeBrain();
    const lines: string[] = [];
    const write = spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => { lines.push(String(chunk)); return true; }) as never);
    try {
      await withEnv({ GBRAIN_HOME: home() }, async () => {
        await registerServeLocalWriters(b.engine as never, 2);
        // Many fenced attempts before the fence lifts.
        await until(() => b.state.attempts >= 20);
        b.state.fenced = false;
        await until(() => b.rows.size >= 2 && b.stops.length === 0);
      });
    } finally { write.mockRestore(); }
    const serveLines = lines.filter(l => l.startsWith('[gbrain serve]'));
    expect(b.state.attempts).toBeGreaterThanOrEqual(20);
    expect(serveLines).toHaveLength(2);
    expect(serveLines[0]).toContain('waits until the swap accepts the fence');
    expect(serveLines[1]).toContain('the cli and stdio local writer registration is made');
    expect(identity.pendingLocalWriterLanes(BRAIN)).toEqual([]);
  });

  test('serve shutdown (the engine disconnect) stops the retry: no attempt after it and nothing left pending', async () => {
    const b = fakeBrain();
    await withEnv({ GBRAIN_HOME: home() }, async () => {
      await registerServeLocalWriters(b.engine as never, 2);
      await until(() => b.state.attempts >= 6);
      expect(b.stops).toHaveLength(1);
      await b.disconnect();
      const after = b.state.attempts;
      b.state.fenced = false;
      await Bun.sleep(50);
      expect(b.state.attempts).toBe(after);
      expect(b.rows.size).toBe(0);
      expect(identity.pendingLocalWriterLanes(BRAIN)).toEqual([]);
    });
  });

  test('a retryable error after the fence lifts keeps the lane waiting, logs once, and the registration still lands', async () => {
    const b = fakeBrain();
    const lines: string[] = [];
    const write = spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => { lines.push(String(chunk)); return true; }) as never);
    try {
      await withEnv({ GBRAIN_HOME: home() }, async () => {
        await registerServeLocalWriters(b.engine as never, 2);
        await until(() => b.state.attempts >= 4);
        b.state.transient = 10;
        b.state.fenced = false;
        await until(() => b.rows.size >= 2 && b.stops.length === 0);
      });
    } finally { write.mockRestore(); }
    expect([...b.rows.values()].map(r => r.lane).sort()).toEqual(['cli', 'stdio']);
    expect(identity.pendingLocalWriterLanes(BRAIN)).toEqual([]);
    const serveLines = lines.filter(l => l.startsWith('[gbrain serve]'));
    // Fenced, then one line per lane for the retryable error, then registered: never one per attempt.
    expect(serveLines).toHaveLength(4);
    expect(serveLines.filter(l => l.includes('busy for a moment'))).toHaveLength(2);
    expect(serveLines[3]).toContain('the cli and stdio local writer registration is made');
  });
});
