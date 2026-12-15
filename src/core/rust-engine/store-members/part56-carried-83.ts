/**
 * Part 5/6 members the 8.3 callers call (engine-members/part56-carried-83.ts), carried from the part 5/6 donor: the Rust store
 * adapters. Export only BrainEngine members from this file (index.ts spreads the whole module).
 */
import type { BrainEngine } from '../../engine.ts';
import { withDates } from '../store-codec.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';
import { refuseSeededFolderRules } from './private-provenance.ts';
import type { StoreBrain } from '../store.ts';
import type { EntityTypeFilter } from '../../schema-pack/entity-types.ts';
import type { AliasTarget } from '../../engine-sql/alias-orphans.ts';
import { privacyAliasSql, privateSnapshotFilterFragment } from '../../search/private-visibility.ts';
import { validIdentity } from '../../access/principals.ts';
import { validQualifiedRuleId } from '../../access/folder-rules.ts';
import { type CanonicalTwinRow } from '../../engine-sql/entity-identities.ts';
import type { TextMentionPageRow } from '../../engine-sql/entity-reads.ts';
import type { MeetingPageRow } from '../../engine-sql/meeting-pages.ts';
import type { RetiredChunkVectorRow } from '../../engine-sql/segmented-writes.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

type Row = Record<string, unknown>;

function text(member: string, name: string, value: string): string {
  if (value.includes('\0')) refuseMember(member, `${name} with a NUL byte`);
  return value;
}

function listRows(brain: StoreBrain, member: string, kind: 'verify'): Promise<Row[]> {
  return storeCall({ member }, async () => ((await brain.listFileRows(kind)) as Row[]).map(row => withDates(row, ['created_at'])));
}

export const listFileRowsForVerify: Member<'listFileRowsForVerify'> = brain => listRows(brain, 'listFileRowsForVerify', 'verify');

export const readPageIdInSource: Member<'readPageIdInSource'> = (brain, slug, sourceId) =>
  storeCall({ member: 'readPageIdInSource' }, () => brain.readPageIdInSource(text('readPageIdInSource', 'slug', slug), text('readPageIdInSource', 'source id', sourceId)));

/** Live entity pages: unquarantined ones with `excludeQuarantined` (which ignores `sourceId`, as the SQL does). */
export const countEntityPages: StoreMember<[filter: EntityTypeFilter, opts?: { sourceId?: string; excludeQuarantined?: boolean }], number> =
  async (brain, filter, opts) => Number(await storeCall({ member: 'countEntityPages' },
    () => brain.countEntityPages({ filter, sourceId: opts?.sourceId || null, excludeQuarantined: !!opts?.excludeQuarantined })));

/**
 * How many live unquarantined entity pages there are and how many have an inbound link or a timeline entry. The store
 * reads every page. A 100 percent sample draws every row (TABLESAMPLE BERNOULLI (100)), so it is served as the whole
 * population; a lower percent is a random draw no other engine can match, so it refuses by name. Doctor and onboard
 * ask for a sample only on Postgres. A malformed percent fails with the SQL engines' message (engine-sql/link-reads.ts).
 */
export const entityFeatureCoverage: StoreMember<[filter: EntityTypeFilter, feature: 'links' | 'timeline', opts?: { samplePercent?: number }], { sampleSize: number; matched: number }> =
  async (brain, filter, feature, opts) => {
    if (feature !== 'links' && feature !== 'timeline') refuseMember('entityFeatureCoverage', `the feature ${String(feature)}`);
    const pct = opts?.samplePercent;
    if (pct !== undefined && !(Number.isFinite(pct) && pct > 0 && pct <= 100)) {
      throw new Error(`entityFeatureCoverage: samplePercent must be a number in (0, 100], got ${String(pct)}`);
    }
    if (pct !== undefined && pct !== 100) refuseMember('entityFeatureCoverage', `a TABLESAMPLE of ${pct} percent (a random draw; the store reads every page)`);
    const r: { sampleSize: number; matched: number } = await storeCall({ member: 'entityFeatureCoverage' },
      () => brain.entityFeatureCoverage({ filter, feature }));
    return { sampleSize: Number(r.sampleSize), matched: Number(r.matched) };
  };

/** Live meeting pages with an effective date. */
export const countDatedMeetingPages: StoreMember<[], number> =
  async (brain) => Number(await storeCall({ member: 'countDatedMeetingPages' }, () => brain.countDatedMeetingPages()));

