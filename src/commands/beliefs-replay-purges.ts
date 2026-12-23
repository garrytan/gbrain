/**
 * `gbrain beliefs replay-purges` (docs/designs/BELIEF_LEDGER.md section 8): a
 * Postgres restore happens outside gbrain, so the purges made after the backup
 * are replayed into the restored database here, from a purge mirror
 * (`--purge-mirror <absolute path>`) or from the pre-restore database
 * (`--from-url-env <VAR>`, the URL never on argv). A dry run by default: the
 * replay runs and rolls back, and `--apply` writes it. A PGLite database directory put back by hand takes a mirror too.
 */
import { existsSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import type { BrainEngine } from '../core/engine.ts';
import { lacksRawSql } from '../core/engine-capabilities.ts';
import type { EngineConfig } from '../core/types.ts';
import { readFileConfigState } from '../core/agent-install/state.ts';
import { OperationError, opError } from '../core/ops/contract.ts';
import { redactDisplayDatabasePath, redactUrlsInText, stripUrlSecrets } from '../core/url-redact.ts';
import { isOwnerAtTerminal, readLine } from '../core/interaction.ts';
import { stampPurgeDatabase } from '../core/belief/purge-gate.ts';
import { confirmRecord, purgeReplayExitCode, purgeReplayNotes, readPurgeMirror, readOriginalPurges, readPurgeRecord, replayPurges, type OriginalPurges, type PurgeRecord, type PurgeReplayResult } from '../core/belief/purge-mirror.ts';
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

/** How a person at the terminal answers for a purge record: agents and scripts have no such answer to give. */
export interface RecordOwner { interactive?: () => boolean; ask?: (prompt: string) => Promise<string | null> }
async function ownerSays(owner: RecordOwner, word: string, question: string): Promise<boolean> {
  if (!(owner.interactive ?? isOwnerAtTerminal)()) return false;
  const prompt = `${question} Type "${word}" (anything else means no): `;
  const answer = owner.ask ? await owner.ask(prompt) : await readLine({ prompt, output: process.stderr }).then(r => r.kind === 'line' ? r.text : null);
  return answer?.trim().toLowerCase() === word;
}
/** The question for the owner whether the record at `mirror` lacks a purge. `short`: it does, and only the owner can accept that. */
export const askAboutRecord = (mirror: string, owner: RecordOwner = {}) => (short = false): Promise<boolean> => {
  const record = readPurgeRecord(mirror), last = record.lines.filter(l => l.kind === 'intent').at(-1)?.recorded_at;
  if (short) return ownerSays(owner, 'restore anyway', `The record of purges at ${mirror} does not hold every purge it was given, so something you purged after the backup may come back. Restore all the same?`);
  return ownerSays(owner, 'no later purge', `The record of purges at ${mirror} ${last ? `ends with a purge of ${last}` : record.withdrawn ? 'names only purges you took back' : 'names no purge'}, and nothing shows whether it is the newest one or an older copy that lacks later purges. What such a purge removed would come back. Do you know that no later purge was made in the original brain?`);
};

/** The purges the pre-restore database at `url` holds, null when that is the restored database itself, or why it could not be read. */
async function readOriginalDatabase(engine: BrainEngine, url: string): Promise<OriginalPurges | null | { unreadable: unknown }> {
  const targetUrl = (engine as { connectedDatabaseUrl?: string }).connectedDatabaseUrl;
  if (targetUrl && sameNormalizedPgUrl(targetUrl, url)) return null;
  const targetIdentity = await readPgDatabaseIdentity(engine);
  const { constructEngine } = await import('../core/engine-construct.ts');
  const pre = await constructEngine({ engine: 'postgres', database_url: url });
  try {
    await pre.connect({ engine: 'postgres', database_url: url, poolSize: 1 } as EngineConfig & { poolSize: number });
    const sourceIdentity = await readPgDatabaseIdentity(pre);
    if (targetIdentity && sourceIdentity && isSamePgDatabase(targetIdentity, sourceIdentity)) return null;
    return await readOriginalPurges(pre);
  } catch (unreadable) { return { unreadable };
  } finally { await pre.disconnect().catch(() => undefined); }
}

/** What the original brain's own database knows, when the config beside its purge record names one: a record put back from an older copy lacks the purges made since. */
async function originalPurges(engine: BrainEngine, mirror: string): Promise<OriginalPurges | 'unreadable' | undefined> {
  const state = readFileConfigState(join(dirname(mirror), 'config.json')), config = state.kind === 'present' ? state.config : undefined;
  // A config without an engine means PostgreSQL unless it names a PGLite folder, as in toEngineConfig.
  const url = config && (config.engine ?? (config.database_path ? 'pglite' : 'postgres')) === 'postgres' ? config.database_url : undefined;
  if (engine.kind !== 'postgres' || typeof url !== 'string' || !url.trim()) return undefined;
  const read = await readOriginalDatabase(engine, url);
  return read ? 'unreadable' in read ? 'unreadable' : read : undefined;
}

export interface ReplayPurgesReport extends PurgeReplayResult { applied: boolean; archived_at: string; from: 'purge_mirror' | 'database'; apply_argv?: string[]; notes?: string[] }

export async function replayPurgesCli(engine: BrainEngine, args: string[], owner: RecordOwner = {}): Promise<{ value: ReplayPurgesReport; text: string; exitCode: number }> {
  if (flag(args, '--purge-mirror') ? lacksRawSql(engine) : engine.kind !== 'postgres') {
    throw opError('invalid_params', 'gbrain beliefs replay-purges --from-url-env replays purges from one Postgres database into another; on PGLite it reads a purge mirror.',
      'A PGLite restore (gbrain backup restore) replays the purges itself. For a database directory that was put back by hand, name the mirror with --purge-mirror <absolute path>.');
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
  let lines, record: PurgeRecord | undefined, live: Awaited<ReturnType<typeof originalPurges>>;
  if (mirror) {
    record = readPurgeRecord(mirror);
    lines = record.lines;
    if (!readPurgeMirror(mirror) && !(record.state === 'missing' && (owner.interactive ?? isOwnerAtTerminal)())) throw opError('invalid_params', `The purge mirror ${mirror} does not exist or cannot be read.`, 'Check the path and its permissions (the mirror is 0600, owned by the brain\'s user).');
    live = await originalPurges(engine, mirror);
  } else {
    const url = process.env[urlEnv!];
    if (!url || !url.trim()) throw opError('invalid_params', `Environment variable ${urlEnv} is not set.`, `Set ${urlEnv} to the pre-restore database URL, then run the command again.`);
    const read = await readOriginalDatabase(engine, url);
    if (!read) throw sameDatabaseError(urlEnv!, url);
    if ('unreadable' in read && read.unreadable instanceof OperationError) throw read.unreadable;
    if ('unreadable' in read) throw opError(
      'database_error',
      `Could not read pre-restore Postgres database from ${urlEnv} (${redactUrl(url)}): ${redactAuxiliaryDetail(read.unreadable)}`,
      `Verify that ${urlEnv} holds a reachable pre-restore Postgres database URL with the brain schema, or pass --purge-mirror <absolute path> instead.`,
    );
    lines = read.lines;
  }
  const apply = args.includes('--apply');
  const confirmed = apply && mirror !== undefined && await confirmRecord(engine, { lines, ...(record ? { record } : {}), ...(live ? { live } : {}) }, askAboutRecord(mirror, owner));
  const result = await replayPurges(engine, { lines, ...(record ? { record, confirmed } : {}), ...(live ? { live } : {}), archivedAt, apply });
  const applyArgv = ['gbrain', 'beliefs', 'replay-purges', '--archived-at', archivedAt, ...(mirror ? ['--purge-mirror', mirror] : ['--from-url-env', urlEnv!]), '--apply'];
  const notes = apply ? purgeReplayNotes(result, new Date(archivedAt).toISOString()) : [];
  if (apply && result.record?.state === 'missing') notes.push(`This backup can't show what was purged after it was made. GBrain found no purge in ${mirror}: ${existsSync(mirror!) ? 'the file is empty' : 'the file does not exist'}. So it cannot tell whether there were any after the backup of ${new Date(archivedAt).toISOString()}. What was purged since then may be back: purge it again.`);
  // Purges stay refused in a restored database until every known purge is applied, or its owner accepts that some may be missing.
  if (apply && (!result.record || confirmed || await ownerSays(owner, 'allow purges', 'The record of purges may lack some, so GBrain cannot say that it applied every purge made after the backup. A purge command from before the restore could then delete another page or fact that has the same name or number now. Allow purges in this brain all the same?'))) await stampPurgeDatabase(engine);
  const value: ReplayPurgesReport = { ...result, ...(notes.length ? { notes } : {}), applied: apply, archived_at: new Date(archivedAt).toISOString(), from: mirror ? 'purge_mirror' : 'database', ...(apply ? {} : { apply_argv: applyArgv }) };
  const counts = `${result.replays.length} purge(s) (${result.state}${result.ledger === 'absent' ? ', no belief ledger in the restored database' : ''})`;
  const text = apply ? `Replayed ${counts} into the restored database.${notes.map(note => `\n${note}`).join('')}`
    : `Dry run: ${counts} would be replayed; nothing was written. Ask the user, then run ${applyArgv.join(' ')}.`;
  // A dry run only previews: what it could not replay is in its state.
  return { value, text, exitCode: apply ? purgeReplayExitCode(result) : 0 };
}
