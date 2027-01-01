/**
 * gbrain pages — page-level operator commands. v0.26.5+.
 *
 * The first subcommand: `pages purge-deleted [--older-than HOURS|Nh|Nd] [--retry-parked] [--dry-run] [--json] [--yes]`.
 * `pages unsearchable` (#6696 B3) lists embedding-state rows; its body is pages-unsearchable.ts.
 * `pages ghosts [--source <id>] [--json]` (#6696 B5, pages-ghosts.ts) lists ghost pages, read-only.
 * `pages status <slug...> [--source <id>] [--json]` (#7179, pages-status.ts) says whether each page is searchable and why, read-only.
 * `pages kept` (pages-kept.ts) lists, shows, restores and erases the copies the nightly cleanup kept of deleted pages.
 * `pages prune-history` (#9737, pages-prune-history.ts) removes saved versions from pages' history, preview first.
 * Manual escape hatch alongside the autopilot purge phase. Hard-deletes pages
 * whose `deleted_at` is older than the cutoff; cascades to content_chunks,
 * page_links, chunk_relations via existing FKs.
 */
import type { BrainEngine } from '../core/engine.ts';
import { guardPurgeSet, notHeld, purgeConsentRequest, purgeDeletedPagesCoordinated, readPurgeRetentionHours, rebuildNote, selectPurgeCandidates, withApproved } from '../core/persistence/purge-deleted.ts';
import { PURGE_PARK_LIMIT } from '../core/persistence/purge-parks.ts';
import { setCliExitVerdict } from '../core/cli-force-exit.ts';
import { OperationError } from '../core/ops/contract.ts';
import { consentGate } from '../core/consent-cli.ts';
import { strictArgsRefusal } from '../cli/strict-args.ts';
import { PAGES_SUBCOMMANDS, ROUTERS, subcommandHelpRequested } from '../cli/subcommands.ts';

const SOFT_DELETE_TTL_HOURS_DEFAULT = 72;

export { PAGES_SUBCOMMANDS as SUBCOMMANDS } from '../cli/subcommands.ts';

export interface PurgeArgs { olderThanHours: number; dryRun: boolean; json: boolean; retryParked: boolean; approvalId?: string; allowBulkPurge?: boolean }

/**
 * Strict `purge-deleted` arguments (#6114): exactly `--dry-run`, `--json`,
 * `--retry-parked` (#6741), `--yes` (read by the consent gate) and one `--older-than <HOURS|Nh|Nd>` (also `--older-than=N`).
 * Anything else throws `invalid_params` before the engine is touched; cli.ts
 * refuses the same tokens earlier through the same table.
 */
export function parsePurgeArgs(args: readonly string[]): PurgeArgs {
  const refusal = strictArgsRefusal('pages', ['purge-deleted', ...args]);
  if (refusal) throw refusal;
  let olderThanHours = SOFT_DELETE_TTL_HOURS_DEFAULT;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const raw = a === '--older-than' ? args[++i]! : a.startsWith('--older-than=') ? a.slice('--older-than='.length) : null;
    if (raw === null) continue;
    const n = parseInt(raw, 10);
    olderThanHours = raw.endsWith('d') ? n * 24 : n;
  }
  const at = args.findIndex(a => a === '--approval-id' || a.startsWith('--approval-id='));
  const approvalId = at < 0 ? undefined : args[at]!.includes('=') ? args[at]!.slice('--approval-id='.length) : args[at + 1];
  return { olderThanHours, dryRun: args.includes('--dry-run'), json: args.includes('--json'), retryParked: args.includes('--retry-parked'), ...(approvalId ? { approvalId } : {}), ...(args.includes('--allow-bulk-purge') ? { allowBulkPurge: true } : {}) };
}

