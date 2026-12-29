import type { BrainEngine } from '../engine.ts';
import { DEFAULT_ATTEST_OPS, SCOPE_ATTEST_OPS } from '../access/actor-model.ts';
import { coerceLegacyPermissions, normalizeTokenScopes } from '../legacy-token-scope.ts';
import { sqlQueryForEngine } from '../sql-query.ts';
import { grantFromRow, grantFromTokenRow, type TokenGrantRow } from './model.ts';

type Tx = Pick<BrainEngine, 'executeRaw'>;
type Row = Record<string, unknown>;

// Read through to_jsonb, so a column that a pending migration adds reads as absent.
const TOKENS_NAMING = `FROM access_tokens k WHERE to_jsonb(k)->>'revoked_at' IS NULL AND (to_jsonb(k)->>'source_id' = $1 OR to_jsonb(k)->'federated_read' ? $1
  OR to_jsonb(k)->'attest_sources' ? $1 OR position($1 in to_jsonb(k)->>'permissions') > 0) ORDER BY id FOR UPDATE`;
const CLIENTS_NAMING = `FROM oauth_clients k WHERE to_jsonb(k)->>'deleted_at' IS NULL AND (to_jsonb(k)->'federated_read' ? $1 OR to_jsonb(k)->'attest_sources' ? $1) ORDER BY client_id FOR UPDATE`;

const names = (list: unknown, id: string): list is string[] => Array.isArray(list) && list.includes(id);

/** The live keys of one kind that name the source, locked. A brain from before that kind of key has none. */
async function keysNaming(tx: Tx, table: 'access_tokens' | 'oauth_clients', id: string): Promise<Row[]> {
  const [found] = await tx.executeRaw<{ present: boolean }>(`SELECT to_regclass('${table}') IS NOT NULL AS present`);
  if (!found?.present) return [];
  return (await tx.executeRaw<{ row: Row }>(`SELECT to_jsonb(k) AS row ${table === 'access_tokens' ? TOKENS_NAMING : CLIENTS_NAMING}`, [id])).map(r => r.row);
}

/** Sets columns of one key; a list is stored as TEXT[]. */
async function update(tx: Tx, table: 'access_tokens' | 'oauth_clients', key: string, set: Row): Promise<void> {
  if (!Object.keys(set).length) return;
  const params: unknown[] = [key];
  const sets = Object.entries(set).map(([column, value]) => {
    if (value === null) return `${column} = NULL`;
    params.push(Array.isArray(value) ? JSON.stringify(value) : value);
    const p = `$${params.length}`;
    if (Array.isArray(value)) return `${column} = ARRAY(SELECT jsonb_array_elements_text(${p}::text::jsonb))`;
    return `${column} = ${p}::${column === 'permissions' ? 'text::jsonb' : typeof value === 'number' ? 'bigint' : 'text'}`;
  });
  await tx.executeRaw(`UPDATE ${table} SET ${sets.join(', ')} WHERE ${table === 'access_tokens' ? 'id::text' : 'client_id'} = $1`, params);
}

/** The attest columns without `id`. A key that loses its last scope source keeps the narrow operations a scope key has. */
function attestWithout(row: Row, id: string): Row {
  if (!names(row.attest_sources, id)) return {};
  const left = row.attest_sources.filter(s => s !== id);
  if (left.length) return { attest_sources: left };
  const ops = Array.isArray(row.attest_ops) ? row.attest_ops as string[] : [...DEFAULT_ATTEST_OPS];
  return { attest_sources: null, attest_ops: ops.filter(op => SCOPE_ATTEST_OPS.has(op)), ...(row.attest_read === 'person' ? { attest_read: null } : {}) };
}

/**
 * A token's stored source grant without `id`, in the columns and the permissions copy. A token whose two copies disagree
 * reads nothing until its owner settles that, so it is left with no source: taking one out could make them agree. The
 * first source of a token is the one it writes to; one that may only read goes on with the next, unless that is a scope source.
 */