export const listAliasTargets: StoreMember<[sourceIds: readonly string[] | null], AliasTarget[]> = async (brain, sourceIds) =>
  await storeCall({ member: 'listAliasTargets' }, () => brain.listAliasTargets(sourceIds === null ? null : [...sourceIds])) as AliasTarget[];

export const listEmailAliasPages: StoreMember<[aliasNorm: string, sourceId: string], Array<{ slug: string; source_id: string }>> = async (brain, aliasNorm, sourceId) =>
  (await storeCall({ member: 'listEmailAliasPages' }, () => brain.listEmailAliasPages(aliasNorm, sourceId))) as Array<{ slug: string; source_id: string }>;

/** `valid_from`, `valid_until` and `expired_at` come back from PGLite as `Date`s. */
export const listFactsForPage: Member<'listFactsForPage'> = async (brain, sourceId, slug) => {
  const rows: Array<Record<string, unknown>> = await storeCall({ member: 'listFactsForPage' }, () => brain.listFactsForPage({ sourceId, slug }));
  return rows.map((row) => withDates(row, ['valid_from', 'valid_until', 'expired_at'])) as unknown as Awaited<ReturnType<BrainEngine['listFactsForPage']>>;
};

/**
 * `listOpenTwinRows`: each outside identity is rendered as readersAllowedSql and folderRulesAllowedSql render it (an
 * identity that is not valid names no reader; a satisfied set with an id that is not valid satisfies none, else sorted
 * and distinct), and `honorAliases` is read off the rendered snapshot filter. The folder coverage is read live, as the
 * builders read it outside a caller access scope.
 */
export const listOpenTwinRows: Member<'listOpenTwinRows'> = async (brain, pages, outside) => {
  // Each reader's folder rules judge the twins, which a seeded copy does not hold: it refuses, as isFolderRestricted does.
  // No changed page has no twin, so SQL answers [] and no row can leave: that input is served on a copy too. An empty
  // reader list still refuses there (SQL renders `AND ()` and fails 42601, so the copy must not answer []).
  if (pages.length > 0 || outside.length === 0) await refuseSeededFolderRules(brain, 'listOpenTwinRows');
  const honorAliases = privateSnapshotFilterFragment('t').includes(privacyAliasSql('t'));
  const readers = outside.map(reader => ({
    identity: reader.identity.length && validIdentity(reader.identity) ? [...reader.identity] : [],
    satisfied: reader.satisfied.length && reader.satisfied.every(validQualifiedRuleId) ? [...new Set(reader.satisfied)].sort() : [],
  }));
  return storeCall({ member: 'listOpenTwinRows' }, () =>
    brain.listOpenTwinRows({ pages: pages.map(({ source_id, slug }) => ({ source_id, slug })), outside: readers, honorAliases }));
};

export const listPageTypePairs: Member<'listPageTypePairs'> = async (brain) =>
  storeCall({ member: 'listPageTypePairs' }, () => brain.listPageTypePairs());

export const listQualifiedSymbolNames: StoreMember<[sourceId: string, symbol: string, opts: { match: 'exact' | 'contains'; limit: number }], string[]> =
  async (brain, sourceId, symbol, opts) => {
    const limit = Math.max(0, Math.floor(opts.limit));
    if (!Number.isSafeInteger(limit)) refuseMember('listQualifiedSymbolNames', 'a limit that is not a finite number');
    return storeCall({ member: 'listQualifiedSymbolNames' },
      () => brain.listQualifiedSymbolNames({ sourceId, symbol, match: opts.match === 'contains' ? 'contains' : 'exact', limit }));
  };

export const listSymbolLanguages: StoreMember<[sourceId: string, qualified: string], string[]> = (brain, sourceId, qualified) =>
  storeCall({ member: 'listSymbolLanguages' }, () => brain.listSymbolLanguages({ sourceId, qualified }));

export const listSupportedChunkIds: StoreMember<[chunkIds: readonly number[], languages: readonly string[]], number[]> =
  async (brain, chunkIds, languages) => {
    const ids = [...chunkIds].map(Number);
    if (!ids.every(Number.isSafeInteger)) refuseMember('listSupportedChunkIds', 'a chunk id that is not an integer');
    if (ids.length === 0 || languages.length === 0) return [];
    return storeCall({ member: 'listSupportedChunkIds' }, () => brain.listSupportedChunkIds({ chunkIds: ids, languages: [...languages] }));
  };

