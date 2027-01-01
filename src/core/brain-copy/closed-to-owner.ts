/**
 * A page can name readers, or sit under a folder rule, without naming the brain's owner. His own agents don't read it then. The Rust engine has no such page:
 * a private one is for its owner. So a brain with one isn't copied or moved until he has decided about it, also with --limited-as-private.
 * The same goes for a whole source that is another member's own, or a scope's, and that none of his keys lists: there his agents read every source.
 */
import { folderAccessFor } from '../access/caller.ts';
import { audienceMemberIds } from '../access/members.ts';
import { ownerReadsRestrictedOn } from '../access/owner.ts';
import { PRIVATE_TO_OWNER, privateSourceOwner } from '../access/private-source.ts';
import { MEMBER_PAGE_PREFIX, identityFor } from '../access/principals.ts';
import type { BrainEngine } from '../engine.ts';
import { LATEST_VERSION } from '../migrate.ts';
import { noteSchemaVersion } from '../migrate-pending.ts';
import { grantFromClient, grantFromRow, grantFromTokenRow } from '../grants/model.ts';
import { credentialReadSources } from '../grants/shared-exposure.ts';
import { opError } from '../ops/contract.ts';
import { ENDED_FACT_SQL } from '../search/fact-relevance.ts';
import { callerAccessAllowedSql, callerReadersAllowedSql, privateProvenanceFilterUnderPolicy, readHonorAliases, withCallerAccess } from '../search/private-visibility.ts';
import { localFederatedSourceIds, resolveImplicitDefaultSourceId } from '../source-resolver.ts';
import { isScopeSourceConfig, isSourceFederated } from '../sources-load.ts';
import { LIMITED, some } from './limited.ts';
import { SOURCE_LIMITS } from './tables.ts';

interface Closed { name: string; slug: string; deleted?: boolean }

/** What an agent of the owner reads: one of his keys, or one that speaks over stdio and so has no list. */
interface Agent { name: string; reads: ReadonlySet<string> }
interface Around { archived: string[]; /** Another member's own, or a scope's, and no agent of the owner reads them. */ closed: string[]; /** They read only some of what is there. */ narrow: Agent[]; }

/** The Rust engine has no list of sources for a key: whoever is named as the owner reads them all. This is what that would change. */
async function agentsOf(tx: BrainEngine, owner: string): Promise<Around> {
  const sources = await tx.executeRaw<{ id: string; config: unknown; archived: boolean; bound: string[] }>(`SELECT x.id, x.config, x.archived IS TRUE AS archived, ARRAY(SELECT member_id FROM access_member_sources m WHERE m.source_id = x.id) AS bound FROM sources x
    WHERE EXISTS (SELECT 1 FROM pages p WHERE p.source_id = x.id) OR EXISTS (SELECT 1 FROM facts f WHERE f.source_id = x.id AND (f.expired_at IS NULL OR ${ENDED_FACT_SQL})) ORDER BY x.id`);
  const everybodys = (x: { id: string; config: unknown }) => x.id === 'default' || isSourceFederated(x.config);
  const isOthers = ({ config, bound }: { config: unknown; bound: string[] }) => {
    const to = privateSourceOwner(config);
    return to !== null ? to !== PRIVATE_TO_OWNER && to !== owner : isScopeSourceConfig(config) || bound.length > 0 && !bound.includes(owner);
  };
  const tokens = await tx.executeRaw<Record<string, unknown>>('SELECT * FROM access_tokens WHERE revoked_at IS NULL AND member_id = $1 ORDER BY name, id', [owner]);
  const clients = await tx.executeRaw<Record<string, unknown>>('SELECT * FROM oauth_clients WHERE deleted_at IS NULL AND member_id = $1 ORDER BY client_name, client_id', [owner]);
  // As `gbrain serve` works it out where nothing names a source: no folder, no variable.
  const first = await resolveImplicitDefaultSourceId(tx) ?? 'default';
  const agents: Agent[] = [{ name: `any agent over stdio with --stdio-member ${owner}`, reads: new Set(await localFederatedSourceIds(tx, first, 'brain_default') ?? [first]) }];
  for (const t of tokens) agents.push({ name: `the key ${String(t.name ?? t.id)}`, reads: new Set(await credentialReadSources(tx, grantFromTokenRow(t as never), owner)) });
  for (const c of clients) agents.push({ name: `the app ${String(c.client_name ?? c.client_id)}`, reads: new Set(await credentialReadSources(tx, grantFromClient(grantFromRow(c)), owner)) });
  const closed = sources.filter(x => !everybodys(x) && isOthers(x) && !agents.some(a => a.reads.has(x.id))).map(x => x.id);
  return { archived: sources.filter(x => x.archived).map(x => x.id), closed, narrow: agents.map(a => ({ name: a.name, reads: new Set(sources.map(x => x.id).filter(id => a.reads.has(id))) })).filter(a => a.reads.size < sources.length) };
}

