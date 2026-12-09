/** The finished master holding-page query; keep its reusable marker predicate in the secret-store layer. */
import { pageHoldsSql } from './marker-sql.ts';

export const HOLDING_PAGES_SQL = `SELECT p.id, p.slug, p.body_storage = 'segmented' AS segmented, ${pageHoldsSql('p', '$3')} AS holds FROM pages p WHERE p.source_id = $1 AND p.slug = ANY($2::text[]) FOR SHARE OF p`;
