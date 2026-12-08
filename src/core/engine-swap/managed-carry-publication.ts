/**
 * The shared skill publication flag at the end of a managed carry. The brain row can enable it, but the Rust store keeps
 * one flag for the brain and opens it only when every live source with a local path has an active worktree whose current
 * owner is registered at writer protocol 2 (rust/docs/store/persistence.md, "Managed carry"). When it cannot, the store
 * keeps the flag off and finish answers `shared_publication: 'not_adopted'`; a swap that went on would turn off a
 * publication the primary allows, so the run refuses instead and the old engine keeps authority.
 *
 * Known limit: owners can change after the cutover (a worktree handed to a host that has not registered), and the flag
 * stays as the carry left it; the writers' own protocol checks apply from then on.
 */
import type { BrainEngine } from '../engine.ts';
import { readGitCanonicalCounts, readUnadoptedPublicationOwnerCount } from '../engine-sql/managed-carry-reads.ts';
import { readSharedSkillsState } from '../persistence/managed-mode.ts';
import { CarryError } from './managed-carry.ts';

/** The words both refusals use: the carry's finish (below) and the checks before the fence (`unadoptedPublicationOwners`). */
const NOT_ADOPTED = 'the brain enables shared skill publication, but a live source with a local path has no active worktree owner registered at writer protocol 2, so the Rust store would keep it off';

/**
 * How many live sources the Rust store could not open the shared skill publication flag for, by the store's own rule
 * (rust/crates/gbrain-store/src/persistence/carry.rs `owners_registered`), read on the primary: a source with a local path
 * (not archived, not the storage shelf) with no binding of its current incarnation, plus a bound live source whose
 * worktree is not `active` or whose current owner host and epoch have no protocol-2 registration. 0 when the brain does not
 * enable the flag. Reads only; runs before the write fence, so a refusal leaves the primary writable.
 */
export async function unadoptedPublicationOwners(engine: BrainEngine): Promise<number> {
  if (!(await readSharedSkillsState(engine))?.skill_bundles_enabled) return 0;
  const n = await readUnadoptedPublicationOwnerCount(engine);
  return Number(n ?? 0);
}

/** Throws `carry_shared_publication_not_adopted` before the fence when the store could not adopt the flag the brain enables. */
export async function refuseUnadoptedOwners(engine: BrainEngine): Promise<void> {
  const n = await unadoptedPublicationOwners(engine);
  if (n > 0) throw new CarryError('carry_shared_publication_not_adopted', `${NOT_ADOPTED} (${n} source(s) or binding(s)); register the owners (or archive the source) and run the swap again`);
}

/**
 * Throws `carry_git_canonical_mismatch` before the fence when `git_canonical_brain.strict_sources` is not the number of
 * sources whose `config.canonical` is `git`: the store's finish makes the same comparison on the carried rows
 * (rust/crates/gbrain-store/src/persistence/carry.rs `check_git_canonical`) and refuses it behind the fence. A brain with no
 * `git_canonical_brain` row has nothing to compare. Reads only.
 *
 * Known limit: this reads the primary's own sources. A Rust store whose copy of the sources differs from the primary's is
 * the verification's to find, behind the fence; `gbrain engine swap --to rust --abort` is the way out.
 */
export async function refuseGitCanonicalMismatch(engine: BrainEngine): Promise<void> {
  const row = await readGitCanonicalCounts(engine);
  if (row?.carried === null || row?.carried === undefined) return;
  const [carried, held] = [Number(row.carried), Number(row.held)];
  if (carried !== held) throw new CarryError('carry_git_canonical_mismatch', `git_canonical_brain.strict_sources is ${carried} on the primary, but ${held} source(s) are Git-canonical; the Rust store would refuse the carry`);
}

/** What the store's finish says about the flag (`floors.shared_publication`): `adopted`, `not_adopted` or `off`. */
export interface CarryFinishFloors { floors?: { shared_publication?: string } }

/** Throws `carry_shared_publication_not_adopted` when the store could not adopt the flag the brain row enables. */
export function refuseUnadoptedPublication(finish: CarryFinishFloors): void {
  if (finish.floors?.shared_publication !== 'not_adopted') return;
  throw new CarryError(
    'carry_shared_publication_not_adopted',
    `${NOT_ADOPTED}; register the owners (or archive the source) and run the swap again`,
  );
}
