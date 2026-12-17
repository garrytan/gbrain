/**
 * G6: Team skill sharing with G8 names + secrets scrub and publisher proposal approval.
 *
 * - `gbrain skills share <name-or-dir> --to <source> --dry-run [--json]`
 *     Previews exact outbound files, byte counts, hashes, and G8 known-names +
 *     secrets scrub result. Fails closed when G8 known_names is unavailable.
 * - `gbrain skills share <name-or-dir> --to <source> [--json]` (no --yes)
 *     Exits 3 (confirmation_required) with the exact outbound payload (uc11).
 * - `gbrain skills share <name-or-dir> --to <source> --yes [--json]`
 *     Creates a durable NON-PUBLISHING ShareProposal artifact (`status: 'proposed'`)
 *     bound to immutable SHA-256 hashes (d13, d25). Never writes to live catalog.
 * - `gbrain skills share --list [--source <id>] [--status <s>] [--json]`
 * - `gbrain skills share --show <proposal_id> [--json]`
 * - `gbrain skills share --approve <proposal_id> [--expect-hash <sha256>] [--yes] [--json]`
 *     Re-verifies every file's SHA-256 and the bundle inventory hash against the
 *     reviewed proposal before publishing via submitSharedSkillMutation (d13, d25).
 *     Supports repo-less and git-backed target sources without touching `default`.
 * - `gbrain skills share --reject <proposal_id> [--reason <text>] [--json]`
 */
import { isUtf8 } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../core/engine.ts';
import { opError, OperationError } from '../core/ops/contract.ts';
import { rethrowCapabilityRefusal } from '../core/engine-capability-refusal.ts';
import type { SharedSkillFileInput, SkillFileClass } from '../core/shared-skills/model.ts';
import { submitSharedSkillMutation } from '../core/shared-skills/publication.ts';
import { sourceIsOwnerOnly } from '../core/access/owner-only.ts';
import { getWriteRequest } from '../core/persistence/journal.ts';
import { isTerminal, TERMINAL_STATES, type RequestState } from '../core/persistence/model.ts';
import { requestPrincipalForContext } from '../core/persistence/page-mutations.ts';
import { persistenceResidentOwner } from '../core/persistence/resident-owner.ts';
import { scanText } from '../core/secret-scan.ts';
import { readSkillFollowConfig } from '../core/setup/skill-resolver-config.ts';
import { checkSkillBytes, type CheckHarness, type CheckResult } from '../core/skills/check.ts';
import { resolverHome } from '../core/skills/resolver/paths.ts';
import {
  buildPutSkillFiles,
  PERSONAL_SKILLS_SOURCE_DEFAULT,
  scanKnownNames,
  SHARE_PACK_ID_DEFAULT,
  SKILL_SOURCE_ID_RE,
} from '../core/skills/sync-bundle.ts';
import {
  fetchKnownNamesFromBrain,
  openSkillBrain,
  provisionSkillSource,
  type OpenSkillBrainOptions,
} from './skill-brain-bridge.ts';

const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

export const SHARE_PROPOSAL_KEY_PREFIX = 'skill_share.proposal.v1.';

export type ShareProposalStatus = 'proposed' | 'pending' | 'published' | 'rejected';

export interface ShareOutboundFile {
  path: string;
  bytes: number;
  sha256: string;
  file_class: SkillFileClass;
  media_type: string;
}

export interface ShareProposal {
  version: 1;
  proposal_id: string;
  status: ShareProposalStatus;
  created_at: string;
  decided_at?: string;
  decision_reason?: string;
  skill_name: string;
  source_id: string;
  target_source_incarnation?: string;
  pack_id: string;
  description: string;
  triggers: string[];
  file_classes: SkillFileClass[];
  total_bytes: number;
  inventory_sha256: string;
  file_hashes: Record<string, string>;
  outbound_files: ShareOutboundFile[];
  scrub: {
    verdict: 'pass';
    names_source: 'g8';
    known_names_digest: string;
    name_hits: number;
    secret_hits: number;
  };
  files: SharedSkillFileInput[];
  published_revision?: string;
  write_request_id?: string;
  claim_expires_at?: string;
}

export interface SharePreviewResult {
  dry_run: boolean;
  skill_name: string;
  source_id: string;
  pack_id: string;
  inventory_sha256: string;
  total_bytes: number;
  file_count: number;
  file_classes: SkillFileClass[];
  outbound_files: ShareOutboundFile[];
  file_hashes: Record<string, string>;
  scrub: ShareProposal['scrub'];
  check: CheckResult;
}

/**
 * Carries an OperationError plus structured JSON payload (e.g. outbound bundle
 * on exit-3 confirmation_required or G8 check findings on refusal) for CLI output.
 */
