/**
 * Shared-skill publication on a Rust brain (rust/docs/store/shared-skill-members.md, "Publication"). The store keeps
 * the activation flag, the sealed pack row, heads and revisions; publication.ts asks these helpers where a SQL brain
 * runs its statements. A Rust brain has no worktree coordinator: the canonical root is the source's registered
 * local_path, and a publication commits its revisions, pack row and receipt in one store transaction, then replaces
 * the canonical files it staged before that commit (rust-canonical-files.ts).
 */
import type { BrainEngine } from '../engine.ts';
import type { RustEngine } from '../rust-engine.ts';
import { storeCall } from '../rust-engine/store-members/common.ts';
import type { StoreBrain } from '../rust-engine/store.ts';

export function isRustBrain(engine: unknown): boolean {
  return (engine as { kind?: unknown }).kind === 'rust';
}

/** A Rust brain this process reaches as a client of its owner (gbrain serve): the skill store here is the owner's alone. */
export function isRustClient(engine: unknown): boolean {
  return isRustBrain(engine) && (engine as { ownerRole?: unknown }).ownerRole === 'client';
}

async function call<T>(engine: BrainEngine, member: string, run: (brain: StoreBrain) => Promise<unknown>): Promise<T> {
  const rust = engine as unknown as RustEngine & { storeFor(member: string): Promise<{ brain: StoreBrain }> };
  return rust._runAdmitted(member, async () => {
    const brain = (await rust.storeFor(member)).brain;
    return await storeCall({ member }, () => run(brain)) as T;
  });
}

export interface RustBlocker {
}
export type RustActivation = { registration_required: true } | { legacy_lock: true } | { blocked: RustBlocker }
  | { activated: boolean; protocol_version: 2; filesystem_sources: number };

/** The quiescence checks and the flag write of shared-publication activation, in one store write. */
export const rustActivate = (engine: BrainEngine, dryRun: boolean) =>
  call<RustActivation>(engine, 'activateSharedSkillPublication', brain => brain.activateSharedSkillPublication(dryRun));
