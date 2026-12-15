/**
 * GST-6681 Stage 1: GBrain's built-in public AI subagent runner is deprecated
 * and will be removed no earlier than 30 calendar days after Stage 1 reaches
 * stable (exact earliest date is established only after stable publication,
 * never from merge or alpha).
 *
 * Stage 1 changes zero execution, routing, grant, or storage behavior: every
 * existing command, worker, history view, and MCP call continues working while
 * emitting one-shot, muteable deprecation guidance pointing to AgentRun and
 * docs/guides/subagent-migration.md.
 */
import type { Notice } from '../agent-output.ts';
import { getCliOptions } from '../cli-options.ts';
import { mutedNoticeCodes, NoticeLedger } from '../notice-ledger.ts';
import { hasScope } from '../scope.ts';

export const SUBAGENT_RUNNER_DEPRECATED_CODE = 'subagent_runner_deprecated' as const;
export const SUBAGENT_RUNNER_RETIRED_CODE = 'subagent_runner_retired' as const;
export const SUBAGENT_MIGRATION_DOC_PATH = 'docs/guides/subagent-migration.md' as const;
export const SUBAGENT_MIGRATION_DOC_DEPRECATED = 'docs/guides/subagent-migration.md#subagent_runner_deprecated' as const;
export const SUBAGENT_MIGRATION_DOC_RETIRED = 'docs/guides/subagent-migration.md#subagent_runner_retired' as const;

export const SUBAGENT_RUNNER_REMOVAL_POLICY =
  'no earlier than 30 calendar days after Stage 1 reaches stable';

export const SUBAGENT_RUNNER_DEPRECATED_MESSAGE =
  "GBrain's built-in public AI subagent runner (gbrain agent run, jobs submit subagent|subagent_aggregator, " +
  'markdown subagent plugins, and MCP submit_agent) is deprecated and will be removed ' +
  `${SUBAGENT_RUNNER_REMOVAL_POLICY}; this run continues unchanged. ` +
  'Housekeeping jobs, shell scripts, gbrain agent register, read-only gbrain agent logs, Dream, and book-mirror stay intact. ' +
  `Inspect active usage with \`gbrain doctor --only subagent_runner_migration --json\`, migrate via ${SUBAGENT_MIGRATION_DOC_DEPRECATED}, ` +
  `or mute repeat notices with \`gbrain notices mute ${SUBAGENT_RUNNER_DEPRECATED_CODE}\`.`;

export type SubagentDeprecationSurface =
  | 'agent-run'
  | 'jobs-submit'
  | 'worker-claim'
  | 'plugin-loader'
  | 'auth-grant'
  | 'mcp-grant'
  | 'mcp-verify';

const DEPRECATED_PUBLIC_JOB_NAMES: ReadonlySet<string> = new Set([
  'subagent',
  'subagent_aggregator',
]);

const INTERNAL_KEY_PREFIXES = ['dream:', 'book-mirror:'] as const;
const DEPRECATED_GRANT_PROFILES: ReadonlySet<string> = new Set([
  'delegating-agent',
  'full',
]);

let cliDeprecationLedger = new NoticeLedger();

export function resetSubagentDeprecationNoticeForTests(): void {
  cliDeprecationLedger = new NoticeLedger();
}

export function isDeprecatedSubagentJobName(name: string): boolean {
  return DEPRECATED_PUBLIC_JOB_NAMES.has(name);
}

function matchesInternalKeyPrefix(key: unknown): boolean {
  if (typeof key !== 'string' || key.length === 0) return false;
  return INTERNAL_KEY_PREFIXES.some(prefix => key.startsWith(prefix));
}

export function isInternalSubagentJob(job: {
  queue?: string | null;
  idempotency_key?: string | null;
  data?: Record<string, unknown> | null;
}): boolean {
  const ownerClientId = job.data?.__owner_client_id;
  if (typeof ownerClientId === 'string' && ownerClientId.trim().length > 0) return false;
  if (typeof job.queue === 'string' && job.queue.startsWith('dream-inline-')) return true;
  if (matchesInternalKeyPrefix(job.idempotency_key)) return true;
  if (matchesInternalKeyPrefix(job.data?.__released_idempotency_key)) return true;
  return false;
}

