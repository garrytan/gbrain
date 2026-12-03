/**
 * The argument scopes of the three reads that name a member, a credential or a write request (lane L3, slice g4; group F of the
 * A1 pin file): `readFolderAccess`, `readAccessMembers` and `readWriteAttributionNames`. They are separate from
 * remote-arg-scope.ts, which holds the table they join (`ARG_SCOPES`) and the helpers it shares with them (`ScopeKit`): that file
 * imports this one, so this one imports only the types of that file.
 *
 * What identity the caller has comes from the brain's own records, never from the call: the claim's client id is the credential the
 * server checked, and `boundIdentity` looks the member (and groups) it is bound to up in the member tables, as the caller's
 * access record is built in process. A client's own access record and its `readers` list are never trusted.
 *  - `readFolderAccess(readers)`: the readers are the ones the client named that the caller's bound identity holds (a text or
 *    another member's id names nothing). A call with no claim, no granted source or no bound identity gets no rule; only the
 *    rules and the coverage of granted sources are sent, each rule showing only the readers the caller holds, so the caller's
 *    record reads what it reads in process for its own identity and no member id or group of another reader crosses. A call with
 *    no grant gets the unreadable-rulebook row alone, which the caller's record reads as nothing satisfied and everything covered.
 *  - `readAccessMembers(by)`: one member by id, never the list or an email lookup (even for a call with no claim: the form
 *    refusal that was in remote-member-policy.ts). The caller's own row is sent whole. Another member's row is sent only when a
 *    live page the caller may read (in a granted source, under the caller's page policy) names that member as a reader, as
 *    household placement reads it, and without the email. Every other id, a call with no grant and an id that is no member id
 *    answer no row.
 *  - `readWriteAttributionNames(ids)`: each of the four id lists is a list of strings of at most 1024. A request id must name a
 *    request of a page the caller may read (its source granted and its page readable). A principal id must be the caller's own
 *    credential or the principal of such a request. Any other id refuses the call (`read_out_of_scope`) and names none of them;
 *    nothing is read for a call with no claim and any id. Only the checked ids go to the member.
 * The brain owner's credential (bound to config access.owner_member) with a grant is not guarded by these scopes beyond the grant: it
 * reads any readers' rules whole, any member by id with the email, and the names behind any request or principal id, as in process.
 * The losses, each failing closed: a `local` claim (a stdio process on the owner socket) is bound to nobody here, because its
 * `--stdio-member` is not known to the server; an audience (`on_behalf_of`) or attested caller gets fewer satisfied rules; a
 * member named by more than 201 pages (most of them hidden or outside the grant) may hide its readable page; a reader that is
 * a group alone is not answered; a request that is gone, compacted or a maintenance write with no request refuses the whole
 * attribution read; and a request of a page the caller may not read (or has deleted) is refused.
 */
import { currentMemberClaim } from '../../member-claim.ts';
import { memberIdentityFor } from '../../access/caller.ts';
import { readOwnerMemberId } from '../../access/owner.ts';
import { ACCESS_ID_RE } from '../../access/principals.ts';
import { throwIfRequestAborted } from '../../request-signal.ts';
import type { BrainEngine } from '../../engine.ts';
import type { ArgScope, ScopeKit } from './remote-arg-scope.ts';

type Raw = Record<string, unknown>;

/** The most ids one list of an attribution read may name. */
const MAX_NAMED_IDS = 1024;
/** The requests read at once; a cancelled call stops before its next chunk. */
const REQUEST_CHUNK = 64;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The coverage row an unreadable rulebook answers: it satisfies nothing and covers everything (access/caller.ts folderAccessForAll). */
const UNREADABLE = { source_id: '!unreadable', prefix: '' };

/**
 * The member identity (`member:<id>`, `group:<id>`) the call's credential is bound to: the live member of its legacy token or
 * OAuth client, as in process (access/caller.ts memberIdentityFor). A `local` claim, a credential bound to no member, a disabled or
 * unknown one and a call with no claim read as nobody. A failed read throws.
 */
async function bound(engine: BrainEngine): Promise<string[]> {
  const clientId = currentMemberClaim()?.clientId;
  if (!clientId || clientId === 'local') return [];
  const [token, client] = await Promise.all((['legacy_token', 'oauth_client'] as const).map(kind => memberIdentityFor(engine, { principal: { kind, id: clientId } })));
  return token!.length > 0 && client!.length > 0 ? token!.filter(p => client!.includes(p)) : token!.length > 0 ? token! : client!;
}

/**
 * Whether the bound identity is the brain owner's (config access.owner_member): the owner's credential with a grant reads these
 * three members as in process, with no reader pin, no email cut and no proof per id, because the owner already holds every
 * member and every credential of the brain. A fault reading the owner is thrown, never read as "not the owner".
 */
async function ownerBound(engine: BrainEngine, identity: readonly string[]): Promise<boolean> {
  if (identity.length === 0) return false;
  const owner = await readOwnerMemberId(engine);
  return owner !== null && identity.includes(`member:${owner}`);
}

