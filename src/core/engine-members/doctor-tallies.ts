/**
 * The doctor tallies of BrainEngine (SQL in engine-sql/doctor-tallies.ts): counts doctor checks ran through executeRaw
 * inside a catch that hid a Rust capability refusal. `BrainEngine` extends this interface.
 */
export interface DoctorTallyMembers {
  /** Live segmented pages; with `projectionPending`, only those whose text projection is behind their knowledge revision. */
  countLiveSegmentedPages(opts?: { projectionPending?: boolean }): Promise<number>;

countValidityLapsedFacts(): Promise<number>;
}
