/** Temporary receipt declarations, until the doctor-file owner integrates these six members. */
import type * as Receipts from '../engine-sql/people-promotions.ts';
export type ReceiptMemberClass = 'persistence_journal';
declare module '../engine-members/doctor.ts' {
  interface DoctorMembers {
    readPeoplePromotionReceipt(q: Receipts.PeoplePromotionQuery): Promise<Receipts.PeoplePromotionReceipt | null>;
    listPendingPeoplePromotions(sourceIds?: readonly string[]): Promise<Receipts.PeoplePromotionReceipt[] | null>;
    insertPeoplePromotionReceipt(row: Receipts.PeoplePromotionInsert): Promise<boolean>;
    patchPeoplePromotionReceipt(id: string, patch: Receipts.PeoplePromotionPatch): Promise<void>;
    acquirePeoplePromotionLease(id: string, holder: string): Promise<boolean>;
    releasePeoplePromotionLease(id: string, holder: string): Promise<void>;
  }
}
