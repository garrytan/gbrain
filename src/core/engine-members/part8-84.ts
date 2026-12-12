/** Part 8 (8.4 managed sync, sources and topology): the BrainEngine members this area adds. */
export interface Part884Members {
  /** Whether any fact withdrawal of the source names this subject (engine-sql/trust-withdrawals.ts). Reads fact_withdrawals. */
  hasFactWithdrawalForSubject(sourceId: string, subject: string): Promise<boolean>;
}
