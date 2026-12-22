/**
 * `gbrain sources set-owner-only <id> <on|off> [--dry-run] [--expect <on|off>] [--yes] [--json]`: sets `config.owner_only`,
 * which keeps a source's pages, and the pages derived from them, to the brain owner (access/owner-only.ts). Preview-first
 * like `set-extract-atoms`. `off` opens pages, so it also needs `--yes`, and it is refused for an iMessage source, which
 * is always owner-only, also after a backup restore detached it. A local command: no MCP tool reaches it, and an
 * enforced member's CLI refuses it.
 */
import type { BrainEngine } from '../core/engine.ts';
import { setCliExitVerdict } from '../core/cli-force-exit.ts';
import { OperationError, opError } from '../core/ops/contract.ts';
import { cliRenderContext, toAgentError } from '../core/agent-output.ts';
import { isOwnerOnlySourceConfig, OWNER_ONLY_FLAG, OWNER_ONLY_KINDS, OWNER_ONLY_LINEAGE_SINCE } from '../core/access/owner-only.ts';
import { ensureOwnerOnlyMarkTriggersAtRun } from '../core/access/owner-only-marks.ts';
import { pagesFollowingSource } from '../core/engine-sql/owner-only-pages.ts';

const USAGE = 'gbrain sources set-owner-only <id> <on|off> [--dry-run] [--expect <on|off>] [--yes] [--json]';
type Switch = 'on' | 'off';
const isSwitch = (value: unknown): value is Switch => value === 'on' || value === 'off';
const PAGES_SHOWN = 20;

export interface SetOwnerOnlyResult {
  source_id: string; dry_run: boolean; current: Switch; target: Switch; changed: boolean;
  /** Live pages this closes or opens: in the source, and elsewhere but derived from it. Null where they are not counted. */
  pages: number | null;
  derived_pages: number | null;
  /** `off`: the first pages that become readable, as <source>:<slug>. */
  opened?: string[];
  apply?: string[];
}
type Args = { sourceId: string; target: Switch; dryRun: boolean; yes: boolean; expect?: Switch };

function parseArgs(args: string[]): Args {
  const positional: string[] = [];
  let expect: string | undefined, dryRun = false, yes = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--json') continue;
    if (arg === '--dry-run') { dryRun = true; continue; }
    if (arg === '--yes') { yes = true; continue; }
    if (arg === '--expect') { expect = args[++i] ?? ''; continue; }
    if (arg.startsWith('-')) throw opError('invalid_params', `Unknown flag ${arg}.`, `Usage: ${USAGE}`);
    positional.push(arg);
  }
  const [sourceId, target] = positional;
  if (!sourceId || !isSwitch(target) || positional.length > 2) throw opError('invalid_params', 'Name one source and on or off.', `Usage: ${USAGE}`);
  if (expect !== undefined && !isSwitch(expect)) throw opError('invalid_params', '--expect takes on or off.', `Usage: ${USAGE}`);
  return { sourceId, target, dryRun, yes, ...(expect ? { expect } : {}) };
}

/** The source's kind, or the one it had before the backup restores that detached it. Null when a restore's record cannot say. */
async function originalKind(engine: BrainEngine, id: string, config: Record<string, unknown>): Promise<string | null> {
  const seen = new Set<string>();
  let at: Record<string, unknown> = config;
  while (at.kind === undefined && typeof at.restore_detached === 'string') {
    if (seen.has(at.restore_detached)) return null;
    seen.add(at.restore_detached);
    try {
      const record = JSON.parse((await engine.getConfig(`restore.${at.restore_detached}.detached_execution`))!) as { sources: Array<{ id: string; config: unknown }> };
      const earlier = record.sources.find(source => source.id === id)!.config;
      at = (typeof earlier === 'string' ? JSON.parse(earlier) : earlier) as Record<string, unknown>;
      if (!at || typeof at !== 'object') return null;
    } catch { return null; }
  }
  return typeof at.kind === 'string' ? at.kind : '';
}

