/**
 * The statements of content-root setup that every `gbrain init` runs, the database-only one included
 * (shared-skills/setup.ts `isNewContentDatabase` and `setupSharedBrainContent`), as typed members, so the Rust store runs
 * the same setup (rust/docs/store/content-setup.md): whether the database is new, and the active source the setup is
 * for. SQL once for both SQL engines. `readNothingSaved` is asked by the SQL engines only: a Rust store creates its brain whole.
 */
import type { EngineRawRead } from './cli-reads-ops.ts';

/** The source content setup works on. */
export interface ContentSetupSource { id: string; incarnation: string; local_path: string | null }

/** No pages, config or persistence_brain table yet: a database `gbrain init` is creating (read before initSchema). */
export async function readFreshContentDatabase(raw: EngineRawRead): Promise<boolean> {
  const [row] = await raw<{ fresh: boolean }>("SELECT to_regclass('public.pages') IS NULL AND to_regclass('public.config') IS NULL AND to_regclass('public.persistence_brain') IS NULL AS fresh");
  return row?.fresh === true;
}

/**
 * True when a schema that exists holds nothing the user or an agent saved (#13995): no row in any of `tables`, the names
 * whose rows matter, no source but the empty `default`, managed writes off, and no content checkpoint but the one an
 * earlier release's second init left when it took the brain for an existing one (a root it was not allowed to create).
 * Asks the live catalog, because a first setup can stop before every table exists. Rows this role may not see count as saved.
 */
export async function readNothingSaved(raw: EngineRawRead, tables: readonly string[]): Promise<boolean> {
  const live = await raw<{ name: string; hidden: boolean }>(`SELECT c.relname AS name, row_security_active(c.oid) AS hidden FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname=current_schema() AND c.relkind IN ('r','p') AND c.relname = ANY($1::text[]) ORDER BY 1`, [[...tables, 'sources', 'persistence_brain', 'config']]);
  if (live.some(table => table.hidden)) return false;
  const names = live.map(table => table.name);
  const special: Record<string, string> = {
    sources: `SELECT 1 FROM sources s WHERE s.id <> 'default' OR to_jsonb(s)->>'local_path' IS NOT NULL OR to_jsonb(s)->>'config' NOT IN ('{}', '{"federated": true}')`,
    persistence_brain: `SELECT 1 FROM persistence_brain b WHERE to_jsonb(b)->>'enabled' = 'true'`,
    config: `SELECT 1 FROM config WHERE (key = 'sync.repo_path' AND value <> '') OR (key LIKE 'shared_skills.content.v1.%'
      AND NOT (value LIKE '%"repository_kind":"content_directory"%' AND value LIKE '%"stage":"root"%' AND value LIKE '%"owned_root":false%'))`,
  };
  const saved = names.map(name => `EXISTS(${special[name] ?? `SELECT 1 FROM "${name}"`})`).join(' OR ');
  const [row] = await raw<{ saved: boolean }>(`SELECT ${saved || 'false'} AS saved`);
  return row?.saved === false;
}

/** The source when it is registered and not archived, else null. */
export async function readContentSetupSource(raw: EngineRawRead, sourceId: string): Promise<ContentSetupSource | null> {
  const [row] = await raw<ContentSetupSource>('SELECT id,incarnation,local_path FROM sources WHERE id=$1 AND NOT archived', [sourceId]);
  return row ?? null;
}