export class ShareStructuredError extends Error {
  readonly op: OperationError;
  readonly extra: Record<string, unknown>;
  constructor(op: OperationError, extra: Record<string, unknown>) {
    super(op.message);
    this.name = 'ShareStructuredError';
    this.op = op;
    this.extra = extra;
  }
}

function proposalKey(id: string): string {
  return SHARE_PROPOSAL_KEY_PREFIX + id;
}

function computeProposalInventoryHash(fileHashes: Record<string, string>): string {
  const parts = Object.keys(fileHashes)
    .sort()
    .map(p => p + '\0' + fileHashes[p]);
  return sha256(parts.join('\n'));
}

function fileBufferFromInput(f: SharedSkillFileInput): Buffer {
  return f.encoding === 'base64' ? Buffer.from(f.content, 'base64') : Buffer.from(f.content, 'utf8');
}

export function verifyProposalHashes(proposal: ShareProposal): { ok: true } | { ok: false; reason: string } {
  const actual: Record<string, string> = {};
  for (const f of proposal.files) {
    const hash = sha256(fileBufferFromInput(f));
    actual[f.path] = hash;
    if (proposal.file_hashes[f.path] !== hash) {
      return { ok: false, reason: `file "${f.path}" hash mismatch (stored ${proposal.file_hashes[f.path] ?? 'missing'}, actual ${hash})` };
    }
  }
  const expectedKeys = Object.keys(proposal.file_hashes).sort();
  const actualKeys = Object.keys(actual).sort();
  if (JSON.stringify(expectedKeys) !== JSON.stringify(actualKeys)) {
    return { ok: false, reason: 'proposal file set differs from recorded file_hashes' };
  }
  const invHash = computeProposalInventoryHash(actual);
  if (invHash !== proposal.inventory_sha256) {
    return { ok: false, reason: `proposal inventory_sha256 mismatch (recorded ${proposal.inventory_sha256}, actual ${invHash})` };
  }
  return { ok: true };
}

async function readProposal(engine: BrainEngine, id: string): Promise<ShareProposal | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const raw = await engine.getConfig(proposalKey(id));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as ShareProposal;
    return parsed?.version === 1 && parsed.proposal_id === id ? parsed : null;
  } catch {
    return null;
  }
}

async function saveProposal(engine: BrainEngine, proposal: ShareProposal): Promise<void> {
  await engine.setConfig(proposalKey(proposal.proposal_id), JSON.stringify(proposal));
}

async function mutateProposalTx<T>(
  engine: BrainEngine,
  proposalId: string,
  fn: (current: ShareProposal | null) => { next?: ShareProposal; result: T },
): Promise<T> {
  return engine.transaction(async tx => {
    const [row] = await tx.executeRaw<{ value: string }>(
      'SELECT value FROM config WHERE key=$1 FOR UPDATE',
      [proposalKey(proposalId)],
    );
    let current: ShareProposal | null = null;
    if (row) {
      try {
        const parsed = JSON.parse(row.value) as ShareProposal;
        if (parsed?.version === 1 && parsed.proposal_id === proposalId) current = parsed;
      } catch { current = null; }
    }
    const { next, result } = fn(current);
    if (next) {
      await tx.executeRaw(
        'INSERT INTO config(key, value) VALUES($1, $2) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
        [proposalKey(proposalId), JSON.stringify(next)],
      );
    }
    return result;
  });
}

type PendingWriteStatus =
  | { kind: 'committed'; revision?: string }
  | { kind: 'in_flight' }
  | { kind: 'failed' }
  | { kind: 'missing' };

async function inspectPendingWriteRequest(
  engine: BrainEngine,
  ctx: Awaited<ReturnType<ReturnType<typeof openSkillBrain>['localContext']>>,
  writeRequestId: string,
): Promise<PendingWriteStatus> {
  const principal = await requestPrincipalForContext(ctx);
  const wr = await getWriteRequest(engine, principal, writeRequestId);
  if (wr) {
    if (wr.state === 'committed') {
      const rev = typeof (wr.outcome as { revision?: unknown } | null)?.revision === 'string'
        ? (wr.outcome as { revision: string }).revision
        : undefined;
      return { kind: 'committed', revision: rev };
    }
    return isTerminal(wr) ? { kind: 'failed' } : { kind: 'in_flight' };
  }
  const [anyRow] = await engine.executeRaw<{ state: string; outcome: { revision?: unknown } | null }>(
    'SELECT state, outcome FROM persistence_requests WHERE request_id=$1::uuid LIMIT 1',
    [writeRequestId],
  );
  if (!anyRow) return { kind: 'missing' };
  if (anyRow.state === 'committed') {
    const rev = typeof anyRow.outcome?.revision === 'string' ? anyRow.outcome.revision : undefined;
    return { kind: 'committed', revision: rev };
  }
  if (TERMINAL_STATES.has(anyRow.state as RequestState)) return { kind: 'failed' };
  return { kind: 'in_flight' };
}

