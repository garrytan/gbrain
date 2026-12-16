/**
 * `gbrain extract --link-drift`: preview, then apply, the re-extraction of pages whose stored links an older extractor
 * derived (#8358). Logic in core/link-drift.ts; this file parses flags and prints.
 */
import type { BrainEngine } from '../core/engine.ts';
import { applyLinkDrift, previewLinkDrift, LINK_DRIFT_DEFAULT_LIMIT, LINK_DRIFT_MAX_LIMIT, type LinkDriftPreview } from '../core/link-drift.ts';
import { usageError } from '../cli/cli-error.ts';
import { setCliExitVerdict } from '../core/cli-force-exit.ts';

export const LINK_DRIFT_HELP = `  gbrain extract --link-drift [--source-id ID] [--limit ${LINK_DRIFT_DEFAULT_LIMIT}] [--after-slug SLUG] [--json]
      Read-only (#8358): pages of one slug window whose stored links differ from
      what the current extractor derives (a fix to link inference reaches a page
      only when it is extracted again), with the edges re-extraction would
      retype, reverse, add or remove, and a digest. next_after_slug continues.
      Add --apply-digest DIGEST (same window flags) to re-extract exactly the
      pages that window lists; refused when the drift changed since. Local only.
`;

const FLAGS_WITH_VALUE = new Set(['--source-id', '--limit', '--after-slug', '--apply-digest']);
const FLAGS = new Set(['--link-drift', '--json', ...FLAGS_WITH_VALUE]);

export function parseLinkDriftArgs(args: string[]) {
  const value = (flag: string) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!FLAGS.has(arg)) throw usageError(`Unknown argument for --link-drift: ${arg}`, LINK_DRIFT_HELP.trim(), { code: 'unknown_flag' });
    if (FLAGS_WITH_VALUE.has(arg)) {
      const v = args[i + 1];
      if (v === undefined || v.startsWith('--')) throw usageError(`${arg} needs a value`, LINK_DRIFT_HELP.trim());
      i++;
    }
  }
  const rawLimit = value('--limit');
  const limit = rawLimit === undefined ? LINK_DRIFT_DEFAULT_LIMIT : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > LINK_DRIFT_MAX_LIMIT) {
    throw usageError(`--limit must be an integer from 1 to ${LINK_DRIFT_MAX_LIMIT}`, LINK_DRIFT_HELP.trim());
  }
  const digest = value('--apply-digest');
  if (digest !== undefined && !/^[0-9a-f]{64}$/.test(digest)) throw usageError('--apply-digest takes the 64-character digest a preview printed', LINK_DRIFT_HELP.trim());
  return { sourceId: value('--source-id') ?? 'default', limit, afterSlug: value('--after-slug') ?? '', json: args.includes('--json'), digest };
}

function windowFlags(o: { sourceId: string; limit: number; afterSlug: string }): string {
  return [`--source-id ${o.sourceId}`, o.limit !== LINK_DRIFT_DEFAULT_LIMIT ? `--limit ${o.limit}` : '', o.afterSlug ? `--after-slug ${o.afterSlug}` : ''].filter(Boolean).join(' ');
}

function printPreview(p: LinkDriftPreview, o: { sourceId: string; limit: number; afterSlug: string }) {
  const t = p.totals;
  console.log(`Link drift, source ${p.source_id}: ${p.drifted} of ${p.scanned} page(s) differ from the current extractor`
    + ` (${t.retyped} retyped, ${t.reversed} reversed, ${t.added} to add, ${t.removed} to remove)${p.skipped ? `; ${p.skipped} skipped` : ''}.`);
  if (p.pending) console.log(`  ${p.pending} page(s) are already stale for extraction and not counted: gbrain extract --stale re-derives them.`);
  for (const page of p.pages.slice(0, 20)) {
    const parts = [
      ...page.retyped.map(e => `${e.from} -> ${e.to}: ${e.was} => ${e.type}`),
      ...page.reversed.map(e => `${e.to} -> ${e.from} (${e.type}) becomes ${e.from} -> ${e.to}`),
      ...page.added.map(e => `+ ${e.from} -> ${e.to} (${e.type})`),
      ...page.removed.map(e => `- ${e.from} -> ${e.to} (${e.type})`),
    ];
    console.log(`  ${page.slug}: ${parts.slice(0, 4).join('; ')}${parts.length > 4 ? `; +${parts.length - 4} more` : ''}`);
  }
  if (p.pages.length > 20) console.log(`  ... ${p.pages.length - 20} more page(s); --json lists every one`);
  if (p.drifted) console.log(`Apply: gbrain extract --link-drift ${windowFlags(o)} --apply-digest ${p.digest}`);
  if (p.next_after_slug) console.log(`Next window: gbrain extract --link-drift ${windowFlags({ ...o, afterSlug: p.next_after_slug })}`);
}

export async function runLinkDrift(engine: BrainEngine, args: string[], authority?: { remote: boolean }) {
  if (authority?.remote === true) throw new Error('Link drift is a local operator repair; run it on the brain host');
  const o = parseLinkDriftArgs(args);
  if (o.digest === undefined) {
    const preview = await previewLinkDrift(engine, o);
    if (o.json) console.log(JSON.stringify(preview, null, 2));
    else printPreview(preview, o);
    return;
  }
  const result = await applyLinkDrift(engine, { ...o, confirm: o.digest });
  if (o.json) console.log(JSON.stringify(result, null, 2));
  else if (result.status === 'applied') {
    console.log(`Re-extracted ${result.pages} of ${result.drifted} drifted page(s): ${result.created} link(s) created, ${result.removed} removed`
      + `${result.skipped ? `; ${result.skipped} skipped (edited since the preview, or blocked)` : ''}. Preview again to check.`);
  } else if (result.status === 'unchanged') console.log('No drift in this window; nothing to apply.');
  if (result.status === 'digest_mismatch') {
    console.error(`The drift in this window changed since the preview (${result.drifted} page(s) now); nothing was written. `
      + `Preview again and confirm the new digest: gbrain extract --link-drift ${windowFlags(o)}`);
    setCliExitVerdict(1);
  }
}
