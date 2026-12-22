/** The text side of a source's scheduled pull: the launchd job on macOS, and crontab lines elsewhere. */
const xmlEsc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function generateBrainPullPlist(label: string, wrapperPath: string, gbrainDir: string, intervalSec: number): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xmlEsc(label)}</string>
  <key>ProgramArguments</key><array><string>${xmlEsc(wrapperPath)}</string></array>
  <key>StartInterval</key><integer>${intervalSec}</integer>
  <key>StandardOutPath</key><string>${xmlEsc(gbrainDir)}/brain-pull.log</string>
  <key>StandardErrorPath</key><string>${xmlEsc(gbrainDir)}/brain-pull.err</string>
</dict>
</plist>`;
}

export const plistMatchesWrapper = (plistBody: string, wrapperPath: string): boolean =>
  plistBody.includes(`<string>${xmlEsc(wrapperPath)}</string>`);

/** What `crontab -l` prints, alone, for a user without a crontab: Vixie, cronie, macOS and BSD; then BusyBox. */
const NO_CRONTAB = /^(?:crontab: )?no crontab for [^\s:]+$|^crontab: can't open '[^'/\n]+': No such file or directory$/i;

/** Whether a failed `crontab -l` means that this user has no crontab, rather than that it could not be read. */
export const saysNoCrontab = (status: number | null | undefined, stdout: string, stderr: string): boolean =>
  status === 1 && stdout === '' && NO_CRONTAB.test(stderr.trim());

export function hasCronMarker(line: string, marker: string): boolean {
  let idx = line.indexOf(marker);
  while (idx !== -1) {
    const end = idx + marker.length;
    if (end === line.length || /\s/.test(line[end]!)) return true;
    idx = line.indexOf(marker, end);
  }
  return false;
}

/**
 * Split a crontab into the lines to keep without gbrain's own line for one pull script, and the numbers of the lines about
 * that script which gbrain did not write in exactly this form: the user edited those, or another gbrain folder wrote them.
 * `commands` are the forms that gbrain versions have written the script's path in.
 */
export function claimCronLines(table: string, commands: string[], marker: string): { kept: string[]; edited: number[] } {
  const lines = table ? table.replace(/\n$/, '').split('\n') : [];
  const isOurs = (l: string) => commands.some(c => /^\*\/\d+ \* \* \* \* (.*)$/.exec(l)?.[1] === `${c} ${marker}`);
  const isAbout = (l: string) => hasCronMarker(l, marker) || commands.some(c => l.includes(c));
  return { kept: lines.filter(l => !isOurs(l)), edited: lines.flatMap((l, n) => (isAbout(l) && !isOurs(l) ? [n + 1] : [])) };
}

/** Why `sources harden` schedules nothing beside such lines, and what the user can do. */
export const editedCronNote = (edited: number[], sourceId: string, wrapper: string, repoPath: string): string =>
  `nothing was scheduled and your crontab was not changed, because line ${edited.join(' and line ')} of it already names this source's pull, but not the way gbrain writes it here. ` +
  `The pull script ${wrapper} now pulls ${repoPath}, also when such a line runs it. ` +
  'If it is your own schedule, keep it. If it belongs to another brain that has a source with the same id, keep it, and add this source under another id if you want both pulled. ' +
  `If you no longer need it, delete it with crontab -e and run gbrain sources harden ${sourceId} again`;