async function runPurgeDeleted(engine: BrainEngine, args: string[]): Promise<void> {
  const { olderThanHours: asked, dryRun, json, retryParked, approvalId, allowBulkPurge } = parsePurgeArgs(args);
  // #14116: without --older-than the cutoff is the window this brain keeps, the one a delete promised.
  const olderThanHours = args.some(a => a.startsWith('--older-than')) ? asked : await readPurgeRetentionHours(engine);
  // #6741: one selector for the preview, the consent and the run (selectPurgeCandidates): the same cutoff, rename
  // holds, writer state and parks; --retry-parked puts the parked pages the cutoff selects back among the candidates.
  // GST-2689: the preview reads ahead what the run's carry does (forecastCarry, read-only), so it lists the parked origins
  // the run releases and leaves out the ones it parks; nothing is labelled before the consent.
  const forecast = await (await import('../core/repair/origin-carry.ts')).forecastCarry(engine, olderThanHours);
  const selection = await selectPurgeCandidates(engine, olderThanHours, { retryParked, forecast, model: (await import('../core/ai/gateway.ts')).isAvailable('chat') });
  const retried = selection.parked.filter(park => park.retried).length;
  const notes = { ...(selection.parked.length ? { parked: selection.parked, retry_parked: retryParked } : {}), ...(selection.blocked.length ? { blocked: selection.blocked } : {}),
    ...(selection.released_origins.length ? { released_origins: selection.released_origins } : {}),
    ...(selection.rebuild.held.length ? { rebuild: selection.rebuild, rebuild_note: rebuildNote(selection.rebuild, true) } : {}) };

  if (dryRun) {
    // Read-only: the same predicate and DB now() clock as the real purge; only the verb differs.
    if (json) {
      console.log(JSON.stringify({ dry_run: true, older_than_hours: olderThanHours, count: selection.count, slugs: selection.slugs, sync_unreviewed: selection.sync_unreviewed, ...(selection.phantom_residue_unreviewed ? { phantom_residue_unreviewed: selection.phantom_residue_unreviewed, phantom_residue_pages: selection.phantom_residue_pages ?? [] } : {}), ...(selection.phantom_derived_live_targets?.length ? { phantom_derived_live_targets: selection.phantom_derived_live_targets } : {}), ...notes }, null, 2));
      return;
    }
    console.log(`(dry-run) Would purge ${selection.count} page(s) soft-deleted more than ${olderThanHours}h ago.`);
    // #7130: the automatic purge keeps these; a purged page can only come back from a backup.
    if (selection.sync_unreviewed) console.log(`  ${selection.sync_unreviewed} of them were deleted by a managed sync, not a person, and nobody has reviewed that; their saved versions go too, so restore any you need first (gbrain restore <slug> --source-id <id> --force). A purged page can only come back from a backup.`);
    if (selection.phantom_residue_unreviewed) console.log(`  ${selection.phantom_residue_unreviewed} of them were soft-deleted by a phantom redirect while still holding unmoved data (attachments, raw data, takes, tags, entity identities, or related records); restore any you need first (gbrain restore <slug> --source-id <id> --force; see docs/guides/troubleshooting.md#phantom-redirect-residue). A purged page can only come back from a backup.`);
    if (selection.phantom_derived_live_targets?.length) console.log(`  WARNING: purging will also permanently remove derived facts from other page(s) (live or soft-deleted and still restorable): ${selection.phantom_derived_live_targets.join(', ')}.`);
    for (const p of selection.pages ?? []) console.log(`  ${p.source_id}/${p.slug}  deleted_at=${p.deleted_at.toISOString()}${p.phantom_residue_unreviewed ? ' (phantom-redirect tombstone with unmoved data)' : ''}`);
    for (const c of selection.candidates) console.log(`  ${c.source_id}/${c.slug}${c.park ? ' (parked; retried once more)' : ''}${c.sync_unreviewed ? ' (deleted by a managed sync; not reviewed)' : ''}${c.phantom_residue_unreviewed ? ' (phantom-redirect tombstone with unmoved data)' : ''}`);
    for (const p of selection.parked.filter(park => !park.retried)) console.log(`  parked: ${p.source_id}/${p.slug} after ${p.failures} failures (${p.code ?? 'error'}); skipped unless --retry-parked`);
    for (const b of selection.blocked.filter(entry => entry.code === 'writer_not_active')) console.log(`  waiting: ${b.source_id}/${b.slug}: ${b.reason}`);
    if (selection.rebuild.held.length) console.log(rebuildNote(selection.rebuild, true).split('\n').map(line => `  ${line}`).join('\n'));
    for (const o of selection.released_origins) console.log(`  released: ${o.source_id}/${o.slug} is parked (gbrain doctor: derived_origin_parked); the run labels the pages derived from it private first and keeps it parked if that fails`);
    return;
  }

  // D6: a hard purge is irreversible and brain-wide, so the CLI asks first
  // (a TTY prompt, `--yes`, or exit 3 with the consent payload). The
  // autopilot purge phase calls the library directly and is unaffected.
  if (selection.count === 0) {
    if (json) console.log(JSON.stringify({ older_than_hours: olderThanHours, count: 0, slugs: [], ...notes }, null, 2));
    else {
      console.log(`No pages to purge (older than ${olderThanHours}h).`);
      for (const b of selection.blocked) console.error(`Not purged: ${b.source_id}/${b.slug}: ${b.reason}`);
    }
    return;
  }
  const authorized = await consentGate(purgeConsentRequest(selection.count, olderThanHours, json, args, retryParked, retried, selection.sync_unreviewed, approvalId ? ['--approval-id', approvalId] : [], selection.phantom_residue_unreviewed ?? 0, selection.phantom_derived_live_targets ?? []), { json });
  if (!authorized) return;
  // GST-4183: this command skips the op wrapper, so it asks the enforced policy itself, with the exact page set.
  const approved = await guardPurgeSet({ engine, remote: false } as never,
    { older_than_hours: olderThanHours, ...(retryParked ? { retry_parked: true } : {}), ...(approvalId ? { approval_id: approvalId } : {}) }, selection);

  let result: Awaited<ReturnType<typeof purgeDeletedPagesCoordinated>>;
  try {
    result = await purgeDeletedPagesCoordinated(engine, olderThanHours, { byOrder: true, retryParked, release: forecast.release.map(origin => origin.id), only: withApproved(notHeld(forecast), approved.only), ...(allowBulkPurge ? { allowBulkPurge: true } : {}) });
  } catch (e) {
    if (approved.claim && e instanceof OperationError && e.code === 'bulk_purge_aborted') {
      await (await import('../core/policy/approvals.ts')).releaseClaim(engine, approved.claim.approval_id, approved.claim.claimed_at);
    }
    throw e;
  }
  const kept = await (await import('../core/facts/owned-facts.ts')).describeKeptFacts(engine, result.kept_fact_ids ?? [], false);
  const unapproved = approved.needs_approval.length ? { needs_approval: approved.needs_approval } : {};
  if (json) {
    console.log(JSON.stringify({ older_than_hours: olderThanHours, count: result.count, slugs: result.slugs, ...(kept.length ? { kept_facts: kept } : {}), ...unapproved,
      ...(result.capacity_deferred ? { capacity_deferred: result.capacity_deferred } : {}), ...(result.blocked.length ? { blocked: result.blocked } : {}) }, null, 2));
    if (result.error) setCliExitVerdict(1);
    return;
  }
  for (const b of result.blocked) console.error(`Not purged: ${b.source_id}/${b.slug}: ${b.reason}`);
  for (const p of approved.needs_approval) console.error(`Not purged: ${p}: soft-deleted after the approval was requested; run the command again to request a new approval`);
  if (result.error) setCliExitVerdict(1);
  if (result.count === 0) {
    console.log(`No pages to purge (older than ${olderThanHours}h).`);
  } else {
    console.log(`Purged ${result.count} page(s) (older than ${olderThanHours}h):`);
    for (const slug of result.slugs) console.log(`  ${slug}`);
    for (const f of kept) console.log(`Kept fact ${f.id}, which you confirmed${f.page ? ` (on ${f.page})` : ''}: ${f.fact}`);
  }
}

