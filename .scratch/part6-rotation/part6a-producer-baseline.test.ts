import { test, expect } from 'bun:test';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { openRustBrain, removeBrainDir, createRustSource } from './engine-parity/rust-arm.ts';
for (const backend of ['pglite', 'postgres', 'rust'] as const) {
  for (const member of ['renameSource', 'advanceSourceCommit', 'readDoctorSources'] as const) {
    test(`${backend}: populated source prerequisite ${member}`, async () => {
      const rust = backend === 'rust' ? await openRustBrain() : undefined;
      const sql = backend === 'rust' ? undefined : await isolatedSharedSkillsEngine(backend === 'postgres' ? process.env.DATABASE_URL : undefined);
      const engine = rust?.engine ?? sql!.engine;
      try {
        if (rust) await createRustSource(engine, 'populated-source', { fixture: true });
        else await engine.executeRaw("INSERT INTO sources(id,name,config) VALUES ('populated-source','populated-source','{\"fixture\":true}'::jsonb)");
        await engine.putPage('source/page', { type: 'note', title: 'Populated', compiled_truth: 'Source proof', timeline: '' }, { sourceId: 'populated-source' });
        const api = engine as any;
        const result = member === 'renameSource' ? await api.renameSource('populated-source', 'Renamed')
          : member === 'advanceSourceCommit' ? await api.advanceSourceCommit('populated-source', 'commit-proof')
          : await api.readDoctorSources('freshness', { sourceId: 'populated-source' });
        expect(result === undefined || result === true || Array.isArray(result)).toBe(true);
      } finally { if (sql) await sql.close(); if (rust) { await rust.engine.disconnect(); removeBrainDir(rust.dir); } }
    }, 60_000);
  }
}