function tokenSourcesWithout(row: Row, id: string): Row {
  const set: Row = {};
  const permissions = coerceLegacyPermissions(row.permissions);
  if (grantFromTokenRow(row as unknown as TokenGrantRow).drift?.includes('sources')) {
    return { source_grant: 'none', source_id: null, federated_read: [], ...(permissions ? { permissions: JSON.stringify({ ...permissions, source_id: [] }) } : {}) };
  }
  const readsOnly = normalizeTokenScopes(row.scopes)?.every(scope => scope === 'read') ?? false;
  const list = (stored: unknown): string[] => {
    const all = Array.isArray(stored) ? stored.filter((s): s is string => typeof s === 'string' && s.length > 0) : [];
    const left = all.filter(s => s !== id);
    return all[0] === id && (!readsOnly || names(row.attest_sources, left[0] ?? '')) ? [] : left;
  };
  const reads = list(row.federated_read);
  if (row.source_id === id && row.source_grant === 'federated' && reads.length) Object.assign(set, { source_id: reads[0], federated_read: reads });
  else if (row.source_id === id) Object.assign(set, { source_grant: 'none', source_id: null, federated_read: [] });
  else if (names(row.federated_read, id)) set.federated_read = reads;
  const stored = permissions?.source_id;
  if (stored === id || names(stored, id)) set.permissions = JSON.stringify({ ...permissions, source_id: list(stored) });
  return set;
}

/**
 * Takes a source out of every live token and OAuth client that names it, inside the transaction that removes the
 * source: a grant names a source by id, and a later source may get the same id. Nothing takes the place of a removed
 * write source, so a source a key only read never becomes one it writes to: a key that may write keeps no source until
 * it is rescoped, like one that read nothing else. Returns one line per changed key.
 */
export async function dropSourceFromGrants(tx: Tx, id: string): Promise<string[]> {
  const lines: string[] = [];
  const say = (label: string, none: boolean, fix: string) => lines.push(none
    ? `${label} had source '${id}' as its write source or only source, so it now has no source. Give it one: ${fix}`
    : `${label} no longer names source '${id}'.`);
  for (const row of await keysNaming(tx, 'access_tokens', id)) {
    const set = { ...tokenSourcesWithout(row, id), ...attestWithout(row, id) };
    if (!Object.keys(set).length) continue;
    const before = grantFromTokenRow(row as unknown as TokenGrantRow);
    const none = grantFromTokenRow({ ...row, ...set } as unknown as TokenGrantRow).sources.kind === 'none';
    if (row.grant_revision != null) set.grant_revision = Number(row.grant_revision) + 1;
    if (row.read_shared_revision != null) set.read_shared_revision = before.readShared === true && !none ? set.grant_revision : null;
    await update(tx, 'access_tokens', String(row.id), set);
    say(`Token "${String(row.name)}"`, none && before.sources.kind !== 'none', `gbrain auth rescope --token ${String(row.name)} --sources <ids>`);
  }
  for (const row of await keysNaming(tx, 'oauth_clients', id)) {
    await update(tx, 'oauth_clients', String(row.client_id), attestWithout(row, id));
    const before = grantFromRow(row);
    const label = `OAuth client "${before.clientName}" (${before.clientId})`, fix = `gbrain auth rescope --client ${before.clientId} --sources <ids>`;
    if (!before.federatedRead.includes(id)) { say(label, false, fix); continue; }
    const federatedRead = before.federatedRead.filter(s => s !== id);
    // Before migration v203 a client has no word for "no source": an empty read list would read its write source instead.
    if (!('source_grant' in row)) {
      if (federatedRead.length) await update(tx, 'oauth_clients', before.clientId, { federated_read: federatedRead });
      if (federatedRead.length && row.source_id !== id) say(label, false, fix);
      else lines.push(`${label} still names source '${id}', because this brain's upgrade is not finished. Finish it (gbrain upgrade), then: ${fix}`);
      continue;
    }
    const none = federatedRead.length === 0;
    const { persistGrant } = await import('./service.ts');
    await persistGrant(sqlQueryForEngine(tx as BrainEngine), before, { ...before, federatedRead, revision: before.revision + 1,
      ...(none ? { sourceId: null, sourcesNone: true, readShared: false } : {}) }, 'source_removal', 'rescope');
    say(label, none, fix);
  }
  return lines;
}
