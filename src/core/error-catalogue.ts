/**
 * Error catalogue for coded refusals (fix wave 5, DX-O2 / ENG-O12).
 *
 * One entry per refusal: the stable wire `code` and the docs anchor that
 * explains it. Every entry's anchor must exist in its guide; the doc test
 * (`test/error-catalogue.test.ts`) resolves each `docs` against the Markdown
 * headings and `<a id>` tags, so a renamed heading fails CI instead of
 * leaving a dead link in an error.
 *
 * Wire mapping: an `OperationError` carries the hint as `suggestion` and the
 * anchor as `docs` (its `toJSON()` serializes both for CLI `--json` and MCP);
 * a CLI-only refusal may use a `StructuredError`, which names them `hint` and
 * `docs_url`. `/ingest` renders an `OperationError` as
 * `{ error, message, hint, docs_url }`.
 *
 * Entries are keyed by name, not code, so one code can carry two anchors:
 * `legacy_job_authority` keeps the existing `permission_denied` code and adds
 * its own anchor. Add a refusal by adding one entry and its doc heading.
 */
import { OperationError } from './ops/contract.ts';
import { StructuredAgentError, buildError } from './errors.ts';
import { CODES, type CodeEntry, type RegistryCode } from './error-registry.ts';
import type { ErrorClass } from './agent-output.ts';

export { CODES, type CodeEntry, type RegistryCode } from './error-registry.ts';

export interface CatalogueEntry {
  /** Stable machine-readable code on the wire. */
  code: string;
  /** Repository-relative docs pointer, `docs/guides/<guide>.md#<anchor>`. */
  docs: string;
}