const CLAIM_LEASE_MS = 60_000;

function isClaimLeaseActive(proposal: ShareProposal): boolean {
  if (!proposal.claim_expires_at) return false;
  const exp = Date.parse(proposal.claim_expires_at);
  return Number.isFinite(exp) && exp > Date.now();
}

async function rescanProposalAtApprove(
  proposal: ShareProposal,
  engine: BrainEngine,
  opts: OpenSkillBrainOptions,
): Promise<void> {
  const g8 = await fetchKnownNamesFromBrain({ ...opts, engine });
  if (!g8.ok) {
    throw opError(
      'skill_check_failed',
      `Cannot approve share proposal "${proposal.proposal_id}": G8 known_names re-check failed (${g8.message}). Nothing was published.`,
      'Ensure G8 known_names is reachable on this brain and retry --approve.',
    );
  }
  const contents = new Map<string, Buffer>();
  const metas: Array<{ path: string; bytes: number; sha256: string }> = [];
  const secrets: Array<{ file: string; line: number; pattern: string }> = [];
  for (const f of proposal.files) {
    const buf = fileBufferFromInput(f);
    contents.set(f.path, buf);
    metas.push({ path: f.path, bytes: buf.length, sha256: sha256(buf) });
    if (isUtf8(buf) && !buf.includes(0)) {
      for (const hit of scanText(buf.toString('utf8'))) {
        secrets.push({ file: f.path, line: hit.line, pattern: hit.pattern });
      }
    }
  }
  const nameHits = scanKnownNames(metas, contents, g8.people);
  if (nameHits.length > 0 || secrets.length > 0) {
    const parts: string[] = [];
    if (nameHits.length > 0) {
      parts.push(`${nameHits.length} known-person name hit(s): ${nameHits.slice(0, 5).map(h => `${h.file}:${h.line} (${h.slug})`).join(', ')}`);
    }
    if (secrets.length > 0) parts.push(`${secrets.length} secret hit(s)`);
    const err = opError(
      'skill_check_failed',
      `Share proposal "${proposal.proposal_id}" failed live approve-time privacy scrub: ${parts.join('; ')}. Nothing was published.`,
      'Reject this proposal, scrub the flagged names or secrets from the skill folder, and create a fresh share proposal.',
    );
    throw new ShareStructuredError(err, {
      names_source: 'g8',
      known_names_digest: g8.digest,
      name_hits: nameHits,
      secrets,
    });
  }
}

