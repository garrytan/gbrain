/**
 * `gbrain beliefs replay-purges` (docs/designs/BELIEF_LEDGER.md section 8): a
 * Postgres restore happens outside gbrain, so the purges made after the backup
 * are replayed into the restored database here, from a purge mirror
 * (`--purge-mirror <absolute path>`) or from the pre-restore database
 * (`--from-url-env <VAR>`, the URL never on argv). A dry run by default: the
 * replay runs and rolls back, and `--apply` writes it.
 */
import { isAbsolute } from 'node:path';
import type { BrainEngine } from '../core/engine.ts';
import type { EngineConfig } from '../core/types.ts';
import { OperationError, opError } from '../core/ops/contract.ts';
import { redactDisplayDatabasePath, redactUrlsInText, stripUrlSecrets } from '../core/url-redact.ts';
import { purgeLinesFromDatabase, purgeReplayExitCode, purgeReplayNotes, readPurgeMirror, readPurgeRecord, replayPurges, type PurgeRecord, type PurgeReplayResult } from '../core/belief/purge-mirror.ts';
import { readPgDatabaseIdentity, type PgDatabaseIdentity } from '../core/engine-sql/pg-database-identity.ts';

export type { PgDatabaseIdentity };

const flag = (args: string[], name: string): string | undefined => {
  const at = args.indexOf(name);
  if (at >= 0) return args[at + 1];
  return args.find(a => a.startsWith(`${name}=`))?.slice(name.length + 1);
};

const redactUrl = (url: string): string => {
  const trimmed = url.trim();
  return /^postgres(?:ql)?:\/\//i.test(trimmed) ? redactDisplayDatabasePath(trimmed) : '<redacted-url>';
};

const redactAuxiliaryDetail = (err: unknown): string => {
  const raw = err instanceof Error ? err.message : String(err);
  return stripUrlSecrets(redactUrlsInText(raw));
};

/**
 * Canonical key for pre-connect same-database detection. Accounts for
 * vendored postgres.js last-wins startup overrides (`?database=`, `?user=`),
 * `PGDATABASE`/`PGUSER`/`PGPORT` fallbacks, case-sensitive Unix socket host
 * paths, `target_session_attrs`, and last-wins routing startup parameters
 * (`options`, `search_path`, `role`) so multi-tenant poolers (Supabase
 * `postgres.<ref>`, Neon `options=endpoint=...`), startup-override recovery
 * URLs, primary/standby routers, and schema-separated Postgres deployments
 * never collide. Multi-host URLs return `null` so they fall through to live
 * Postgres identity verification.
 */