export const ERROR_CATALOGUE = {
  extraction_retry_paused: { code: 'extraction_retry_paused', docs: 'docs/guides/write-refusals.md#extraction_retry_paused' },
  // GBRA-218 per-member read access: member ids, credential bindings and local --as.
  access_member_invalid: { code: 'access_member_invalid', docs: 'docs/guides/write-refusals.md#access_member_invalid' },
  access_member_id_retired: { code: 'access_member_id_retired', docs: 'docs/guides/write-refusals.md#access_member_id_retired' },
  access_member_disabled: { code: 'access_member_disabled', docs: 'docs/guides/write-refusals.md#access_member_disabled' },
  access_identity_unavailable: { code: 'access_identity_unavailable', docs: 'docs/guides/write-refusals.md#access_identity_unavailable' },
  // GBRA-231 shared agents: the audience a harness asserts (X-Gbrain-On-Behalf-Of, _meta.on_behalf_of).
  on_behalf_of_invalid_audience: { code: 'on_behalf_of_invalid_audience', docs: 'docs/guides/write-refusals.md#on_behalf_of_invalid_audience' },
  on_behalf_of_unknown_member: { code: 'on_behalf_of_unknown_member', docs: 'docs/guides/write-refusals.md#on_behalf_of_unknown_member' },
  on_behalf_of_not_permitted: { code: 'on_behalf_of_not_permitted', docs: 'docs/guides/write-refusals.md#on_behalf_of_not_permitted' },
  on_behalf_of_in_arguments: { code: 'on_behalf_of_in_arguments', docs: 'docs/guides/write-refusals.md#on_behalf_of_in_arguments' },
  // GBRA-504 guest sources: writer list, create-only guest pages, attribution, frontmatter and readers.
  source_writer_restricted: { code: 'source_writer_restricted', docs: 'docs/guides/write-refusals.md#source_writer_restricted' },
  guest_page_immutable: { code: 'guest_page_immutable', docs: 'docs/guides/write-refusals.md#guest_page_immutable' },
  guest_page_promoted: { code: 'guest_page_promoted', docs: 'docs/guides/write-refusals.md#guest_page_promoted' },
  guest_attribution_missing: { code: 'guest_attribution_missing', docs: 'docs/guides/write-refusals.md#guest_attribution_missing' },
  guest_frontmatter_refused: { code: 'guest_frontmatter_refused', docs: 'docs/guides/write-refusals.md#guest_frontmatter_refused' },
  guest_readers_invalid: { code: 'guest_readers_invalid', docs: 'docs/guides/write-refusals.md#guest_readers_invalid' },
  guest_promotion_owner_only: { code: 'guest_promotion_owner_only', docs: 'docs/guides/write-refusals.md#guest_promotion_owner_only' },
  guest_mark_immutable: { code: 'guest_mark_immutable', docs: 'docs/guides/write-refusals.md#guest_mark_immutable' },
  guest_source_database_only: { code: 'guest_source_database_only', docs: 'docs/guides/write-refusals.md#guest_source_database_only' },
  // GST-363: a brain that serves several people knows who is asking (remote reads, credential creation).
  requester_scope_required: { code: 'requester_scope_required', docs: 'docs/guides/write-refusals.md#requester_scope_required' },
  credential_scope_required: { code: 'credential_scope_required', docs: 'docs/guides/write-refusals.md#credential_scope_required' },
  requester_scope_unknown: { code: 'requester_scope_unknown', docs: 'docs/guides/write-refusals.md#requester_scope_unknown' },
  // GST-359 C1 attested actor: the person a trusted system names (x-qm-actor) on a credential holding the attest right.
  actor_not_attested: { code: 'actor_not_attested', docs: 'docs/guides/write-refusals.md#actor_not_attested' },
  actor_unlinked: { code: 'actor_unlinked', docs: 'docs/guides/write-refusals.md#actor_unlinked' },
  // GBRA-218 (A2) folder rules: invalid rules and policy files, pending narrowing.
  access_rule_invalid: { code: 'access_rule_invalid', docs: 'docs/guides/write-refusals.md#access_rule_invalid' },
  access_policy_invalid: { code: 'access_policy_invalid', docs: 'docs/guides/write-refusals.md#access_policy_invalid' },
  access_policy_pending: { code: 'access_policy_pending', docs: 'docs/guides/write-refusals.md#access_policy_pending' },
  // W2 page-at-time: recorded-time reads (`known_as_of`).
  coverage_from: { code: 'coverage_from', docs: 'docs/guides/repair.md#coverage-from' },
  coverage_gap: { code: 'coverage_gap', docs: 'docs/guides/repair.md#coverage-gap' },
  clock_mismatch: { code: 'clock_mismatch', docs: 'docs/guides/repair.md#clock-mismatch' },
  known_as_of_unproven: { code: 'known_as_of_unproven', docs: 'docs/guides/repair.md#known-as-of-unproven' },
  legacy_jobs_active: { code: 'legacy_jobs_active', docs: 'docs/guides/repair.md#legacy-jobs-active' },
  // D4 / D2 notice codes (agent-output Notice through the notice ledger).
  grant_blocked_operations: { code: 'grant_blocked_operations', docs: 'docs/guides/repair.md#grant-blocked-operations' },
  hidden_tool_content: { code: 'hidden_tool_content', docs: 'docs/guides/repair.md#hidden-tool-content' },
  tool_not_listed: { code: 'tool_not_listed', docs: 'docs/guides/repair.md#tool-not-listed' },
  legacy_job_selection_invalid: { code: 'legacy_job_selection_invalid', docs: 'docs/guides/repair.md#legacy-job-selection-invalid' },
  legacy_job_authority: { code: 'permission_denied', docs: 'docs/guides/repair.md#legacy-job-authority' },
  preview_changed: { code: 'preview_changed', docs: 'docs/guides/repair.md#preview-changed' },
  projection_owner_resident: { code: 'projection_owner_resident', docs: 'docs/guides/repair.md#projection-owner-resident' },
  file_removed_during_scan: { code: 'file_removed_during_scan', docs: 'docs/guides/repair.md#file-removed-during-scan' },
  fix_not_writable: { code: 'fix_not_writable', docs: 'docs/guides/repair.md#fix-not-writable' },
  page_projection_conflict: { code: 'page_projection_conflict', docs: 'docs/guides/repair.md#page-projection-conflict' },
  explicit_kind_required: { code: 'explicit_kind_required', docs: 'docs/guides/repair.md#explicit-only-repair-kinds' },
  repair_kind_unavailable: { code: 'unavailable', docs: 'docs/guides/repair.md#explicit-only-repair-kinds' },
  // #6650: gbrain repair stuck-recovery resolves page recovery records only; a shared-skill bundle record is refused.
  recovery_bundle_unsupported: { code: 'recovery_bundle_unsupported', docs: 'docs/guides/repair.md#recovery-bundle-unsupported' },
  // #6650: a (request state, --keep) pair stuck-recovery cannot make safe: a terminal request, or a choice the record cannot support.
  recovery_choice_refused: { code: 'recovery_choice_refused', docs: 'docs/guides/repair.md#recovery-choice-refused' },
  // #6650: a withdrawal-mirror effect recovery only finishes forward, so stuck-recovery lists it as refused.
  recovery_effect_unsupported: { code: 'recovery_effect_unsupported', docs: 'docs/guides/repair.md#recovery-effect-unsupported' },
  // LPH (d): a recovery record a newer gbrain wrote is refused unread; a segmented mirror waits for older writers.
  recovery_version_unsupported: { code: 'recovery_version_unsupported', docs: 'docs/guides/write-refusals.md#recovery_version_unsupported' },
  segmented_mirror_writer_gate: { code: 'segmented_mirror_writer_gate', docs: 'docs/guides/write-refusals.md#segmented_mirror_writer_gate' },
  colon_slug_windows_write_through: { code: 'colon_slug_windows_write_through', docs: 'docs/guides/write-refusals.md#colon_slug_windows_write_through' },
  embedding_auth_failed: { code: 'embedding_auth_failed', docs: 'docs/guides/write-refusals.md#embedding_auth_failed' },
  activation_source_path_missing: { code: 'source_changed', docs: 'docs/guides/write-refusals.md#activation_source_path_missing' },
  facts_absorb_write_refused: { code: 'facts_absorb_write_refused', docs: 'docs/guides/write-refusals.md#facts_absorb_write_refused' },
  source_checkout_missing: { code: 'recovery_required', docs: 'docs/guides/write-refusals.md#source_checkout_missing' },
  managed_pull_skipped: { code: 'managed_pull_skipped', docs: 'docs/guides/write-refusals.md#managed_pull_skipped' },
  // #6696 C2: --skip-failed / --include-gitignored on a managed source, refused at parse and before delegation.
  managed_sync_flag_refused: { code: 'managed_sync_flag_refused', docs: 'docs/guides/write-refusals.md#managed_sync_flag_refused' },
  no_pricing: { code: 'no_pricing', docs: 'docs/guides/write-refusals.md#no_pricing' },
  timeline_comment_markup: { code: 'timeline_comment_markup', docs: 'docs/guides/repair.md#timeline-comments' },
  timeline_rows_would_be_removed: { code: 'timeline_rows_would_be_removed', docs: 'docs/guides/write-refusals.md#timeline_rows_would_be_removed' },
  // GBRA-218: a remote write's frontmatter readable_by is malformed, drops the field, or locks the writer out.
  readable_by_invalid: { code: 'readable_by_invalid', docs: 'docs/guides/write-refusals.md#readable_by_invalid' },
  reconcile_private_facts: { code: 'permission_denied', docs: 'docs/guides/write-refusals.md#reconcile-private-facts' },
  maintenance_backpressure: { code: 'maintenance_backpressure', docs: 'docs/guides/write-refusals.md#maintenance_backpressure' },
  // #6696: cumulative write caps (A5 background pause, A6 refusal at the cap, A7 bulk-run preflight).
  write_capacity_backpressure: { code: 'write_capacity_backpressure', docs: 'docs/guides/write-refusals.md#write_capacity_backpressure' },
  write_quota_exhausted: { code: 'write_quota_exhausted', docs: 'docs/guides/write-refusals.md#write_quota_exhausted' },
  write_quota_insufficient: { code: 'write_quota_insufficient', docs: 'docs/guides/write-refusals.md#write_quota_insufficient' },
  write_capacity_low: { code: 'write_capacity_low', docs: 'docs/guides/write-refusals.md#write_capacity_low' },
  // F0 `gbrain sources refresh` (worktree-wide coordinated ff-only refresh).
  refresh_not_managed: { code: 'refresh_not_managed', docs: 'docs/guides/write-refusals.md#refresh_not_managed' },
  refresh_not_owner: { code: 'refresh_not_owner', docs: 'docs/guides/write-refusals.md#refresh_not_owner' },
  refresh_no_upstream: { code: 'refresh_no_upstream', docs: 'docs/guides/write-refusals.md#refresh_no_upstream' },
  fetch_failed: { code: 'fetch_failed', docs: 'docs/guides/write-refusals.md#fetch_failed' },
  refresh_diverged: { code: 'refresh_diverged', docs: 'docs/guides/write-refusals.md#refresh_diverged' },
  refresh_dirty: { code: 'refresh_dirty', docs: 'docs/guides/write-refusals.md#refresh_dirty' },
  sync_in_progress: { code: 'sync_in_progress', docs: 'docs/guides/write-refusals.md#sync_in_progress' },
  refresh_in_progress: { code: 'refresh_in_progress', docs: 'docs/guides/write-refusals.md#refresh_in_progress' },
  refresh_drain_timeout: { code: 'refresh_drain_timeout', docs: 'docs/guides/write-refusals.md#refresh_drain_timeout' },
  refresh_lock_timeout: { code: 'refresh_lock_timeout', docs: 'docs/guides/write-refusals.md#refresh_lock_timeout' },
  refresh_sync_timeout: { code: 'refresh_sync_timeout', docs: 'docs/guides/write-refusals.md#refresh_sync_timeout' },
  refresh_source_changed: { code: 'refresh_source_changed', docs: 'docs/guides/write-refusals.md#refresh_source_changed' },
  refresh_recovery_required: { code: 'refresh_recovery_required', docs: 'docs/guides/write-refusals.md#refresh_recovery_required' },
  worktree_refreshing: { code: 'worktree_refreshing', docs: 'docs/guides/write-refusals.md#worktree_refreshing' },
  // #5984 managed sync drain stop reasons (src/core/persistence/sync-drain.ts).
  sync_drain_deadline: { code: 'writer_pending', docs: 'docs/guides/write-refusals.md#drain-stopped-at-its-deadline' },
  sync_drain_stalled: { code: 'drain_stalled', docs: 'docs/guides/write-refusals.md#drain-stalled' },
  sync_drain_database_contention: { code: 'database_contention', docs: 'docs/guides/write-refusals.md#drain-database-contention' },
  sync_drain_writer_blocked: { code: 'recovery_required', docs: 'docs/guides/write-refusals.md#drain-writer-blocked' },
  sync_drain_blocked_by_failures: { code: 'blocked_by_failures', docs: 'docs/guides/write-refusals.md#drain-blocked-by-a-failed-page' },
  sync_drain_preparation_abandoned: { code: 'preparation_abandoned', docs: 'docs/guides/write-refusals.md#drain-preparation-abandoned' },
  sync_drain_preparation_systemic: { code: 'preparation_systemic', docs: 'docs/guides/write-refusals.md#preparation_systemic' },
  sync_drain_write_capacity: { code: 'queue_capacity', docs: 'docs/guides/write-refusals.md#drain-write-capacity' },
  sync_drain_connection_lost: { code: 'connection_lost', docs: 'docs/guides/write-refusals.md#drain-connection-lost' },
  sync_drain_capacity_paused: { code: 'capacity_paused', docs: 'docs/guides/write-refusals.md#drain-capacity-paused' },
  sync_drain_head_blocked: { code: 'drain_stalled', docs: 'docs/guides/write-refusals.md#head-blocked' },
  sync_drain_lease_held: { code: 'sync_drain_lease_held', docs: 'docs/guides/write-refusals.md#sync_drain_lease_held' },
  // #6712 PR 4b: the live pass's stops (design v3.2 §9).
  sync_drain_not_converged: { code: 'not_converged', docs: 'docs/guides/write-refusals.md#drain-not-converged' },
  sync_drain_admission_paused: { code: 'admission_paused', docs: 'docs/guides/write-refusals.md#drain-admission-paused' },
  sync_drain_grant_scope: { code: 'grant_scope', docs: 'docs/guides/write-refusals.md#drain-grant-scope' },
  sync_drain_reconcile_host_required: { code: 'reconcile_host_required', docs: 'docs/guides/write-refusals.md#drain-reconcile-host-required' },
  sync_drain_reconcile_read_incomplete: { code: 'reconcile_read_incomplete', docs: 'docs/guides/write-refusals.md#drain-reconcile-read-incomplete' },
  // D8 `gbrain setup <harness>` (src/commands/setup.ts).
  setup_harness_unsupported: { code: 'setup_harness_unsupported', docs: 'docs/guides/repair.md#setup-harness-unsupported' },
  setup_owner_conflict: { code: 'setup_owner_conflict', docs: 'docs/guides/repair.md#setup-owner-conflict' },
  setup_hosted_connection: { code: 'setup_hosted_connection', docs: 'docs/guides/repair.md#setup-hosted-connection' },
  turn_hook_not_loaded: { code: 'turn_hook_not_loaded', docs: 'docs/guides/repair.md#turn-hook-not-loaded' },
  hook_session_cwd: { code: 'hook_session_cwd', docs: 'docs/guides/repair.md#hook-session-cwd' },
} as const satisfies Record<string, CatalogueEntry>;

