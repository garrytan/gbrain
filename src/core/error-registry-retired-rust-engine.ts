/**
 * Error codes only the retired first Rust engine returned. No command of this release returns one; they stay listed because the
 * stable release documents them and docs/STABILITY.md keeps a documented code until its deprecation notice has run. To delete this
 * file, first add a deprecations.d record for the codes and wait for its `remove_after` date. Spread into `CODES`.
 */
import type { CodeEntry } from './error-registry.ts';

const RETIRED = {
  summary: 'Returned only by the first Rust engine or its shadow mode, which are retired; no command of this release returns it.',
  why: 'An older gbrain on this machine, or a log it wrote, can still show it.',
  suggestion: 'Run gbrain --version where it appeared. To get the content out of a brain on that engine, follow docs/guides/recover-old-rust-brain.md.',
} as const;

export const RETIRED_RUST_ENGINE_CODES = {
  seed_budget: { class: 'retryable', retryable: true, ...RETIRED },
  seed_interrupted: { class: 'retryable', retryable: true, exit: 130, ...RETIRED },
  seed_connection_lost: { class: 'retryable', retryable: true, ...RETIRED },
  seed_busy: { class: 'retryable', retryable: true, ...RETIRED },
  seed_piece_timeout: { class: 'unavailable', actor: 'user', ...RETIRED },
  seed_count_unknown: { class: 'unavailable', actor: 'user', ...RETIRED },
  seed_disk_unknown: { class: 'unavailable', actor: 'user', ...RETIRED },
  seed_import_failed: { class: 'server', ...RETIRED },
  seed_checkpoint_failed: { class: 'server', ...RETIRED },
  seed_progress_corrupt: { class: 'caller', actor: 'user', ...RETIRED },
  seed_progress_mismatch: { class: 'caller', actor: 'user', ...RETIRED },
  seed_progress_orphan: { class: 'caller', actor: 'user', ...RETIRED },
  seed_disk_short: { class: 'caller', actor: 'user', ...RETIRED },
  seed_partial: { class: 'caller', actor: 'user', ...RETIRED },
  seed_marks_unreadable: { class: 'caller', actor: 'user', ...RETIRED },
  seed_refused: { class: 'caller', actor: 'user', ...RETIRED },
  rust_engine_addon_missing: { class: 'unavailable', actor: 'user', retryable: true, ...RETIRED },
  rust_store_locked: { class: 'unavailable', actor: 'user', retryable: true, ...RETIRED },
  rust_engine_addon_mismatch: { class: 'unavailable', actor: 'user', retryable: false, ...RETIRED },
  rust_store_unreadable: { class: 'unavailable', actor: 'user', retryable: false, ...RETIRED },
  engine_swap_refused: { class: 'caller', ...RETIRED },
  rust_snapshot_stopped: { class: 'retryable', ...RETIRED },
  shadow_drill_failed: { class: 'retryable', ...RETIRED },
  shadow_reseed_refused: { class: 'caller', retryable: false, ...RETIRED },
  owner_busy: { class: 'retryable', reasons: ['queue_full', 'inflight_bytes', 'connections'], ...RETIRED },
  owner_ipc_peer_refused: { class: 'caller', retryable: false, reasons: ['peer_uid', 'socket_owner', 'socket_mode'], ...RETIRED },
  owner_ipc_protocol: { class: 'server', retryable: false, reasons: ['version_mismatch', 'hello_missing', 'duplicate_id', 'args_not_array', 'result_undecodable'], ...RETIRED },
  restore_step_unsupported: { class: 'host_only', actor: 'user', retryable: false, ...RETIRED },
} as const satisfies Record<string, CodeEntry>;
