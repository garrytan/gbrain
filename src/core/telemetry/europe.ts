/**
 * Where a new install is asked about usage counts instead of being told
 * (docs/guides/telemetry.md). This is the one list: every Europe/* zone, the
 * European zones IANA files under another region (the EU's regions overseas
 * among them), and their old names. No
 * zone, UTC, a bare offset or anything else without a place in its name says
 * nothing about where somebody is, so it counts as Europe too.
 */
const EUROPEAN_ZONES: ReadonlySet<string> = new Set([
  'Atlantic/Reykjavik', 'Atlantic/Canary', 'Atlantic/Madeira', 'Atlantic/Azores', 'Atlantic/Faroe', 'Atlantic/Faeroe', 'Atlantic/Jan_Mayen',
  'Arctic/Longyearbyen', 'Asia/Nicosia', 'Asia/Famagusta', 'Asia/Istanbul', 'Africa/Ceuta',
  'America/Guadeloupe', 'America/Martinique', 'America/Cayenne', 'America/Marigot', 'Indian/Reunion', 'Indian/Mayotte',
]);
/** Regions outside Europe. A name under none of them, such as UTC, Etc/GMT+8, GB or CET, is not a usable place. */
const OTHER_REGIONS: ReadonlySet<string> = new Set(['Africa', 'America', 'Antarctica', 'Asia', 'Atlantic', 'Australia', 'Indian', 'Pacific', 'US', 'Canada', 'Brazil', 'Chile', 'Mexico']);

export function asksLikeEurope(zone: string | undefined): boolean {
  const name = zone?.trim() ?? '';
  const [region, city] = name.split('/');
  return !city || EUROPEAN_ZONES.has(name) || !OTHER_REGIONS.has(region!);
}

export function systemTimeZone(): string | undefined {
  try { return new Intl.DateTimeFormat().resolvedOptions().timeZone || undefined; } catch { return undefined; } // silent-read-ok: no usable zone is asked like Europe
}