export type CatalogueName = keyof typeof ERROR_CATALOGUE;

/** Wire constants shared by the server and the thin client (A2). */
export const WIRE_CODES = {
  insufficient_scope: 'insufficient_scope',
  unknown_tool: 'unknown_tool',
  not_found: 'not_found',
} as const;

/**
 * A scope denial in any of its historical spellings: the server's
 * `insufficient_scope`, the thin client's legacy `missing_scope`, or
 * `permission_denied` whose canonical code or reason says scope.
 */
export function isScopeErrorCode(code: string | undefined, canonical?: string, reason?: string): boolean {
  if (code === 'insufficient_scope' || code === 'missing_scope' || canonical === 'insufficient_scope') return true;
  return code === 'permission_denied' && (reason === 'insufficient_scope' || reason === 'missing_scope');
}

/** Named refusals (one code may carry several anchors). Same table as ERROR_CATALOGUE. */
export const REFUSALS = ERROR_CATALOGUE;

const CLASS_SUGGESTION: Record<ErrorClass, string> = {
  caller: 'Correct the request using the message above, then retry.',
  consent: 'Stop and ask the user; re-run only with the authorization the message names.',
  retryable: 'Wait briefly, then retry the same request (writes: reuse the same request_id).',
  unavailable: 'A required capability is not available on this brain. Run `gbrain doctor --json` to see what is missing.',
  server: 'Server-side failure, not a caller mistake. Run `gbrain doctor --json` on the brain host; if it repeats, report it to the user.',
  host_only: 'Only the brain host\'s operator can resolve this. Tell the user the message and run `gbrain doctor --json` on the brain host.',
};

