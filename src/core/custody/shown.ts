/** Text that came from a backup, a folder or a path, made safe to show and to copy into a shell. */
const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/;
const EVERY_HIDDEN = new RegExp(HIDDEN, 'g');

/** Control, line-breaking and direction-changing characters could hide or forge part of what the owner reads. */
export const hasHidden = (text: string): boolean => HIDDEN.test(text);
export const visible = (text: string): string => text.replace(EVERY_HIDDEN, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);

/** One shell word that names exactly this path. A leading `~/` stays outside the quotes, so the shell still expands it. */
export function shellPath(path: string): string {
  if (path.startsWith('~/')) return `~/${path.length > 2 ? shellPath(path.slice(2)) : ''}`;
  const text = visible(path.startsWith('-') ? `./${path}` : path);
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`;
}
