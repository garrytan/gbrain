/**
 * Worker-side execution of Relay v2 handoff commands:
 *   - handoff_export  (Src: pre-quiesce preflight -> quiesce -> finalize -> artifact upload -> ACK)
 *   - handoff_stage   (Dst: Fence C artifact download + SHA verify -> isolated worktree stage -> ACK)
 *   - handoff_activate(Dst: idempotent activation on isolated worktree + exact-OID ref cleanup -> ACK)
 *   - handoff_abort   (Dst: owner-keyed worktree removal + exact-OID ref cleanup -> ACK)
 *
 * Strictly engine-free; zero src/relay/ imports.
 */
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import type { RelayV2DriverRegistry } from './drivers/registry.ts';
import type {
  RelayV2DriverApprovalEvent,
  RelayV2DriverDescriptor,
  RelayV2DriverEmittedEvent,
  RelayV2ManagedSession,
} from './drivers/stream-helpers.ts';
import {
  abortHandoffWorkspace,
  deleteHandoffRemoteRefAsync,
  finalizeHandoffExportAfterQuiesceAsync,
  markWorktreeActivated,
  preflightHandoffExportAsync,
  readWorktreeOwnerMarker,
  resolveActivatedWorktree,
  stageHandoffWorkspaceAsync,
  writeWorktreeOwnerMarker,
} from './handoff.ts';
import { sha256Hex } from './store-rows.ts';
import type { RelayV2HandoffStrategy, RelayV2IsolationLevel } from './types.ts';
import type {
  PulledWorkerCommand,
  RelayV2WorkerRpcClient,
  WorkerRepoEntry,
  WorkerRpcCallResult,
  WorkerSelfFenceMonitor,
} from './worker-client.ts';
import { handleManagedSessionExit, type DetachedSessionMeta } from './worker-recovery.ts';

export interface WorkerManagedSessionLike {
  sessionId: string;
  leaseEpoch: number;
  harnessId: string;
  driverId: string;
  cwd: string;
  session: RelayV2ManagedSession;
  pendingEvents: RelayV2DriverEmittedEvent[];
  flushPromise: Promise<void> | null;
  flushRetryTimer?: ReturnType<typeof setTimeout> | null;
  pendingHandoffContext?: string | null;
}

export interface StagedHandoffEntry {
  handoffId: string;
  sessionId: string;
  toEpoch: number;
  transport: 'git_ref' | 'patch_bundle' | 'transcript_only';
  worktreeDir: string | null;
  baseRepoDir: string | null;
  remoteRefName: string | null;
  pushRemote: string | null;
  pinnedRemoteUrl: string | null;
  handoffCommitOid: string | null;
  transcriptSummary: string | null;
  manifestSha256: string | null;
}

export interface ActivatedHandoffEntry {
  handoffId: string;
  leaseEpoch: number;
  activationReceiptId: string;
  nativeSessionId: string;
  cwd: string;
}

export interface ActiveFenceCHandoffEntry {
  leaseEpoch: number;
  kind: 'handoff_stage' | 'handoff_activate';
  commandId: string;
  attemptToken: string;
}

export interface HandoffWorkerContext {
  targetId: string;
  workerIncarnationId: string;
  isolationLevel: RelayV2IsolationLevel;
  allowLoopbackHttpGitRemote: boolean;
  env?: Record<string, string | undefined>;
  rpc: RelayV2WorkerRpcClient;
  registry: RelayV2DriverRegistry;
  selfFence: WorkerSelfFenceMonitor;
  stopping: AbortController;
  now: () => number;
  probedDrivers: () => readonly RelayV2DriverDescriptor[];
  sessions: Map<string, WorkerManagedSessionLike>;
  detachedSessions: Map<string, DetachedSessionMeta>;
  locallyTerminatedSessions: Map<string, number>;
  activeHandoffExports: Map<string, { leaseEpoch: number; handoffId: string }>;
  activeFenceCHandoffs: Map<string, ActiveFenceCHandoffEntry>;
  stagedHandoffs: Map<string, StagedHandoffEntry>;
  activatedHandoffs: Map<string, ActivatedHandoffEntry>;
  resolveWorkspaceEntry: (handle: string | null) => { root: string; entry?: WorkerRepoEntry } | null;
  ackCmd: (cmd: PulledWorkerCommand, extra: Record<string, unknown>) => Promise<WorkerRpcCallResult>;
  recordLocallyTerminated: (sessionId: string, leaseEpoch: number) => void;
  enqueuePendingEvent: (managed: WorkerManagedSessionLike, ev: RelayV2DriverEmittedEvent) => void;
  flushSessionEvents: (managed: WorkerManagedSessionLike) => Promise<void>;
  forwardApprovalRequest: (sessionId: string, leaseEpoch: number, req: RelayV2DriverApprovalEvent) => Promise<void>;
  onLog?: (msg: string) => void;
}

function asHandoffStrategy(raw: unknown): RelayV2HandoffStrategy {
  return raw === 'git_ref' || raw === 'patch_bundle' || raw === 'transcript_only' ? raw : 'auto';
}