export function shouldWarnOnWorkerClaim(job: {
  name: string;
  queue?: string | null;
  idempotency_key?: string | null;
  data?: Record<string, unknown> | null;
}): boolean {
  return isDeprecatedSubagentJobName(job.name) && !isInternalSubagentJob(job);
}

export interface AuthGrantDeprecationInput {
  scopes?: string | readonly string[] | null;
  profile?: string | null;
  boundTools?: readonly string[] | null;
  boundSourceId?: string | null;
  boundBrainId?: string | null;
  delegatedSlugPrefixes?: readonly string[] | null;
  delegatedNamespace?: string | null;
  boundMaxConcurrent?: number | null;
  budgetUsdPerDay?: string | null;
}

export function shouldWarnOnAuthGrant(input: AuthGrantDeprecationInput): boolean {
  if (input.profile && DEPRECATED_GRANT_PROFILES.has(input.profile)) return true;
  if (typeof input.scopes === 'string') {
    if (hasScope(input.scopes.split(/[\s,]+/).filter(Boolean), 'agent')) return true;
  } else if (Array.isArray(input.scopes)) {
    if (hasScope(input.scopes, 'agent')) return true;
  }
  if (Array.isArray(input.boundTools) && input.boundTools.length > 0) return true;
  if (typeof input.boundSourceId === 'string' && input.boundSourceId.length > 0) return true;
  if (typeof input.boundBrainId === 'string' && input.boundBrainId.length > 0) return true;
  if (Array.isArray(input.delegatedSlugPrefixes) && input.delegatedSlugPrefixes.length > 0) return true;
  if (typeof input.delegatedNamespace === 'string' && input.delegatedNamespace.length > 0) return true;
  if (typeof input.boundMaxConcurrent === 'number') return true;
  if (typeof input.budgetUsdPerDay === 'string' && input.budgetUsdPerDay.length > 0) return true;
  return false;
}

export function subagentRunnerDeprecatedNotice(): Notice {
  return {
    code: SUBAGENT_RUNNER_DEPRECATED_CODE,
    kind: 'coaching',
    why: SUBAGENT_RUNNER_DEPRECATED_MESSAGE,
    fix: {
      argv: ['gbrain', 'errors', SUBAGENT_RUNNER_DEPRECATED_CODE],
      consent: [],
      actor: 'agent',
      docs: SUBAGENT_MIGRATION_DOC_DEPRECATED,
      why: 'Shows the deprecation summary, migration guide anchor, and read-only doctor inventory command.',
      requires_exclusive: false,
    },
  };
}

export interface NoteSubagentDeprecationOpts {
  dedupeKey?: string;
  ledger?: NoticeLedger;
  muted?: ReadonlySet<string>;
  quiet?: boolean;
  write?: (line: string) => void;
}

/**
 * Emit a one-shot deprecation notice on stderr, respecting global --quiet,
 * persisted mutes (`gbrain notices mute subagent_runner_deprecated`), and
 * notice-ledger deduplication. Never writes to stdout.
 */
export function noteSubagentRunnerDeprecated(
  surface: SubagentDeprecationSurface,
  opts: NoteSubagentDeprecationOpts = {},
): boolean {
  if (opts.quiet ?? getCliOptions().quiet === true) return false;
  const muted = opts.muted ?? mutedNoticeCodes();
  if (muted.has(SUBAGENT_RUNNER_DEPRECATED_CODE)) return false;
  const ledger = opts.ledger ?? cliDeprecationLedger;
  const key = opts.dedupeKey ?? SUBAGENT_RUNNER_DEPRECATED_CODE;
  if (!ledger.claim(key)) return false;
  const write = opts.write ?? ((line: string) => { process.stderr.write(line); });
  write(`[gbrain notice ${SUBAGENT_RUNNER_DEPRECATED_CODE}] (${surface}) ${SUBAGENT_RUNNER_DEPRECATED_MESSAGE}\n`);
  return true;
}
