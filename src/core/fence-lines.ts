/**
 * The fence state after `line`, or undefined when `line` is not a fence line in state `open` (the opening run, null
 * outside a fence). A fence closes only on a run of its own character, at least as long, with nothing after it, so
 * a ``` inside a ```` block or a ~~~ inside a ``` block is code (#9048's rule, for the bare timeline scan).
 */
export function stepFence(open: string | null, line: string): string | null | undefined {
  const m = /^\s*(`{3,}|~{3,})(.*)$/s.exec(line);
  if (!m) return undefined;
  const run = m[1]!, rest = m[2]!;
  if (open === null) return run[0] === '`' && rest.includes('`') ? undefined : run;
  return run[0] === open[0] && run.length >= open.length && !rest.trim() ? null : undefined;
}

/** Indices of the lines inside a closed fenced code block, fence lines included. An unclosed fence covers nothing. */
export function closedFenceLines(lines: readonly string[]): Set<number> {
  const covered = new Set<number>();
  let open: string | null = null, start = 0;
  for (let i = 0; i < lines.length; i++) {
    const next = stepFence(open, lines[i]!);
    if (next === undefined) continue;
    if (next === null) for (let j = start; j <= i; j++) covered.add(j);
    else start = i;
    open = next;
  }
  return covered;
}
