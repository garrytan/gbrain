import { randomUUID } from 'node:crypto';
import { cpSync } from 'node:fs';
import { join } from 'node:path';
import postgres from '#postgres';
import type { BrainEngine } from '../../src/core/engine.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { isolatedPersistencePostgres } from './persistence-postgres.ts';
import type { TestBackend } from './test-backends.ts';

/** `copy()` is a restore of the brain as it is now: a second engine on a copy of the data directory (PGLite) or database (PostgreSQL). It reopens `engine`. */
export interface CopyableBrain { engine: BrainEngine; copy: () => Promise<BrainEngine>; close: () => Promise<void> }
export async function openCopyableBrain(kind: TestBackend, root: string): Promise<CopyableBrain> {
  const copies: BrainEngine[] = [];
  if (kind === 'pglite') {
    const dir = join(root, randomUUID());
    const open = async (path: string) => { const e = new PGLiteEngine(); await e.connect({ database_path: path }); return e; };
    const brain: CopyableBrain = { engine: await open(dir),
      copy: async () => { await brain.engine.disconnect(); const to = join(root, randomUUID()); cpSync(dir, to, { recursive: true }); brain.engine = await open(dir); const c = await open(to); copies.push(c); return c; },
      close: async () => { for (const e of [...copies, brain.engine]) { await disposePersistenceConsumer(e); await e.disconnect(); } } };
    await brain.engine.initSchema();
    return brain;
  }
  const iso = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
  const admin = postgres(process.env.DATABASE_URL!, { max: 1, prepare: false });
  const name = new URL(iso.databaseUrl).pathname.slice(1), names: string[] = [];
  const open = async (url: string) => { const e = new PostgresEngine(); await e.connect({ database_url: url, poolSize: 4 }); return e; };
  const brain: CopyableBrain = { engine: iso.engine,
    copy: async () => {
      await disposePersistenceConsumer(brain.engine);
      await brain.engine.disconnect();
      const to = `${name}_${names.length}`;
      await admin.unsafe(`CREATE DATABASE ${to} WITH TEMPLATE ${name}`);
      names.push(to);
      brain.engine = await open(iso.databaseUrl);
      const c = await open(iso.databaseUrl.replace(name, to));
      copies.push(c);
      return c;
    },
    close: async () => {
      for (const e of [...copies, brain.engine]) { await disposePersistenceConsumer(e); await e.disconnect(); }
      for (const n of names) await admin.unsafe(`DROP DATABASE ${n} WITH (FORCE)`);
      await admin.end();
      await iso.close();
    } };
  return brain;
}
