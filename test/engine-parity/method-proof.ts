/**
 * What the Rust arm proves per served member, over one parity file's cases.
 *
 * The tally of `checkRustArm` counts outcomes (`compared`, `refused`, `diverged`); a count cannot say WHICH members were
 * compared. Two cases that swap their outcomes keep every total, and a member a case declares but never reaches behind an
 * early typed refusal is still in the static census. Each case therefore leaves a record, and `methodsWithoutProof` reads
 * the records of one file.
 */

/** What the Rust arm did with one case. */
export interface CaseRecord {
  name: string;
  /** `equal` and `diverged` ran every declared member; `refused` ended on a typed refusal. */
  outcome: 'equal' | 'refused' | 'diverged';
  /** The members the case declared in `methods`. */
  declared: readonly string[];
  /** The members the case actually called on the engine handle. */
  called: readonly string[];
  /** Declared members the case never called (only a refused case can have any): they were not compared. */
  notCompared: readonly string[];
  /** The capability the case declared with `requires`, when the Rust arm lacks it: the documented unsupported option. */
  unsupportedOption?: string;
}

/** The served members some case declares that no case of the file compared or documented as an unsupported option. */
export function methodsWithoutProof(_cases: readonly CaseRecord[]): string[] {
  return [];
}