export async function previewAndProposeShare(
  skillDir: string,
  opts: OpenSkillBrainOptions & {
    to: string;
    packId?: string;
    harness?: CheckHarness | null;
    dryRun?: boolean;
    yes?: boolean;
  },
): Promise<{ status: 'preview' | 'proposed'; preview: SharePreviewResult; proposal?: ShareProposal }> {
  const sourceId = opts.to.trim();
  if (!SKILL_SOURCE_ID_RE.test(sourceId)) {
    throw opError('invalid_params', `Invalid target source "${sourceId}".`, 'Pass a target source id after --to using lowercase letters, digits, dashes or underscores.');
  }
  if (sourceId === 'default') {
    throw opError('invalid_params', 'Team skill sharing cannot target source "default" so the default memory source stays untouched.', 'Pass a dedicated shared skills source id after --to (for example --to team-skills).');
  }
  if (!existsSync(join(skillDir, 'SKILL.md'))) {
    throw opError('skill_check_failed', `No SKILL.md at ${skillDir}.`, 'Pass a skill name or folder containing SKILL.md.');
  }
  let selectedPack = opts.packId?.trim();
  if (selectedPack && !SKILL_SOURCE_ID_RE.test(selectedPack)) {
    throw opError('invalid_params', `Invalid pack id "${selectedPack}".`, 'Use lowercase letters, digits, dashes or underscores.');
  }

  // 1. G8 known-names fetch: fail closed if unavailable; read bytes once so scanned bytes === packaged bytes (no TOCTOU).
  const g8 = await fetchKnownNamesFromBrain(opts);
  let targetIncarnation: string | undefined;
  if (g8.ok) {
    const preCheckClient = openSkillBrain(opts);
    try {
      if (preCheckClient.mode === 'local_host') {
        const env = opts.env ?? process.env;
        const readOnlyPreview = opts.dryRun === true || !opts.yes;
        const resident = !opts.engine && readOnlyPreview ? await persistenceResidentOwner(preCheckClient.config) : null;
        if (resident) {
          const configuredPersonal = readSkillFollowConfig(resolverHome(env)).source;
          if (sourceId === PERSONAL_SKILLS_SOURCE_DEFAULT || (configuredPersonal && sourceId === configuredPersonal)) {
            throw opError(
              'invalid_params',
              `Target source "${sourceId}" is owner-only; team skill sharing cannot target a personal owner-only skills source.`,
              'Pass a shared team skills source id after --to, or use gbrain skills personal-source / follow-dir for personal skills.',
            );
          }
        } else {
          const eng = await preCheckClient.localEngine();
          if (await sourceIsOwnerOnly(eng, sourceId)) {
            throw opError(
              'invalid_params',
              `Target source "${sourceId}" is owner-only; team skill sharing cannot target a personal owner-only skills source.`,
              'Pass a shared team skills source id after --to, or use gbrain skills personal-source / follow-dir for personal skills.',
            );
          }
          if (!readOnlyPreview || !selectedPack) {
            const [target] = await eng.executeRaw<{ incarnation: string; pack_id: string | null }>(
              `SELECT s.incarnation, p.pack_id FROM sources s
                 LEFT JOIN shared_skill_packs p ON p.source_id=s.id AND p.source_incarnation=s.incarnation
                 WHERE s.id=$1 AND NOT s.archived LIMIT 1`,
              [sourceId],
            );
            targetIncarnation = target?.incarnation;
            selectedPack ||= target?.pack_id || SHARE_PACK_ID_DEFAULT;
          }
        }
      }
    } finally {
      await preCheckClient.close();
    }
  }
  const checked = await checkSkillBytes(skillDir, {
    target: 'shared',
    live: true,
    harness: opts.harness ?? null,
    env: opts.env ?? process.env,
    knownNames: g8.ok ? g8.people : undefined,
  });
  const check = checked.result;

  const nameHits = check.privacy.name_hits ?? [];
  const lintErrors = check.lint.filter(l => l.level === 'error');
  const blocked = check.verdict === 'fail'
    || check.privacy.names_source !== 'g8'
    || nameHits.length > 0
    || check.privacy.secrets.length > 0
    || lintErrors.length > 0
    || !check.name;

  if (blocked) {
    const parts: string[] = [];
    if (check.privacy.names_source !== 'g8') parts.push(`G8 known_names unavailable (${g8.ok ? 'unavailable' : g8.message})`);
    if (nameHits.length) parts.push(`${nameHits.length} known-person name hit(s): ${nameHits.slice(0, 5).map(h => `${h.file}:${h.line} (${h.slug})`).join(', ')}`);
    if (check.privacy.secrets.length) parts.push(`${check.privacy.secrets.length} secret hit(s)`);
    for (const issue of lintErrors) parts.push(issue.message);
    const err = opError(
      'skill_check_failed',
      `Share refused for "${check.name ?? skillDir}": ${parts.join('; ')}.`,
      'Scrub all secrets and known person names, fix lint errors, ensure the brain is reachable for G8 known_names, and rerun --dry-run.',
    );
    throw new ShareStructuredError(err, {
      check,
      names_source: check.privacy.names_source,
      name_hits: nameHits,
      secrets: check.privacy.secrets,
    });
  }

  // 2. Build exact outbound bundle directly from the scanned bytes (zero TOCTOU between scrub and package).
  const modes = new Map<string, number>();
  for (const f of check.inventory) {
    try { modes.set(f.path, statSync(join(skillDir, f.path)).mode & 0o777); } catch { /* ignore */ }
  }
  const skillName = check.name!;
  const bundle = buildPutSkillFiles(skillName, check.inventory, checked.contents, { modes, audience: ['readers'] });
  const invHash = computeProposalInventoryHash(bundle.file_hashes);
  const outboundFiles: ShareOutboundFile[] = bundle.files.map(f => {
    const buf = fileBufferFromInput(f);
    return {
      path: f.path,
      bytes: buf.length,
      sha256: bundle.file_hashes[f.path]!,
      file_class: f.file_class,
      media_type: f.media_type ?? 'application/octet-stream',
    };
  });

  const preview: SharePreviewResult = {
    dry_run: opts.dryRun === true,
    skill_name: skillName,
    source_id: sourceId,
    pack_id: selectedPack || SHARE_PACK_ID_DEFAULT,
    inventory_sha256: invHash,
    total_bytes: bundle.total_bytes,
    file_count: outboundFiles.length,
    file_classes: bundle.file_classes,
    outbound_files: outboundFiles,
    file_hashes: bundle.file_hashes,
    scrub: {
      verdict: 'pass',
      names_source: 'g8',
      known_names_digest: g8.ok ? g8.digest : '',
      name_hits: 0,
      secret_hits: 0,
    },
    check,
  };

  if (opts.dryRun) {
    return { status: 'preview', preview };
  }

  // uc11: without --yes, exit 3 (confirmation_required) with the exact outbound payload.
  if (!opts.yes) {
    const target = `source "${sourceId}"` + (selectedPack ? ` (pack: ${selectedPack})` : '');
    const err = opError(
      'confirmation_required',
      `Sharing "${skillName}" to ${target} requires explicit confirmation. Nothing was proposed or published.`,
      `Outbound bundle: ${outboundFiles.length} file(s), ${bundle.total_bytes} bytes, inventory hash ${invHash.slice(0, 12)}, G8 names + secrets scrub passed. Approve to create a non-publishing proposal for publisher review.`,
      {
        fix: {
          ask_user: true,
          argv: ['gbrain', 'skills', 'share', skillName, '--to', sourceId, ...(selectedPack ? ['--pack', selectedPack] : []), '--yes'],
          consent: ['egress'],
          actor: 'user',
          requires_exclusive: false,
          why: `Creates a non-publishing share proposal for "${skillName}" targeting ${target} bound to hash ${invHash.slice(0, 12)}.`,
          user_message: `Create a share proposal for "${skillName}" (${outboundFiles.length} file(s), ${bundle.total_bytes} bytes, hash ${invHash.slice(0, 12)}) to ${target}?`,
        },
      },
    );
    throw new ShareStructuredError(err, { outbound: preview });
  }

  // d13, d25: create durable NON-PUBLISHING ShareProposal artifact bound to immutable hashes.
  const client = openSkillBrain(opts);
  try {
    const engine = await client.localEngine();
    const proposal: ShareProposal = {
      version: 1,
      proposal_id: randomUUID(),
      status: 'proposed',
      created_at: new Date().toISOString(),
      skill_name: skillName,
      source_id: sourceId,
      ...(targetIncarnation ? { target_source_incarnation: targetIncarnation } : {}),
      pack_id: preview.pack_id,
      description: bundle.description || `Shared skill ${skillName}`,
      triggers: bundle.triggers,
      file_classes: bundle.file_classes,
      total_bytes: bundle.total_bytes,
      inventory_sha256: invHash,
      file_hashes: bundle.file_hashes,
      outbound_files: outboundFiles,
      scrub: preview.scrub,
      files: bundle.files,
    };
    await saveProposal(engine, proposal);
    return { status: 'proposed', preview, proposal };
  } finally {
    await client.close();
  }
}

