/**
 * What the Rust arm proves per served member, over one parity file's cases.
 *
 * The tally of `checkRustArm` counts outcomes (`compared`, `refused`, `diverged`); a count cannot say WHICH members were
 * compared. Two cases that swap their outcomes keep every total, and a member a case declares but never reaches behind an
 * early typed refusal is still in the static census. Each case therefore leaves a record, and `methodsWithoutProof` reads
 * the records of one file.
 */
import { rustRefusal } from './rust-arm.ts';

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

/**
 * The served members some case declares that no case of the file compared or documented as an unsupported option.
 *
 * A member is proven by one case that ran every declared member to the end and agreed with the reference (`equal`), or
 * differed exactly as a divergence row names (`diverged`). A refused case proves nothing, with one exception: when it
 * declared `requires` for a capability the Rust arm lacks, the members it actually called are the documented unsupported
 * option of that member (the refusal is the documented answer). A member it declared but never called stays unproven.
 */
export function methodsWithoutProof(cases: readonly CaseRecord[], isServed: (method: string) => boolean = (m) => rustRefusal(m) === null): string[] {
  const proven = new Set<string>();
  for (const c of cases) {
    if (c.outcome === 'refused') {
      if (c.unsupportedOption === undefined) continue;
      const called = new Set(c.called);
      for (const method of c.declared) if (called.has(method)) proven.add(method);
      continue;
    }
    for (const method of c.declared) proven.add(method);
  }
  const unproven = new Set<string>();
  for (const c of cases) for (const method of c.declared) if (isServed(method) && !proven.has(method)) unproven.add(method);
  return [...unproven].sort();
}

/** Throws when a served member of `file` has no proof; the message names each and the cases that declared it. */
export function assertEveryServedMethodProven(file: string, cases: readonly CaseRecord[]): void {
  const missing = methodsWithoutProof(cases);
  if (missing.length === 0) return;
  const lines = missing.map((method) => {
    const declaring = cases.filter((c) => c.declared.includes(method));
    return `  ${method}: declared by ${declaring.map((c) => `"${c.name}" (${c.outcome}${c.notCompared.includes(method) ? ', never called' : ''})`).join(', ')}`;
  });
  throw new Error(
    `[rust] ${file}: ${missing.length} served member(s) have no successful Rust-versus-reference comparison and no documented unsupported option:\n${lines.join('\n')}\n`
    + 'Add a case that compares each member, or declare `requires` on the case that reaches the unsupported option.',
  );
}
