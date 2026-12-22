/**
 * gbrain hook hermes-turn <config.yaml> <mcp server name> <rule json>: what the
 * Hermes per-turn hook (core/setup/hermes-turn-hook.ts) starts when the brain
 * has a task snapshot and the turn may come from a terminal. It prints
 * `{"context": <active task + rule>}` only when all of these hold now, and
 * nothing otherwise, so the hook prints the rule alone:
 *
 *  - The turn came through Hermes's terminal client from the OS account this
 *    hook runs as: `extra.platform` is `cli` and `extra.sender_id` is
 *    `uid:<ours>`. A script that runs `hermes chat -q` as that account looks
 *    the same. For a chat app Hermes passes the sender's id there but not
 *    whether the chat is a group, and gbrain does not know which id is the
 *    owner's, so a gateway chat never gets the task.
 *  - config.yaml still registers this brain (GBRAIN_HOME) as that MCP server.
 *  - The running serve finds the task in its own brain and confirms that the
 *    brain serves one person (continuity/one-person-task.ts).
 *
 * The connection comes from the config file alone: Hermes's environment can
 * hold another brain's database URL, which its MCP server never sees.
 */
import { readFileSync } from 'node:fs';
import { configDir, loadConfigFileOnly } from '../core/config.ts';
import { hookResolveSocketForConfig, IPC_UNAVAILABLE, readIpcSecretForConfig, requestActiveTask } from '../core/context/resolve-ipc.ts';
import { hermesBrainHome } from '../core/setup/hermes-turn-hook.ts';
import { continuityTurn1SnapshotPath, type PersistedTurn1Snapshot } from './continuity-turn1-snapshot.ts';

const DEADLINE_MS = 3000;

/** `payload`: what Hermes writes to a hook's stdin (its agent/shell_hooks/wire.py). A Kanban worker's turn is `cli` too, on a card anyone may have written. */
export function fromOwnTerminal(payload: unknown, uid: number | undefined): boolean {
  const extra = (payload as { extra?: Record<string, unknown> } | null)?.extra;
  return uid !== undefined && extra?.platform === 'cli' && extra.sender_id === `uid:${uid}` && extra.kanban_task_id === '';
}

async function activeTask(configYaml: string, server: string, stdin: () => Promise<string>): Promise<string | null> {
  if (!fromOwnTerminal(JSON.parse(await stdin()), process.getuid?.())) return null;
  const registered = hermesBrainHome(configYaml, server);
  if (!('home' in registered) || registered.home !== process.env.GBRAIN_HOME) return null;
  const snapshot = JSON.parse(readFileSync(continuityTurn1SnapshotPath(configDir()), 'utf8')) as PersistedTurn1Snapshot;
  if (snapshot.envelope?.status !== 'active') return null;
  const cfg = loadConfigFileOnly();
  const source = process.env.GBRAIN_SOURCE?.trim() || undefined;
  const socket = await hookResolveSocketForConfig(cfg, source);
  const secret = readIpcSecretForConfig(cfg);
  if (!socket || !secret) return null;
  const answer = await requestActiveTask(socket, { secret, owner_id: snapshot.owner_id, task_id: snapshot.envelope.task_id, ...(source ? { source_id: source } : {}) });
  return answer !== IPC_UNAVAILABLE && 'ok' in answer && answer.ok ? answer.block || null : null;
}

export async function runHermesTurn(args: string[], io: { stdin?: string; write?: (s: string) => void } = {}): Promise<number> {
  const [configYaml, server, rule] = args as [string, string, string];
  const late = new Promise<null>((resolve) => { setTimeout(resolve, DEADLINE_MS, null).unref(); });
  try {
    const block = await Promise.race([activeTask(configYaml, server, async () => io.stdin ?? await Bun.stdin.text()), late]);
    const { context } = JSON.parse(rule) as { context: string };
    if (block) (io.write ?? ((s) => process.stdout.write(s)))(`${JSON.stringify({ context: `${block}\n\n${context}` })}\n`);
  } catch { /* the hook prints the rule alone */ }
  return 0;
}