export async function listShareProposals(
  opts: OpenSkillBrainOptions & { source?: string; status?: ShareProposalStatus } = {},
): Promise<Array<Omit<ShareProposal, 'files'>>> {
  const client = openSkillBrain(opts);
  try {
    const engine = await client.localEngine();
    const rows = await engine.executeRaw<{ key: string; value: string }>(
      'SELECT key, value FROM config WHERE key LIKE $1 ORDER BY key',
      [SHARE_PROPOSAL_KEY_PREFIX + '%'],
    );
    const out: Array<Omit<ShareProposal, 'files'>> = [];
    for (const row of rows) {
      try {
        const p = JSON.parse(row.value) as ShareProposal;
        if (p?.version !== 1) continue;
        if (opts.source && p.source_id !== opts.source) continue;
        if (opts.status && p.status !== opts.status) continue;
        const { files: _files, ...summary } = p;
        out.push(summary);
      } catch { /* skip malformed */ }
    }
    return out.sort((a, b) => b.created_at.localeCompare(a.created_at));
  } finally {
    await client.close();
  }
}

export async function showShareProposal(
  proposalId: string,
  opts: OpenSkillBrainOptions = {},
): Promise<Omit<ShareProposal, 'files'> & { hashes_verified: boolean; verification_error?: string }> {
  const client = openSkillBrain(opts);
  try {
    const engine = await client.localEngine();
    const proposal = await readProposal(engine, proposalId);
    if (!proposal) {
      throw opError('skill_proposal_not_found', `No share proposal found with id "${proposalId}".`, 'List proposals with gbrain skills share --list --json.');
    }
    const check = verifyProposalHashes(proposal);
    const { files: _files, ...summary } = proposal;
    return {
      ...summary,
      hashes_verified: check.ok,
      ...(!check.ok ? { verification_error: check.reason } : {}),
    };
  } finally {
    await client.close();
  }
}

