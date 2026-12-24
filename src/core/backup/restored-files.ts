/**
 * What a restore does with archived files that programs take their settings from. Never written: a `.git` entry, a folder
 * Git treats as a repository without one, a `.env` file (`backup create` leaves these out too), and `bunfig.toml`,
 * `tsconfig.json` and `jsconfig.json`. Those settings are chosen on the restoring machine. Files that agents, editors and
 * shells read are written as archived and named, so the owner can look at them before opening the folder.
 */
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';

/**
 * A name as the file systems Git and Bun run on read it: without ignorable characters, in any case and in either way of
 * writing an accent. Folding both ways brings letters such as \u017f, \u1e9e and \u0390 together with their other forms.
 */
const plainName = (name: string): string => name.replace(/[\u200c-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, '')
  .normalize('NFD').toLowerCase().toUpperCase().toLowerCase().normalize('NFC');
/** The same for a folder: Windows drops dots and spaces at the end. */
const plainFolder = (name: string): string => plainName(name).replace(/[. ]+$/, '');
/** A Windows short name, which stands for another folder. */
const SHORT_NAME = /^[^.]{1,8}~\d/;
const GIT = 'Git takes its settings from it';
const BY_NAME: ReadonlyArray<[match: (name: string) => boolean, why: string]> = [
  [name => /^(?:\.git|git~\d+)[. ]*$/.test(plainName(name)), GIT],
  [name => plainName(name).startsWith('.env'), 'programs started in its folder take their settings from it'],
  [name => /^(?:bunfig\.toml|[jt]sconfig\.json)[. ]*$/.test(plainName(name)), 'Bun takes its settings from it'],
];

const READ_BY_TOOLS = new Set([
  '.claude', '.codex', '.cursor', '.gemini', '.vscode', '.idea', '.devcontainer', '.husky',
  'claude.md', 'claude.local.md', 'agents.md', 'agents.override.md', 'gemini.md', '.mcp.json', '.cursorrules', '.windsurfrules',
  'mise.toml', '.mise.toml', '.gitconfig', '.gitmodules',
  '.profile', '.bashrc', '.bash_profile', '.bash_login', '.zshrc', '.zshenv', '.zprofile', '.zlogin',
]);
const NAMED_MAX = 20;

/** The shortest leading part of `path` whose last name matches, or null. */
function upTo(path: string, match: (name: string) => boolean): string | null {
  const parts = path.split('/');
  const at = parts.findIndex(match);
  return at < 0 ? null : parts.slice(0, at + 1).join('/');
}

/**
 * Folders Git opens as a repository without `.git`: HEAD beside objects and refs, or beside a commondir file that points at
 * them. Two spellings that are one folder on macOS or Windows count together; under a short name any one of those parts is enough.
 */
function bareRepositories(paths: readonly string[]): string[] {
  const folders = new Map<string, { spellings: Set<string>; names: Set<string> }>();
  for (const path of paths) {
    const parts = path.split('/');
    parts.forEach((name, i) => {
      const above = parts.slice(0, i);
      const key = above.map(plainFolder).join('/');
      const folder = folders.get(key) ?? { spellings: new Set<string>(), names: new Set<string>() };
      folder.spellings.add(above.join('/'));
      folder.names.add(plainFolder(name));
      folders.set(key, folder);
    });
  }
  return [...folders].filter(([key, { names }]) => key.split('/').some(part => SHORT_NAME.test(part))
    ? ['head', 'commondir', 'objects', 'refs'].some(name => names.has(name))
    : names.has('head') && (names.has('commondir') || (names.has('objects') && names.has('refs')))).flatMap(([, { spellings }]) => [...spellings]);
}

/**
 * The archived paths (relative to the restored root) that no restore writes, outermost first, each with the reason. A managed
 * path without a file comes back as an empty folder, which is all Git needs of `objects` and `refs`, so those count too.
 */
export function pathsToLeaveOut(paths: readonly string[], managed: readonly string[] = []): Array<{ path: string; why: string }> {
  const found = new Map<string, string>();
  for (const path of paths) for (const [match, why] of BY_NAME) { const at = upTo(path, match); if (at !== null) found.set(at, why); }
  for (const folder of bareRepositories([...paths, ...managed])) found.set(folder, GIT);
  return [...found].filter(([path]) => ![...found.keys()].some(other => other !== path && (other === '' || path.startsWith(`${other}/`))))
    .map(([path, why]) => ({ path, why })).sort((a, b) => (a.path < b.path ? -1 : 1));
}

/** Removes those paths from the unpacked archive before it is published; returns the lines the restore prints, the managed paths to create and which paths it left out. */
export function leaveOutActingFiles(files: string, paths: readonly string[], managed: readonly string[]): { notices: string[]; managed: string[]; leftOut: (path: string) => boolean } {
  const left = pathsToLeaveOut(paths, managed);
  for (const { path } of left) rmSync(join(files, path), { recursive: true, force: true });
  const kept = [...new Set(paths.filter(path => existsSync(join(files, path))).map(path => upTo(path, name => READ_BY_TOOLS.has(name.toLowerCase()))).filter(path => path !== null))].sort();
  const notices = [
    ...left.map(({ path, why }) => `Left out ${path || 'every archived file'}: ${why}. It is still in the backup file.`),
    ...(left.length ? ['To get a file or folder that was left out: gbrain backup extract <backup file> --file "<its path as printed here>" --output <new absolute path>.'] : []),
    ...(kept.length ? [`Restored files that agents, editors or shells read. Look at them before you open this folder in one: ${kept.slice(0, NAMED_MAX).join(', ')}${kept.length > NAMED_MAX ? ` and ${kept.length - NAMED_MAX} more` : ''}.`] : []),
  ];
  const leftOut = (path: string): boolean => left.some(({ path: out }) => out === '' || path === out || path.startsWith(`${out}/`));
  return { notices, managed: managed.filter(path => !leftOut(path)), leftOut };
}
