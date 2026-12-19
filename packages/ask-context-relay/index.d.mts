export const ASK_CONTEXT_PROTOCOL: "gbrain.ask-context.v1";
export const MAX_EXCERPT_TEXT_UTF8_BYTES: 4096;
export const DEFAULT_MAX_WIRE_CHARS: 5800;
export const HARD_MAX_WIRE_CHARS: 5900;
export const DEFAULT_WAIT_BUDGET_MS: 2000;
export const DEFAULT_INITIAL_POLL_MS: 250;
export const DEFAULT_MAX_POLL_MS: 1000;
export const DEFAULT_MAX_POLLS_PER_CALL: 8;
export const DEFAULT_CALL_TIMEOUT_MS: 1500;
export const DEFAULT_MAX_RESPONSES_PER_POLL: 20;
export const MAX_HISTORY_LIMIT: 100;
export const MAX_LANE_HISTORY_SCANNED: 1000;
export const ID_RE: RegExp;
export const SOURCE_RE: RegExp;
export const LANE_RE: RegExp;

export interface LookupRequest {
  job: string;
  worker: string;
  revision: string;
  requestId: string;
  question: string;
  reason: string;
  inReplyTo?: string;
  /** Absolute expiry in epoch milliseconds, with no grace period. */
  expires: number;
}

export interface LookupTarget {
  job: string;
  targetRevision: string;
}

export interface LookupSuccess extends LookupTarget {
  scope: "public";
  source: string;
  /** Lowercase hex SHA-256 of the exact UTF-8 excerpt, not the job revision. */
  revision: string;
  text: string;
}

export type AnswerStatus = "out_of_scope" | "unavailable" | "conflict";
export type AnswerOutcome = LookupSuccess | { status: AnswerStatus };
export type LookupNonAnswer = { status: AnswerStatus | "pending" };
export type LookupResult = LookupSuccess | LookupNonAnswer;
export type AskDigestInput = Pick<LookupRequest, "worker" | "question" | "reason" | "inReplyTo">;
export type WireRequestIdInput = Pick<LookupRequest, "job" | "worker" | "revision" | "requestId">;

export interface WireCorrelation extends LookupTarget {
  protocol: typeof ASK_CONTEXT_PROTOCOL;
  /** Derived from the job, worker, target revision and host call ID, never the raw host ID. */
  requestId: string;
  worker: string;
  askDigest: string;
}

export interface AskEnvelope extends WireCorrelation, AskDigestInput {
  kind: "ask";
  expires: number;
}

export type AnswerEnvelope = WireCorrelation & { kind: "answer" } & (
  | ({ status: "answered" } & LookupSuccess)
  | { status: AnswerStatus }
);

export type WireEnvelope = AskEnvelope | AnswerEnvelope;
export type AskWireEnvelope = AskEnvelope;
export type AnswerWireEnvelope = AnswerEnvelope;
/** Parsing checks protocol and kind only. Payload fields are still untrusted. */
export interface ParsedWireEnvelope {
  protocol: typeof ASK_CONTEXT_PROTOCOL;
  kind: "ask" | "answer";
  [key: string]: unknown;
}

export interface AnswerMatch extends LookupTarget {
  trustedPeer: string;
  requestId: string;
  worker: string;
  expectedAskDigest: string;
}

export type SerializedEnvelope =
  | { ok: true; text: string; chars: number }
  | { ok: false; chars: number; limit: number };