type Counted = Pick<SetOwnerOnlyResult, 'pages' | 'derived_pages' | 'opened'>;

/** Counts the pages the change closes or opens and, unless it is a preview, sets the flag in the same transaction. */
async function apply(engine: BrainEngine, id: string, target: Switch, preview: boolean): Promise<Counted> {
  const patch = { [OWNER_ONLY_FLAG]: target === 'on' };
  const gone = () => opError('invalid_params', `Source ${id} went away; nothing changed.`, 'gbrain sources list prints the active sources.');
  if (engine.kind === 'rust') {
    const pages = (await engine.countPagesBy({ sourceId: id })).total.pages;
    const opened = target === 'off' ? [...await engine.getAllSlugs({ sourceId: id })].sort().slice(0, PAGES_SHOWN).map(slug => `${id}:${slug}`) : undefined;
    if (!preview && !await engine.updateSourceConfig(id, patch)) throw gone();
    return { pages, derived_pages: null, ...(opened ? { opened } : {}) };
  }
  const run = async (tx: BrainEngine): Promise<Counted> => {
    const counted = Number(await tx.getConfig('version')) >= OWNER_ONLY_LINEAGE_SINCE;
    // Before `on`, the pages open now; after `off`, the ones another owner-only source or a mark keeps closed do not count.
    let moved = counted && target === 'on' ? (await pagesFollowingSource(tx, id)).filter(page => !page.owner_only) : [];
    if (!preview) {
      if (!await tx.updateSourceConfig(id, patch)) throw gone();
      // Search results cached under the earlier setting.
      await tx.clearQueryCache();
    }
    if (counted && target === 'off') moved = (await pagesFollowingSource(tx, id)).filter(page => preview || !page.owner_only);
    if (!counted) return { pages: null, derived_pages: null };
    return { pages: moved.length, derived_pages: moved.filter(page => page.source_id !== id).length,
      ...(target === 'off' ? { opened: moved.slice(0, PAGES_SHOWN).map(page => `${page.source_id}:${page.slug}`) } : {}) };
  };
  return preview ? run(engine) : engine.transaction(run);
}

async function setOwnerOnly(engine: BrainEngine, opts: Args): Promise<SetOwnerOnlyResult> {
  const { sourceId: id, target } = opts;
  const src = (await engine.listAllSources({ includeArchived: true })).find(source => source.id === id);
  if (!src) {
    throw opError('invalid_params', `No source ${id}.`, 'gbrain sources list prints the active sources.',
      { fix: { argv: ['gbrain', 'sources', 'list', '--json'], consent: [], actor: 'agent', requires_exclusive: false, why: 'Lists the active source ids, read-only.' } });
  }
  const current: Switch = isOwnerOnlySourceConfig(src.config) ? 'on' : 'off';
  const preview = ['gbrain', 'sources', 'set-owner-only', id, target, '--dry-run', '--json'];
  if (opts.expect && opts.expect !== current) {
    throw opError('preview_changed', `Owner-only is ${current} for source ${id}, not ${opts.expect} as the preview showed; nothing changed.`,
      `Preview again with ${preview.join(' ')} and apply the command it prints.`,
      { fix: { argv: preview, consent: [], actor: 'agent', requires_exclusive: false, why: 'Shows the current state and the apply command for it; changes nothing.' } });
  }
  if (target === 'off' && current === 'on') {
    const kind = await originalKind(engine, id, src.config as Record<string, unknown>);
    if (kind === null) throw opError('invalid_params', `The record of the restore that detached source ${id} is missing or unreadable, so gbrain cannot tell whether it was an iMessage source; nothing changed.`, 'Leave the source owner-only.');
    if (OWNER_ONLY_KINDS.includes(kind)) throw opError('invalid_params', `Source ${id} holds iMessage messages, which are always owner-only; nothing changed.`, 'Leave the source owner-only.');
  }
  const applyArgv = ['gbrain', 'sources', 'set-owner-only', id, target, '--expect', current, ...(target === 'off' ? ['--yes'] : [])];
  if (current === target) return { source_id: id, dry_run: opts.dryRun, current, target, changed: false, pages: 0, derived_pages: 0 };
  if (opts.dryRun || (target === 'off' && !opts.yes)) {
    const result: SetOwnerOnlyResult = { source_id: id, dry_run: true, current, target, changed: true, ...await apply(engine, id, target, true), apply: applyArgv };
    if (opts.dryRun) return result;
    throw opError('confirmation_required', `${describe(result).split('\nApply: ')[0]} Nothing changed.`, 'Ask the owner of the brain, then run the command in fix with their yes.',
      { fix: { argv: applyArgv, consent: [], actor: 'agent', requires_exclusive: false, ask_user: true, why: 'Opens the source to everyone who can read it.',
        user_message: `Open source ${id} to everyone who can read it? It is readable only by you now; ${result.pages ?? 'all its'} page(s) can become readable to others.` } });
  }
  const result: SetOwnerOnlyResult = { source_id: id, dry_run: false, current, target, changed: true, ...await apply(engine, id, target, false) };
  // A trigger missing until now would let a later delete of one of these pages leave no mark on what derives from it.
  if (target === 'on' && engine.kind !== 'rust') await ensureOwnerOnlyMarkTriggersAtRun(engine, true);
  return result;
}

