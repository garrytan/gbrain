/** Where a body's text starts: past its leading blank lines, at the indentation (spaces and tabs) of its first line. */
function bodyTextStart(text: string): number {
  let start = text.length - text.trimStart().length;
  while (start > 0 && (text[start - 1] === ' ' || text[start - 1] === '\t')) start--;
  return start;
}

/**
 * A body region as pages store it (#11933): without leading blank lines and trailing whitespace. The first line keeps
 * its indentation, which is structure in markdown (a code block, a list's level).
 */
export function trimBody(text: string): string {
  const trimmed = text.trimEnd();
  return trimmed.slice(bodyTextStart(trimmed));
}
