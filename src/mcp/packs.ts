/**
 * Opt-in MCP tool packs loadable on demand via `request_tools { pack }`.
 *
 * Keeps the `starter` surface focused on memory tools (~35 ops, well under its
 * 25K-char ceiling) while allowing agents to load domain packs into a session
 * without widening all the way to `full` (~200 tools).
 *
 * Every op listed here remains callable on `full` and subject to the same
 * transport, scope, publish-gate, read-only, and bound-client checks when
 * loaded via a pack.
 */

export const TOOL_PACK_NAMES = ['household', 'action-policy', 'skills'] as const;
export type ToolPackName = typeof TOOL_PACK_NAMES[number];

export interface ToolPackSpec {
  readonly name: ToolPackName;
  readonly summary: string;
  readonly ops: ReadonlySet<string>;
}

export const TOOL_PACKS: Readonly<Record<ToolPackName, ToolPackSpec>> = {
  household: {
    name: 'household',
    summary: 'Household obligations, due items, and weekly at-risk tracking.',
    ops: new Set([
      'household_due',
      'at_risk',
      'household_add',
      'household_mark',
    ]),
  },
  'action-policy': {
    name: 'action-policy',
    summary: 'Agent action policy checks, spend holds, outside-action ledger, and task continuity.',
    ops: new Set([
      'policy_check',
      'agent_policy',
      'policy_snapshot',
      'policy_reserve',
      'log_action',
      'get_action',
      'ledger',
      'ledger_entries',
      'task_context',
      'action_propose',
    ]),
  },
  skills: {
    name: 'skills',
    summary: 'Brain-published skills, skillpacks, shared-skill membership, and editing.',
    ops: new Set([
      'list_skills',
      'get_skill',
      'list_brain_skillpack',
      'get_skill_asset',
      'put_skill',
      'delete_skill',
      'join_brain',
      'sync_brain_skills',
      'leave_brain',
    ]),
  },
};

/**
 * Former-starter household and action-policy ops preserved for operator-pinned
 * `delegating-agent` HTTP clients behind a `full` ceiling so existing pinned
 * agent grants keep their explicitly granted ops without exposing full-only ops.
 */
export const FORMER_STARTER_AGENT_PACK_OPS: ReadonlySet<string> = new Set([
  'household_due',
  'at_risk',
  'policy_check',
  'log_action',
  'get_action',
]);

const OP_TO_PACK: ReadonlyMap<string, ToolPackName> = new Map(
  TOOL_PACK_NAMES.flatMap(name => [...TOOL_PACKS[name].ops].map(op => [op, name] as const)),
);

export function isToolPackName(value: unknown): value is ToolPackName {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(TOOL_PACKS, value);
}

/** The opt-in pack that owns `opName`, or null when `opName` belongs to no pack. */
export function packForOp(opName: string): ToolPackName | null {
  return OP_TO_PACK.get(opName) ?? null;
}

/** The operation names belonging to `pack`. */
export function packOps(pack: ToolPackName): ReadonlySet<string> {
  return TOOL_PACKS[pack].ops;
}
