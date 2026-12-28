import type {BrainEngine} from '../engine.ts';
import {derivedOriginPurgeHold} from '../persistence/derived-origin-hold.ts';
import {privacyPartSql} from '../search/private-visibility.ts';
import {renderFragment,sqlFragment,trustedSql} from './fragment.ts';
export interface OriginRefInput{id:number;source_id:string;slug:string}
type Raw=Pick<BrainEngine,'executeRaw'>;
const bounded={timeoutMs:120000,jitOff:true,prepare:false};
export async function listPurgeOrigins(engine: Raw, ids: readonly number[], recheckParked: boolean): Promise<OriginRefInput[]> {
  const idList = [...ids];
  const { text, params } = renderFragment(recheckParked
    ? sqlFragment`SELECT p.id, p.source_id, p.slug FROM pages p
      WHERE p.id = ANY(${idList}::int[]) AND (p.type = 'atom' OR NOT ${trustedSql(privacyPartSql('p'))}) ORDER BY p.id`
    : sqlFragment`SELECT p.id, p.source_id, p.slug FROM pages p
      WHERE p.id = ANY(${idList}::int[]) AND (p.type = 'atom' OR NOT ${trustedSql(privacyPartSql('p'))}) AND ${trustedSql(derivedOriginPurgeHold('p'))} ORDER BY p.id`);
  const rows = await engine.executeRaw<{ id: number; source_id: string; slug: string }>(text, params, bounded);
  return rows.map(row => ({ id: Number(row.id), source_id: row.source_id, slug: row.slug }));
}
