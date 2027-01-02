/**
 * A body region as pages store it (#11933): without leading blank lines and trailing whitespace. The first line keeps its
 * indentation (spaces and tabs), which is structure in markdown: a code block, a list's level.
 */
export function trimBody(text: string): string {
  const trimmed = text.trimEnd();
  let start = trimmed.length - trimmed.trimStart().length;
  while (start > 0 && (trimmed[start - 1] === ' ' || trimmed[start - 1] === '\t')) start--;
  return trimmed.slice(start);
}

/** A body region without the spaces and tabs it starts with. */
export const withoutIndentation = (text: string): string => text.replace(/^[ \t]+/, '');

export interface BodyRegions { compiled_truth?: string | null; timeline?: string | null }
const indentation = (text: string | null | undefined) => /^[ \t]*/.exec(text ?? '')![0];

/** Whether both regions of two bodies start with the same indentation, which the content hash leaves out (`contentHash`). The start of each region is enough. */
export const sameStart = (a: BodyRegions, b: BodyRegions): boolean => indentation(a.compiled_truth) === indentation(b.compiled_truth) && indentation(a.timeline) === indentation(b.timeline);

/**
 * #11933: before that fix an import stored a body without the indentation of its first line, and the file kept it. A
 * file that differs from the stored body by that alone still holds the page, so a comparison reads it as stored; an
 * import reads the file as written.
 */
export function keepStoredFlushStart<T extends { compiled_truth: string; timeline?: string | null }>(file: T, stored?: BodyRegions | null): T {
  for (const region of ['compiled_truth', 'timeline'] as const) {
    const kept = stored?.[region], text = file[region];
    if (typeof kept === 'string' && typeof text === 'string' && kept !== text && withoutIndentation(text) === kept) file[region] = kept;
  }
  return file;
}