export interface RelayCallOptions { signal?: AbortSignal }
export interface RelaySendArgs { to: string; text: string; lane?: string; summary?: string }
export interface RelaySendResult {
  message_id?: string;
  to?: string;
  conversation_id?: string | null;
  withheld?: boolean;
  credentials_masked?: boolean;
  parts?: unknown;
  delivered_whole?: boolean;
  [key: string]: unknown;
}
export interface RelayHistoryArgs { with: string; limit?: number; lane?: string }
export interface RelayHistoryMessage {
  id?: string;
  from?: string | null;
  text?: string;
  thread_id?: string | null;
  created_at?: string | null;
  lane?: string;
  [key: string]: unknown;
}
export interface RelayHistoryResult { with?: string; lane?: string; messages?: RelayHistoryMessage[] }
/** The transport authenticates the sender in each history message, not the envelope. */
export interface TrustedRelayTransport {
  relaySend(args: RelaySendArgs, opts?: RelayCallOptions): Promise<RelaySendResult>;
  relayHistory(args: RelayHistoryArgs, opts?: RelayCallOptions): Promise<RelayHistoryResult>;
  relayInbox?: (opts?: RelayCallOptions) => Promise<unknown>;
}

/** Both peers agree on the same mode. Explicit routing sends on the first lane and polls all. */
export type LaneMode =
  | { kind: "none" }
  | { kind: "fixed"; lane: string }
  | { kind: "explicit"; lanes: readonly string[] };

export interface LookupPolicy {
  /** Pure check before index access. On the responder, requestId is the wire ID. */
  isOutOfScope?: (req: LookupRequest) => boolean;
}

export type RelayOptions = LookupPolicy & ({ transport: TrustedRelayTransport } | TrustedRelayTransport) & {
  laneMode?: LaneMode;
  maxWireChars?: number;
  callTimeoutMs?: number;
  now?: () => number;
};

export type AskContextLookupOptions = RelayOptions & {
  coordinatorPeer: string;
  selfPeer?: string;
  waitBudgetMs?: number;
  initialPollMs?: number;
  maxPollMs?: number;
  maxPollsPerCall?: number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
};

export interface ExcerptEntry extends LookupTarget {
  scope: string;
  source: string;
  revision: string;
  text: string;
  keywords?: readonly string[];
}
/** The coordinator freezes this index and its permissions at dispatch for each (job, targetRevision). */
export type ApprovedIndex = readonly Readonly<ExcerptEntry>[];
export type AskContextResponderOptions = RelayOptions & {
  hostPeer: string;
  selfPeer: string;
  approvedIndex: ApprovedIndex;
  maxResponsesPerPoll?: number;
};
export interface PollResult {
  seen: number;
  answered: number;
  skipped: number;
  conflicts: number;
  errors: number;
}

export function sha256Hex(input: string | Uint8Array): string;
export function computeAskDigest(input: AskDigestInput): string;
export function computeWireRequestId(input: WireRequestIdInput): string;
export function validateLookupRequest(req: unknown): req is LookupRequest;
export function validateLookupSuccess(candidate: unknown, target: LookupTarget): LookupSuccess | null;
export function buildAskEnvelope(req: LookupRequest): AskEnvelope;
export function buildAnswerEnvelope(ask: AskEnvelope, outcome: AnswerOutcome): AnswerEnvelope;
export function serializeWireEnvelope(envelope: object, maxWireChars?: number): SerializedEnvelope;
export function parseWireEnvelope(text: unknown): ParsedWireEnvelope | null;
export function resolveLaneForSend(laneMode: LaneMode): string | undefined;
export function resolveLanesForPoll(laneMode: LaneMode): Array<string | undefined>;
export function reduceAnswerMessages(messages: readonly RelayHistoryMessage[], match: AnswerMatch): AnswerOutcome | null;
export function verifyExcerptEntry(entry: unknown, target: LookupTarget): LookupSuccess | null;
export function lookupFromApprovedIndex(index: ApprovedIndex, req: LookupRequest, opts?: LookupPolicy): AnswerOutcome;
export function createAskContextResponder(opts: AskContextResponderOptions): {
  pollOnce(ctx?: RelayCallOptions): Promise<PollResult>;
};
export function createAskContextLookup(opts: AskContextLookupOptions):
  (req: LookupRequest, ctx?: RelayCallOptions) => Promise<LookupResult>;
