/**
 * Refuses to replace a config file that exists but cannot be read or parsed. `saveConfig` replaces the file by rename,
 * which needs no permission on the file, and its callers read a failed read as "no config": without this a
 * permission change, a disk error or a truncated file turns the next save into a file holding only the caller's keys.
 */
export function assertReplaceableConfig(path: string, read: (path: string) => string): void {
  let raw: string;
  try {
    raw = read(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return;
    throw new Error(`${path} exists but cannot be read (${code ?? String(error)}), so gbrain did not replace it: saving now would drop every setting in it. `
      + 'Fix the file\'s permissions or the disk, then run the command again. Nothing was changed.', { cause: error });
  }
  if (!raw.trim()) return;
  try {
    JSON.parse(raw);
  } catch (error) {
    throw new Error(`${path} is not valid JSON, so gbrain did not replace it: saving now would drop every setting in it. `
      + 'Repair the file or move it aside, then run the command again. Nothing was changed.', { cause: error });
  }
}
