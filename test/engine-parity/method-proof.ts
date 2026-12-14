/**
 * What the Rust arm proves per served member, over one parity file's cases.
 *
 * The tally of `checkRustArm` counts outcomes (`compared`, `refused`, `diverged`); a count cannot say WHICH members were
 * compared. Two cases that swap their outcomes keep every total, and a member a case declares but never reaches behind an
 * early typed refusal is still in the static census. Each case therefore leaves a record, and `methodProof` reads the
 * records of one file.
 */
import { rustRefusal } from './rust-arm.ts';

/** What the Rust arm did with one case. */
export interface CaseRecord {
  name: string;
  /** `equal` and `diverged` ran the whole case and compared its result; `refused` ended on a typed refusal. */
  outcome: 'equal' | 'refused' | 'diverged';
  /** The members the case declared in `methods`. */
  declared: readonly string[];
  /** The members the case actually called on the engine handle. */
  called: readonly string[];
  /** Declared members the case never called (only a refused case can have any): they were not compared. */
  notCompared: readonly string[];
  /**
   * The capabilities that name the refusal a `refused` case ended on (the ones the refusal itself carries, among those of
   * the members the case called and the `requires` it declared for a capability Rust lacks). Empty or absent: nothing names it.
   */
  refusedBy?: readonly string[];
  /** The member that raised the refusal a `refused` case ended on, read from the refusal. Empty or absent: it names no member. */
  refusedMembers?: readonly string[];
}

/** What one file's cases prove about the members the store serves. */
export interface MethodProof {
  /** Served members a case called and whose Rust result was compared with the reference (equal, or the named divergence). */
  credited: string[];
  /** Served members called only in a case that ended on a named typed refusal: refused, never passed. */
  refused: string[];
  /** Served members some case declares that are neither: declared only, or called where nothing names the refusal. */
  unproven: string[];
}

/**
 * A member earns credit only when a case CALLS it and the case's result on Rust is compared and agrees with the reference.
 * A member that is only declared earns nothing, whatever the case did. A served member counts as refused, never as passed,
 * only in a case that ended on a typed refusal that THIS member raised (the case lists it, test/engine-parity/harness.ts
 * `declines`): a refusal raised by another member, even one with the same capability, says nothing about it. A served
 * member that some case declares and that is neither credited nor refused is unproven. Members the store does not serve
 * need no proof.
 */
export function methodProof(cases: readonly CaseRecord[], isServed: (method: string) => boolean = (m) => rustRefusal(m) === null): MethodProof {
  const credited = new Set<string>(), refused = new Set<string>(), declared = new Set<string>();
  for (const c of cases) {
    for (const method of c.declared) if (isServed(method)) declared.add(method);
    for (const method of c.called) {
      if (!isServed(method)) continue;
      if (c.outcome !== 'refused') credited.add(method);
      else if ((c.refusedMembers ?? []).includes(method)) refused.add(method);
    }
  }
  const sorted = (set: Iterable<string>) => [...set].sort();
  return {
    credited: sorted(credited),
    refused: sorted([...refused].filter((m) => !credited.has(m))),
    unproven: sorted([...declared].filter((m) => !credited.has(m) && !refused.has(m))),
  };
}

/** The served members some case declares that no case compared and no refused case named a refusal for. */
export function methodsWithoutProof(cases: readonly CaseRecord[], isServed?: (method: string) => boolean): string[] {
  return methodProof(cases, isServed).unproven;
}

/** One line for the file's log: how many served members the file declares or calls, and what became of them. */
export function proofSummary(file: string, cases: readonly CaseRecord[]): string {
  const { credited, refused, unproven } = methodProof(cases);
  return `[rust arm proof] ${file}: ${credited.length + refused.length + unproven.length} served members, ${credited.length} called and compared equal, ${refused.length} called and refused, ${unproven.length} unproven`;
}

/** Throws when a served member of `file` is unproven; the message names each and the cases that declared it. */
export function assertEveryServedMethodProven(file: string, cases: readonly CaseRecord[]): void {
  const missing = methodsWithoutProof(cases);
  if (missing.length === 0) return;
  const lines = missing.map((method) => {
    const declaring = cases.filter((c) => c.declared.includes(method));
    return `  ${method}: declared by ${declaring.map((c) => `"${c.name}" (${c.outcome}${c.called.includes(method) ? '' : ', never called'})`).join(', ')}`;
  });
  throw new Error(
    `[rust] ${file}: ${missing.length} served member(s) were declared but never called and compared equal to the reference, and no named refusal covers them:\n${lines.join('\n')}\n`
    + 'Call each member in a case that compares it, or take it out of the case\'s `methods`.',
  );
}

/**
 * The message for a file whose proof was skipped, or null when skipping is fine. The proof needs every registered case to
 * reach the Rust arm, so a run filtered to some cases with `-t` skips it. A run that requires the addon (the CI lane) must
 * not skip it, or a file whose cases stopped short would pass unproven, unless whoever filtered says so with
 * `GBRAIN_TEST_RUST_FILTERED=1`. The command line cannot say it: Bun removes `-t` and its pattern from `process.argv`.
 */
export function skippedProofError(file: string, reached: number, registered: number, env: Record<string, string | undefined>): string | null {
  if (reached === registered || env.GBRAIN_TEST_RUST_ADDON_REQUIRED !== '1') return null;
  if (env.GBRAIN_TEST_RUST_FILTERED === '1') return null;
  return `[rust] ${file}: ${reached} of ${registered} registered cases reached the Rust arm, so the per-member proof was skipped; if you filtered the run on purpose (-t), set GBRAIN_TEST_RUST_FILTERED=1`;
}
