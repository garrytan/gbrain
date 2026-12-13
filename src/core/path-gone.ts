/** A listed entry that is gone when it is read: deleted, or a parent folder replaced by a file. */
export function isPathGone(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}
