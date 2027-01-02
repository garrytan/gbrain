/**
 * Which day a post belongs to. A day begins at midnight in the owner's time zone. Another zone holds from the start of a
 * day that is still to come, so the days that are there keep their hours, and every post has one day, before and after.
 */
import { nextSlackDay as nextDay, slackDayKey as keyIn, slackDayStartMs as startIn } from '../slack/render.ts';

/** `from` in epoch ms; the first one holds from 0. The oldest first. */
export interface XZone { timezone: string; from: number }

export class XDays {
  /** The day on which each zone took over. Between the two ends of the world that is one the new zone hasn't reached yet. */
  private readonly floors: string[] = [];

  constructor(readonly zones: readonly XZone[]) {
    for (const [i, { from }] of zones.entries()) this.floors.push(i ? this.keyBy(i - 1, from - 1) : '');
  }

  key(at: number): string { return this.keyBy(this.indexAt(at), at); }
  private keyBy(i: number, at: number): string {
    const day = keyIn(at, this.zones[i]!.timezone);
    return day < this.floors[i]! ? this.floors[i]! : day;
  }
  private indexAt(at: number): number { return Math.max(0, this.zones.findLastIndex(zone => zone.from <= at)); }
  /** The first moment that belongs to this day or a later one. */
  startOf(day: string): number {
    for (const [i, { timezone, from }] of this.zones.entries()) {
      const at = Math.max(startIn(day, timezone), from);
      if (at < (this.zones[i + 1]?.from ?? Infinity)) return at;
    }
    throw new Error(`no start of ${day}`);
  }
  dayStart(at: number): number { return this.startOf(this.key(at)); }
  dayAfter(at: number): number { return this.startOf(nextDay(this.key(at))); }
  zoneOf(day: string): string { return this.zones[this.indexAt(this.startOf(day))]!.timezone; }

  /** With this zone from the next day on that begins in it. */
  within(timezone: string, now: number): XDays {
    const past = this.zones.filter(zone => zone.from <= now);
    if (!past.length) return new XDays([{ timezone, from: 0 }]);
    if (past.at(-1)!.timezone === timezone) return new XDays(past);
    let day = keyIn(now, timezone);
    while (startIn(day, timezone) <= now) day = nextDay(day);
    return new XDays([...past, { timezone, from: startIn(day, timezone) }]);
  }
}

/** The zones for the header of a page, which has to tell them when nothing else does any more. */
export const zoneLines = (zones: readonly XZone[]): string[] => zones.map(({ timezone, from }) => (from ? `${timezone} from ${new Date(from).toISOString()}` : timezone));
export function zonesOfLines(lines: unknown): XZone[] {
  if (!Array.isArray(lines)) return [];
  return lines.map(line => {
    const [timezone, from] = String(line).split(' from ');
    return { timezone: timezone!, from: from ? Date.parse(from) : 0 };
  });
}
