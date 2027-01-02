/** The collectors that save through `saving.ts`, by service. A new one is one line here. */
import type { Collector } from './saving.ts';

export interface ListedCollector {
  /** How often autopilot runs it. */
  everyMinutes: number;
  load(): Promise<Collector>;
}

export type Collectors = Readonly<Record<string, ListedCollector>>;

export const COLLECTORS: Collectors = {
  slack: { everyMinutes: 15, load: async () => (await import('../slack/collector.ts')).slackCollector },
  x: { everyMinutes: 30, load: async () => (await import('../x/index.ts')).xCollector },
  // The server receives and saves them; this saves what it left when it doesn't run.
  whatsapp: { everyMinutes: 30, load: async () => (await import('../messages/source.ts')).messageCollector('whatsapp') },
};

/** The service, when `args` of `gbrain sources` add a source that a collector reads. The bot for a Slack channel keeps its own way in. */
export function collectorToAdd(args: readonly string[], collectors: Collectors = COLLECTORS): string | null {
  const valueOf = (flag: string) => {
    const at = args.findIndex(arg => arg === flag || arg.startsWith(`${flag}=`));
    return at === -1 ? undefined : args[at] === flag ? args[at + 1] : args[at]!.slice(flag.length + 1);
  };
  const kind = valueOf('--kind');
  if (args[0] !== 'add' || kind === undefined || !Object.hasOwn(collectors, kind)) return null;
  return kind === 'slack' && valueOf('--channels') !== undefined ? null : kind;
}
