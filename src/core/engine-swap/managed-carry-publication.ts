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
import { CarryError } from './managed-carry.ts';

/** What the store's finish says about the flag (`floors.shared_publication`): `adopted`, `not_adopted` or `off`. */
export interface CarryFinishFloors { floors?: { shared_publication?: string } }

/** Throws `carry_shared_publication_not_adopted` when the store could not adopt the flag the brain row enables. */
export function refuseUnadoptedPublication(finish: CarryFinishFloors): void {
  if (finish.floors?.shared_publication !== 'not_adopted') return;
  throw new CarryError(
    'carry_shared_publication_not_adopted',
    'the brain enables shared skill publication, but a live source with a local path has no active worktree owner registered at writer protocol 2, so the Rust store would keep it off; register the owners (or archive the source) and run the swap again',
  );
}
