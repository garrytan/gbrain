/**
 * Engine-parametrized scenarios for the remote provenance floor inside the forget commit's claim lock and the
 * `fact_withdrawn` refusal's two reads (src/core/engine-sql/trust-withdrawals.ts). The floor reads the live caller
 * (labelled-only, owner), the brain's alias policy and the schema version, so each statement must be built under the
 * caller that runs it, not at module load. PGLite: test/withdrawal-floor-live-caller.test.ts; Postgres:
 * test/e2e/withdrawal-floor-live-caller-postgres.test.ts. Zero model calls; each scenario expects a fresh brain.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { LegacyUnscopedRead } from '../../src/core/engine-sql/brands.ts';
import type { SqlExecutor } from '../../src/core/engine-sql/executor.ts';
import { lockFactForWithdrawal, readFactWithdrawnBacking, readFactWithdrawnRow } from '../../src/core/engine-sql/trust-withdrawals.ts';
import { HONOR_ALIASES_KEY, readHonorAliases, withCallerAccess, type CallerAccess } from '../../src/core/search/private-visibility.ts';

const MEMBER = 'alice-example';
const OPEN_PAGE = 'crm/acme-example';
const ALIAS_PAGE = 'crm/aliased-example';
const VAULT = 'vault-example';
const remote: Partial<CallerAccess> = { identity: [`member:${MEMBER}`], applyRemoteReadPolicy: true, hidePrivate: true };

async function addPage(engine: BrainEngine, slug: string, frontmatter: Record<string, unknown>, readers: string[] | null): Promise<void> {
  await engine.executeRaw(`INSERT INTO pages(source_id,slug,type,title,compiled_truth,frontmatter,page_readers,content_hash)
    VALUES ('default',$1,'note',$1,'A page.',$2::jsonb,$3::text[],md5($1))`, [slug, frontmatter, readers]);
}

interface Seeded { id: number; sourceId: string; claim: string }

/** A forgotten claim: its fact (expired, on `slug` of `sourceId`) and a withdrawal of it for every entity. */
async function addWithdrawn(engine: BrainEngine, claim: string, slug: string | null, sourceId = 'default'): Promise<Seeded> {
  const [row] = await engine.executeRaw<{ id: number }>(`INSERT INTO facts(source_id,fact,kind,visibility,entity_slug,source_markdown_slug,source,confidence,valid_from,expired_at)
    VALUES ($1,$2,'fact','world',NULL,$3,'meeting notes',1,now(),now()) RETURNING id`, [sourceId, claim, slug]);
  expect(await engine.insertFactWithdrawal(sourceId, 'world', claim, '*', null)).toBe(true);
  return { id: Number(row!.id), sourceId, claim };
}

/** What the forget lock and the two refusal reads answer for `fact`, under the caller access now in force. */
async function probe(engine: BrainEngine, fact: Seeded, remoteFloor = true) {
  const exec = engine as unknown as SqlExecutor & LegacyUnscopedRead;
  const lock = await lockFactForWithdrawal(exec, { id: fact.id, sourceId: fact.sourceId, worldOnly: false, memberPage: null, remoteFloor });
  const spec = { sourceId: fact.sourceId, visibility: 'world', fact: fact.claim, entitySlug: null, ownedPage: null, excludePrivate: remoteFloor };
  const row = await readFactWithdrawnRow(exec, spec);
  return { locked: lock !== null, refusalNamesWithdrawal: row !== null, backing: await readFactWithdrawnBacking(exec, spec) };
}
const SEEN = { locked: true, refusalNamesWithdrawal: true, backing: { visible: true, hidden: false } };
const HIDDEN = { locked: false, refusalNamesWithdrawal: false, backing: { visible: false, hidden: true } };

/** A labelled-only caller reaches no fact on an unlabelled page; the plain floor (module load) lets every world page through. */
export async function labelledOnlyCallerMissesUnlabelledPages(engine: BrainEngine): Promise<void> {
  await addPage(engine, OPEN_PAGE, {}, null);
  const open = await addWithdrawn(engine, 'Acme Example renewed for three years.', OPEN_PAGE);
  const labelled = { ...remote, labelledOnly: true };
  expect(await withCallerAccess(labelled, () => probe(engine, open))).toEqual(HIDDEN);
  // The same caller without the floor (the write side) still locks the fact: the floor is the only gate.
  expect((await withCallerAccess(labelled, () => probe(engine, open, false))).locked).toBe(true);
  // A caller that is not labelled-only sees the open page's fact.
  expect(await withCallerAccess(remote, () => probe(engine, open))).toEqual(SEEN);
}

async function honorAliases(engine: BrainEngine, on: boolean): Promise<void> {
  await engine.setConfig(HONOR_ALIASES_KEY, on ? 'true' : 'false');
  expect(await readHonorAliases(engine)).toBe(on);
}

/** A fact on an `access: private` page is out of a remote caller's reach while the brain honors aliases, and in reach once it does not. */
export async function aliasedPageFollowsHonorAliases(engine: BrainEngine): Promise<void> {
  await addPage(engine, ALIAS_PAGE, { access: 'private' }, null);
  await addPage(engine, OPEN_PAGE, {}, null);
  const aliased = await addWithdrawn(engine, 'Aliased Example signed the renewal.', ALIAS_PAGE);
  const open = await addWithdrawn(engine, 'Acme Example opened a second office.', OPEN_PAGE);
  try {
    await honorAliases(engine, true);
    expect(await withCallerAccess(remote, () => probe(engine, aliased))).toEqual(HIDDEN);
    expect(await withCallerAccess(remote, () => probe(engine, open))).toEqual(SEEN);
    await honorAliases(engine, false);
    expect(await withCallerAccess(remote, () => probe(engine, aliased))).toEqual(SEEN);
  } finally {
    await honorAliases(engine, true);
  }
}

/** An owner reaches owner-only data at any schema version that carries the lineage test; another remote caller does not. */
export async function ownerReadsOwnerOnlySourceAtCurrentSchema(engine: BrainEngine): Promise<void> {
  await engine.executeRaw(`INSERT INTO sources(id,name,config) VALUES ($1,$1,'{"owner_only": true}'::jsonb)`, [VAULT]);
  const normal = await addWithdrawn(engine, 'Acme Example renewed for three years.', null);
  const vault = await addWithdrawn(engine, 'Alice Example keeps a private ledger.', null, VAULT);
  for (const schemaVersion of [320, 330]) {
    const policy = { privacyRelaxed: false, restricted: false, schemaVersion };
    const owner = { ...remote, owner: true, remotePolicy: policy };
    expect({ schemaVersion, normal: await withCallerAccess(owner, () => probe(engine, normal)), vault: await withCallerAccess(owner, () => probe(engine, vault)) })
      .toEqual({ schemaVersion, normal: SEEN, vault: SEEN });
    const other = { ...remote, remotePolicy: policy };
    expect({ schemaVersion, normal: await withCallerAccess(other, () => probe(engine, normal)), vault: await withCallerAccess(other, () => probe(engine, vault)) })
      .toEqual({ schemaVersion, normal: SEEN, vault: HIDDEN });
  }
}
