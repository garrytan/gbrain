import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import type { ParityBackend } from './harness.ts';

/** Exact microsecond fixtures, through the existing seed importer on Rust and fixture SQL on SQL engines. */
export async function seedSavedFacts(engine: BrainEngine, backend: ParityBackend, mixed = false): Promise<void> {
  const rows = [
    { id: '501', fact: 'Fixture alpha newer', created_at: '2026-01-01T00:00:00.123900Z', valid_from: null },
    { id: '502', fact: 'Fixture alpha older', created_at: '2026-01-01T00:00:00.123100Z', valid_from: null },
    ...(mixed ? [
      { id: '503', fact: 'Fixture alpha dated middle', created_at: '2025-01-01T00:00:00Z', valid_from: '2026-01-01T00:00:00.123500Z' },
      { id: '504', fact: 'Fixture alpha dated tied', created_at: '2025-01-01T00:00:00Z', valid_from: '2026-01-01T00:00:00.123900Z' },
    ] : []),
  ].map(row => ({ ...row, source_id: 'default', source: 'fixture', kind: 'fact', visibility: 'world', trust_tier: 'unknown' }));
  if (backend === 'rust') {
    const store = (engine as RustEngine).openStore('saved facts timestamp fixture');
    await store.configureSeedFingerprintContext('saved-facts-time', 'native-v1');
    await store.importRelation('saved-facts-time', 'facts', rows);
    return;
  }
  for (const row of rows) await engine.executeRaw(
    `INSERT INTO facts(id, source_id, fact, source, kind, visibility, trust_tier, created_at, valid_from)
     VALUES($1, $2, $3, $4, $5, $6, $7, $8::text::timestamptz, $9::text::timestamptz)`,
    [Number(row.id), row.source_id, row.fact, row.source, row.kind, row.visibility, row.trust_tier, row.created_at, row.valid_from],
  );
}
