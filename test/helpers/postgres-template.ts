/**
 * A migrated Postgres database that tests copy with CREATE DATABASE ... TEMPLATE instead of running every migration.
 *
 * One template per server, role, embedding shape, collation and content of src/, shared by every test process: its name
 * carries a hash of all of them, so a changed migration gets a new template. A separate process builds it, out of
 * reach of the calling test's fake clocks, fault hooks and environment, under a private name, and renames it when it
 * is complete; of two processes that build at once, the second keeps the first one's. Templates that are more
 * than a day old are dropped when a new one is built.
 */
import postgres from '#postgres';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { getEmbeddingDimensions, getEmbeddingModel } from '../../src/core/ai/gateway.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';

const ROOT = resolve(import.meta.dir, '../..');
const PREFIX = 'gbrain_test_template_';
const templates = new Map<string, Promise<string>>();
let sourceHash: string | undefined;

function hashSource(): string {
  if (sourceHash) return sourceHash;
  const hash = createHash('sha256');
  for (const file of readdirSync(join(ROOT, 'src'), { recursive: true, encoding: 'utf8' }).filter(f => /\.(ts|sql|json)$/.test(f)).sort()) {
    hash.update(file).update('\0').update(readFileSync(join(ROOT, 'src', file))).update('\0');
  }
  return sourceHash = hash.digest('hex');
}

/** The embedding shape a fresh schema gets in this process; null while no gateway is configured (initSchema's own defaults). */
function embeddingShape(): { model: string; dimensions: number } | null {
  try { return { model: getEmbeddingModel(), dimensions: getEmbeddingDimensions() }; } catch { return null; }
}

/** The name of the migrated template database for `databaseUrl`'s server, built on first use. */
export function migratedPostgresTemplate(databaseUrl: string, opts: { collation?: 'C' } = {}): Promise<string> {
  const embedding = embeddingShape();
  const url = new URL(databaseUrl);
  const key = JSON.stringify([url.host, url.username, embedding, opts.collation ?? null]);
  let template = templates.get(key);
  if (!template) {
    template = ensureTemplate(databaseUrl, PREFIX + createHash('sha256').update(key).update(hashSource()).digest('hex').slice(0, 24), embedding, opts.collation);
    templates.set(key, template);
    template.catch(() => templates.delete(key));
  }
  return template;
}

/** After a copy found its template dropped: the next call looks again, and builds it if it's gone. */
export function forgetPostgresTemplates(): void { templates.clear(); }

async function ensureTemplate(databaseUrl: string, name: string, embedding: { model: string; dimensions: number } | null, collation?: 'C'): Promise<string> {
  const admin = postgres(databaseUrl, { max: 1, prepare: false });
  try {
    if ((await admin`SELECT 1 FROM pg_database WHERE datname = ${name}`).length) return name;
  } finally { await admin.end(); }
  const home = mkdtempSync(join(tmpdir(), 'gbrain-postgres-template-'));
  const child = Bun.spawn([process.execPath, import.meta.path, JSON.stringify({ name, embedding, collation })], {
    env: { PATH: process.env.PATH, HOME: home, GBRAIN_HOME: home, TMPDIR: process.env.TMPDIR, DATABASE_URL: databaseUrl, PGPASSWORD: process.env.PGPASSWORD }, stdout: 'ignore', stderr: 'pipe',
  });
  const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  rmSync(home, { recursive: true, force: true });
  if (code !== 0) throw new Error(`postgres-template: building ${name} failed (exit ${code})\n${stderr}`);
  return name;
}

async function build(databaseUrl: string, opts: { name: string; embedding: { model: string; dimensions: number } | null; collation?: 'C' }): Promise<void> {
  const building = `${PREFIX}building_${randomUUID().replace(/-/g, '')}`;
  const admin = postgres(databaseUrl, { max: 1, prepare: false, onnotice: () => {} });
  try {
    await admin.unsafe(opts.collation === 'C' ? `CREATE DATABASE ${building} TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'C'` : `CREATE DATABASE ${building}`);
    try {
      const url = new URL(databaseUrl);
      url.pathname = `/${building}`;
      const engine = new PostgresEngine();
      try {
        await engine.connect({ database_url: url.toString(), poolSize: 4 });
        await engine.initSchema(opts.embedding ? { embedding: opts.embedding } : {});
      } finally { await engine.disconnect(); }
      await admin.unsafe(`ALTER DATABASE ${building} ALLOW_CONNECTIONS false`);
      await admin`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ${building}`;
      await admin.unsafe(`COMMENT ON DATABASE ${building} IS '${new Date().toISOString()}'`);
      await admin.unsafe(`ALTER DATABASE ${building} RENAME TO ${opts.name}`);
    } catch (error) {
      await admin.unsafe(`DROP DATABASE IF EXISTS ${building} WITH (FORCE)`);
      if ((error as { code?: string }).code !== '42P04') throw error;
    }
    const old = await admin<{ datname: string }[]>`SELECT datname FROM pg_database WHERE starts_with(datname, ${PREFIX})
      AND shobj_description(oid, 'pg_database') < ${new Date(Date.now() - 86_400_000).toISOString()}`;
    for (const { datname } of old) await admin.unsafe(`DROP DATABASE IF EXISTS ${datname}`).catch(() => {});
  } finally { await admin.end(); }
}

if (import.meta.main) {
  await build(process.env.DATABASE_URL!, JSON.parse(process.argv[2]!));
  process.exit(0);
}