const DELETED_INPUT = 'Pages made from input that no longer exists may still be open.';

function describe(r: SetOwnerOnlyResult): string {
  if (!r.changed) return `Source "${r.source_id}": owner-only is already ${r.current}; nothing changed.${r.target === 'on' ? ` ${DELETED_INPUT}` : ''}`;
  const count = r.pages === null ? 'its pages and the pages made from them (not counted on this schema)'
    : r.derived_pages === null ? `its ${r.pages} page(s), and the pages made from them (not counted on this engine)`
      : `${r.pages} page(s), ${r.derived_pages} of them in other sources and made from this one`;
  if (r.target === 'on') {
    return `Source "${r.source_id}": ${r.dry_run ? 'owner-only is off; on would close' : 'owner-only is now on. Closed to everyone but the owner:'} ${count}${r.dry_run ? ' to everyone but the owner' : ''}. ${DELETED_INPUT}${r.apply ? `\nApply: ${r.apply.join(' ')}` : ''}`;
  }
  const shown = r.opened?.length ? `:\n${r.opened.map(page => `  ${page}`).join('\n')}${r.pages! > r.opened.length ? `\n  and ${r.pages! - r.opened.length} more` : ''}\n` : '. ';
  return `Source "${r.source_id}": ${r.dry_run ? 'owner-only is on; off can open' : 'owner-only is now off. Opened'} to everyone who can read their sources: ${count}${shown}${r.apply ? `\nApply: ${r.apply.join(' ')}` : ''}`;
}

export async function runSetOwnerOnly(engine: BrainEngine, args: string[]): Promise<void> {
  const json = args.includes('--json');
  try {
    const result = await setOwnerOnly(engine, parseArgs(args));
    console.log(json ? JSON.stringify({ ...result, ...(result.target === 'on' ? { note: DELETED_INPUT } : {}) }) : describe(result));
  } catch (error) {
    if (!(error instanceof OperationError)) throw error;
    const env = toAgentError(error, { transport: 'cli', command: 'sources set-owner-only', render: cliRenderContext() });
    console.log(json ? JSON.stringify(env) : `Refused (${error.code}): ${error.message}\nFix: ${error.suggestion ?? USAGE}`);
    setCliExitVerdict(error.code === 'confirmation_required' ? 3 : error.code === 'invalid_params' ? 2 : 1);
  }
}