export async function approveShareProposal(
  proposalId: string,
  opts: OpenSkillBrainOptions & { expectHash?: string; yes?: boolean } = {},
) {
  const client = openSkillBrain(opts);
  try {
    const engine = await client.localEngine();
    const proposal = await readProposal(engine, proposalId);
    if (!proposal) {
      throw opError('skill_proposal_not_found', `No share proposal found with id "${proposalId}".`, 'List proposals with gbrain skills share --list --json.');
    }
    let retryPendingRequestId: string | null = null;
    if (proposal.status === 'pending') {
      if (proposal.write_request_id) {
        const checkCtx = await client.localContext(proposal.source_id);
        const pending = await inspectPendingWriteRequest(engine, checkCtx, proposal.write_request_id);
        if (pending.kind === 'committed') {
          const reconciled = await mutateProposalTx(engine, proposalId, current => {
            if (current && current.status === 'published') return { result: current };
            if (!current || current.status !== 'pending' || current.write_request_id !== proposal.write_request_id) {
              return { result: current ?? proposal };
            }
            const next: ShareProposal = {
              ...current,
              status: 'published',
              decided_at: new Date().toISOString(),
              ...(pending.revision ? { published_revision: pending.revision } : {}),
            };
            return { next, result: next };
          });
          return {
            proposal_id: reconciled.proposal_id,
            status: reconciled.status,
            skill_name: reconciled.skill_name,
            source_id: reconciled.source_id,
            pack_id: reconciled.pack_id,
            inventory_sha256: reconciled.inventory_sha256,
            ...(reconciled.published_revision ? { revision: reconciled.published_revision } : {}),
            write_request_id: reconciled.write_request_id,
            default_untouched: true,
          };
        }
        if (pending.kind === 'in_flight' || (pending.kind === 'missing' && isClaimLeaseActive(proposal))) {
          return {
            proposal_id: proposal.proposal_id,
            status: 'pending' as const,
            skill_name: proposal.skill_name,
            source_id: proposal.source_id,
            pack_id: proposal.pack_id,
            inventory_sha256: proposal.inventory_sha256,
            write_request_id: proposal.write_request_id,
            default_untouched: true,
          };
        }
        // Terminal failed/cancelled write request or crashed claim before admission (missing row): allow re-approve.
        retryPendingRequestId = proposal.write_request_id;
      } else {
        retryPendingRequestId = '';
      }
    } else if (proposal.status !== 'proposed') {
      throw opError(
        'skill_proposal_not_found',
        `Share proposal "${proposalId}" is already ${proposal.status}; nothing was changed.`,
        'Only proposals in status "proposed" (or failed pending writes) can be approved.',
      );
    }
    if (proposal.source_id === 'default' || await sourceIsOwnerOnly(engine, proposal.source_id)) {
      throw opError(
        'invalid_params',
        `Share proposal "${proposalId}" targets disallowed source "${proposal.source_id}".`,
        'Reject this proposal and create a new one targeting a shared team skills source.',
      );
    }

    // d13, d25: strictly verify stored bytes against previewed immutable hashes.
    const verified = verifyProposalHashes(proposal);
    if (!verified.ok) {
      throw opError(
        'local_conflict',
        `Share proposal "${proposalId}" failed immutable hash verification: ${verified.reason}. Nothing was published.`,
        'Reject this proposal and create a fresh one from the reviewed skill folder.',
      );
    }
    if (opts.expectHash && opts.expectHash.trim().toLowerCase() !== proposal.inventory_sha256) {
      throw opError(
        'revision_conflict',
        `Expected hash ${opts.expectHash} does not match proposal "${proposalId}" hash ${proposal.inventory_sha256}. Nothing was published.`,
        `Inspect the proposal with gbrain skills share --show ${proposalId} --json before approving.`,
      );
    }
    // Re-run live G8 known_names + secrets scrub against current brain state before publishing.
    await rescanProposalAtApprove(proposal, engine, opts);

    if (!opts.yes) {
      const err = opError(
        'confirmation_required',
        `Approving share proposal "${proposalId}" publishes "${proposal.skill_name}" into source "${proposal.source_id}" (hash ${proposal.inventory_sha256.slice(0, 12)}). Approval is required before publishing.`,
        'Approval writes the reviewed skill bundle to the target shared skills source.',
        {
          fix: {
            ask_user: true,
            argv: ['gbrain', 'skills', 'share', '--approve', proposalId, '--expect-hash', proposal.inventory_sha256, '--yes'],
            consent: ['egress'],
            actor: 'user',
            requires_exclusive: false,
            why: `Publishes reviewed proposal "${proposalId}" bound to hash ${proposal.inventory_sha256.slice(0, 12)}.`,
            user_message: `Publish reviewed skill "${proposal.skill_name}" (hash ${proposal.inventory_sha256.slice(0, 12)}) to source "${proposal.source_id}"?`,
          },
        },
      );
      throw new ShareStructuredError(err, {
        proposal: {
          proposal_id: proposal.proposal_id,
          skill_name: proposal.skill_name,
          source_id: proposal.source_id,
          pack_id: proposal.pack_id,
          inventory_sha256: proposal.inventory_sha256,
          file_hashes: proposal.file_hashes,
        },
      });
    }

    const ctx = await client.localContext(proposal.source_id);
    const provisioned = await provisionSkillSource(engine, ctx, {
      sourceId: proposal.source_id,
      name: proposal.source_id,
      ownerOnly: false,
      allowPolicyUpdate: false,
      enableRemotePublish: false,
      initialClasses: proposal.file_classes,
      initialAllowFollow: false,
      env: opts.env ?? process.env,
    });
    if (proposal.target_source_incarnation && proposal.target_source_incarnation !== provisioned.source_incarnation) {
      throw opError(
        'source_changed',
        `Target source "${proposal.source_id}" changed incarnation since proposal "${proposalId}" was created. Nothing was published.`,
        'Reject this proposal and create a fresh one against the current target source.',
      );
    }

    const [existingPack] = await engine.executeRaw<{ pack_id: string }>(
      'SELECT pack_id FROM shared_skill_packs WHERE source_id=$1 AND source_incarnation=$2::uuid',
      [proposal.source_id, provisioned.source_incarnation],
    );
    if (existingPack?.pack_id && existingPack.pack_id !== proposal.pack_id) {
      throw opError(
        'local_conflict',
        `Target source "${proposal.source_id}" pack drifted from "${proposal.pack_id}" to "${existingPack.pack_id}" since proposal "${proposalId}" was created. Nothing was published.`,
        'Reject this proposal and create a fresh one targeting the current pack.',
      );
    }
    const packId = proposal.pack_id;

    const [head] = await engine.executeRaw<{ revision: string }>(
      'SELECT revision FROM shared_skill_heads WHERE source_id=$1 AND source_incarnation=$2::uuid AND pack_id=$3 AND name=$4',
      [proposal.source_id, provisioned.source_incarnation, packId, proposal.skill_name],
    );

    // Atomically claim the proposal under FOR UPDATE with a bounded lease before submitting the mutation so concurrent --approve/--reject calls cannot race.
    const requestId = randomUUID();
    const priorSnapshot = await mutateProposalTx(engine, proposalId, current => {
      const canClaim = Boolean(
        current && (
          (retryPendingRequestId === null && current.status === 'proposed') ||
          (retryPendingRequestId !== null && current.status === 'pending' && (current.write_request_id ?? '') === retryPendingRequestId)
        ),
      );
      if (!canClaim || !current) {
        throw opError(
          'skill_proposal_not_found',
          `Share proposal "${proposalId}" is already ${current?.status ?? 'missing'}; nothing was published.`,
          'Only proposals in status "proposed" (or failed pending writes) can be approved.',
        );
      }
      const claiming: ShareProposal = {
        ...current,
        status: 'pending',
        write_request_id: requestId,
        decided_at: new Date().toISOString(),
        claim_expires_at: new Date(Date.now() + CLAIM_LEASE_MS).toISOString(),
      };
      return { next: claiming, result: current };
    });

    let res: { state?: string; revision?: string; request_id?: string };
    try {
      res = await submitSharedSkillMutation(
        { ...ctx, sourceId: proposal.source_id },
        'put_skill',
        {
          request_id: requestId,
          expected_revision: head?.revision ?? null,
          source_id: proposal.source_id,
          source_incarnation: provisioned.source_incarnation,
          pack_id: packId,
          name: proposal.skill_name,
          description: proposal.description,
          triggers: proposal.triggers,
          files: proposal.files,
        },
      ) as { state?: string; revision?: string; request_id?: string };
    } catch (err) {
      // Admitted-but-pending writes stay status='pending' bound to their write_request_id (never reverted to proposed).
      if (err instanceof OperationError && err.code === 'write_pending') {
        const effectiveReqId = err.writeRequest?.request_id ?? requestId;
        await mutateProposalTx(engine, proposalId, current => {
          if (!current || current.status !== 'pending' || current.write_request_id !== requestId) return { result: null };
          const { claim_expires_at: _exp, ...rest } = current;
          return { next: { ...rest, pack_id: packId, write_request_id: effectiveReqId }, result: null };
        }).catch(() => {});
        return {
          proposal_id: proposal.proposal_id,
          status: 'pending' as const,
          skill_name: proposal.skill_name,
          source_id: proposal.source_id,
          pack_id: packId,
          inventory_sha256: proposal.inventory_sha256,
          write_request_id: effectiveReqId,
          default_untouched: true,
        };
      }
      // Check persistence_requests before reverting: only restore prior state if positively NOT admitted.
      const after = await inspectPendingWriteRequest(engine, ctx, requestId).catch(() => ({ kind: 'in_flight' as const }));
      if (after.kind === 'committed') {
        const reconciled = await mutateProposalTx(engine, proposalId, current => {
          if (!current || current.status !== 'pending' || current.write_request_id !== requestId) return { result: current ?? proposal };
          const next: ShareProposal = {
            ...current,
            pack_id: packId,
            status: 'published',
            decided_at: new Date().toISOString(),
            ...(after.revision ? { published_revision: after.revision } : {}),
            write_request_id: requestId,
          };
          return { next, result: next };
        });
        return {
          proposal_id: reconciled.proposal_id,
          status: reconciled.status,
          skill_name: reconciled.skill_name,
          source_id: reconciled.source_id,
          pack_id: reconciled.pack_id,
          inventory_sha256: reconciled.inventory_sha256,
          ...(reconciled.published_revision ? { revision: reconciled.published_revision } : {}),
          write_request_id: reconciled.write_request_id,
          default_untouched: true,
        };
      }
      if (after.kind === 'missing') {
        // Conditional rollback under FOR UPDATE so we never clobber a concurrent winner.
        await mutateProposalTx(engine, proposalId, current => {
          if (!current || current.status !== 'pending' || current.write_request_id !== requestId) return { result: null };
          return { next: priorSnapshot, result: null };
        }).catch(() => {});
      }
      throw err;
    }

    const isCommitted = res.state === 'committed' || typeof res.revision === 'string';
    const nextStatus: ShareProposalStatus = isCommitted ? 'published' : 'pending';
    const finalReqId = res.request_id ?? requestId;
    const updated = await mutateProposalTx(engine, proposalId, current => {
      const { claim_expires_at: _exp, ...base } = current ?? proposal;
      const next: ShareProposal = {
        ...base,
        pack_id: packId,
        status: nextStatus,
        decided_at: new Date().toISOString(),
        ...(res.revision ? { published_revision: res.revision } : {}),
        write_request_id: finalReqId,
      };
      if (current && (current.status !== 'pending' || current.write_request_id !== requestId)) {
        return { result: current };
      }
      return { next, result: next };
    });

    return {
      proposal_id: updated.proposal_id,
      status: updated.status,
      skill_name: updated.skill_name,
      source_id: updated.source_id,
      pack_id: updated.pack_id,
      inventory_sha256: updated.inventory_sha256,
      ...(updated.published_revision ? { revision: updated.published_revision } : {}),
      ...(updated.write_request_id ? { request_id: updated.write_request_id } : {}),
      default_untouched: true,
    };
  } finally {
    await client.close();
  }
}

