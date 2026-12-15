/**
 * The maintenance sweep's page reads (BrainEngine listFactsFencePages, listSweepStalePages, listSweepDeferredPages,
 * listPageRefsForSlugs; SQL in engine-sql/sweep-reads.ts). The store reads its page records, extraction watermarks,
 * body states and body manifests (rust/docs/store/sweep-reads.md).
 */
import { PAGE_REFS_CHUNK, type FactsFencePagesQuery, type SweepPageRefRow, type SweepDeferredPageRow, type SweepDeferredPagesQuery,
  type SweepStalePageRow, type SweepStalePagesQuery } from '../../engine-sql/sweep-reads.ts';
import { jsonbText } from '../../persistence/graduation-digest.ts';
import { getSource } from './sources.ts';
import { storeCall, takeOptions, type StoreMember } from './common.ts';

export const listFactsFencePages: StoreMember<[q: FactsFencePagesQuery], string[]> = (brain, q) => {
  const o = takeOptions('listFactsFencePages', q, ['sourceId', 'since', 'scanCap', 'limit']);
  return storeCall({ member: 'listFactsFencePages', sourceId: q.sourceId }, () => brain.listFactsFencePages(o));
};

/**
 * `config->>'kind'` of a source config: a string as is, null when absent or JSON null, any other value as jsonb prints
 * it (`[1, 2]`, `{"a": 1}`). A number past JavaScript's plain notation (1e21 and up, below 1e-6) keeps JS exponent text.
 */
function configKind(config: Record<string, unknown> | null | undefined): string | null {
  const kind = config?.kind;
  if (kind === undefined || kind === null) return null;
  return typeof kind === 'string' ? kind : jsonbText(kind);
}

/** The store's rows, each with the config kind of the source (read once, as the SQL's LEFT JOIN on sources reads it). */
export const listSweepStalePages: StoreMember<[q: SweepStalePagesQuery], SweepStalePageRow[]> = async (brain, q) => {
  const o = takeOptions('listSweepStalePages', q, ['sourceId', 'since', 'limit', 'exclude']);
  const rows: Omit<SweepStalePageRow, 'source_kind'>[] = await storeCall({ member: 'listSweepStalePages', sourceId: q.sourceId },
    () => brain.listSweepStalePages({ ...o, exclude: [...q.exclude] }));
  if (rows.length === 0) return [];
  const sourceKind = configKind((await getSource(brain, q.sourceId))?.config as Record<string, unknown> | undefined);
  return rows.map(row => ({ ...row, source_kind: sourceKind }));
};

export const listSweepDeferredPages: StoreMember<[q: SweepDeferredPagesQuery], SweepDeferredPageRow[]> = async (brain, q) => {
  const o = takeOptions('listSweepDeferredPages', q, ['sourceId', 'since', 'slugs']);
  if (q.slugs.length === 0) return [];
  return storeCall({ member: 'listSweepDeferredPages', sourceId: q.sourceId }, () => brain.listSweepDeferredPages({ ...o, slugs: [...q.slugs] }));
};

/** PAGE_REFS_CHUNK slugs to a store read, as the SQL sends them, so a slug named in two chunks reads its pages once per chunk. */
export const listPageRefsForSlugs: StoreMember<[slugs: readonly string[]], SweepPageRefRow[]> = async (brain, slugs) => {
  const out: SweepPageRefRow[] = [];
  for (let i = 0; i < slugs.length; i += PAGE_REFS_CHUNK) {
    const chunk = slugs.slice(i, i + PAGE_REFS_CHUNK);
    out.push(...await storeCall({ member: 'listPageRefsForSlugs' }, () => brain.listPageRefsForSlugs({ slugs: chunk })) as SweepPageRefRow[]);
  }
  return out;
};