export function printUsage(): void {
  console.log(`gbrain pages — page-level operator commands

Subcommands:
  ghosts [--source <id>] [--json]   List live pages whose canonical file is missing on the
                                    owner host (ghost pages). Read-only; remove them with
                                    gbrain repair ghost-pages --source <id> (preview first).
  purges list [--source <id>] [--json]
                                    List page purge tombstones (slug, hash, request, time).
  unpurge <slug> [--source <id>] [--json]
                                    Clear a page's purge tombstones so its old content can be
                                    imported again. Restores nothing.
  purge-deleted [--older-than HOURS|Nh|Nd] [--retry-parked] [--dry-run] [--json] [--yes]
                                    Hard-delete soft-deleted pages older than the cutoff
                                    (default: purge.retention_hours, 72h unless you set it)
                                    in every source of the brain (per-source
                                    purge is not supported). Cascades to chunks/links/edges.
                                    Asks first: a TTY prompt, --yes, or exit 3 with the
                                    consent payload. Preview with --dry-run --json.
                                    Keeps no copy, and erases older copies of those pages.
                                    Mirror of the autopilot purge phase. On a managed brain a
                                    page whose purge failed ${PURGE_PARK_LIMIT} times is parked;
                                    --retry-parked tries each parked page once more.
  prune-history <slug> | --prefix <p> | --type <t> | --all [--source <id>]
        (--keep N | --older-than 72h|30d | --version <id>...) [--json] [--yes --expect <plan_hash>]
                                    Remove saved versions from pages' history (what get_versions
                                    returns). --keep keeps each page's newest N; --older-than only
                                    takes versions saved before then (combines with --keep);
                                    --version names exact versions of one <slug>. Without --yes it
                                    previews the pages, counts, dates and plan_hash and changes
                                    nothing; --yes --expect <plan_hash> applies that exact plan.
                                    The live page never changes. agent_policy pages, deleted pages
                                    and segmented versions keep their history. A pruned version
                                    can't be restored.
  move <slug...> --from <source> --to <source> [--open] [--apply --expect <hash>] [--json]
                                    Move pages to another source, with their files, links, facts
                                    and history (undo: the same with --from and --to swapped).
                                    Shows what would move; --apply --expect <hash> does it. The
                                    old repository's commits keep the text. A page that leaves
                                    someone's private source gets visibility: private, unless
                                    you pass --open.
  kept [<slug>] [--source <id>] [--json]
                                    List the copies kept of deleted pages. The nightly cleanup
                                    erases a page some days after it was deleted and keeps a copy
                                    that only you can read.
  kept show <id> [--json]           Print a copy; --json shows everything in it.
  kept restore <id> [--to <new slug>] [--json]
                                    Bring the page back with its text, older versions, labels,
                                    tags and takes. Links and facts that aren't in its text stay
                                    in the copy. If the name is in use again, or the page's
                                    contact, event or mail thread has another page now, --to
                                    picks another name.
  kept erase <id>... [--yes] [--json]
                                    Erase copies for good. Asks first, like purge-deleted.
  unsearchable --source <id> [--state <state>] [--limit N] [--json]
                                    Read-only: pages search cannot fully see, one row per
                                    page and embedding state (pending, keyword_only,
                                    quarantined, empty, deleted_page_chunks,
                                    chunkless_healable; embedded only via --state) with
                                    reason, chunks, bytes and each state's fix. --limit
                                    defaults to 50; complete:false means more rows exist.
  status <slug...> [--source <id>] [--json]
                                    Read-only: per page, whether search can find it (state,
                                    searchable true|keyword|false), its chunks and vector-less
                                    chunks, any large-page embedding hold or sync hold on its
                                    file, whether the file is in the synced commit, why, and
                                    the fix. A page that is not searchable still exits 0.

Notes:
  Soft-delete a page via \`gbrain delete <slug> --force\`; restore via \`gbrain restore <slug> --force\`
  (the delete_page / restore_page ops, equally reachable over MCP). Deleting also removes
  the page's markdown file from the source working tree; restoring re-creates it.
  The nightly cycle erases deleted pages as well, but keeps a copy first: gbrain pages kept.
`);
}

