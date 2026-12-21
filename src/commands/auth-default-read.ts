/** How `gbrain auth` shows a token's default read scope (`--default-read`). commands/auth.ts imports these. */
import type { DefaultReadGrant } from '../core/grants/model.ts';

const render = (mode: DefaultReadGrant | undefined) => mode === 'write_source'
  ? 'write-source (a read that names no source stays in the write source)' : 'granted-sources';

/** A token rescope's default-read line; nothing when it is unset on both sides. */
export function defaultReadRescopeLines(before: DefaultReadGrant | undefined, after: DefaultReadGrant | undefined): string[] {
  if (!before && !after) return [];
  const [was, now] = [render(before), render(after)];
  return [`  Default read: ${was === now ? now : `${was} -> ${now}`}`];
}

/** The `--default-read` lines of `gbrain auth --help`. */
export const DEFAULT_READ_HELP = `     --default-read <write-source|granted-sources>        Token only: what a read that names no source covers. The
                                                          grant is unchanged: source_id, source_ids and __all__
                                                          still reach every granted source. granted-sources (default)
                                                          reads the whole grant`;