const REFUSAL_DOCS_BY_CODE: ReadonlyMap<string, string> = new Map(
  Object.entries(ERROR_CATALOGUE).filter(([name, e]) => name === e.code).map(([, e]) => [e.code, e.docs]),
);

/** Legacy wire values that are not themselves registered codes map to their canonical code. */
const CANONICAL_BY_LEGACY: ReadonlyMap<string, string> = new Map(
  Object.entries(CODES as Record<string, CodeEntry>)
    .filter(([, e]) => e.legacy_error !== undefined && !(e.legacy_error in CODES))
    .map(([code, e]) => [e.legacy_error!, code]),
);

export function isRegistryCode(code: string): code is RegistryCode {
  return Object.prototype.hasOwnProperty.call(CODES, code);
}

/** The registry entry with defaults applied (docs anchor, suggestion), or undefined for an unregistered code. */
export function codeEntry(code: string): (CodeEntry & { docs: string; suggestion: string }) | undefined {
  if (!isRegistryCode(code)) return undefined;
  const e = CODES[code] as CodeEntry;
  return {
    ...e,
    docs: e.docs ?? REFUSAL_DOCS_BY_CODE.get(code) ?? `docs/guides/error-codes.md#${code}`,
    suggestion: e.suggestion ?? CLASS_SUGGESTION[e.class],
  };
}

