import type {EngineRawRead} from './cli-reads-ops.ts';
export interface HandoverReaderPage { id: number; source_id: string; slug: string; frontmatter: unknown }

export interface MemberSourceRow { member_id: string; source_id: string; created_at: unknown }

const READER_PAGES_SQL = `SELECT id, source_id, slug, frontmatter FROM pages WHERE deleted_at IS NULL AND frontmatter ? 'readable_by'
  AND gbrain_access_readers(frontmatter) && $1::text[] ORDER BY source_id COLLATE "C", slug COLLATE "C" LIMIT $2`;

const MEMBER_SOURCES_SQL = 'SELECT member_id, source_id, created_at FROM access_member_sources ORDER BY member_id, source_id';

const MEMBER_SOURCES_OF_SQL = 'SELECT member_id, source_id, created_at FROM access_member_sources WHERE member_id = $1 ORDER BY member_id, source_id';

export function listHandoverReaderPages(raw: EngineRawRead, principals: readonly string[], limit: number): Promise<HandoverReaderPage[]> {
  return raw<HandoverReaderPage>(READER_PAGES_SQL, [[...principals], limit]);
}

export function listMemberSourceRows(raw: EngineRawRead, memberId: string | null): Promise<MemberSourceRow[]> {
  return memberId === null ? raw<MemberSourceRow>(MEMBER_SOURCES_SQL) : raw<MemberSourceRow>(MEMBER_SOURCES_OF_SQL, [memberId]);
}
