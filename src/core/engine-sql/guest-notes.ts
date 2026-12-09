import type { EngineRawRead } from './cli-reads-ops.ts';



/** One guest mark as the guest stamp reads it, with whether the page was promoted. */
export interface GuestMarkRow {
  page_id: number; sender_label: string; group_slug: string; audience_member: string; saved_at: Date | string;
  writer_kind: string; writer_id: string; promoted: boolean;
}


/** The guest marks of `pageIds`, in no set order (guests/marker.ts loadGuestMarks). */
export async function readGuestMarks(raw: EngineRawRead, pageIds: readonly number[]): Promise<GuestMarkRow[]> {
  return raw<GuestMarkRow>(`SELECT m.page_id, m.sender_label, m.group_slug, m.audience_member, m.saved_at, m.writer_kind, m.writer_id,
        EXISTS (SELECT 1 FROM guest_promotions g WHERE g.guest_page_id = m.page_id) AS promoted
      FROM guest_marks m WHERE m.page_id = ANY($1::int[])`, [[...pageIds]]);
}
