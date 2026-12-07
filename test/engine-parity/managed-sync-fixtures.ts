/**
 * Fixtures for the parity cases that read the managed-sync request, effect and generation rows (sync status, doctor
 * sync): requests admitted, claimed, recorded for recovery and settled through the BrainEngine journal members, so the
 * same rows land on PGLite, Postgres and the Rust store. Each request is charged to `principal:local_cli:<principal>`
 * and `brain`, and carries the request id `rid(n)`.
 */
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { PagesRecoveryRecord } from '../../src/core/persistence/model.ts';
import { declarePersistenceProtocol } from '../../src/core/persistence/protocol.ts';

export const WRITER = 'parity-writer';
const keysOf = (principal: string) => [`principal:local_cli:${principal}`, 'brain'];

/** The request id of request number `n`. */
export const rid = (n: number): string => `b0000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
/** The claim token of request number `n`. */
export const tokenOf = (n: number): string => `c1000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

export const RECOVERY_RECORD: PagesRecoveryRecord = { version: 3, target: 'pages', root: '/parity', ownerEpoch: '1', attempt: 'c1000000-0000-4000-8000-0000000000c1', files: [] };

export interface Admitted { id: string; requestId: string; n: number }

export interface AdmitOptions {
  slug?: string;
  operation?: string;
  worktreeId?: string | null;
  principal?: string;
  authority?: Record<string, unknown>;
}

/** Admits request `n` of `sourceId` (state queued) with `intent`, on the source's current incarnation. */
export async function admit(engine: BrainEngine, n: number, sourceId: string, intent: Record<string, unknown>, opts: AdmitOptions = {}): Promise<Admitted> {
  const source = await engine.readSourceMembership(sourceId);
  if (!source) throw new Error(`admit: no source ${sourceId}`);
  const principal = opts.principal ?? WRITER;
  await engine.lockPersistenceCounters(keysOf(principal));
  const row = await engine.insertWriteRequest({
    principalKind: 'local_cli', principalId: principal, requestId: rid(n), operation: opts.operation ?? 'submit_job', sourceId,
    sourceIncarnation: source.incarnation, pageId: null, slug: opts.slug ?? `notes/r${n}`, worktreeId: opts.worktreeId ?? null, topologyGeneration: null,
    digest: String(n).repeat(64).slice(0, 64), intent, authority: opts.authority ?? {}, intentBytes: 10, terminalReservation: 4096, targetKind: 'page',
    protocolVersion: 1, admitterVersion: 'v-test', admitterHostId: null, counterKeys: keysOf(principal), clientRequestId: null,
    state: 'queued', deferredRefreshId: null,
  });
  return { id: row.id, requestId: rid(n), n };
}

/** Claims an admitted request (state running, token `tokenOf(n)`, a 60 s lease, claim phase `parity`). */
export async function claim(engine: BrainEngine, request: Admitted): Promise<void> {
  await engine.stampWriteClaim(request.id, tokenOf(request.n), 60_000, JSON.stringify({ phase: 'parity' }));
}

/** Records a publication recovery on a claimed request. */
export async function recordRecovery(engine: BrainEngine, request: Admitted, principal = WRITER): Promise<void> {
  await engine.transaction(async tx => {
    await (await tx.publicationJournalStore()).recordRecovery({ id: request.id, executionToken: tokenOf(request.n), recovery: RECOVERY_RECORD, bytes: 40, keys: keysOf(principal) }, true);
  });
}

/** Settles a request into a terminal state. */
export async function settle(engine: BrainEngine, request: Admitted, state: 'committed' | 'conflict' | 'failed' | 'cancelled',
  fields: { code?: string; message?: string; detail?: unknown; principal?: string } = {}): Promise<void> {
  await engine.completeWriteRow({
    id: request.id, state, outcome: null, errorCode: fields.code ?? null, errorMessage: fields.message ?? null,
    consumerVersion: 'v-consumer', consumerHostId: null, errorDetail: fields.detail ?? null, resultBytes: 100,
    counterKeys: keysOf(fields.principal ?? WRITER), intentBytes: 10, retainedBytes: 512, terminalReservation: 4096, probePurges: false,
  });
}

/**
 * Queues one Git effect of a request that names `worktreeId` (owned by `owner`), claims it and fails it with `code`,
 * as the effect worker does. The worktree has to be owned by `owner` for the effect to be claimable.
 */
export async function failGitEffect(engine: BrainEngine, request: Admitted, e: { sourceId: string; worktreeId: string; owner: string; code: string }): Promise<void> {
  const source = await engine.readSourceMembership(e.sourceId);
  await engine.transaction(async tx => {
    await declarePersistenceProtocol(tx);
    await tx.insertPublicationEffects({ requestId: request.id, revision: null, sourceId: e.sourceId, sourceIncarnation: source!.incarnation, worktreeId: e.worktreeId,
      effects: [{ kind: 'git', data: {} }] });
  });
  const effect = await engine.selectClaimableEffect<{ id: string | number }>(e.owner, []);
  if (!effect) throw new Error(`failGitEffect: no claimable effect on worktree ${e.worktreeId}`);
  const token = randomUUID();
  await engine.transaction(async tx => {
    await declarePersistenceProtocol(tx);
    await tx.stampEffectClaim({ id: effect.id, token, ownerJson: JSON.stringify({ token, owner: { pid: 1, nonce: 'parity', start: 'parity' } }) });
    await tx.failEffectRow({ id: effect.id, token, reason: e.code });
  });
}