export async function runPages(engine: BrainEngine, args: string[]): Promise<void> {
  if (subcommandHelpRequested(args, ROUTERS.pages)) { printUsage(); return; }
  const sub = args[0] as (typeof PAGES_SUBCOMMANDS)[number] | undefined;
  switch (sub) {
    case 'purge-deleted': return runPurgeDeleted(engine, args.slice(1));
    case 'purges': case 'unpurge': return (await import('./pages-purges.ts')).runPagePurges(engine, sub, args.slice(1));
    case 'unsearchable': return (await import('./pages-unsearchable.ts')).runPagesUnsearchable(engine, args.slice(1));
    case 'ghosts': return (await import('./pages-ghosts.ts')).runPagesGhosts(engine, args.slice(1));
    case 'status': return (await import('./pages-status.ts')).runPagesStatus(engine, args.slice(1));
    case 'move': return (await import('./pages-move.ts')).runPagesMove(engine, args.slice(1));
    case 'kept': return (await import('./pages-kept.ts')).runPagesKept(engine, args.slice(1));
    case 'prune-history': return (await import('./pages-prune-history.ts')).runPruneHistory(engine, args.slice(1));
    case undefined:
      printUsage();
      return;
    default:
      console.error(`Unknown subcommand: ${sub}`);
      printUsage();
      process.exit(2);
  }
}
