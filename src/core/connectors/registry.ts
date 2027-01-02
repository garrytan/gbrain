/**
 * registry.ts — the connector provider registry.
 *
 * The ONE place providers are enumerated (mirror of `transcripts/detect.ts`).
 * Adding a provider is a leaf module + one line here.
 */

import type { ChatHistoryProvider, ConnectorProviderName } from './types.ts';
import { chatgptProvider } from './providers/chatgpt.ts';
import { claudeProvider } from './providers/claude.ts';
import { perplexityProvider } from './providers/perplexity.ts';

export const connectorProviders: readonly ChatHistoryProvider[] = [chatgptProvider, claudeProvider, perplexityProvider];

export function getConnectorProvider(name: string): ChatHistoryProvider | null {
  return connectorProviders.find((p) => p.name === name) ?? null;
}

/** What to do when a service refuses the sync, as a sentence without its end. */
export const whenBlocked = (name: ConnectorProviderName): string =>
  getConnectorProvider(name)!.whenBlocked ?? 'use the official export + `gbrain transcripts ingest`';

export function isConnectorProviderName(name: string): name is ConnectorProviderName {
  return connectorProviders.some((p) => p.name === name);
}

export function connectorProviderNames(): ConnectorProviderName[] {
  return connectorProviders.map((p) => p.name);
}
