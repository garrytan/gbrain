import { test } from 'bun:test';
import { PGLiteEngine } from '../../../../wt/src/core/pglite-engine.ts';
import { PostgresEngine } from '../../../../wt/src/core/postgres-engine.ts';
const VALUES = ['2026-01-01T00:00:00Z\u0000', '2026-01-01\u0000', '2026-01-01 00:00:00+00\u0000junk', '\u00002026-01-01', '2026-01-\u000001'];
const decision = (decided_at: string, i: number) => ({ decision_id: `d${i}`.padEnd(16, '0'), verdict: 'different' as const,
  members: [{ source_id: 'default', slug: 'people/a' }, { source_id: 'default', slug: 'people/b' }], group_id: null, entity_id: null,
  canonical: null, decided_by: 'owner', decided_at, origin: 'database' as const, home_source_id: null, git_blob: null, evidence: null });
for (const kind of ['pglite', 'postgres']) test(kind, async () => {
  const e: any = kind === 'pglite' ? new PGLiteEngine() : new PostgresEngine();
  await e.connect(kind === 'pglite' ? {} : { database_url: process.env.DATABASE_URL });
  await e.initSchema();
  for (const [i, v] of VALUES.entries()) {
    let out: unknown;
    try { await e.applyIdentityDecisions({ upsert: [decision(v, i)] });
      const read = await e.listIdentityDecisions(); out = { stored: read.decisions.find((d: any) => d.decision_id === decision(v, i).decision_id)?.decided_at };
    } catch (err: any) { out = { code: err.code, message: err.message }; }
    console.log(kind, JSON.stringify(v), JSON.stringify(out));
  }
  await e.disconnect();
}, 120000);
