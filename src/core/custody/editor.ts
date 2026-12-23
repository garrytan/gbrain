/**
 * Editors that keep no copy of what is typed. Each starts without the owner's settings and plugins, with swap, backup,
 * autosave, undo and history files off, and without a shell. Any other editor is never started: gbrain can't see where it
 * keeps copies.
 */
import { spawnSync } from '../spawn.ts';
import { realpathSync } from 'node:fs';
import { basename } from 'node:path';

type Kind = 'vim' | 'nvim' | 'nano' | 'emacs';
const VIM = 'silent! set nobackup nowritebackup noswapfile noundofile nomodeline history=0 secure';
const OPTIONS: Record<Kind, readonly string[]> = {
  vim: ['-Z', '-N', '-X', '-n', '-u', 'NONE', '-U', 'NONE', '-i', 'NONE', '--noplugin', '--cmd', VIM],
  nvim: ['--clean', '-n', '-i', 'NONE', '-u', 'NONE', '--noplugin', '--cmd', `${VIM} | silent! set shell=/usr/bin/false shada=`],
  // `-R` also turns off suspending and saving under another name, and `-I` the settings.
  nano: ['-R', '-I'],
  emacs: ['-Q', '-nw', '--eval', '(setq make-backup-files nil auto-save-default nil auto-save-list-file-prefix nil create-lockfiles nil enable-local-variables nil kill-emacs-hook nil)'],
};
/** What a program at this path is, from its own words. `vi` is often vim, and sometimes something that keeps recovery files. */
function kindOf(path: string, PATH: string): Kind | null {
  const { stdout, status } = spawnSync(path, ['--version'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], env: { PATH, TERM: 'dumb', HOME: '/nonexistent' } });
  if (status !== 0) return null;
  const first = stdout.split('\n', 2).join(' ');
  return /^VIM - Vi IMproved/.test(first) ? 'vim' : /^NVIM /.test(first) ? 'nvim' : /GNU nano/.test(first) ? 'nano' : /^GNU Emacs/.test(first) ? 'emacs' : null;
}
const NAMES = ['vim', 'nvim', 'vi', 'nano', 'emacs'];

export interface Editor { argv: string[]; name: string; /** Whether it saves unsaved text beside the file when it is ended. */ rescue: boolean; /** What the owner's settings ask for, when that one can't be used. */ instead: string | null }
/** The owner's editor when it is one of these, otherwise the first of them that is installed. Null when none is. */
export function pickEditor({ PATH = '', VISUAL, EDITOR }: NodeJS.ProcessEnv): Editor | null {
  const wanted = VISUAL || EDITOR || '', asked = basename(wanted.trim().split(/\s+/)[0] ?? '');
  for (const name of [...(NAMES.includes(asked) ? [asked] : []), ...NAMES]) {
    const found = Bun.which(name, { PATH }), path = found && realpathSync(found), kind = path && kindOf(path, PATH);
    if (path && kind) return { argv: [path, ...OPTIONS[kind]], name: kind, rescue: kind === 'nano', instead: asked && asked !== name ? asked : null };
  }
  return null;
}