function firstPinnedRemoteUrl(pinned: Record<string, string> | undefined, preferName?: string | null): string | null {
  if (!pinned) return null;
  if (preferName && Object.prototype.hasOwnProperty.call(pinned, preferName)) return pinned[preferName] ?? null;
  if (Object.prototype.hasOwnProperty.call(pinned, 'origin')) return pinned.origin ?? null;
  const vals = Object.values(pinned);
  return vals.length > 0 ? vals[0]! : null;
}

async function downloadFullArtifactViaFenceC(
  ctx: HandoffWorkerContext,
  cmd: PulledWorkerCommand,
  artifactRef: string,
): Promise<{ ok: true; content: string; wholeSha256: string } | { ok: false; code: string; message: string }> {
  const first = await ctx.rpc.readArtifactPart({
    target_id: ctx.targetId,
    worker_incarnation_id: ctx.workerIncarnationId,
    session_id: cmd.session_id,
    lease_epoch: cmd.expected_epoch,
    command_id: cmd.command_id,
    attempt_token: cmd.attempt_token,
    artifact_ref: artifactRef,
    part: 1,
  });
  if (!first.ok) {
    return {
      ok: false,
      code: typeof first.data?.code === 'string' ? first.data.code : 'artifact_read_failed',
      message: `Failed reading artifact ${artifactRef} part 1 (HTTP ${first.status})`,
    };
  }
  const art1 = (first.data as { artifact?: { total_parts?: number; whole_sha256?: string; content?: string } }).artifact;
  if (!art1 || typeof art1.content !== 'string' || typeof art1.total_parts !== 'number' || typeof art1.whole_sha256 !== 'string') {
    return { ok: false, code: 'artifact_malformed', message: `Malformed artifact response for ${artifactRef}` };
  }
  const parts: string[] = [art1.content];
  for (let p = 2; p <= art1.total_parts; p++) {
    const next = await ctx.rpc.readArtifactPart({
      target_id: ctx.targetId,
      worker_incarnation_id: ctx.workerIncarnationId,
      session_id: cmd.session_id,
      lease_epoch: cmd.expected_epoch,
      command_id: cmd.command_id,
      attempt_token: cmd.attempt_token,
      artifact_ref: artifactRef,
      part: p,
    });
    if (!next.ok) {
      return {
        ok: false,
        code: typeof next.data?.code === 'string' ? next.data.code : 'artifact_read_failed',
        message: `Failed reading artifact ${artifactRef} part ${p} (HTTP ${next.status})`,
      };
    }
    const artP = (next.data as { artifact?: { content?: string } }).artifact;
    if (!artP || typeof artP.content !== 'string') {
      return { ok: false, code: 'artifact_malformed', message: `Malformed artifact part ${p}` };
    }
    parts.push(artP.content);
  }
  const joined = parts.join('');
  if (sha256Hex(joined) !== art1.whole_sha256.toLowerCase()) {
    return { ok: false, code: 'artifact_sha256_mismatch', message: `Artifact ${artifactRef} hash mismatch after reassembly` };
  }
  return { ok: true, content: joined, wholeSha256: art1.whole_sha256.toLowerCase() };
}