/** Canonical registry code for a wire `error` value (identity unless the value is a frozen legacy alias). */
export function canonicalCodeFor(wire: string): string {
  return CANONICAL_BY_LEGACY.get(wire) ?? wire;
}

function reasonOverride(code: string, reason: string | undefined): { class: ErrorClass; exit?: number } | undefined {
  return reason === undefined || !isRegistryCode(code) ? undefined : (CODES[code] as CodeEntry).reason_overrides?.[reason];
}

/** An unregistered code is a server fault by construction (the AST test keeps that set empty). A reason override replaces the code's class. */
export function codeClass(code: string, reason?: string): ErrorClass {
  return reasonOverride(code, reason)?.class ?? (isRegistryCode(code) ? (CODES[code] as CodeEntry).class : 'server');
}

export function codeRetryable(code: string, reason?: string): boolean {
  if (!isRegistryCode(code)) return false;
  const override = reasonOverride(code, reason);
  if (override) return override.class === 'retryable';
  const e = CODES[code] as CodeEntry;
  return e.retryable ?? e.class === 'retryable';
}

/** CLI exit code for an error code (A3 table): reason override, then entry override, else 1. */
export function exitCodeForCode(code: string, reason?: string): number {
  const override = reasonOverride(code, reason);
  if (override) return override.exit ?? 1;
  return isRegistryCode(code) ? (CODES[code] as CodeEntry).exit ?? 1 : 1;
}

/**
 * An `OperationError` for a catalogue entry. `message` is one sentence; `hint`
 * is the exact command to run next, filled with real values.
 */
export function catalogueError(name: CatalogueName, message: string, hint: string): OperationError {
  const entry = ERROR_CATALOGUE[name];
  return new OperationError(entry.code, message, hint, entry.docs);
}

/** The same refusal as a `StructuredError` envelope, for CLI-only surfaces. */
export function catalogueStructuredError(name: CatalogueName, errorClass: string, message: string, hint: string): StructuredAgentError {
  const entry = ERROR_CATALOGUE[name];
  return new StructuredAgentError(buildError({ class: errorClass, code: entry.code, message, hint, docs_url: entry.docs }));
}
