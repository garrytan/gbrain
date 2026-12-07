/**
 * Harness-agnostic UpstreamHarnessAdapter SPI for `gbrain relay listen`.
 *
 * Strictly disjoint from `src/core/harness/registry.ts` (which manages MCP
 * client setup docs for Claude Code / Codex / etc.) so future harnesses
 * (OpenClaw, Codex, Claude Code, Hermes, custom) plug into the relay without
 * coupling to owner MCP registration or BrainEngine.
 */
import type { RelayIntentName, RelayUpstreamStatus } from '../types.ts';

/**
 * Deterministic, non-LLM triage card emitted to the parent's harness
 * (e.g. GHome Triage `binary_decision` card).
 */
export interface RelayTriageCard {
  queue_id: string;
  op_id: string;
  message_id: string;
  child_id: string;
  device_id: string;
  intent: RelayIntentName;
  card_kind: 'binary_decision';
  untrusted_external: true;
  inert_plain_text: true;
  title: string;
  summary: string;
  metadata: Record<string, string | number | boolean | null>;
  created_at: string;
  expires_at: string;
}

/**
 * Resolved entry shape aligned with GHome triage `resolved.json`
 * (`garrytan/ghome@a53ba82e` + `GHOM-1` `GST-5684` additive fields).
 */
export interface GHomeResolvedEntry {
  queue_id: string;
  op_id?: string | null;
  action?: string | null;
  decision?: 'yes' | 'no' | 'delegated' | null;
  resolved_at?: string | null;
  decision_synced?: boolean | null;
  undoable_until?: string | null;
  undone_at?: string | null;
  parent_note?: string | null;
  status?: string | null;
  source?: string | null;
}

export type ResolvedReadResult =
  | { state: 'ok'; entries: GHomeResolvedEntry[]; mtime_ms?: number }
  | { state: 'unknown'; reason: string };

export interface HarnessHealth {
  status: RelayUpstreamStatus;
  detail?: string;
}

export interface TriageSubmitResult {
  accepted: boolean;
  external_id?: string;
  detail?: string;
}

export interface UpstreamHarnessAdapter {
  readonly id: string;
  readonly version: string;

  probeHealth(): Promise<HarnessHealth>;
  submitTriageCard(card: RelayTriageCard): Promise<TriageSubmitResult>;
  readResolvedEntries(): Promise<ResolvedReadResult>;
  notifyCrisisAlert(card: RelayTriageCard): Promise<TriageSubmitResult>;
  close(): Promise<void>;
}
