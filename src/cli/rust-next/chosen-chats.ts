/**
 * Whether chats are saved, and where, when a brain moves to the opt-in rust-next engine and back. The old brain has that in its own table, this one in
 * `chats.json` beside it. What the owner chose last, in either, is what both say after a move.
 */
import type { BrainEngine } from '../../core/engine.ts';
import { resolveArchiveEnabled } from '../../core/transcripts/archive-default.ts';
import { ARCHIVE_SOURCE_KEY, archiveTimeZone, configuredSource, PIN_PREFIX, resolvePrivacy, setArchiveEnabled } from '../../core/transcripts/archive.ts';
import { savedUpTo } from '../../core/transcripts/archive-maintenance.ts';
import { readArchiveLedger } from '../../core/transcripts/archive-pending.ts';
import { archiveState, keepArchiveState, names } from './archive.ts';

const chosen = async (engine: BrainEngine) => { const { source, enabled } = await resolveArchiveEnabled(engine); return source === 'explicit' ? enabled : undefined; };

/** One line for the owner. Turned on in a brain that others read too, chats wait for him to say so again: there each page named its readers, and here none does. */
export async function takeChats(engine: BrainEngine, dir: string): Promise<string> {
  const on = await chosen(engine), source = await configuredSource(engine), own = (await engine.getConfig(ARCHIVE_SOURCE_KEY))?.trim();
  const goesOn = on === true && !(await resolvePrivacy(engine)).shared;
  // One that isn't any is as good as none: the first run here takes this machine's.
  const timezone = on !== false ? await archiveTimeZone(engine, source).then(z => z.timezone, e => { if (e instanceof RangeError) return undefined; throw e; }) : undefined;
  // Where the old engine's upkeep stopped. Without it, only the last days would be saved.
  const reached = on === false ? undefined : await savedUpTo(engine, timezone ?? 'UTC');
  const made = names(dir);
  for (const { slug } of await readArchiveLedger(engine, source)) if (slug) made.add(source, slug);
  keepArchiveState(dir, { ...(own ? { source } : {}), ...(on === false ? { off: true } : goesOn ? { off: false, ...(timezone ? { timezone } : {}) } : {}), ...(reached ? { reached } : {}) });
  const older = on === false || reached ? '' : ' Older chats that the old brain hadn\'t saved yet are saved with gbrain transcripts archive backfill.';
  return on === false ? 'Chats stay off, as you set it. gbrain transcripts archive on turns them on.' : goesOn ? `New chats go on being saved, while gbrain autopilot runs.${older}`
    : `New chats are saved once you run gbrain transcripts archive on.${on ? ' It was on in the old brain, but others read this one too, and here a chat\'s page doesn\'t name its readers.' : ''}${older}`;
}

export async function returnChats(engine: BrainEngine, dir: string): Promise<void> {
  const { off, source, timezone } = archiveState(dir);
  if (source && source !== await configuredSource(engine)) await engine.setConfig(ARCHIVE_SOURCE_KEY, source);
  // Its days are as in this zone. In another one a turn could belong to the day before, and be saved twice.
  const its = source ?? await configuredSource(engine);
  if (timezone && !(await engine.getConfig(`${PIN_PREFIX}${its}`))?.trim()) await engine.setConfig(PIN_PREFIX + its, timezone);
  if (off !== undefined && await chosen(engine) !== !off) await setArchiveEnabled(engine, !off);
}