function normalizePgUrlForSameDbCheck(raw: string, env: Record<string, string | undefined> = process.env): string | null {
  const trimmed = raw.trim();
  if (!/^postgres(?:ql)?:\/\//i.test(trimmed)) return null;
  try {
    const u = new URL(trimmed.replace(/^postgresql:/i, 'postgres:'));
    const host = /%2f/i.test(u.hostname) ? decodeURIComponent(u.hostname) : u.hostname.toLowerCase();
    if (host.includes(',')) return null;
    const port = u.port || env.PGPORT?.trim() || '5432';
    const hasQueryUser = u.searchParams.has('user');
    const queryUser = u.searchParams.getAll('user').at(-1) ?? '';
    if (hasQueryUser && !queryUser) return null;
    const effectiveUser = hasQueryUser
      ? queryUser
      : (decodeURIComponent(u.username) || env.PGUSERNAME?.trim() || env.PGUSER?.trim() || '');
    const hasQueryDb = u.searchParams.has('database');
    const queryDb = u.searchParams.getAll('database').at(-1) ?? '';
    const pathDb = decodeURIComponent((u.pathname || '/').replace(/\/+$/, '')).replace(/^\/+/, '');
    const effectiveDb = hasQueryDb
      ? (queryDb || effectiveUser)
      : (pathDb || env.PGDATABASE?.trim() || effectiveUser);
    const options = u.searchParams.getAll('options').at(-1) ?? '';
    const searchPath = u.searchParams.getAll('search_path').at(-1) ?? '';
    const role = u.searchParams.getAll('role').at(-1) ?? '';
    const targetSessionAttrs = (u.searchParams.get('target_session_attrs') || env.PGTARGETSESSIONATTRS || '').trim();
    return `${encodeURIComponent(effectiveUser)}@${host}:${port}/${encodeURIComponent(effectiveDb)}?options=${encodeURIComponent(options)}&search_path=${encodeURIComponent(searchPath)}&role=${encodeURIComponent(role)}&target_session_attrs=${encodeURIComponent(targetSessionAttrs)}`;
  } catch { // silent-read-ok: pure synchronous URL/URI parse failure falls through to live Postgres identity check
    return null;
  }
}

export function sameNormalizedPgUrl(a: string, b: string, env: Record<string, string | undefined> = process.env): boolean {
  const ta = a.trim();
  const tb = b.trim();
  if (!ta || !tb) return false;
  if (ta === tb) return true;
  const na = normalizePgUrlForSameDbCheck(ta, env);
  const nb = normalizePgUrlForSameDbCheck(tb, env);
  return na !== null && nb !== null && na === nb;
}

/**
 * Compare live read-only Postgres identities for target vs auxiliary source.
 * Allows distinct databases on the same cluster (different `db` / `db_oid`),
 * schema-separated brains in the same database (different `schema_name`),
 * primary vs read-replica (`in_recovery`), separate clusters (`sys_id`), and
 * physical PITR clones on separate instances (different microsecond-precision
 * UTC epoch `started_at`). Catches aliased URLs reaching the exact same live
 * database across PgBouncer/pooler vs direct, Unix socket vs TCP, dual-stack
 * IPv4/IPv6, different roles, or restricted `pg_control_system()`.
 */
export function isSamePgDatabase(target: PgDatabaseIdentity, source: PgDatabaseIdentity): boolean {
  if (target.db !== source.db || target.db_oid !== source.db_oid) return false;
  if (target.schema_name && source.schema_name && target.schema_name !== source.schema_name) return false;
  if (target.sys_id && source.sys_id && target.sys_id !== source.sys_id) return false;
  if (typeof target.in_recovery === 'boolean' && typeof source.in_recovery === 'boolean' && target.in_recovery !== source.in_recovery) return false;
  if (target.started_at !== source.started_at) return false;
  return true;
}

const sameDatabaseError = (urlEnv: string, url: string) => opError(
  'invalid_params',
  `${urlEnv} points to the same Postgres database as the active restored target (${redactUrl(url)}).`,
  `Set ${urlEnv} to the pre-restore Postgres database URL (not the restored target), or pass --purge-mirror <absolute path> instead.`,
);

export interface ReplayPurgesReport extends PurgeReplayResult { applied: boolean; archived_at: string; from: 'purge_mirror' | 'database'; apply_argv?: string[]; notes?: string[] }

export async function replayPurgesCli(engine: BrainEngine, args: string[]): Promise<{ value: ReplayPurgesReport; text: string; exitCode: number }> {
  if (engine.kind !== 'postgres') {
    throw opError('invalid_params', 'gbrain beliefs replay-purges replays purges into a restored Postgres brain; a PGLite restore replays them itself.',
      'On PGLite, run gbrain backup restore --purge-mirror <absolute path> to name a purge mirror other than the brain home\'s.');
  }
  const archivedAt = flag(args, '--archived-at');
  if (!archivedAt || Number.isNaN(Date.parse(archivedAt))) {
    throw opError('invalid_params', '--archived-at <ISO time> is required: the time the restored backup was taken.', 'Pass the backup\'s creation time, e.g. --archived-at 2026-10-01T12:00:00Z.');
  }
  const mirror = flag(args, '--purge-mirror');
  const urlEnv = flag(args, '--from-url-env');
  if (!mirror === !urlEnv) {
    throw opError('invalid_params', 'Name exactly one replay source: --purge-mirror <absolute path> or --from-url-env <VAR>.',
      'The purge mirror is <brain home>/.gbrain/purge-events.jsonl on the host that ran the purges; --from-url-env names an environment variable holding the pre-restore database URL.');
  }
  if (mirror && !isAbsolute(mirror)) throw opError('invalid_params', `--purge-mirror must be an absolute path (got ${mirror}).`, 'Pass the mirror file\'s absolute path.');
  let lines, record: PurgeRecord | undefined;
  if (mirror) {
    record = readPurgeRecord(mirror);
    lines = record.lines;
    if (!readPurgeMirror(mirror)) throw opError('invalid_params', `The purge mirror ${mirror} does not exist or cannot be read.`, 'Check the path and its permissions (the mirror is 0600, owned by the brain\'s user).');
  } else {
    const url = process.env[urlEnv!];
    if (!url || !url.trim()) throw opError('invalid_params', `Environment variable ${urlEnv} is not set.`, `Set ${urlEnv} to the pre-restore database URL, then run the command again.`);
    const targetUrl = (engine as { connectedDatabaseUrl?: string }).connectedDatabaseUrl;
    if (targetUrl && sameNormalizedPgUrl(targetUrl, url)) {
      throw sameDatabaseError(urlEnv!, url);
    }
    const targetIdentity = await readPgDatabaseIdentity(engine);
    const { constructEngine } = await import('../core/engine-construct.ts');
    const pre = await constructEngine({ engine: 'postgres', database_url: url });
    try {
      try {
        await pre.connect({ engine: 'postgres', database_url: url, poolSize: 1 } as EngineConfig & { poolSize: number });
        const sourceIdentity = await readPgDatabaseIdentity(pre);
        if (targetIdentity && sourceIdentity && isSamePgDatabase(targetIdentity, sourceIdentity)) {
          throw sameDatabaseError(urlEnv!, url);
        }
        lines = await purgeLinesFromDatabase(pre);
      } catch (err) {
        if (err instanceof OperationError) throw err;
        throw opError(
          'database_error',
          `Could not read pre-restore Postgres database from ${urlEnv} (${redactUrl(url)}): ${redactAuxiliaryDetail(err)}`,
          `Verify that ${urlEnv} holds a reachable pre-restore Postgres database URL with the brain schema, or pass --purge-mirror <absolute path> instead.`,
        );
      }
    } finally { await pre.disconnect().catch(() => undefined); }
  }
  const apply = args.includes('--apply');
  const result = await replayPurges(engine, { lines, ...(record ? { record } : {}), archivedAt, apply });
  const applyArgv = ['gbrain', 'beliefs', 'replay-purges', '--archived-at', archivedAt, ...(mirror ? ['--purge-mirror', mirror] : ['--from-url-env', urlEnv!]), '--apply'];
  const notes = apply ? purgeReplayNotes(result) : [];
  if (apply && result.record?.state === 'missing') notes.push(`The purge mirror ${mirror} records no purge, so GBrain cannot tell whether there were any after the backup of ${new Date(archivedAt).toISOString()}. What was purged since then may be back: purge it again.`);
  const value: ReplayPurgesReport = { ...result, ...(notes.length ? { notes } : {}), applied: apply, archived_at: new Date(archivedAt).toISOString(), from: mirror ? 'purge_mirror' : 'database', ...(apply ? {} : { apply_argv: applyArgv }) };
  const counts = `${result.replays.length} purge(s) (${result.state}${result.ledger === 'absent' ? ', no belief ledger in the restored database' : ''})`;
  const text = apply ? `Replayed ${counts} into the restored database.${notes.map(note => `\n${note}`).join('')}`
    : `Dry run: ${counts} would be replayed; nothing was written. Ask the user, then run ${applyArgv.join(' ')}.`;
  // A dry run only previews: what it could not replay is in its state.
  return { value, text, exitCode: apply ? purgeReplayExitCode(result) : 0 };
}
