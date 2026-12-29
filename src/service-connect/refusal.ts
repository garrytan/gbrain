/** GBrain Connect's refusals: one registered code each, with the one next step and who takes it. */
import type { Action } from '../core/agent-output.ts';
import type { RegistryCode } from '../core/error-catalogue.ts';
import { opError, type OperationError } from '../core/ops/contract.ts';

const LIST = ['gbrain', 'services', 'list', '--json'];

/** The owner has to act: the agent relays the command and never runs it for itself. */
export function ownerRefusal(code: RegistryCode, message: string, ask: string, argv?: string[]): OperationError {
  const fix: Action = { ...(argv ? { argv } : { ask_user: true as const }), consent: [], actor: 'user', why: 'Only the owner decides which services an agent may use.', user_message: ask, verify: { argv: LIST }, requires_exclusive: false };
  return opError(code, message, ask, { fix });
}

/** The agent can go on by itself; `argv` is a read. */
export function agentRefusal(code: RegistryCode, message: string, suggestion: string, argv: string[] = LIST): OperationError {
  return opError(code, message, suggestion, { fix: { argv, consent: [], actor: 'agent', why: suggestion, verify: { argv: LIST }, requires_exclusive: false } });
}

export const loginCommand = (service: string, account: string) => ['gbrain', 'services', 'login', service, '--account', account];