/**
 * The live slugs of `default` and of `sourceId` (one store read each, one when they are the same source), then one row
 * per candidate and holder (a null holder when neither has the slug), by slug then source in UTF-8 byte order (the C
 * collation; JavaScript's `<` compares UTF-16 code units, which puts U+10000 and above before U+E000) with the null row
 * last. The SQL engines order by their collation, so the order can differ on a non-C collation; the caller
 * reads the rows into a map.
 */
export const probeSlugSources: Member<'probeSlugSources'> = async (brain, slugs, sourceId) => {
  const member = { member: 'probeSlugSources', sourceId };
  const unique = [...new Set(slugs)];
  const holders = new Map<string, Set<string>>();
  for (const id of sourceId === 'default' ? ['default'] : ['default', sourceId]) {
    const live = await storeCall(member, () => brain.readLiveSlugs(id, unique, null)) as string[];
    for (const slug of live) {
      if (!holders.has(slug)) holders.set(slug, new Set());
      holders.get(slug)!.add(id);
    }
  }
  const byBytes = (a: string, b: string): number => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
  const rows: Array<{ slug: string; source_id: string | null }> = [];
  for (const slug of [...slugs].sort(byBytes)) {
    const held = [...(holders.get(slug) ?? [])].sort(byBytes);
    if (held.length === 0) rows.push({ slug, source_id: null });
    else for (const id of held) rows.push({ slug, source_id: id });
  }
  return rows;
};

/** The live canonical members of the page's group in another source, at most two. */
export const readCanonicalTwin: StoreMember<[sourceId: string, slug: string], CanonicalTwinRow[]> = (brain, sourceId, slug) =>
  storeCall({ member: 'readCanonicalTwin', slug, sourceId }, () => brain.readCanonicalTwin(sourceId, slug)) as Promise<CanonicalTwinRow[]>;

/** `{ has_visual }` of the image page row sealed past the safe-chunk fence, or null; the store keeps no image vector, so `has_visual` is false. */
export const readImageSealProbe: StoreMember<[sourceId: string, slug: string], { has_visual: boolean } | null> =
  async (brain, sourceId, slug) =>
    (await storeCall({ member: 'readImageSealProbe', slug, sourceId }, () => brain.readImageSealProbe(sourceId, slug)) as { has_visual: boolean } | null) ?? null;

/** The live pages at the slugs in the sources; the store's ISO date string becomes the Date both SQL engines return. */
export const readTextMentionPages: StoreMember<[sourceIds: readonly string[], slugs: readonly string[]], TextMentionPageRow[]> =
  async (brain, sourceIds, slugs) => {
    const rows = await storeCall({ member: 'readTextMentionPages' }, () => brain.readTextMentionPages([...sourceIds], [...slugs])) as TextMentionPageRow[];
    return rows.map(r => ({ ...r, date: r.date === null ? null : new Date(r.date) }));
  };

/** The live page of the source holding the meeting, lowest id first, or null (engine-sql/meeting-pages.ts; rust/crates/gbrain-store/src/meeting_pages.rs). */
export const readMeetingPage: StoreMember<[sourceId: string, meetingId: string], MeetingPageRow | null> = (brain, sourceId, meetingId) =>
  storeCall({ member: 'readMeetingPage', sourceId }, () => brain.readMeetingPage(sourceId, meetingId)) as Promise<MeetingPageRow | null>;

/** The one vector column the store keeps; a member asked for another refuses. */
function storeColumn(member: string, column: string): void {
  if (column !== 'embedding') refuseMember(member, `column ${column}`);
}

export const readRetiredChunkVectors: StoreMember<[pageId: number, occurrences: readonly number[], column: string], RetiredChunkVectorRow[]> =
  async (brain, pageId, occurrences, column) => {
    storeColumn('readRetiredChunkVectors', column);
    if (occurrences.length === 0) return [];
    return storeCall({ member: 'readRetiredChunkVectors' }, () => brain.readRetiredChunkVectors(pageId, [...occurrences]));
  };

/** The parent's records replaced and stamped now; `null` deletes the parent and its paths. */
export const writeOpCheckpointRecord: StoreMember<[op: string, fingerprint: string, completedKeys: readonly unknown[] | null], void> =
  async (brain, op, fingerprint, completedKeys) => {
    await storeCall({ member: 'writeOpCheckpointRecord' }, () => brain.writeOpCheckpointRecord(op, fingerprint, completedKeys));
  };
