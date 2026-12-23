/**
 * Static MCP tool definitions and era-scoped input schema descriptors for
 * GBrain Agent Relay v2 (Section 4.2 — 10 northbound session control tools).
 *
 * Strictly engine-free; zero src/relay/** or external npm runtime imports.
 */

export type RelayV2ToolName =
  | 'session_capabilities'
  | 'session_start'
  | 'session_list'
  | 'session_status'
  | 'session_tail'
  | 'session_steer'
  | 'session_approve'
  | 'session_stop'
  | 'session_handoff'
  | 'session_artifact';

export const RELAY_V2_SESSIONLESS_TOOLS: ReadonlySet<string> = new Set([
  'session_capabilities',
  'session_start',
  'session_list',
]);

export const RELAY_V2_SESSION_SCOPED_TOOLS: ReadonlySet<string> = new Set([
  'session_status',
  'session_tail',
  'session_steer',
  'session_approve',
  'session_stop',
  'session_handoff',
  'session_artifact',
]);

export interface RelayV2ToolAnnotations {
  readOnlyHint: boolean;
  idempotentHint: boolean;
  destructiveHint: boolean;
  openWorldHint: boolean;
}

export interface RelayV2ToolDefinition {
  name: RelayV2ToolName;
  description: string;
  annotations: RelayV2ToolAnnotations;
  sessionScoped: boolean;
  inputSchema: {
    type: 'object';
    properties: Record<string, Record<string, unknown>>;
    required?: string[];
    additionalProperties?: boolean;
  };
}

