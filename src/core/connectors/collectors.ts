/** The collectors that save through `saving.ts`, by service. A new one is one line here. */
import type { Collector } from './saving.ts';

export interface ListedCollector {
  /** How often autopilot runs it. */
  everyMinutes: number;
  load(): Promise<Collector>;
}

export const COLLECTORS: Readonly<Record<string, ListedCollector>> = {
  slack: { everyMinutes: 15, load: async () => (await import('../slack/collector.ts')).slackCollector },
};
