/**
 * The spend ledger and the spend columns of `oauth_clients` (engine-sql/spend-log.ts), served by the store
 * (rust/docs/store/spend-log.md). A time crosses the binding as ISO text. Each admission is one store write.
 */
import type { AgentClientSpendRow } from '../../engine-sql/spend-log.ts';
import { storeCall, type StoreMember } from './common.ts';

export const sumClientSpendSince: StoreMember<[clientId: string, since: Date], number> = (brain, clientId, since) =>
  storeCall({ member: 'sumClientSpendSince' }, () => brain.sumClientSpendSince(clientId, since.toISOString()));

export const readAgentClientSpend: StoreMember<[], AgentClientSpendRow[]> = (brain) =>
  storeCall({ member: 'readAgentClientSpend' }, () => brain.readAgentClientSpend());