/** Refuses a brain with pages, facts or sources that none of its owner's agents reads, and names them. One that reads only some of the sources needs his word, as the kind `source-limits` in `leaveOut`. Gives back what says so of an older version `v`, or null if the brain names no owner: then nobody gets a private page by his name. */
export async function refuseClosedToOwner(tx: BrainEngine, leaveOut: readonly string[]): Promise<string | null> {
  // Without its version every rule about reading closes everything. The copy refuses such a brain by its own words.
  if (Number(await tx.getConfig('version')) !== LATEST_VERSION) return null;
  noteSchemaVersion(tx, LATEST_VERSION);
  await readHonorAliases(tx);
  const [owned] = await tx.executeRaw<{ owner: string; groups: string[] }>(`SELECT value AS owner, ARRAY(SELECT group_id FROM access_group_members g WHERE g.member_id = c.value ORDER BY 1) AS groups
    FROM config c WHERE key = 'access.owner_member' AND value <> ''`);
  if (!owned) return null;
  const { owner, groups } = owned, identity = identityFor(owner, groups);
  const reads = {
    identity, ...await folderAccessFor(tx, identity), owner: true, lineage: true, hidePrivate: false, restricted: true,
    ownerReadsRestricted: await ownerReadsRestrictedOn(tx), audienceKindMembers: await audienceMemberIds(tx),
  };
  const may = withCallerAccess(reads, () => ({ page: callerAccessAllowedSql('p'), fact: privateProvenanceFilterUnderPolicy('f'), version: callerReadersAllowedSql('v', 'snapshot') }));
  const pages = await tx.executeRaw<Closed>(`SELECT p.source_id || '/' || p.slug AS name, p.slug, p.deleted_at IS NOT NULL AS deleted FROM pages p WHERE (${may.page}) IS NOT TRUE ORDER BY NOT ${LIMITED}, 1`);
  const named = new Set(pages.map(p => p.name));
  const facts = (await tx.executeRaw<Closed>(`SELECT DISTINCT f.source_id || '/' || slug AS name, slug FROM (SELECT f.*, COALESCE(f.source_markdown_slug, f.entity_slug, '') AS slug FROM facts f
    WHERE (f.expired_at IS NULL OR ${ENDED_FACT_SQL}) AND (${may.fact}) IS NOT TRUE) f ORDER BY 1`)).filter(f => !named.has(f.name));
  const { archived, closed: sources, narrow } = await agentsOf(tx, owner);
  if (!pages.length && !facts.length && !sources.length) {
    if (!narrow.length || leaveOut.includes(SOURCE_LIMITS)) return `((${may.version}) IS NOT TRUE)`;
    const lines = narrow.map(a => `  ${a.name} reads only ${a.reads.size ? some([...a.reads]) : 'sources without a page'}`);
    throw Object.assign(opError('invalid_params', [
      `The brain stays where it is until you have said yes to this: on the Rust engine every agent of ${owner}, its owner, reads all of its sources, private pages too. Today these read only some:`,
      ...lines.slice(0, 20), ...(lines.length > 20 ? [`  and ${lines.length - 20} more. --json names them all.`] : []),
    ].join('\n'), `If that is fine, run the command again with --leave-out ${[...new Set([...leaveOut, SOURCE_LIMITS])].join(',')}. Otherwise keep the brain on its engine.`),
    { source_limits: narrow.map(a => ({ agent: a.name, reads: [...a.reads] })) });
  }
  const all = [...pages, ...facts], asleep = archived.filter(id => sources.includes(id) || all.some(p => p.name.startsWith(`${id}/`)));
  throw Object.assign(opError('invalid_params', [
    `The brain stays where it is, because the agents of ${owner}, its owner, don't read everything in it. On the Rust engine they would, so decide about these first:`,
    ...(pages.length ? [`  ${pages.length === 1 ? '1 page' : `${pages.length} pages`}: ${some(pages.map(p => `${p.name}${p.deleted ? ' (deleted)' : ''}`))}`] : []),
    ...(facts.length ? [`  facts that come from: ${some(facts.map(f => f.name))}`] : []),
    ...(sources.length ? [`  sources of somebody else: ${some(sources)}`] : []),
    ...([pages, facts, sources].some(l => l.length > 20) ? ['  --json names them all.'] : []),
  ].join('\n'), [
    ...(asleep.length ? [`Archived, so the commands below don't find it: ${some(asleep)}. Run gbrain sources restore <id> first, and gbrain sources archive <id> when you are done.`] : []),
    ...(all.length ? [
      `To read a page too, add ${owner} to its readers with gbrain repair visibility --source <id> --slug <page> --readers <its readers>,${owner}, or to the rule of its folder with gbrain access rule add.`,
      'For all pages at once: gbrain access owner reads-restricted on. What was made from a page follows it.',
    ] : []),
    ...(pages.some(p => p.deleted) ? ['A deleted page counts until it is purged.'] : []),
    ...(facts.length ? ['A fact whose page is gone counts until it is forgotten.'] : []),
    ...(all.some(p => p.slug.startsWith(MEMBER_PAGE_PREFIX) && p.slug !== `${MEMBER_PAGE_PREFIX}${owner}`) ? [`What is under ${MEMBER_PAGE_PREFIX} is another member's own memory. It stays closed to ${owner}, so keep a brain with that on its engine.`] : []),
    ...(sources.length ? [`If ${owner}'s agents may read such a source, add it to one of ${owner}'s keys with gbrain auth rescope <key> --sources <all its sources>. If they may not, keep the brain on its engine.`] : []),
    'Then run the command again.',
  ].join('\n')), { closed_to_owner: all.map(p => p.name), sources_closed_to_owner: sources });
}

/** What a refusal names, whole, for --json. */
export const namedBy = (e: object) => Object.fromEntries(Object.entries(e).filter(([key]) => ['limited', 'closed_to_owner', 'sources_closed_to_owner', 'source_limits'].includes(key)));