export async function execWorkerHandoffExport(ctx: HandoffWorkerContext, cmd: PulledWorkerCommand): Promise<void> {
  const handoffId = typeof cmd.payload.handoff_id === 'string' ? cmd.payload.handoff_id : '';
  if (!handoffId) {
    await ctx.ackCmd(cmd, { outcome: 'rejected', source_quiesced: false, error_code: 'missing_handoff_id' });
    return;
  }
  const strategy = asHandoffStrategy(cmd.payload.strategy);
  const includeUncommitted = cmd.payload.include_uncommitted !== false;
  const forceInterrupt = cmd.payload.force_interrupt === true;
  const allowSensitiveConfigFiles = cmd.payload.allow_sensitive_config_files === true;

  const managed = ctx.sessions.get(cmd.session_id);
  const ws = ctx.resolveWorkspaceEntry(cmd.session.workspace_handle);
  const ownWorktree = managed ? null : resolveActivatedWorktree(cmd.session_id, cmd.expected_epoch, ctx.env);
  if (ownWorktree?.state === 'missing' && strategy !== 'transcript_only') {
    await ctx.ackCmd(cmd, {
      outcome: 'rejected',
      source_quiesced: false,
      error_code: 'session_worktree_missing',
      result: { error_code: 'session_worktree_missing', message: "The session's own worktree on this machine is gone; hand it off with strategy transcript_only" },
    });
    return;
  }
  const repoRoot = managed?.cwd ?? (ownWorktree?.state === 'found' ? ownWorktree.dir : ws?.root) ?? null;
  if (!repoRoot && strategy !== 'transcript_only') {
    await ctx.ackCmd(cmd, { outcome: 'rejected', source_quiesced: false, error_code: 'unknown_workspace_handle' });
    return;
  }
  const pinnedPushRemotes = ws?.entry?.pinned_push_remotes;
  const sanitizeOpts = repoRoot ? { allowedWorkspaceRoots: [repoRoot] } : undefined;
  const toEpoch = cmd.expected_epoch + 1;

  // Step 1: PRE-QUIESCE PREFLIGHT (never interrupts or stops running child on refusal!)
  const preflight = await preflightHandoffExportAsync({
    repoRoot: repoRoot ?? process.cwd(),
    sessionId: cmd.session_id,
    handoffId,
    fromEpoch: cmd.expected_epoch,
    toEpoch,
    strategy,
    includeUncommitted,
    allowSensitiveConfigFiles,
    pinnedPushRemotes,
    sanitizeOpts,
    baseEnv: ctx.env,
  });
  if (!preflight.ok) {
    await ctx.ackCmd(cmd, {
      outcome: 'rejected',
      source_quiesced: false,
      error_code: preflight.error_code,
      result: { error_code: preflight.error_code, message: preflight.message },
    });
    return;
  }

  // Step 2: QUIESCE SOURCE (keep self-fence armed until exit is actually observed!)
  ctx.activeHandoffExports.set(cmd.session_id, { leaseEpoch: cmd.expected_epoch, handoffId });
  try {
    if (managed && managed.session.isAlive) {
      await ctx.flushSessionEvents(managed);
      if (managed.session.isRunningTurn) {
        if (!forceInterrupt) {
          await ctx.ackCmd(cmd, {
            outcome: 'rejected',
            source_quiesced: false,
            error_code: 'session_running_requires_force_interrupt',
          });
          return;
        }
        await managed.session.interruptTurn();
      }
      const stopRes = await managed.session.stopGraceful(3_000);
      if (!stopRes.stopped) {
        await ctx.ackCmd(cmd, {
          outcome: 'outcome_unknown',
          source_quiesced: false,
          error_code: 'source_quiesce_unobserved',
        });
        return;
      }
      ctx.recordLocallyTerminated(cmd.session_id, managed.leaseEpoch);
      ctx.selfFence.untrackSession(cmd.session_id);
      await ctx.flushSessionEvents(managed);
      if (managed.flushRetryTimer) {
        clearTimeout(managed.flushRetryTimer);
        managed.flushRetryTimer = null;
      }
      ctx.sessions.delete(cmd.session_id);
      ctx.detachedSessions.delete(cmd.session_id);
    } else if (
      cmd.session.native_session_id &&
      ctx.locallyTerminatedSessions.get(cmd.session_id) !== cmd.expected_epoch
    ) {
      await ctx.ackCmd(cmd, {
        outcome: 'outcome_unknown',
        source_quiesced: false,
        error_code: 'source_process_handle_lost',
      });
      return;
    }

    // Step 3: POST-QUIESCE DRIFT CHECK, EXPORT, AND (for git_ref) PUSH
    const finalized = await finalizeHandoffExportAfterQuiesceAsync({
      repoRoot: repoRoot ?? process.cwd(),
      sessionId: cmd.session_id,
      handoffId,
      fromEpoch: cmd.expected_epoch,
      toEpoch,
      preflight,
      includeUncommitted,
      allowSensitiveConfigFiles,
      baseEnv: ctx.env,
    });
    if (!finalized.ok) {
      await ctx.ackCmd(cmd, {
        outcome: 'rejected',
        source_quiesced: true,
        error_code: finalized.error_code,
        result: { error_code: finalized.error_code, message: finalized.message },
      });
      return;
    }

    const cleanupPushedRef = async (): Promise<void> => {
      if (finalized.remote_ref_name && finalized.handoff_commit_oid && repoRoot && preflight.pinned_remote_url) {
        await deleteHandoffRemoteRefAsync({
          repoRoot,
          pinnedRemoteUrl: preflight.pinned_remote_url,
          remoteRefName: finalized.remote_ref_name,
          expectedOid: finalized.handoff_commit_oid,
          baseEnv: ctx.env,
        });
      }
    };

    // Step 4: UPLOAD MANIFEST & TRANSCRIPT SNAPSHOT ARTIFACTS VIA CORE QUARANTINE
    const bundleRef = `ho_manifest_${handoffId}`;
    const upManifest = await ctx.rpc.uploadArtifact({
      target_id: ctx.targetId,
      worker_incarnation_id: ctx.workerIncarnationId,
      session_id: cmd.session_id,
      lease_epoch: cmd.expected_epoch,
      artifact_ref: bundleRef,
      kind: 'handoff_manifest',
      content: finalized.manifest_json,
    });
    if (!upManifest.ok) {
      await cleanupPushedRef();
      await ctx.ackCmd(cmd, {
        outcome: 'rejected',
        source_quiesced: true,
        error_code: typeof upManifest.data?.code === 'string' ? upManifest.data.code : 'manifest_upload_rejected',
        result: { status: upManifest.status, error: upManifest.data },
      });
      return;
    }

    const transcriptRef = `ho_transcript_${handoffId}`;
    const rawTranscriptSummary =
      typeof cmd.payload.transcript_summary === 'string' && cmd.payload.transcript_summary.trim().length > 0
        ? cmd.payload.transcript_summary
        : null;
    const transcriptDoc = JSON.stringify({
      schema: 'gbrain.relay.v2.transcript_snapshot.v1',
      session_id: cmd.session_id,
      handoff_id: handoffId,
      from_target_id: ctx.targetId,
      from_epoch: cmd.expected_epoch,
      workspace_handle: cmd.session.workspace_handle,
      title: cmd.session.title,
      resolved_transport: finalized.resolved_transport,
      ...(rawTranscriptSummary ? { transcript_summary: rawTranscriptSummary } : {}),
    });
    const upTranscript = await ctx.rpc.uploadArtifact({
      target_id: ctx.targetId,
      worker_incarnation_id: ctx.workerIncarnationId,
      session_id: cmd.session_id,
      lease_epoch: cmd.expected_epoch,
      artifact_ref: transcriptRef,
      kind: 'transcript_snapshot',
      content: transcriptDoc,
    });
    if (!upTranscript.ok) {
      await cleanupPushedRef();
      await ctx.ackCmd(cmd, {
        outcome: 'rejected',
        source_quiesced: true,
        error_code: typeof upTranscript.data?.code === 'string' ? upTranscript.data.code : 'transcript_upload_rejected',
        result: { status: upTranscript.status, error: upTranscript.data },
      });
      return;
    }

    // Step 5: ACK APPLIED (Core advances phase exporting -> staging and enqueues handoff_stage on Dst)
    const ackRes = await ctx.ackCmd(cmd, {
      outcome: 'applied',
      source_quiesced: true,
      bundle_artifact_ref: bundleRef,
      transcript_artifact_ref: transcriptRef,
      manifest_sha256: finalized.manifest_sha256,
      resolved_transport: finalized.resolved_transport,
      ...(finalized.remote_ref_name ? { remote_ref_name: finalized.remote_ref_name } : {}),
      native_receipt: {
        quiesced: true,
        resolved_transport: finalized.resolved_transport,
        ...(preflight.worktree_digest ? { worktree_digest: preflight.worktree_digest } : {}),
        ...(finalized.handoff_commit_oid ? { handoff_commit_oid: finalized.handoff_commit_oid } : {}),
      },
    });
    if (!ackRes.ok) {
      await cleanupPushedRef();
    }
  } finally {
    ctx.activeHandoffExports.delete(cmd.session_id);
  }
}