/** The three scopes, built over the helpers of remote-arg-scope.ts. */
export function identityScopes(kit: ScopeKit): Record<'readFolderAccess' | 'readAccessMembers' | 'readWriteAttributionNames', ArgScope> {
  const { obj, strings, stringList, refusedForm, readableRefKeys, run, empty } = kit;

  const folderAccess: ArgScope = async (engine, grant, [readers, ...rest]) => {
    if (grant.size === 0) return empty({ rules: [], coverage: [UNREADABLE] });
    const identity = await bound(engine);
    const owner = await ownerBound(engine, identity);
    const pinned = [...new Set(strings(readers).filter(reader => owner || identity.includes(reader)))];
    return { ...run(pinned, ...rest), mapAnswer: answer => {
      const { rules, coverage } = obj(answer) as { rules?: unknown; coverage?: unknown };
      const keep = (row: unknown) => typeof (row as Raw | null)?.source_id === 'string' && grant.has((row as Raw).source_id as string);
      return {
        rules: (Array.isArray(rules) ? rules : []).filter(keep).map(row => ({ ...(row as Raw), readable_by: strings((row as Raw).readable_by).filter(reader => owner || pinned.includes(reader)) })),
        coverage: (Array.isArray(coverage) ? coverage : []).filter(row => keep(row) || (row as Raw | null)?.source_id === UNREADABLE.source_id),
      };
    } };
  };

  const accessMembers: ArgScope = async (engine, grant, [by]) => {
    const asked = obj(by);
    if (!(typeof by === 'object' && by !== null && typeof asked.id === 'string' && !('email' in asked) && !('includeRemoved' in asked))) {
      throw refusedForm('readAccessMembers', 'The member directory read', 'member_directory_out_of_scope',
        'a remote caller reads one member by id, never the list or an email lookup');
    }
    const id = asked.id as string;
    if (grant.size === 0 || !ACCESS_ID_RE.test(id)) return empty([]);
    const identity = await bound(engine);
    if (identity.includes(`member:${id}`) || await ownerBound(engine, identity)) return run({ id });
    const pages = (await engine.listPagesNamingReader(`member:${id}`, { live: true })).filter(page => grant.has(page.source_id));
    const readable = await readableRefKeys(engine, grant, pages);
    if (readable.size === 0) return empty([]);
    return { ...run({ id }), mapRow: row => ({ ...row, email: null }) };
  };

  const attributionNames: ArgScope = async (engine, grant, [ids]) => {
    const what = 'The write attribution read';
    const given = obj(ids);
    const list = (field: string) => stringList('readWriteAttributionNames', what, given[field], 'ids', MAX_NAMED_IDS);
    const requestIds = list('requestIds');
    const oauthClientIds = list('oauthClientIds');
    const legacyTokenIds = list('legacyTokenIds');
    const localWriterIds = list('localWriterIds');
    if (requestIds.length + oauthClientIds.length + legacyTokenIds.length + localWriterIds.length === 0) {
      return empty({ requests: [], clients: [], tokens: [], writers: [] });
    }
    const refuse = () => refusedForm('readWriteAttributionNames', what, 'read_out_of_scope',
      'an id names no request of a page the caller may read and no principal of one, and is not the caller\'s own credential');
    if (grant.size === 0 || requestIds.some(id => !UUID_RE.test(id))) throw refuse();
    const wanted = [...new Set(requestIds.map(id => id.toLowerCase()))];
    if (await ownerBound(engine, await bound(engine))) return run({ requestIds: wanted, oauthClientIds, legacyTokenIds, localWriterIds });
    // The requests, each read by its id (a cancelled call stops before its next chunk), kept when their page is readable.
    const requests: Array<{ principal_kind: string; principal_id: string; source_id: string; slug: string }> = [];
    for (let at = 0; at < wanted.length; at += REQUEST_CHUNK) {
      throwIfRequestAborted();
      for (const request of await Promise.all(wanted.slice(at, at + REQUEST_CHUNK).map(id => engine.readWriteRequestById(id)))) {
        if (!request) throw refuse();
        requests.push(request);
      }
    }
    const readable = await readableRefKeys(engine, grant, requests);
    const provable = requests.filter(r => readable.has(`${r.source_id}\u0000${r.slug}`));
    if (provable.length !== requests.length) throw refuse();
    const named = new Set(provable.map(r => `${r.principal_kind}:${r.principal_id}`));
    const own = currentMemberClaim()?.clientId;
    const mine = (id: string) => own !== undefined && own !== 'local' && id === own;
    if (!oauthClientIds.every(id => mine(id) || named.has(`oauth_client:${id}`))
      || !legacyTokenIds.every(id => mine(id) || named.has(`legacy_token:${id}`))
      || !localWriterIds.every(id => named.has(`local_cli:${id}`) || named.has(`local_stdio:${id}`))) throw refuse();
    return run({ requestIds: wanted, oauthClientIds, legacyTokenIds, localWriterIds });
  };

  return { readFolderAccess: folderAccess, readAccessMembers: accessMembers, readWriteAttributionNames: attributionNames };
}
