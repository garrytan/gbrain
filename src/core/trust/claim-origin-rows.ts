/**
 * The trust of a facts row read from a page's `## Facts` table that names who made its claim (facts/claim-origin.ts):
 * the lower of the writer's own trust and the note's. A brain rebuilt from its files gets each row back as untrusted as
 * it was saved. Only a row new to the database is stamped; one it already holds keeps its tier.
 */
import type { BrainEngine } from '../engine.ts';
import { claimOriginTier, type ClaimOrigin } from '../facts/claim-origin.ts';
import { minTrust, trustRankSql, type WriteTrust } from './tier.ts';

type NotedRow = { row_num?: number | null; claim_origin?: ClaimOrigin };

/** What `writer` gives a row with this note. A user's word keeps its label unless the page is trusted less than an agent. */
export function claimOriginTrust(writer: WriteTrust, origin: ClaimOrigin | undefined): WriteTrust {
  if (!origin) return writer;
  const tier = minTrust(writer.tier, claimOriginTier(origin));
  const { content_origin: _pages, ...rest } = writer.origin ?? { channel: 'fence' };
  return { tier, origin: origin === 'user_said' && tier === 'agent_written' ? { ...rest, content_origin: 'user_said' } : rest };
}

/** Stamps the just inserted `ids` of `rows` whose cell carries a note. Never raises a row. */
export async function stampClaimOrigins(tx: BrainEngine, ids: readonly number[], rows: readonly NotedRow[], writer: () => Promise<WriteTrust> | WriteTrust): Promise<void> {
  const noted = rows.filter(row => row.claim_origin);
  if (!noted.length || !ids.length) return;
  const trust = await writer();
  await tx.executeRaw(`UPDATE facts f SET trust_tier=r.tier,write_origin=r.origin
    FROM jsonb_to_recordset($2::text::jsonb) AS r(row_num integer,tier text,origin jsonb)
    WHERE f.id=ANY($1::bigint[]) AND f.row_num=r.row_num AND ${trustRankSql('f.trust_tier')}>=${trustRankSql('r.tier')}`,
  [[...ids], JSON.stringify(noted.map(row => ({ row_num: row.row_num, ...claimOriginTrust(trust, row.claim_origin) })))]);
}
