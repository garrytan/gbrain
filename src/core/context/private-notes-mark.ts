/**
 * Whether the owner's private notes were shown in a Claude Code or Codex session: a hook that shows one puts
 * PRIVATE_NOTES_MARK into the context the harness records. What GBrain then keeps of the whole session is private: its
 * archive and imported pages, and the facts taken from it. An answer can repeat a note in other words, so nothing less
 * than the session is told apart.
 */
import { closeSync, openSync, readSync } from 'node:fs';
import { PRIVATE_NOTES_MARK_TEXT } from './turn-context-envelope.ts';

const CHUNK_BYTES = 1024 * 1024;

/** True when the transcript holds the mark anywhere, or can't be read. Only the harnesses whose hooks show such notes. */
export function showedPrivateNotes(harness: string | undefined, path: string | undefined): boolean {
  if (harness !== 'claude-code' && harness !== 'codex') return false;
  if (!path) return true;
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const mark = Buffer.from(PRIVATE_NOTES_MARK_TEXT);
    const buf = Buffer.alloc(CHUNK_BYTES + mark.length);
    for (let at = 0; ;) {
      const read = readSync(fd, buf, 0, buf.length, at);
      if (buf.subarray(0, read).includes(mark)) return true;
      if (read < mark.length) return false;
      at += read - mark.length + 1;
    }
  } catch { // silent-read-ok: a transcript that can't be read may hold private notes, so it counts as one that does
    return true;
  } finally { if (fd !== undefined) closeSync(fd); }
}
