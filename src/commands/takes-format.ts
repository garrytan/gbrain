/**
 * Pure, engine-free human formatters for `gbrain takes`, shared by the local
 * CLI (`src/commands/takes.ts`) and thin-client routing
 * (`src/commands/thin-client-routing.ts`). Keep free of engine, database, and
 * filesystem imports.
 */

export interface TakeSearchHitView {
  page_slug: string;
  row_num: number;
  kind: string;
  holder: string;
  weight: number;
  score: number;
  claim: string;
}

export function formatTakesSearchHits(
  hits: readonly TakeSearchHitView[],
  query: string,
  opts: { semantic?: boolean } = {},
): string {
  if (hits.length === 0) {
    return `No ${opts.semantic ? 'semantic ' : ''}takes match "${query}".`;
  }
  return hits
    .map((h) => {
      const weight = Number(h.weight);
      const score = Number(h.score);
      const wStr = Number.isFinite(weight) ? weight.toFixed(2) : String(h.weight ?? '?');
      const sStr = Number.isFinite(score) ? score.toFixed(2) : String(h.score ?? '?');
      return `${h.page_slug}#${h.row_num} [${h.kind} • ${h.holder} • w=${wStr} • s=${sStr}]\n  ${h.claim}\n`;
    })
    .join('\n');
}
