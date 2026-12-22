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
  status === 1 && !stdout.trim() && NO_CRONTAB.test(stderr.trim());

export function hasCronMarker(line: string, marker: string): boolean {
  let idx = line.indexOf(marker);
  while (idx !== -1) {
    const end = idx + marker.length;
    if (end === line.length || /\s/.test(line[end]!)) return true;
    idx = line.indexOf(marker, end);
  }
  return false;
}