export const RELAY_V2_TOOL_DEFINITIONS: readonly RelayV2ToolDefinition[] = Object.freeze<RelayV2ToolDefinition[]>([
  {
    name: 'session_capabilities',
    description: 'Return caller principal, scopes, filtered online execution targets, protocol versions, and limits.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false },
    sessionScoped: false,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'session_start',
    description: 'Start a durable, replayable coding harness session on an authorized target.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false, openWorldHint: true },
    sessionScoped: false,
    inputSchema: {
      type: 'object',
      properties: {
        harness: { type: 'string', minLength: 1 },
        prompt: { type: 'string', minLength: 1 },
        target_id: { type: 'string' },
        driver_id: { type: 'string' },
        parent_session_id: { type: 'string' },
        title: { type: 'string' },
        lane: { type: 'string' },
        workspace: {
          type: 'object',
          description: 'Where the session runs. A worker target uses the registered checkout as it is and refuses branch, rel_subdir and worktree; register that folder or worktree and pass its repo_handle.',
          properties: {
            repo_handle: { type: 'string' },
            branch: { type: 'string' },
            rel_subdir: { type: 'string' },
            worktree: { type: 'boolean' },
          },
          additionalProperties: false,
        },
        approval_policy: { type: 'string', enum: ['harness_default', 'ask_high_risk', 'ask_all', 'read_only'] },
        require_enforced_approvals: { type: 'boolean' },
        auto_deny_tainted_high_risk: { type: 'boolean' },
        mcp_passthrough_profile: { type: 'string' },
        idempotency_key: { type: 'string', minLength: 1 },
        wait_ms: { type: 'integer', minimum: 0, maximum: 25000 },
      },
      required: ['harness', 'prompt', 'idempotency_key'],
      additionalProperties: false,
    },
  },
  {
    name: 'session_list',
    description: 'List authorized coding sessions with cursor pagination and derived effective_status.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false },
    sessionScoped: false,
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string' },
        target_id: { type: 'string' },
        harness: { type: 'string' },
        lane: { type: 'string' },
        cursor: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'session_status',
    description: 'Read a re-scanned status snapshot including pending approvals, plan, taint, and active handoff.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false },
    sessionScoped: true,
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', minLength: 1 },
      },
      required: ['session_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'session_tail',
    description: 'Cursor-resumable event tail with long-poll wake, compaction snapshot resync, and lossless compact view.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false },
    sessionScoped: true,
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', minLength: 1 },
        after_seq: { type: 'integer', minimum: 0 },
        from: { type: 'string', enum: ['latest', 'min_retained'] },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
        wait_ms: { type: 'integer', minimum: 0, maximum: 25000 },
        kinds: { type: 'array', items: { type: 'string' } },
        view: { type: 'string', enum: ['events', 'compact'] },
      },
      required: ['session_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'session_steer',
    description: 'Send follow-up steering input to an active or idle session with taint and epoch enforcement.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false, openWorldHint: true },
    sessionScoped: true,
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', minLength: 1 },
        text: { type: 'string', minLength: 1 },
        mode: { type: 'string', enum: ['auto', 'steer_now', 'queue', 'interrupt_and_steer'] },
        expected_epoch: { type: 'integer', minimum: 1 },
        force_resume_from_reconcile: { type: 'boolean' },
        ttl_seconds: { type: 'integer', minimum: 10, maximum: 86400 },
        idempotency_key: { type: 'string', minLength: 1 },
      },
      required: ['session_id', 'text', 'idempotency_key'],
      additionalProperties: false,
    },
  },
  {
    name: 'session_approve',
    description: 'Resolve a pending call-bound approval once-only by verifying its canonical_action_sha256.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: true, openWorldHint: false },
    sessionScoped: true,
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', minLength: 1 },
        approval_id: { type: 'string', minLength: 1 },
        decision: { type: 'string', enum: ['approve', 'deny'] },
        expected_canonical_sha256: { type: 'string', minLength: 64, maxLength: 64 },
        form_values: { type: 'object' },
        note: { type: 'string' },
        idempotency_key: { type: 'string', minLength: 1 },
      },
      required: ['session_id', 'approval_id', 'decision', 'expected_canonical_sha256', 'idempotency_key'],
      additionalProperties: false,
    },
  },
  {
    name: 'session_stop',
    description: 'Interrupt the active turn or stop the session (optionally cascading across child sessions).',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: true, openWorldHint: false },
    sessionScoped: true,
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', minLength: 1 },
        mode: { type: 'string', enum: ['interrupt_turn', 'stop_session'] },
        tree: { type: 'boolean' },
        reason: { type: 'string' },
        expected_epoch: { type: 'integer', minimum: 1 },
        idempotency_key: { type: 'string', minLength: 1 },
      },
      required: ['session_id', 'idempotency_key'],
      additionalProperties: false,
    },
  },
  {
    name: 'session_handoff',
    description: 'Initiate a quiescence-verified cross-target handoff or unverified lid-closed transcript fork.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: true, openWorldHint: true },
    sessionScoped: true,
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', minLength: 1 },
        destination_target_id: { type: 'string', minLength: 1 },
        destination_harness: { type: 'string' },
        destination_driver: { type: 'string' },
        strategy: { type: 'string', enum: ['auto', 'git_ref', 'patch_bundle', 'transcript_only'] },
        include_uncommitted: { type: 'boolean' },
        force_interrupt: { type: 'boolean' },
        allow_unverified_fork: { type: 'boolean' },
        allow_sensitive_config_files: { type: 'boolean' },
        expected_epoch: { type: 'integer', minimum: 1 },
        wait_ms: { type: 'integer', minimum: 0, maximum: 25000 },
        idempotency_key: { type: 'string', minLength: 1 },
      },
      required: ['session_id', 'destination_target_id', 'expected_epoch', 'idempotency_key'],
      additionalProperties: false,
    },
  },
  {
    name: 'session_artifact',
    description: 'Read a verified, outbound-scanned immutable artifact part stored for a session.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false },
    sessionScoped: true,
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', minLength: 1 },
        artifact_ref: { type: 'string', minLength: 1 },
        part: { type: 'integer', minimum: 1 },
      },
      required: ['session_id', 'artifact_ref'],
      additionalProperties: false,
    },
  },
]);

export function isRelayV2ToolName(name: string): name is RelayV2ToolName {
  return RELAY_V2_SESSIONLESS_TOOLS.has(name) || RELAY_V2_SESSION_SCOPED_TOOLS.has(name);
}
