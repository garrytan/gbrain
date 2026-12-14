import type { AdmissionSourceRow, SourceStateOptions, SourceStateRow } from '../../engine-sql/write-misc.ts';
import { refuseNulText } from '../store-codec.ts';
import { lockingReadCheck, refuseMember, storeCall, type StoreMember } from './common.ts';
import { storeNativeCached } from './private-provenance.ts';
import { packOf } from './c1-carry-common.ts';
import type { StoreBrain } from '../store.ts';

/**
 * The source's incarnation, archived flag, local path and config, or null (gbrain-store `write_misc`). `lock: 'share'`
 * asks the SQL engines to hold the row FOR SHARE; the store runs one write transaction at a time, so the lock itself is
 * not needed, but a read-only transaction refuses it as Postgres refuses FOR SHARE (lockingReadCheck). Carried from the
 * backup's store-members/write-misc.ts (848ca507b7).
 */
export const readSourceState: StoreMember<[sourceId: string, opts?: SourceStateOptions], SourceStateRow | null> = async (brain, sourceId, opts) => {
  if (opts?.lock === 'share') await lockingReadCheck(brain, 'readSourceState', [sourceId], 'SELECT FOR SHARE');
  return storeCall({ member: 'readSourceState', sourceId }, () => brain.readSourceState(sourceId));
};

/**
 * Page admission's source row and its guest row, or null (gbrain-store `write_misc`): `kind` and `role` as the text of
 * `config.kind` and `config.role`, the guest writers and trust ceiling null without a guest row. The store has no
 * row-level security, so guest_sources_hidden is false. A source id with a NUL byte refuses with 22021, as Postgres does.
 */
export const readAdmissionSource: StoreMember<[sourceId: string], AdmissionSourceRow | null> = async (brain, sourceId) => {
  refuseNulText(sourceId);
  return storeCall({ member: 'readAdmissionSource', sourceId }, () => brain.readAdmissionSource(sourceId));
};

/** The store always keeps shared skillpack records (there is no older schema without them), so the table is present. */
export const sharedSkillPackTablePresent: StoreMember<[], boolean> = async () => true;

export const hasSharedSkillPack: StoreMember<[sourceId: string, incarnation: string], boolean> = async (brain, sourceId, incarnation) =>
  (await packOf(brain, 'hasSharedSkillPack', sourceId, incarnation)) !== null;

export const isSourceClaimed: StoreMember<[sourceId: string], boolean> = (brain, sourceId) =>
  storeCall({ member: 'isSourceClaimed', sourceId }, () => brain.isSourceClaimed(sourceId));

/**
 * The memory proposal queue's upkeep (runMemoryProposalUpkeep). The store keeps no memory proposals: no store table,
 * napi call or crate names memory_proposals (purge-absent-stores.ts lists it as absent; rust/docs/store/seed.md lists it
 * under the gaps), and every statement that creates or changes a proposal (memory-proposals.ts insertProposal's expiry
 * and INSERT, decideClose, approveMemoryProposal) is raw SQL, which the Rust engine refuses before anything runs
 * (pinned by test/engine-parity/c1-memory-proposal-upkeep.test.ts). So a Rust brain the store made itself holds no
 * proposal, and the answers below (none expired, none waiting, none purged) are exact. A seeded copy refuses instead:
 * the seed does not copy memory_proposals (a row there is an unseeded gap row, which refuses a swap), so a copy seeded
 * from a brain with proposals would answer none while the primary holds some. Each answer still makes one store round
 * trip first, so a closed store fails as a closed SQL connection does, a NUL byte in the reason refuses with 22021 as
 * Postgres binds it, and the two writes take the write path, so a read-only transaction refuses them with 25006 as it
 * refuses UPDATE and DELETE.
 */
async function proposalQueueCheck(brain: StoreBrain, member: string, texts: string[], statement: 'UPDATE' | 'DELETE' | null): Promise<void> {
  await storeCall({ member }, () => brain.pingStoreWith(texts, statement !== null)).catch((error: unknown) => {
    if (statement && (error as { code?: unknown } | null)?.code === '25006') throw Object.assign(new Error(`cannot execute ${statement} in a read-only transaction`), { code: '25006' });
    throw error;
  });
  if (!(await storeNativeCached(brain))) refuseMember(member, 'the memory proposals of a seeded copy: the seed copies no memory proposals');
}

/** `0` on a store-made brain: no proposal is waiting past its expiry (see above). */
export const expireMemoryProposals: StoreMember<[reason: string], number> = async (brain, reason) => {
  await proposalQueueCheck(brain, 'expireMemoryProposals', [reason], 'UPDATE');
  return 0;
};

/** `[]` on a store-made brain: no proposal is waiting for its owner (see above). */
export const listAwaitingMemoryProposals: StoreMember<[limit: number], Array<Record<string, unknown>>> = async (brain) => {
  await proposalQueueCheck(brain, 'listAwaitingMemoryProposals', [], null);
  return [];
};

/** `0` on a store-made brain: no closed proposal is kept to purge (see above). */
export const purgeMemoryProposals: StoreMember<[retentionDays: number], number> = async (brain) => {
  await proposalQueueCheck(brain, 'purgeMemoryProposals', [], 'DELETE');
  return 0;
};