export async function execWorkerHandoffStage(ctx: HandoffWorkerContext, cmd: PulledWorkerCommand): Promise<void> {
  const handoffId = typeof cmd.payload.handoff_id === 'string' ? cmd.payload.handoff_id : '';
  const bundleRef = typeof cmd.payload.bundle_artifact_ref === 'string' ? cmd.payload.bundle_artifact_ref : null;
  const transcriptRef = typeof cmd.payload.transcript_artifact_ref === 'string' ? cmd.payload.transcript_artifact_ref : null;
  const expectedManifestSha = typeof cmd.payload.manifest_sha256 === 'string' ? cmd.payload.manifest_sha256.toLowerCase() : null;
  const expectedTransport = typeof cmd.payload.resolved_transport === 'string' ? cmd.payload.resolved_transport : null;
  const allowSensitiveConfigFiles = cmd.payload.allow_sensitive_config_files === true;

  if (!handoffId) {
    await ctx.ackCmd(cmd, { outcome: 'rejected', error_code: 'missing_handoff_id' });
    return;
  }

  ctx.activeFenceCHandoffs.set(cmd.session_id, {
    leaseEpoch: cmd.expected_epoch,
    kind: 'handoff_stage',
    commandId: cmd.command_id,
    attemptToken: cmd.attempt_token,
  });
  try {
    let transcriptSummary: string | null = null;
    if (transcriptRef) {
      const txDl = await downloadFullArtifactViaFenceC(ctx, cmd, transcriptRef);
      if (txDl.ok) {
        try {
          const parsedTx = JSON.parse(txDl.content) as { transcript_summary?: unknown };
          if (typeof parsedTx?.transcript_summary === 'string' && parsedTx.transcript_summary.trim().length > 0) {
            transcriptSummary = parsedTx.transcript_summary;
          } else {
            transcriptSummary = txDl.content;
          }
        } catch {
          transcriptSummary = txDl.content;
        }
      }
    }

    const ws = ctx.resolveWorkspaceEntry(cmd.session.workspace_handle);
    if (!bundleRef) {
      if (expectedTransport === 'transcript_only') {
        const existingOwner = readWorktreeOwnerMarker(cmd.session_id, ctx.env);
        if (
          existingOwner &&
          existingOwner.state === 'activated' &&
          (ctx.sessions.has(cmd.session_id) || existingOwner.to_epoch >= cmd.expected_epoch)
        ) {
          await ctx.ackCmd(cmd, { outcome: 'rejected', error_code: 'handoff_worktree_active_conflict' });
          return;
        }
        writeWorktreeOwnerMarker(
          {
            handoff_id: handoffId,
            session_id: cmd.session_id,
            to_epoch: cmd.expected_epoch,
            state: 'staging',
            worktree_dir: '',
            remote_ref_name: null,
            handoff_commit_oid: null,
            push_remote: null,
            native_session_id: null,
            activation_receipt_id: null,
            transcript_summary: transcriptSummary,
            updated_at: new Date().toISOString(),
          },
          ctx.env,
        );
        ctx.stagedHandoffs.set(cmd.session_id, {
          handoffId,
          sessionId: cmd.session_id,
          toEpoch: cmd.expected_epoch,
          transport: 'transcript_only',
          worktreeDir: null,
          baseRepoDir: ws?.root ?? null,
          remoteRefName: null,
          pushRemote: null,
          pinnedRemoteUrl: null,
          handoffCommitOid: null,
          transcriptSummary,
          manifestSha256: null,
        });
        const ackRes = await ctx.ackCmd(cmd, { outcome: 'applied', native_receipt: { staged: true, transport: 'transcript_only' } });
        if (!ackRes.ok) {
          abortHandoffWorkspace({ sessionId: cmd.session_id, handoffId, env: ctx.env });
          ctx.stagedHandoffs.delete(cmd.session_id);
        }
        return;
      }
      await ctx.ackCmd(cmd, { outcome: 'rejected', error_code: 'missing_bundle_artifact_ref' });
      return;
    }

    const manDl = await downloadFullArtifactViaFenceC(ctx, cmd, bundleRef);
    if (!manDl.ok) {
      await ctx.ackCmd(cmd, { outcome: 'rejected', error_code: manDl.code, result: { message: manDl.message } });
      return;
    }

    const staged = await stageHandoffWorkspaceAsync({
      sessionId: cmd.session_id,
      handoffId,
      toEpoch: cmd.expected_epoch,
      manifestJson: manDl.content,
      expectedManifestSha256: expectedManifestSha,
      dstRepoRoot: ws?.root ?? null,
      dstPinnedPushRemotes: ws?.entry?.pinned_push_remotes,
      allowSensitiveConfigFiles,
      allowSupersedePriorEpoch: !ctx.sessions.has(cmd.session_id),
      env: ctx.env,
    });
    if (!staged.ok) {
      await ctx.ackCmd(cmd, {
        outcome: 'rejected',
        error_code: staged.error_code,
        result: { error_code: staged.error_code, message: staged.message },
      });
      return;
    }
    if (staged.keptWorktreeDir) {
      ctx.onLog?.(`[worker] handoff_stage kept the earlier worktree of ${cmd.session_id} at ${staged.keptWorktreeDir}`);
    }
    if (expectedTransport && staged.manifest.transport !== expectedTransport) {
      abortHandoffWorkspace({ sessionId: cmd.session_id, handoffId, env: ctx.env });
      await ctx.ackCmd(cmd, { outcome: 'rejected', error_code: 'manifest_transport_mismatch' });
      return;
    }

    const gitRefManifest = staged.manifest.transport === 'git_ref' ? staged.manifest : null;
    const pushRemote = gitRefManifest ? gitRefManifest.push_remote : null;
    const pinnedRemoteUrl = gitRefManifest ? firstPinnedRemoteUrl(ws?.entry?.pinned_push_remotes, pushRemote) : null;

    if (transcriptSummary) {
      const stagedOwner = readWorktreeOwnerMarker(cmd.session_id, ctx.env);
      if (stagedOwner && stagedOwner.handoff_id === handoffId && stagedOwner.state === 'staging') {
        writeWorktreeOwnerMarker(
          { ...stagedOwner, transcript_summary: transcriptSummary, updated_at: new Date().toISOString() },
          ctx.env,
        );
      }
    }

    ctx.stagedHandoffs.set(cmd.session_id, {
      handoffId,
      sessionId: cmd.session_id,
      toEpoch: cmd.expected_epoch,
      transport: staged.manifest.transport,
      worktreeDir: staged.manifest.transport === 'transcript_only' ? null : staged.worktreeDir,
      baseRepoDir: ws?.root ?? null,
      remoteRefName: gitRefManifest ? gitRefManifest.remote_ref_name : null,
      pushRemote,
      pinnedRemoteUrl,
      handoffCommitOid: gitRefManifest ? gitRefManifest.handoff_commit_oid : null,
      transcriptSummary,
      manifestSha256: manDl.wholeSha256,
    });

    const ackRes = await ctx.ackCmd(cmd, {
      outcome: 'applied',
      native_receipt: {
        staged: true,
        transport: staged.manifest.transport,
        file_count: staged.fileCount,
      },
    });
    if (!ackRes.ok) {
      abortHandoffWorkspace({ sessionId: cmd.session_id, handoffId, env: ctx.env });
      ctx.stagedHandoffs.delete(cmd.session_id);
    }
  } finally {
    ctx.activeFenceCHandoffs.delete(cmd.session_id);
  }
}

