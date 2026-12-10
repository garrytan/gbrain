/**
 * Contract: a sync that advances a source records the host that ran it and clears the wanted markers the new head
 * satisfies, the same on every engine. The host record changes only when the host changes; a source that does not
 * exist records nothing; a freshness or pull marker goes only when its wanted head is the source's head, and a full
 * marker, a marker with no head and a marker of another source stay.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { createSource, parityArms, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

type Intent = 'freshness' | 'pull' | 'full';

/** Fixture: the source's sync anchor, as a finished sync leaves it. */
async function setHead(engine: BrainEngine, backend: ParityBackend, sourceId: string, commit: string): Promise<void> {
  if (backend === 'rust') {
    await (engine as RustEngine).openStore('pruneSatisfiedWantedMarkers').brain.advanceSourceCommit(sourceId, commit, false, null);
    return;
  }
  await engine.executeRaw('UPDATE sources SET last_commit = $2 WHERE id = $1', [sourceId, commit]);
}

/** Fixture: one wanted marker, written by the notifier's upsert statement on the SQL engines and the store's member on Rust. */
async function wantMarker(engine: BrainEngine, backend: ParityBackend, sourceId: string, intent: Intent, wantedHead: string | null): Promise<void> {
  if (backend === 'rust') {
    await (engine as RustEngine).openStore('pruneSatisfiedWantedMarkers').brain.upsertWantedMarker({ sourceId, intent, wantedHead, requestedBy: 'sync', jobId: null });
    return;
  }
  await engine.executeRaw(
    `INSERT INTO sync_wanted_markers (source_id, intent, source_incarnation, wanted_head, generation, first_due_at, updated_at, requested_by)
     SELECT s.id, $2, s.incarnation::text, $3, 1, now(), now(), 'sync' FROM sources s WHERE s.id = $1`, [sourceId, intent, wantedHead]);
}

async function markers(engine: BrainEngine, backend: ParityBackend, sourceId: string): Promise<string[]> {
  if (backend === 'rust') {
    const rows = await (engine as RustEngine).openStore('pruneSatisfiedWantedMarkers').brain.readWantedMarkers([sourceId]) as Array<{ intent: string; wanted_head: string | null }>;
    return rows.map(r => `${r.intent}:${r.wanted_head}`).sort();
  }
  const rows = await engine.executeRaw<{ intent: string; wanted_head: string | null }>('SELECT intent, wanted_head FROM sync_wanted_markers WHERE source_id = $1', [sourceId]);
  return rows.map(r => `${r.intent}:${r.wanted_head}`).sort();
}

async function syncerHost(engine: BrainEngine, backend: ParityBackend, sourceId: string): Promise<{ host: string | null; recorded: boolean } | null> {
  if (backend === 'rust') {
    const rows = await (engine as RustEngine).openStore('recordNotifierSyncerHost').brain.readNotifierSources([sourceId]) as Array<{ syncer_host_id: string | null; syncer_recorded_at: string | null }>;
    return rows[0] ? { host: rows[0].syncer_host_id, recorded: rows[0].syncer_recorded_at !== null } : null;
  }
  const rows = await engine.executeRaw<{ syncer_host_id: string | null; syncer_recorded_at: unknown }>('SELECT syncer_host_id, syncer_recorded_at FROM sync_notifier_sources WHERE source_id = $1', [sourceId]);
  return rows[0] ? { host: rows[0].syncer_host_id, recorded: rows[0].syncer_recorded_at !== null } : null;
}

parityTest(
  'the syncer host is recorded when it changes and never for a source that does not exist',
  { methods: ['recordNotifierSyncerHost'], timeout: 60_000 },
  async (engine, backend) => {
    await createSource(engine, backend, 'acme-example', {});
    await createSource(engine, backend, 'acme2', {});
    const before = await syncerHost(engine, backend, 'acme-example');
    await engine.recordNotifierSyncerHost('acme-example', 'host-alice-example');
    const first = await syncerHost(engine, backend, 'acme-example');
    await engine.recordNotifierSyncerHost('acme-example', 'host-alice-example');
    const same = await syncerHost(engine, backend, 'acme-example');
    await engine.recordNotifierSyncerHost('acme-example', 'host-bob-example');
    const changed = await syncerHost(engine, backend, 'acme-example');
    await engine.recordNotifierSyncerHost('nobody-example', 'host-alice-example');
    const missing = await syncerHost(engine, backend, 'nobody-example');
    const other = await syncerHost(engine, backend, 'acme2');
    expect(before).toBeNull();
    expect(first).toEqual({ host: 'host-alice-example', recorded: true });
    expect(same).toEqual(first);
    expect(changed).toEqual({ host: 'host-bob-example', recorded: true });
    expect(missing).toBeNull();
    expect(other).toBeNull();
    return { before, first, same, changed, missing, other };
  },
);

parityTest(
  'pruning wanted markers clears the freshness and pull markers the source head satisfies and nothing else',
  { methods: ['pruneSatisfiedWantedMarkers'], timeout: 60_000 },
  async (engine, backend) => {
    await createSource(engine, backend, 'acme-example', {});
    await createSource(engine, backend, 'acme2', {});
    await setHead(engine, backend, 'acme-example', 'c0ffee1');
    await setHead(engine, backend, 'acme2', 'c0ffee1');
    await wantMarker(engine, backend, 'acme-example', 'freshness', 'c0ffee1');
    await wantMarker(engine, backend, 'acme-example', 'pull', 'c0ffee2');
    await wantMarker(engine, backend, 'acme-example', 'full', 'c0ffee1');
    await wantMarker(engine, backend, 'acme2', 'freshness', 'c0ffee1');
    await wantMarker(engine, backend, 'acme2', 'pull', null);
    const start = { acme: await markers(engine, backend, 'acme-example'), acme2: await markers(engine, backend, 'acme2') };
    await engine.pruneSatisfiedWantedMarkers([]);
    await engine.pruneSatisfiedWantedMarkers(['nobody-example']);
    const untouched = { acme: await markers(engine, backend, 'acme-example'), acme2: await markers(engine, backend, 'acme2') };
    await engine.pruneSatisfiedWantedMarkers(['acme-example']);
    const afterAcme = { acme: await markers(engine, backend, 'acme-example'), acme2: await markers(engine, backend, 'acme2') };
    await setHead(engine, backend, 'acme-example', 'c0ffee2');
    await engine.pruneSatisfiedWantedMarkers(['acme-example', 'acme2']);
    const afterAdvance = { acme: await markers(engine, backend, 'acme-example'), acme2: await markers(engine, backend, 'acme2') };
    expect(start.acme).toEqual(['freshness:c0ffee1', 'full:c0ffee1', 'pull:c0ffee2']);
    expect(untouched).toEqual(start);
    expect(afterAcme).toEqual({ acme: ['full:c0ffee1', 'pull:c0ffee2'], acme2: ['freshness:c0ffee1', 'pull:null'] });
    expect(afterAdvance).toEqual({ acme: ['full:c0ffee1'], acme2: ['pull:null'] });
    return { start, untouched, afterAcme, afterAdvance };
  },
);
