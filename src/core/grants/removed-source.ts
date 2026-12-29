import type { BrainEngine } from '../engine.ts';
import { sqlQueryForEngine } from '../sql-query.ts';
import { grantFromRow, grantFromTokenRow, permissionsMirror, tokenGrantColumnValues, tokenGrantRowSelect, type GrantSources, type TokenGrantRow } from './model.ts';

/** `sources` without `id`, or null when it does not name it. Nothing takes the place of a removed write source: a source the key only read never becomes one it writes to. */
function without(sources: GrantSources, id: string): GrantSources | null {
  if (sources.kind === 'scalar') return sources.writeSource === id ? { kind: 'none' } : null;
  if (sources.kind !== 'federated' || !sources.readSources.includes(id)) return null;
  return sources.writeSource === id ? { kind: 'none' } : { ...sources, readSources: sources.readSources.filter(s => s !== id) };
}

/**
 * Takes a source out of every live token and OAuth client that names it, inside the transaction that removes the
 * source: a grant names a source by id, and a later source may get the same id. A key whose write source it was, or
 * that read nothing else, keeps no source until it is rescoped. Returns one line per changed key.
 */
export async function dropSourceFromGrants(tx: Pick<BrainEngine, 'executeRaw'>, id: string): Promise<string[]> {
  const lines: string[] = [];
  const say = (label: string, none: boolean, fix: string) => lines.push(none
    ? `${label} had source '${id}' as its write source or only source, so it now has no source. Give it one: ${fix}`
    : `${label} no longer reads source '${id}'.`);
  const columns = await tokenGrantRowSelect(tx);
  if (columns.split(',').includes('source_grant')) {
    const rows = await tx.executeRaw<TokenGrantRow & { name: string }>(`SELECT ${columns}, name FROM access_tokens
      WHERE revoked_at IS NULL AND (source_grant IS NULL OR source_id = $1 OR $1 = ANY(federated_read)) ORDER BY id FOR UPDATE`, [id]);
    for (const row of rows) {
      const grant = grantFromTokenRow(row);
      const sources = without(grant.sources, id);
      if (!sources) continue;
      const next = { ...grant, sources };
      await tx.executeRaw(`UPDATE access_tokens SET source_grant = $2, source_id = $3, federated_read = $4::text[], allowed_operations = $5::text[],
          takes_holders = $6::text[], permissions = $7::text::jsonb, grant_revision = grant_revision + 1 WHERE id = $1::uuid`,
        [String(row.id), ...tokenGrantColumnValues(next), JSON.stringify(permissionsMirror(next, row.permissions))]);
      if (row.read_shared_revision != null) {
        await tx.executeRaw('UPDATE access_tokens SET read_shared_revision = CASE WHEN $2::boolean THEN grant_revision END WHERE id = $1::uuid', [String(row.id), grant.readShared === true && sources.kind !== 'none']);
      }
      say(`Token "${row.name}"`, sources.kind === 'none', `gbrain auth rescope --token ${row.name} --sources <ids>`);
    }
  }
  const clients = await tx.executeRaw<{ row: Record<string, unknown> }>(
    'SELECT to_jsonb(c) AS row FROM oauth_clients c WHERE deleted_at IS NULL AND $1 = ANY(federated_read) ORDER BY client_id FOR UPDATE', [id]);
  const { persistGrant } = await import('./service.ts');
  for (const { row } of clients) {
    const before = grantFromRow(row);
    const federatedRead = before.federatedRead.filter(s => s !== id);
    const none = federatedRead.length === 0;
    await persistGrant(sqlQueryForEngine(tx as BrainEngine), before, { ...before, federatedRead, revision: before.revision + 1,
      ...(none ? { sourceId: null, sourcesNone: true, readShared: false } : {}) }, 'source_removal', 'rescope');
    say(`OAuth client "${before.clientName}" (${before.clientId})`, none, `gbrain auth rescope --client ${before.clientId} --sources <ids>`);
  }
  return lines;
}