export async function execWorkerHandoffActivate(ctx: HandoffWorkerContext, cmd: PulledWorkerCommand): Promise<void> {
  const handoffId = typeof cmd.payload.handoff_id === 'string' ? cmd.payload.handoff_id : '';
  const expectedReceipt =
    typeof cmd.payload.expected_activation_receipt_id === 'string'
      ? cmd.payload.expected_activation_receipt_id
      : 'act_' + randomUUID().replace(/-/g, '');

  if (!handoffId) {
    await ctx.ackCmd(cmd, { outcome: 'rejected', error_code: 'missing_handoff_id' });
    return;
  }

  ctx.activeFenceCHandoffs.set(cmd.session_id, {
    leaseEpoch: cmd.expected_epoch,
    kind: 'handoff_activate',
    commandId: cmd.command_id,
    attemptToken: cmd.attempt_token,
  });
  try {
    const existingAct = ctx.activatedHandoffs.get(cmd.session_id);
    const existingManaged = ctx.sessions.get(cmd.session_id);
    const ws = ctx.resolveWorkspaceEntry(cmd.session.workspace_handle);
    let staged = ctx.stagedHandoffs.get(cmd.session_id);
    const diskOwner = readWorktreeOwnerMarker(cmd.session_id, ctx.env);
    if (
      (!staged || staged.handoffId !== handoffId || staged.toEpoch !== cmd.expected_epoch) &&
      diskOwner &&
      diskOwner.state === 'staging' &&
      diskOwner.handoff_id === handoffId &&
      diskOwner.to_epoch === cmd.expected_epoch
    ) {
      const recoveredPinnedUrl = diskOwner.push_remote
        ? firstPinnedRemoteUrl(ws?.entry?.pinned_push_remotes, diskOwner.push_remote)
        : null;
      const isTranscriptOnlyRecovered =
        diskOwner.worktree_dir === '' || cmd.payload.resolved_transport === 'transcript_only';
      staged = {
        handoffId,
        sessionId: cmd.session_id,
        toEpoch: cmd.expected_epoch,
        transport: isTranscriptOnlyRecovered
          ? 'transcript_only'
          : diskOwner.remote_ref_name
            ? 'git_ref'
            : 'patch_bundle',
        worktreeDir: isTranscriptOnlyRecovered ? null : diskOwner.worktree_dir,
        baseRepoDir: ws?.root ?? null,
        remoteRefName: diskOwner.remote_ref_name,
        pushRemote: diskOwner.push_remote,
        pinnedRemoteUrl: recoveredPinnedUrl,
        handoffCommitOid: diskOwner.handoff_commit_oid,
        transcriptSummary:
          typeof diskOwner.transcript_summary === 'string' && diskOwner.transcript_summary.length > 0
            ? diskOwner.transcript_summary
            : null,
        manifestSha256: null,
      };
      ctx.stagedHandoffs.set(cmd.session_id, staged);
    }

    if (
      existingAct &&
      existingAct.handoffId === handoffId &&
      existingAct.leaseEpoch === cmd.expected_epoch &&
      existingManaged?.session.isAlive
    ) {
      const retryAck = await ctx.ackCmd(cmd, {
        outcome: 'applied',
        native_session_id: existingAct.nativeSessionId,
        activation_receipt_id: existingAct.activationReceiptId,
        resumed_running: existingManaged.session.isRunningTurn,
        native_receipt: {
          driver_id: existingManaged.driverId,
          native_session_id: existingAct.nativeSessionId,
          activation_receipt_id: existingAct.activationReceiptId,
          pid: existingManaged.session.pid,
        },
      });
      const matchedOwner = diskOwner && diskOwner.handoff_id === handoffId ? diskOwner : null;
      const cleanupRefName = staged?.remoteRefName ?? matchedOwner?.remote_ref_name ?? null;
      const cleanupOid = staged?.handoffCommitOid ?? matchedOwner?.handoff_commit_oid ?? null;
      const cleanupRepoRoot = staged?.baseRepoDir ?? ws?.root ?? null;
      const cleanupPinnedUrl =
        staged?.pinnedRemoteUrl ??
        firstPinnedRemoteUrl(ws?.entry?.pinned_push_remotes, staged?.pushRemote ?? matchedOwner?.push_remote);
      if (retryAck.ok && cleanupRefName && cleanupOid && cleanupRepoRoot && cleanupPinnedUrl) {
        await deleteHandoffRemoteRefAsync({
          repoRoot: cleanupRepoRoot,
          pinnedRemoteUrl: cleanupPinnedUrl,
          remoteRefName: cleanupRefName,
          expectedOid: cleanupOid,
          baseEnv: ctx.env,
        });
      }
      return;
    }

    let cwd: string | null = null;
    if (staged && staged.handoffId === handoffId && staged.toEpoch === cmd.expected_epoch) {
      if (staged.worktreeDir) {
        if (!diskOwner || diskOwner.state !== 'staging' || diskOwner.handoff_id !== handoffId || diskOwner.to_epoch !== cmd.expected_epoch) {
          await ctx.ackCmd(cmd, { outcome: 'rejected', error_code: 'staged_worktree_owner_mismatch' });
          return;
        }
        try {
          cwd = realpathSync(staged.worktreeDir);
        } catch {
          await ctx.ackCmd(cmd, { outcome: 'rejected', error_code: 'staged_worktree_missing' });
          return;
        }
      } else {
        cwd = ws?.root ?? null;
      }
    } else if (cmd.payload.resolved_transport === 'transcript_only') {
      cwd = ws?.root ?? null;
    }

    if (!cwd) {
      await ctx.ackCmd(cmd, { outcome: 'rejected', error_code: 'staged_worktree_missing' });
      return;
    }

    const drivers = ctx.probedDrivers();
    const harnessId = cmd.session.harness_id;
    const driverSel = ctx.registry.resolveDriverId(harnessId, cmd.session.driver_id, drivers);
    if (!driverSel.ok) {
      await ctx.ackCmd(cmd, { outcome: 'rejected', error_code: driverSel.error_code });
      return;
    }
    const selectedDriverId = driverSel.driverId;
    const selectedDesc = drivers.find((d) => d.driver_id === selectedDriverId && d.harness_id === harnessId);
    if (
      cmd.session.require_enforced_approvals ||
      cmd.session.approval_policy === 'read_only' ||
      (selectedDesc && !selectedDesc.supports_approvals && cmd.session.approval_policy !== 'harness_default')
    ) {
      await ctx.ackCmd(cmd, { outcome: 'rejected', error_code: 'approval_policy_unenforceable' });
      return;
    }

    ctx.selfFence.trackSession(cmd.session_id, ctx.now());
    const managedRef: { current: WorkerManagedSessionLike | null } = { current: null };
    const earlyEvents: RelayV2DriverEmittedEvent[] = [];
    let startedSession: RelayV2ManagedSession | null = null;

    try {
      const session = await ctx.registry.startManagedSession(
        {
          sessionId: cmd.session_id,
          harnessId,
          driverId: selectedDriverId,
          cwd,
          targetId: ctx.targetId,
          workspaceHandle: cmd.session.workspace_handle ?? 'default',
          leaseEpoch: cmd.expected_epoch,
          workerIncarnationId: ctx.workerIncarnationId,
          idempotencyKey: handoffId,
          approvalPolicy: cmd.session.approval_policy,
          sanitizeOpts: { allowedWorkspaceRoots: [cwd] },
          beforeEmitStdout: () => ctx.selfFence.checkSessionSync(cmd.session_id),
          onEvent: (ev) => {
            if (ctx.activeHandoffExports.has(cmd.session_id) && ev.kind === 'session.state' && (ev.payload?.status === 'failed' || ev.payload?.status === 'completed')) return;
            if (!managedRef.current) {
              if (earlyEvents.length < 512 || ev.kind === 'session.state' || ev.kind === 'message.complete') {
                earlyEvents.push(ev);
              }
              return;
            }
            ctx.enqueuePendingEvent(managedRef.current, ev);
            void ctx.flushSessionEvents(managedRef.current);
          },
          onApprovalRequest: (req) => {
            void ctx.forwardApprovalRequest(cmd.session_id, cmd.expected_epoch, req);
          },
          onExit: (info) => handleManagedSessionExit({
            sessionId: cmd.session_id, leaseEpoch: cmd.expected_epoch, harnessId, driverId: selectedDriverId, cwd,
            workspaceHandle: cmd.session.workspace_handle ?? 'default', approvalPolicy: cmd.session.approval_policy,
            managedRef, fallbackNativeSessionId: () => startedSession?.nativeSessionId ?? null,
            sessions: ctx.sessions, detachedSessions: ctx.detachedSessions, selfFence: ctx.selfFence,
            recordLocallyTerminated: ctx.recordLocallyTerminated, flushSessionEvents: ctx.flushSessionEvents,
          }, info),
        },
        drivers,
      );
      startedSession = session;

      if (ctx.stopping.signal.aborted || !ctx.selfFence.checkSessionSync(cmd.session_id) || !session.isAlive) {
        session.killImmediateSync('fenced_or_exited_during_activate');
        ctx.selfFence.untrackSession(cmd.session_id);
        return;
      }

      const nativeSid = session.nativeSessionId ?? 'native_' + cmd.session_id;
      const handoffContext =
        staged?.transcriptSummary && staged.transcriptSummary.trim().length > 0
          ? staged.transcriptSummary
          : null;
      const managed: WorkerManagedSessionLike = {
        sessionId: cmd.session_id,
        leaseEpoch: cmd.expected_epoch,
        harnessId,
        driverId: session.driverId,
        cwd,
        session,
        pendingEvents: earlyEvents,
        flushPromise: null,
        ...(handoffContext ? { pendingHandoffContext: handoffContext } : {}),
      };
      managedRef.current = managed;
      ctx.detachedSessions.delete(cmd.session_id);
      ctx.sessions.set(cmd.session_id, managed);
      ctx.activatedHandoffs.set(cmd.session_id, {
        handoffId,
        leaseEpoch: cmd.expected_epoch,
        activationReceiptId: expectedReceipt,
        nativeSessionId: nativeSid,
        cwd,
      });
      if (staged?.worktreeDir || (diskOwner && diskOwner.handoff_id === handoffId)) {
        markWorktreeActivated({
          sessionId: cmd.session_id,
          handoffId,
          toEpoch: cmd.expected_epoch,
          nativeSessionId: nativeSid,
          activationReceiptId: expectedReceipt,
          env: ctx.env,
        });
      }
      ctx.stagedHandoffs.delete(cmd.session_id);

      let ackRes: WorkerRpcCallResult | null = null;
      try {
        ackRes = await ctx.ackCmd(cmd, {
          outcome: 'applied',
          native_session_id: nativeSid,
          activation_receipt_id: expectedReceipt,
          resumed_running: false,
          native_receipt: {
            driver_id: session.driverId,
            native_session_id: nativeSid,
            activation_receipt_id: expectedReceipt,
            pid: session.pid,
          },
        });
      } catch (ackErr) {
        ctx.onLog?.(`[worker] handoff_activate ack transport error for ${cmd.session_id}: ${ackErr instanceof Error ? ackErr.message : String(ackErr)}`);
        return;
      }

      if (!ackRes.ok) {
        if (ackRes.status === 401 || ackRes.status === 403 || ackRes.status === 409) {
          session.killImmediateSync(`handoff_activate_ack_rejected_${ackRes.status}`);
          ctx.selfFence.untrackSession(cmd.session_id);
          ctx.sessions.delete(cmd.session_id);
          ctx.detachedSessions.delete(cmd.session_id);
        }
        return;
      }
      ctx.activeFenceCHandoffs.delete(cmd.session_id);

      if (staged?.remoteRefName && staged.baseRepoDir && staged.pinnedRemoteUrl) {
        await deleteHandoffRemoteRefAsync({
          repoRoot: staged.baseRepoDir,
          pinnedRemoteUrl: staged.pinnedRemoteUrl,
          remoteRefName: staged.remoteRefName,
          expectedOid: staged.handoffCommitOid,
          baseEnv: ctx.env,
        });
      }

      managed.pendingEvents.push({
        event_id: 'ev_ho_act_idle_' + randomUUID().replace(/-/g, ''),
        ts: new Date().toISOString(),
        kind: 'session.state',
        payload: { status: 'idle', native_session_id: nativeSid, handoff_id: handoffId },
      });
      await ctx.flushSessionEvents(managed);
    } catch (err) {
      ctx.onLog?.(`[worker] handoff_activate error for ${cmd.session_id}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
      if (startedSession) {
        startedSession.killImmediateSync('activate_exception');
        ctx.sessions.delete(cmd.session_id);
      }
      ctx.selfFence.untrackSession(cmd.session_id);
      try {
        await ctx.ackCmd(cmd, {
          outcome: 'rejected',
          error_code: 'activate_failed',
          result: { message: err instanceof Error ? err.message : String(err) },
        });
      } catch { /* silent-read-ok */ }
    }
  } finally {
    ctx.activeFenceCHandoffs.delete(cmd.session_id);
  }
}

export async function execWorkerHandoffAbort(ctx: HandoffWorkerContext, cmd: PulledWorkerCommand): Promise<void> {
  const handoffId = typeof cmd.payload.handoff_id === 'string' ? cmd.payload.handoff_id : '';
  const remoteRefName = typeof cmd.payload.remote_ref_name === 'string' ? cmd.payload.remote_ref_name : null;
  const payloadCommitOid = typeof cmd.payload.handoff_commit_oid === 'string' ? cmd.payload.handoff_commit_oid : null;

  // Read persisted owner marker BEFORE abortHandoffWorkspace removes it so expectedOid survives restarts.
  const ownerBeforeAbort = readWorktreeOwnerMarker(cmd.session_id, ctx.env);
  const matchedOwner = ownerBeforeAbort && ownerBeforeAbort.handoff_id === handoffId ? ownerBeforeAbort : null;

  const abortRes = handoffId
    ? abortHandoffWorkspace({
        sessionId: cmd.session_id,
        handoffId,
        env: ctx.env,
      })
    : { removed: false, skippedReason: 'missing_handoff_id' };

  const staged = ctx.stagedHandoffs.get(cmd.session_id);
  const matchedStaged = staged && staged.handoffId === handoffId ? staged : null;
  const ws = ctx.resolveWorkspaceEntry(cmd.session.workspace_handle);
  const refToDelete = remoteRefName ?? matchedStaged?.remoteRefName ?? matchedOwner?.remote_ref_name ?? null;
  const expectedOid = matchedStaged?.handoffCommitOid ?? matchedOwner?.handoff_commit_oid ?? payloadCommitOid;
  const repoRoot = matchedStaged?.baseRepoDir ?? ws?.root ?? null;
  const pinnedRemoteUrl =
    matchedStaged?.pinnedRemoteUrl ??
    firstPinnedRemoteUrl(ws?.entry?.pinned_push_remotes, matchedStaged?.pushRemote ?? matchedOwner?.push_remote);
  let remoteRefDeleted = false;
  if (refToDelete && expectedOid && repoRoot && pinnedRemoteUrl) {
    const del = await deleteHandoffRemoteRefAsync({
      repoRoot,
      pinnedRemoteUrl,
      remoteRefName: refToDelete,
      expectedOid,
      baseEnv: ctx.env,
    });
    remoteRefDeleted = del.deleted;
  }

  if (staged && (!handoffId || staged.handoffId === handoffId)) {
    ctx.stagedHandoffs.delete(cmd.session_id);
  }

  await ctx.ackCmd(cmd, {
    outcome: 'applied',
    native_receipt: {
      aborted: true,
      removed_worktree: abortRes.removed,
      skipped_reason: abortRes.skippedReason ?? null,
      remote_ref_deleted: remoteRefDeleted,
    },
  });
}
