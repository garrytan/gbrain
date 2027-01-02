/** The collectors that save through `saving.ts`, by service. A new one is one line here. */
import type { Collector } from './saving.ts';

export interface ListedCollector {
  /** How often autopilot runs it. */
  everyMinutes: number;
  load(): Promise<Collector>;
}

export const COLLECTORS: Readonly<Record<string, ListedCollector>> = {
  // The server receives and saves them; this saves what it left when it doesn't run.
  whatsapp: { everyMinutes: 30, load: async () => (await import('../messages/source.ts')).messageCollector('whatsapp') },
};
