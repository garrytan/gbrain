import type { BrainEngine } from '../../core/engine.ts';
import { PAID_CALLS_OFF_KEY, paidCallsOffFor, parsePaidCallsOff } from '../../core/paid-calls-off.ts';

/** The line `gbrain auth rescope --client|--token` prints for a listed client. */
export async function paidCallsOffLine(engine: BrainEngine, id: string): Promise<string[]> {
  return await paidCallsOffFor(engine, id) ? [`  Paid model calls: off (${PAID_CALLS_OFF_KEY})`] : [];
}

/** `gbrain config set mcp.paid_calls_off`: refuses an id no client or token has, and names the ones that exist. */
export async function paidCallsOffValueRefusal(engine: BrainEngine, value: string): Promise<string | null> {
  const listed = parsePaidCallsOff(value);
  if (listed === 'all') return null;
  const clients = await engine.executeRaw<{ id: string; name: string | null }>(
    'SELECT client_id AS id, client_name AS name FROM oauth_clients WHERE deleted_at IS NULL ORDER BY created_at DESC');
  const tokens = await engine.executeRaw<{ id: string; name: string | null }>(
    'SELECT id::text AS id, name FROM access_tokens WHERE revoked_at IS NULL ORDER BY created_at DESC');
  const known = [...clients, ...tokens];
  const unknown = [...listed].filter(id => !known.some(row => row.id === id));
  if (!unknown.length) return null;
  const list = known.slice(0, 20).map(row => `  ${row.id}  ${row.name ?? ''}`.trimEnd()).join('\n');
  return `mcp.paid_calls_off: no client or token has the id ${unknown.map(id => `'${id}'`).join(', ')}. Nothing was changed. `
    + (known.length ? `Use ids from this list, separated by commas, or all:\n${list}` : 'This brain has no clients or tokens yet; all turns paid calls off for every future one.');
}