export async function rejectShareProposal(
  proposalId: string,
  opts: OpenSkillBrainOptions & { reason?: string } = {},
) {
  const client = openSkillBrain(opts);
  try {
    const engine = await client.localEngine();
    const proposal = await readProposal(engine, proposalId);
    if (!proposal) {
      throw opError('skill_proposal_not_found', `No share proposal found with id "${proposalId}".`, 'List proposals with gbrain skills share --list --json.');
    }
    let rejectPendingRequestId: string | null = null;
    if (proposal.status === 'pending') {
      if (proposal.write_request_id) {
        const checkCtx = await client.localContext(proposal.source_id);
        const pending = await inspectPendingWriteRequest(engine, checkCtx, proposal.write_request_id);
        if (pending.kind === 'committed' || pending.kind === 'in_flight' || (pending.kind === 'missing' && isClaimLeaseActive(proposal))) {
          throw opError(
            'skill_proposal_not_found',
            `Share proposal "${proposalId}" has a ${pending.kind === 'committed' ? 'committed' : 'pending in-flight'} write request; nothing was changed.`,
            pending.kind === 'committed'
              ? 'Run gbrain skills share --approve to reconcile its published status.'
              : 'Wait for the in-flight write request to settle before approving or rejecting.',
          );
        }
        rejectPendingRequestId = proposal.write_request_id;
      } else {
        rejectPendingRequestId = '';
      }
    } else if (proposal.status !== 'proposed') {
      throw opError(
        'skill_proposal_not_found',
        `Share proposal "${proposalId}" is already ${proposal.status}; nothing was changed.`,
        'Only proposals in status "proposed" (or failed pending writes) can be rejected.',
      );
    }
    const reason = opts.reason?.trim() || 'rejected by publisher';
    const updated = await mutateProposalTx(engine, proposalId, current => {
      const canReject = Boolean(
        current && (
          (rejectPendingRequestId === null && current.status === 'proposed') ||
          (rejectPendingRequestId !== null && current.status === 'pending' && (current.write_request_id ?? '') === rejectPendingRequestId)
        ),
      );
      if (!canReject || !current) {
        throw opError(
          'skill_proposal_not_found',
          `Share proposal "${proposalId}" is already ${current?.status ?? 'missing'}; nothing was changed.`,
          'Only proposals in status "proposed" (or failed pending writes) can be rejected.',
        );
      }
      const next: ShareProposal = {
        ...current,
        status: 'rejected',
        decided_at: new Date().toISOString(),
        decision_reason: reason,
      };
      return { next, result: next };
    });
    return {
      proposal_id: updated.proposal_id,
      status: updated.status,
      skill_name: updated.skill_name,
      source_id: updated.source_id,
      decision_reason: updated.decision_reason,
    };
  } finally {
    await client.close();
  }
}
