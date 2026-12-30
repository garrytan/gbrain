/**
 * `gbrain repair [<kind>] [--apply] [--source <id>] [--limit <n>] [--no-embed] [--json]`
 *
 * Host-side repairs for residual damage the doctor reports. Every kind is a
 * dry run unless `--apply` is passed; applying publishes each item through a
 * coordinated page write (or, for `safe-chunks`, a projection-only rebuild
 * that takes no admission), resumes after an interruption, and stops before
 * crossing 90% of a cumulative journal cap. Thin clients refuse (cli.ts).
 * Explicit-only kinds run only when named; `--all` and the no-kind preview
 * list them with their preview command instead. Explicit-only and
 * preview-bound kinds accept `--expect <hash>` (their preview-bound apply);
 * only explicit-only kinds accept `--include-ambiguous`. `--max-usd <n>` is
 * accepted only for kinds that may call a paid chat model, and only lowers
 * their cap for this run. `gbrain repair content` is the content-repair
 * lane (#6377, repair-content.ts): not a kind, but it takes the same
 * `--only`/`--skip`, `--no-llm`, `--max-usd`, `--expect` and `--apply` flags,
 * so it is parsed here and dispatched before the kind check.
 */
import type { BrainEngine } from '../core/engine.ts';
import { resetPreviewApprovalSuppressed, wasPreviewApprovalSuppressed } from '../core/read-only-state.ts';
import { REPAIR_BOOLEAN_FLAGS } from '../core/repair-flags.ts';
import { setCliExitVerdict } from '../core/cli-force-exit.ts';
import { clearHealthMemo } from '../core/health-memo.ts';
import { OperationError, opError } from '../core/ops/contract.ts';
import { readFix } from '../core/ops/op-fix.ts';
import { shellQuote } from '../core/agent-output.ts';
import { OLDER_THAN_RE } from '../cli/strict-args.ts';
import { parseSince } from '../core/since.ts';
import { conversationRunArgs, databaseInstant } from '../core/repair/conversation-run.ts';
import { normalizeModelId } from '../core/model-id.ts';
import { generationsSelectionArgv, generationsSelectionRefusal, type GenerationMode, type GenerationsSelection } from '../core/generations/repair.ts';
import { REPAIR_DECLINE_CODES, REPAIR_KINDS, resolveRepairScope, type RepairKind, type RepairResult, type RepairScope } from '../core/repair/core.ts';
import { consentGate, engineConsentEnv } from '../core/consent-cli.ts';
import { AUTO_REPAIR_REGISTRY, EXPLICIT_REPAIR_REGISTRY, LLM_REPAIR_REGISTRY, PREVIEW_BOUND_REPAIR_REGISTRY, REPAIR_REGISTRY, explicitRepairNotices, repairMayEmbed, repairMaySpend,
  repairPreviewCommand, repairRunner, repairSpec, type RepairKindSpec } from '../core/repair/registry.ts';
import { CONTENT_REPAIR_KINDS } from '../core/repair/content-lane.ts';
import { kindErrorResult } from '../core/remediation/repairs.ts';
import { ItemRun } from '../core/item-failure.ts';
import { createProgress } from '../core/progress.ts';
import { registerSignalOwner } from '../core/process-cleanup.ts';
import { cliOptsToProgressOptions, getCliOptions } from '../core/cli-options.ts';
import { resolveSecretRules } from '../core/secret-spans.ts';
import { normalizeSeatLabel } from '../core/context/seat.ts';
import { agentSessionFlagArgs } from '../core/repair/agent-session-facts.ts';
import { fileDriftConsentText } from '../core/repair/file-drift.ts';
import { loadConfig } from '../core/config.ts';
import { currentCliWriteWait } from '../core/persistence/write-wait.ts';
import type { OperationContext } from '../core/ops/contract.ts';
import { longNumbersFiles } from './repair-long-numbers.ts';
import { privateLabelsLedger } from './repair-private-labels.ts';
import { IMPORT_ORIGINALS_LANE, importOriginalsLines, REPAIR_IMPORT_ORIGINALS_HELP, REPAIR_IMPORT_ORIGINALS_SUMMARY, runRepairImportOriginals } from './repair-import-originals.ts';
import { openFactsLedger, openFactsUndoLedger, readFactIdsFile } from './repair-open-facts.ts';
import { createdBeforeRequired, memberModeRefused } from '../core/repair/open-facts.ts';
import { DEFAULT_PRUNE_BATCH_SIZE, MAX_BELIEF_JOURNALED_BATCH_SIZE, MAX_PRUNE_BATCH_SIZE } from '../core/repair/prune-noisy-mentions.ts';
import { isAbsolute } from 'node:path';
import { readFileSync } from 'node:fs';

/** The content-repair lane's command word (#6377): parsed like a kind, dispatched to repair-content.ts, never a RepairKind. */
export const CONTENT_LANE = 'content';
export const BACKFILL_ATTENDED_LANE = 'backfill-attended';
export const CHUNK_FTS_LANE = 'chunk-fts';
const REPAIR_CONTENT_HELP = `       gbrain repair content [--source <id>] [--only <path>]... [--skip <path>]... [--no-llm] [--max-usd <n>] [--diff]
                             [--apply [--expect <hash>[,<hash>]]] [--json]`;
const REPAIR_BACKFILL_ATTENDED_HELP = '       gbrain repair backfill-attended [--source <id>] [--batch-size <n>] [--limit <n>] [--after <page-id>] [--apply] [--json]';
const REPAIR_CHUNK_FTS_HELP = '       gbrain repair chunk-fts [--batch-size <n>] [--apply | --dry-run] [--json]';
const REPAIR_BACKFILL_ATTENDED_SUMMARY = `  backfill-attended
               Deterministic, zero-LLM backfill of missing person --attended--> meeting/transcript edges from
               frontmatter (attendees, participants, people, speakers) and Markdown headers/speakers. Dry-run by default;
               --apply inserts missing links in bounded keyset-cursor batches (--batch-size 1..500, default 100) without
               mutating pages or files on disk.`;
/** #7247: the usage line of the timeline-order kind, which also takes --slug (the hash covers the selection). */
const REPAIR_ORDER_HELP = '       gbrain repair timeline-order [--source <id>] [--slug <slug>]... [--apply --expect <preview-hash> --yes] [--json]';
/** #8109: the usage line of the contact-rows kind, which also takes --slug. */
const REPAIR_CONTACTS_HELP = '       gbrain repair contact-rows [--source <id>] [--slug <slug>]... [--apply --expect <preview-hash> --yes] [--json]';
const REPAIR_CONTENT_SUMMARY = `  content      The content-repair lane (#6377), not a kind: runs ${CONTENT_REPAIR_KINDS.join(', then ')} over the same
               --source/--only selection, so the holds managed sync records for a file's content (invalid_fence,
               frontmatter_slug_conflict) clear in one pass. The preview plans every kind before anything is written and
               prints each kind's own hash; --apply --expect <h1>[,<h2>] applies exactly those sets (one hash per kind,
               in that order); --apply alone applies each kind's current plan as gbrain repair <kind> --apply does.
               --max-usd is the lane's allowance for the run: what the first kind spends is gone for the next. The
               maintenance run's content_repair phase runs the same lane by itself; sync unblock --apply runs it for
               the paths it holds.`;

function wrap(text: string, indent: number, width = 80): string {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(' ')) {
    if (line && indent + line.length + 1 + word.length > width) { lines.push(line); line = word; }
    else line = line ? `${line} ${word}` : word;
  }
  if (line) lines.push(line);
  return lines.join(`\n${' '.repeat(indent)}`);
}

const explicitKinds = EXPLICIT_REPAIR_REGISTRY.map(spec => spec.kind).join(', ');
const previewBoundKinds = PREVIEW_BOUND_REPAIR_REGISTRY.map(spec => spec.kind).join(', ');
const llmKinds = LLM_REPAIR_REGISTRY.map(spec => spec.kind).join(', ');

export const REPAIR_HELP = `Usage: gbrain repair [<kind>] [--apply] [--source <id>] [--limit <n>] [--no-embed] [--json]
       gbrain repair --all [--apply] [--source <id>] [--json]
       gbrain repair <explicit-only kind> [--include-ambiguous] [--apply --expect <preview-hash>] [--source <id>] [--json]
       gbrain repair frontmatter [--source <id>] [--include-ambiguous] [--only <path>]... [--skip <path>]... [--diff]
                                 [--apply --expect <preview-hash> --yes] [--json]
       gbrain repair fences [--source <id>] [--only <path>]... [--skip <path>]... [--slug <slug>]... [--diff]
                            [--no-llm] [--max-usd <n>] [--apply [--expect <preview-hash>]] [--limit <n>] [--json]
       gbrain repair receipt-compaction [--older-than <72h|30d>] [--include-failures] [--force]
                                        [--apply --expect <preview-hash> --yes] [--limit <n>] [--json]
       gbrain repair file-drift --source <id> (--slug <slug>... | --request <id>... | --all-drifted [--class <name>] [--since <ISO-8601|7d>]
                                | --held [--side both|unknown|deleted [--state tombstone_edited|purged_differs|file_gone
                                         [--provenance never_committed|deleted_by_commit|deletion_uncommitted]]] [--cursor <next_cursor>])
                                [--only <glob>]... [--skip <glob>]... [--prefer file|database [--apply --expect <preview-hash>]] [--json]
       gbrain repair stuck-recovery [--source <id>] [--request-id <uuid>]
                                    [--keep prior|disk|withdrawn --apply --expect <preview-hash> --yes] [--json]
       gbrain repair ghost-pages --source <id> [--apply --expect <preview-hash> --yes] [--json]
       gbrain repair legacy-twins --source <id> [--apply --expect <preview-hash> --yes] [--json]
       gbrain repair slug-spelling --source <id> [--apply --expect <preview-hash> --yes] [--json]
       gbrain repair uncommitted-deletions --source <id> [--after <page-id>] [--include-ambiguous] [--apply --expect <preview-hash> --yes] [--json]
       gbrain repair rows-behind --source <id> [--include-ambiguous] [--apply --expect <preview-hash>] [--json]
       gbrain repair facts-home --source <id> [--apply --expect <preview-hash>] [--json]
       gbrain repair generations --kind <kind> [--mode restore|release-held] (--run <id> | --since <ISO-8601|7d> | --key <owner> | --generation <id> | --held)
                                 [--source <id>] [--apply --expect <preview-hash> --yes] [--json]
       gbrain repair url-clone-fences [--source <id>] [--apply --expect <preview-hash> --yes] [--json]
       gbrain repair agent-session-facts [--source <id>] [--cwd <prefix>]... [--session <id>]... [--principal <label>] [--include-ambiguous]
                                         [--apply --expect <preview-hash> --yes] [--json]
       gbrain repair conversation-run --since <ISO-8601|6h> [--until <ISO-8601>] [--model <model>] [--source <id>]
                                      [--apply --expect <preview-hash> --yes] [--json]
       gbrain repair conversation-run --undo <id> [--source <id>] [--apply --expect <preview-hash> --yes] [--json]
       gbrain repair duplicate-facts [--source <id>] [--include-cross-entity] [--apply --expect <preview-hash> --yes] [--json]
       gbrain repair fact-claim-dates --source <id> [--day YYYY-MM-DD] [--apply --expect <preview-hash> --yes] [--json]
       gbrain repair provenance [--source <id>] [--slug <slug>]... [--include-ambiguous] [--apply --expect <preview-hash> --yes] [--json]
       gbrain repair secret-spans --source <id> --slug <slug>... [--rules <rule,...>] [--no-embed] [--apply --expect <preview-hash>] [--json]
       gbrain repair segmented-tiling --source <id> [--slug <slug>]... [--apply --expect <preview-hash>] [--json]
       gbrain repair visibility [--source <id>] (--slug <slug>... | --slugs-file <file>) --readers <id,group:<g>,...|none>
                                [--allow-without-owner] [--apply --expect <preview-hash>] [--json]
       gbrain repair visibility --propose [--source <id>] [--out <dir>] [--json]
${REPAIR_ORDER_HELP}
${REPAIR_CONTACTS_HELP}
       gbrain repair rename-identity --source <id> [--slug <new-slug> [--from <old-slug>] [--close]
                                     [--apply --expect <preview-hash> --yes]] [--json]
       gbrain repair prune-noisy-mentions [--source <id>] [--batch-size <n>] [--limit <n>] [--dry-run | --apply] [--json]
${REPAIR_CONTENT_HELP}
${REPAIR_BACKFILL_ATTENDED_HELP}
${REPAIR_CHUNK_FTS_HELP}
${REPAIR_IMPORT_ORIGINALS_HELP}

Repair residual damage that \`gbrain doctor\` reports. Dry run unless --apply.

Kinds:
${REPAIR_REGISTRY.map(spec => `  ${spec.kind.length < 13 ? spec.kind.padEnd(12) : `${spec.kind}\n${' '.repeat(14)}`} ${wrap(`${spec.explicit_only
    ? `[explicit-only; preview: ${repairPreviewCommand(spec.kind)}] ` : ''}${spec.summary}`, 15)}`).join('\n')}

Lanes:
${REPAIR_CONTENT_SUMMARY}
${REPAIR_BACKFILL_ATTENDED_SUMMARY}
${REPAIR_IMPORT_ORIGINALS_SUMMARY}

Options:
  --apply        Write the repair (no prompt). Without it, only preview.
  --dry-run      Explicit preview alias (the default when --apply is omitted); cannot be combined with --apply.
  --source <id>  Limit to one source (default: every active source).
  --limit <n>    Repair at most n items; rerun the same command to continue.
  --no-embed     safe-chunks, contextual-mode: no provider call; embed later with gbrain embed --stale.
  --all          Run every kind in order (${AUTO_REPAIR_REGISTRY.map(spec => spec.kind).join(', ')}).
                 Explicit-only kinds (${explicitKinds}) never run here; name each one.
  --expect <hash>
                 Explicit-only and preview-bound kinds (${previewBoundKinds}): apply exactly the set the
                 preview printed under this hash. content: one hash per lane kind, comma-separated, in lane order.
  --include-ambiguous
                 Explicit-only kinds: widen the preview to ambiguous items (its hash covers them).
  --include-cross-entity
                 duplicate-facts: also retire copies that sit on other entities than the kept row (its hash covers them).
  --only <path>, --skip <path>
                 frontmatter, fences, slug-conflicts, content: select source-relative files (repeatable); the hash covers the selection.
                 file-drift: narrow the selected pages by canonical file path (repeatable; an exact path, or, on file-drift
                 only, a glob with * within a segment and ** across segments, e.g. --only 'concepts/**'); the hash and the apply command cover them.
  --slug <slug>  fences, file-drift: select a database page by slug (repeatable); the hash covers the selection.
                 rename-identity: the new page of the one open pair to preview (--from <old-slug> when two pairs share it).
  --close        rename-identity: release the pair's purge hold instead of carrying its identity; nothing moves.
  --readers <id,group:<g>,...|none>
                 visibility, with --slug or --slugs-file: set the named pages' readable_by (none removes it) through the
                 label-only door: tier, provenance stamps and every other line of the file kept. Each reader must be an
                 enabled member or an existing group; a list that leaves out the brain owner refuses (a group holding the
                 owner does not count). Preview-bound: --apply --expect <hash>.
  --slugs-file <file>
                 visibility --readers: the pages, one slug per line (blank lines and # comments ignored).
  --allow-without-owner
                 visibility --readers: accept readers that leave out the brain owner, whose own keys then stop reading those pages.
  --propose      visibility: preview readers for the pages every member's key can read (no readable_by, no rule) on a brain
                 that serves several people. Matches each participants, attendees, to, from and cc address to an enabled
                 member by declared email (exact), groups the pages by reader set (owner first), writes one slugs file per
                 set and prints the --readers command for each; a page with any unmatched address is listed, never
                 guessed. Labels nothing.
  --out <dir>    visibility --propose: where the slugs files go (default <config dir>/visibility-proposals; never inside a git work tree).
                 import-originals: the new folder the earlier texts are written to; it must not exist yet.
  --cwd <prefix>, --session <id>, --principal <label>
                 agent-session-facts: sessions whose recorded cwd is under an absolute prefix, or this session id, are agent-launched
                 (both repeatable); --principal names the agent in the note when no speaker sidecar does. The hash covers them.
  --prefer file|database, --request <id>, --all-drifted, --class <name>
                 file-drift: the side that wins; select conflict receipts by request id (repeatable), or every page
                 still drifted (refused across mixed drift classes unless --class keeps one). --keep is refused here:
                 --prefer database keeps the database copy, --prefer file keeps the file. A selection without --prefer
                 compares each page with its file, names the newer side and the next step, and writes nothing.
  --held [--side both|unknown|deleted] [--state tombstone_edited|purged_differs|file_gone]
                 file-drift: select the source's held file_drift pages of one Decision. --side deleted needs --state,
                 because --prefer file and --prefer database do opposite things in each state (tombstone_edited: restore
                 and import, or keep the deletion and remove the file; purged_differs: import as a new page, or remove the
                 file; file_gone: soft-delete the page, or recreate the file). On a read-only mirror tombstone_edited
                 --prefer database removes no file: it records the kept deletion on the hold (mirror_keep_deleted), which
                 stops asking until the upstream edits the file again. Held pages of several sides or states are
                 refused without --side; the preview prints each page's action. One preview covers a window of at most
                 200 held pages (or 60 s of work) in held-path order, reports progress on stderr, and its hash covers only
                 that window; a partial window prints next_cursor and the next preview command.
  --provenance never_committed|deleted_by_commit|deletion_uncommitted
                 file-drift --held --side deleted --state file_gone: only the held files of one provenance (each preview
                 page names its own: the commit that deleted the file, with its author, date and subject, read with
                 --full-history; never_committed when no commit held it; deletion_uncommitted when HEAD still has it).
                 never_committed with --prefer database keeps each page database-only and writes no file;
                 never_committed with --prefer file is refused (the page holds the only copy). deleted_by_commit with
                 --prefer file accepts the deletions.
  --cursor <next_cursor>
                 file-drift --held: continue after the window the previous preview covered (its next_cursor).
  --whole-class  file-drift --held --side unknown|database|both --prefer file: preview every window of that side as one class
                 (one manifest, one hash; pages edited in gbrain after their file stay kept_newer_page, and on a read-only
                 mirror pages that need protected parts in the file stay kept_protected_parts). Only a complete preview
                 prints its apply (--apply --expect <hash> --yes, after the user agrees); on a read-only mirror it imports
                 each file into its page database-only. A stopped apply prints its resume command first and exits 1.
  --since <ISO-8601|7d>
                 file-drift: keep only pages whose newest drift conflict is at or after the instant (with --all-drifted, or
                 the bare survey). An age (7d, 12h) is resolved once to a concrete instant; the preview, its hash and the
                 printed apply command carry that instant, so the apply selects exactly what the preview did.
  --until <ISO-8601>, --model <model>
                 conversation-run: the end of the run (default now), and only the facts this model read. --since is its start.
  --undo <id>    conversation-run: restore the group a take-back named (it prints the id).
  --diff         fences, slug-conflicts, content: print every per-file diff, not one sample per tier (frontmatter always does).
  --no-llm       Kinds that may call a paid model (${llmKinds}) and the content lane: use only the free tiers;
                 model-tier items stay held with llm_disabled.
  --max-usd <n>  Kinds that may call a paid model (${llmKinds}) and the content lane: spend at most n USD on the
                 model in this run. It only lowers the cap (the daily fences.repair cap still applies); never raises it.
  --keep prior|disk|withdrawn
                 stuck-recovery --apply: the version of each blocked file to keep (the user's choice from the preview;
                 withdrawn is a withdrawal-mirror effect's only choice).
  --request-id <uuid>
                 stuck-recovery: resolve only this request's recovery (default: every blocked record of the source).
  --after <page-id>
                 uncommitted-deletions: preview the next window, below the next_after page id the previous preview printed;
                 the hash and the apply command carry it.
  --day <YYYY-MM-DD>
                 fact-claim-dates: the UTC day a bulk load stamped on the facts, instead of the days the preview detects;
                 the hash and the apply command carry it.
  --rules <rule,...>
                 secret-spans: the secret scanner rules to redact (default every named credential rule;
                 high_entropy_assignment and labeled_credential only when named); the hash and the apply command carry them.
  --kind <kind> [--mode restore|release-held] (--run <id> | --since <ISO-8601|7d> | --key <owner> | --generation <id> | --held)
                 generations: the ledger kind and the operation (one of --run, --since, --key, --generation
                 or --held is required; --mode defaults to restore); the hash and the apply command carry them.
  --yes          frontmatter, conversation-labels, conversation-run, stuck-recovery, ghost-pages, legacy-twins, rename-identity, slug-spelling, url-clone-fences, uncommitted-deletions, generations, fact-claim-dates, duplicate-facts --apply: the user agreed
                 to the previewed changes (destructive consent; without it a terminal asks, and a non-interactive run exits 3 with the consent payload).
  --batch-size <n>
                 prune-noisy-mentions: plain auto-mention rows deleted per short batch transaction (default ${DEFAULT_PRUNE_BATCH_SIZE}, max ${MAX_PRUNE_BATCH_SIZE}; sources with a completed belief ledger baseline cap per-transaction journaled origin pages at ${MAX_BELIEF_JOURNALED_BATCH_SIZE}).
                 backfill-attended: candidate origin pages processed per short batch transaction (default 100, max 500).
  --json         Machine-readable output with a stable shape (frontmatter: every per-file diff).

Any other option is refused. --max-usd caps only a paid-model kind's model spend; to cap
paid embedding work, preview gbrain doctor --remediation-plan --json and, after the user agrees,
run gbrain doctor --remediate --yes --include-repairs --max-usd <n> --expect <plan_hash>.
With no kind, previews every kind. Run it on the brain host.
Held files (the content lane, then the two-pass frontmatter repair): docs/guides/repair.md#held-files.
Malformed facts/takes fences (preview, apply, undo): docs/guides/repair.md#fences.
A write recovery blocked on unexpected_file_bytes: docs/guides/repair.md#stuck-recovery.
Live pages whose canonical file is missing (ghost pages): docs/guides/repair.md#ghost-pages.
Pages a sync soft-deleted although Git never held their file (restore before the purge; purged pages need a backup): docs/guides/repair.md#uncommitted-deletions.
Pages a managed sync's checkpoint moved past with an older version of their file: docs/guides/repair.md#rows-behind.
Facts of a strict source with no Git home (preview, apply): docs/guides/repair.md#facts-home.
A sources add --url clone whose pull stops at pull_blocked_local_changes: docs/guides/repair.md#url-clone-fences.
Proposed readers for the pages every member's key reads (visibility --propose): docs/guides/repair.md#propose-readers.
What one extract-conversation-facts run saved (take back, undo): docs/guides/repair.md#conversation-run.
Renames whose identity sync did not keep (rename-identity): docs/guides/live-sync.md#renaming-a-page.`;

const VALUE_FLAGS = new Set(['--readers', '--slugs-file', '--out', '--rules', '--source', '--limit', '--batch-size', '--expect', '--only', '--skip', '--slug', '--max-usd', '--prefer', '--request', '--class', '--since', '--keep', '--request-id', '--older-than', '--from', '--side', '--state', '--after', '--cursor', '--provenance', '--kind', '--mode', '--run', '--key', '--generation', '--day', '--cwd', '--session', '--principal', '--created-before', '--ids-file', '--undo', '--until', '--model']);
/** Flags only some kinds accept, with the kinds that do. */
const KIND_FLAGS: Record<string, readonly string[]> = {
  '--only': ['frontmatter', 'fences', 'slug-conflicts', 'file-drift', CONTENT_LANE], '--skip': ['frontmatter', 'fences', 'slug-conflicts', 'file-drift', CONTENT_LANE], '--diff': ['frontmatter', 'fences', 'slug-conflicts', CONTENT_LANE], '--yes': ['frontmatter', 'conversation-labels', 'stuck-recovery', 'ghost-pages', 'legacy-twins', 'rename-identity', 'slug-spelling', 'url-clone-fences'],
  '--include-cross-entity': ['duplicate-facts'],
  '--slug': ['fences', 'file-drift', 'rename-identity', 'overwritten-edits', 'origin-twins', 'moved-pages', 'timeline-order', 'contact-rows', 'provenance', 'secret-spans', 'segmented-tiling', 'visibility', 'hidden-derived-pages'], '--from': ['rename-identity'], '--close': ['rename-identity'], '--prefer': ['file-drift'], '--request': ['file-drift'], '--all-drifted': ['file-drift'], '--class': ['file-drift', 'visibility', 'private-labels', 'open-facts', 'long-numbers'], '--since': ['file-drift', 'generations', 'conversation-run'],
  '--held': ['file-drift', 'generations'], '--side': ['file-drift'], '--state': ['file-drift'], '--cursor': ['file-drift'], '--provenance': ['file-drift'], '--whole-class': ['file-drift'],
  '--keep': ['stuck-recovery'], '--request-id': ['stuck-recovery'],
  '--older-than': ['receipt-compaction'], '--include-failures': ['receipt-compaction'], '--force': ['receipt-compaction'],
  '--after': ['uncommitted-deletions', 'open-facts', BACKFILL_ATTENDED_LANE], '--created-before': ['open-facts'], '--ids-file': ['open-facts'], '--undo': ['open-facts', 'conversation-run'], '--until': ['conversation-run'], '--model': ['conversation-run'],
  '--kind': ['generations'], '--mode': ['generations'], '--run': ['generations'], '--key': ['generations'], '--generation': ['generations'], '--day': ['fact-claim-dates'], '--rules': ['secret-spans'],
  '--cwd': ['agent-session-facts'], '--session': ['agent-session-facts'], '--principal': ['agent-session-facts'],
  '--readers': ['visibility'], '--slugs-file': ['visibility'], '--allow-without-owner': ['visibility'], '--propose': ['visibility'], '--out': ['visibility', IMPORT_ORIGINALS_LANE],
  '--batch-size': ['prune-noisy-mentions', BACKFILL_ATTENDED_LANE, CHUNK_FTS_LANE],
};
const VALUE_EXAMPLES: Record<string, string> = { '--source': 'default', '--limit': '50', '--expect': 'PLAN_HASH', '--only': 'notes/a.md', '--skip': 'notes/a.md',
  '--slug': 'notes/a', '--max-usd': '0.50', '--prefer': 'file', '--request': 'REQUEST_UUID', '--class': 'review_required', '--since': '7d', '--side': 'deleted', '--state': 'tombstone_edited', '--keep': 'prior',
  '--request-id': '123e4567-e89b-42d3-a456-426614174000', '--older-than': '30d', '--from': 'notes/old', '--after': '1200', '--cursor': 'NEXT_CURSOR', '--provenance': 'never_committed',
  '--kind': 'atom', '--mode': 'restore', '--run': 'RUN_ID', '--key': 'page:notes/a', '--generation': '42', '--day': '2026-01-15', '--rules': 'openai,aws_access_key',
  '--cwd': '/srv/agent-workers', '--session': 'SESSION_ID', '--principal': 'worker-a', '--created-before': '2026-06-01T00:00:00Z', '--ids-file': 'ids.txt', '--undo': 'LEDGER_PATH', '--until': '2026-12-30T20:00:00Z', '--model': 'openai:gpt-6.3-astra', '--readers': 'alice-example,group:team-a', '--slugs-file': 'slugs.txt', '--out': '/srv/proposals', '--batch-size': '10000' };
/** A usage refusal whose fix is the read-only preview (gbrain repair without --apply writes nothing). */
const invalid = (message: string, suggestion: string, preview: string[] = ['gbrain', 'repair', '--json']) => opError('invalid_params', message, suggestion,
  { fix: readFix('Previews the repair; without --apply it writes nothing.', { argv: preview }) });

interface RepairArgs { kind?: string; apply: boolean; dryRun: boolean; all: boolean; json: boolean; noEmbed: boolean; includeAmbiguous: boolean; includeCrossEntity: boolean; diff: boolean; yes: boolean;
  noLlm: boolean; source?: string; limit?: string; batchSize?: number; expect?: string; maxUsd?: number; only: string[]; skip: string[]; slugs: string[];
  allDrifted: boolean; prefer?: 'file' | 'database'; requests: string[]; driftClass?: string; since?: string;
  held: boolean; side?: string; state?: string; provenance?: string; cursor?: string; wholeClass: boolean;
  keep?: 'prior' | 'disk' | 'withdrawn'; requestId?: string; olderThan?: string; includeFailures: boolean; force: boolean; from?: string; close: boolean; afterPage?: number;
  generationKind?: string; generationMode?: string; run?: string; key?: string; generation?: number; day?: string; rules?: string[];
  cwdPrefixes: string[]; sessions: string[]; principal?: string; readers?: string; slugsFile?: string; allowWithoutOwner: boolean; propose: boolean; out?: string;
  /** `open-facts` (#8194): every --class value, the cut, the ids file and the ledger to undo. */
  classes: string[]; createdBefore?: string; idsFile?: string; undo?: string;
  /** `conversation-run`: the end of the window and the one model. */
  until?: string; model?: string }

/** `--max-usd` on a kind that never calls a paid model: the cap belongs to the doctor remediation run. */
function maxUsdRefusal(flag: string, cap: string | undefined, kind: string | undefined): OperationError {
  const value = cap && !cap.startsWith('-') ? cap : '<n>';
  return new OperationError('invalid_params', `${flag} applies only to a kind that may call a paid model (${llmKinds}); `
    + `${kind ? `gbrain repair ${kind} never does` : 'name that kind'}, so the repair did not run.`,
  `To cap paid repair work, preview gbrain doctor --remediation-plan --json, then after the user agrees run: gbrain doctor --remediate --yes --include-repairs --max-usd ${value} --expect <plan_hash> (plan_hash from the preview)`);
}

/**
 * `--dry-run` and `--apply` conflict: preserve every original selector and limit flag
 * in both the read-only preview `fix.argv` and the operator suggestion so neither
 * suggested command ever widens repair scope.
 */
function dryRunApplyRefusal(args: string[]): OperationError {
  const preview: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    const flag = token.split('=')[0]!;
    if (flag === '--apply' || flag === '--json') continue;
    preview.push(token);
    if (VALUE_FLAGS.has(flag) && !token.includes('=') && i + 1 < args.length) preview.push(args[++i]!);
  }
  return invalid(
    '`--dry-run` and `--apply` cannot be combined; `--dry-run` forces a preview.',
    'Drop --apply to preview, or rerun the same command without --dry-run to apply.',
    ['gbrain', 'repair', ...preview, '--json'],
  );
}

/**
 * #6696 C7: `--keep` belongs to stuck-recovery; on file-drift the side that wins is `--prefer`. The fix is the same
 * command with `--keep <v>` replaced by `--prefer database` (an existing --prefer kept), as a read-only preview.
 */
function fileDriftKeepRefusal(args: string[], keep: string): OperationError {
  const preview: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    const flag = token.split('=')[0]!;
    if (flag === '--apply' || flag === '--dry-run' || flag === '--yes' || flag === '--json') continue;
    if (flag === '--keep' || flag === '--expect') { if (!token.includes('=')) i++; continue; }
    preview.push(token);
  }
  const prefer = preview.includes('--prefer') || preview.some(token => token.startsWith('--prefer=')) ? [] : ['--prefer', 'database'];
  const argv = ['gbrain', 'repair', ...preview, ...prefer, '--json'];
  return opError('invalid_params', `--keep ${keep} does not apply to gbrain repair file-drift; it chooses the winning side with --prefer.`,
    `Use --prefer database to keep the database copy (or --prefer file to keep the file), then preview again: ${shellQuote(argv.slice(0, -1))}`,
    { fix: readFix('Previews the file-drift resolution with the database copy winning; without --apply it writes nothing.', { argv }) });
}

/** GST-2476: the slugs a --slugs-file lists, one per line; blank lines and # comments are skipped. */
function readSlugsFile(path: string): string[] {
  let text: string;
  try { text = readFileSync(path, 'utf8'); } catch (error) {
    throw invalid(`--slugs-file ${path} could not be read (${(error as NodeJS.ErrnoException).code ?? 'error'}).`, 'Pass a readable file with one slug per line.', ['gbrain', 'repair', 'visibility', '--json']);
  }
  const slugs = text.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#'));
  if (!slugs.length) throw invalid(`--slugs-file ${path} lists no slug.`, 'Write one slug per line (e.g. notes/a-example).', ['gbrain', 'repair', 'visibility', '--json']);
  return slugs;
}

/** Strict parse: every flag is known, value flags carry a value, at most one kind. */
export function parseRepairArgs(args: string[]): RepairArgs {
  const parsed: RepairArgs = { apply: false, dryRun: false, all: false, json: false, noEmbed: false, includeAmbiguous: false, includeCrossEntity: false, diff: false, yes: false, noLlm: false, only: [], skip: [], slugs: [],
    allDrifted: false, held: false, wholeClass: false, requests: [], includeFailures: false, force: false, close: false, cwdPrefixes: [], sessions: [], allowWithoutOwner: false, propose: false, classes: [] };
  const used = new Set<string>();
  const positional: string[] = [];
  let maxUsdText: string | undefined;
  let maxUsdFlag: string | undefined;
  let keepText: string | undefined;
  let batchSizeText: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (!token.startsWith('-')) { positional.push(token); continue; }
    const equal = token.indexOf('=');
    const flag = equal < 0 ? token : token.slice(0, equal);
    if (KIND_FLAGS[flag]) used.add(flag);
    if (flag === '--max-cost') {
      const cap = equal < 0 ? args[i + 1] : token.slice(equal + 1);
      throw new OperationError('invalid_params', `${flag} is not a gbrain repair option; the repair did not run.`,
        `A paid-model kind takes --max-usd <n>. To cap paid repair work across kinds, preview gbrain doctor --remediation-plan --json, then after the user agrees run: gbrain doctor --remediate --yes --include-repairs --max-usd ${cap && !cap.startsWith('-') ? cap : '<n>'} --expect <plan_hash> (plan_hash from the preview)`);
    }
    if (REPAIR_BOOLEAN_FLAGS.has(flag)) {
      if (equal >= 0) throw invalid(`${flag} does not accept a value.`, `Write ${flag} on its own, without =value; leave it out to keep it off.`);
      if (flag === '--apply') parsed.apply = true;
      else if (flag === '--dry-run') parsed.dryRun = true;
      else if (flag === '--all') parsed.all = true;
      else if (flag === '--json') parsed.json = true;
      else if (flag === '--include-ambiguous') parsed.includeAmbiguous = true;
      else if (flag === '--include-cross-entity') parsed.includeCrossEntity = true;
      else if (flag === '--diff') parsed.diff = true;
      else if (flag === '--yes') parsed.yes = true;
      else if (flag === '--no-llm') parsed.noLlm = true;
      else if (flag === '--all-drifted') parsed.allDrifted = true;
      else if (flag === '--held') parsed.held = true;
      else if (flag === '--whole-class') parsed.wholeClass = true;
      else if (flag === '--include-failures') parsed.includeFailures = true;
      else if (flag === '--force') parsed.force = true;
      else if (flag === '--close') parsed.close = true;
      else if (flag === '--allow-without-owner') parsed.allowWithoutOwner = true;
      else if (flag === '--propose') parsed.propose = true;
      else parsed.noEmbed = true;
      continue;
    }
    if (!VALUE_FLAGS.has(flag)) throw invalid(`Unknown option ${flag} for gbrain repair.`, `Remove ${flag}; gbrain repair accepts ${[...REPAIR_BOOLEAN_FLAGS, ...VALUE_FLAGS].join(', ')}.`);
    const value = equal >= 0 ? token.slice(equal + 1) : args[++i];
    if (!value || value.startsWith('--')) throw invalid(`${flag} requires a value.`, `Give ${flag} its value right after it, e.g. ${flag} ${VALUE_EXAMPLES[flag]}${flag === '--expect' ? ' (the plan_hash the preview printed)' : ''}.`);
    if (flag === '--source') parsed.source = value;
    else if (flag === '--batch-size') batchSizeText = value;
    else if (flag === '--expect') parsed.expect = value;
    else if (flag === '--only') parsed.only.push(value);
    else if (flag === '--skip') parsed.skip.push(value);
    else if (flag === '--slug') parsed.slugs.push(value);
    else if (flag === '--readers') parsed.readers = value;
    else if (flag === '--slugs-file') parsed.slugsFile = value;
    else if (flag === '--out') parsed.out = value;
    else if (flag === '--max-usd') { maxUsdText = value; maxUsdFlag = flag; }
    else if (flag === '--prefer') {
      if (value !== 'file' && value !== 'database') throw invalid('--prefer takes file or database.', 'Pass --prefer file (the canonical file wins) or --prefer database (the database copy wins).',
        ['gbrain', 'repair', 'file-drift', ...(parsed.source ? ['--source', parsed.source] : []), '--json']);
      parsed.prefer = value;
    }
    else if (flag === '--request') parsed.requests.push(value);
    else if (flag === '--from') parsed.from = value;
    else if (flag === '--class') { parsed.driftClass = value; parsed.classes.push(value); }
    else if (flag === '--created-before') {
      if (!/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2}))?$/.test(value) || !Number.isFinite(Date.parse(value))) {
        throw opError('invalid_params', `--created-before takes an ISO-8601 instant (got "${value}").`,
          'Pass the instant facts.default_visibility became world on this brain with its offset, e.g. --created-before 2026-06-01T00:00:00Z; a date alone (2026-06-01) is read as midnight UTC.', { reason: 'created_before_invalid' });
      }
      parsed.createdBefore = new Date(value).toISOString();
    }
    else if (flag === '--ids-file') parsed.idsFile = value;
    else if (flag === '--undo') parsed.undo = value;
    else if (flag === '--side') parsed.side = value;
    else if (flag === '--state') parsed.state = value;
    else if (flag === '--cursor') parsed.cursor = value;
    else if (flag === '--provenance') parsed.provenance = value;
    else if (flag === '--model') parsed.model = normalizeModelId(value);
    else if (flag === '--since' || flag === '--until') {
      try { parsed[flag === '--since' ? 'since' : 'until'] = parseSince(value, flag); } catch (error) {
        throw invalid((error as Error).message, 'Pass an ISO-8601 instant (2026-10-01T00:00:00Z) or an age (7d, 12h); the preview prints the concrete instant it selected.', ['gbrain', 'repair', ...(positional[0] ? [positional[0]] : []), ...(parsed.source ? ['--source', parsed.source] : []), '--json']);
      }
    }
    else if (flag === '--older-than') {
      if (!OLDER_THAN_RE.test(value)) throw invalid(`--older-than takes hours (72 or 72h) or days (30d) (got "${value}").`, 'Pass the age, e.g. --older-than 30d.',
        ['gbrain', 'repair', 'receipt-compaction', '--json']);
      parsed.olderThan = value;
    }
    else if (flag === '--after') {
      if (!/^[1-9]\d{0,15}$/.test(value)) throw invalid(`--after takes the page id a preview printed as next_after (got "${value}").`, 'Pass the next_after page id from the previous preview, e.g. --after 1200.',
        ['gbrain', 'repair', 'uncommitted-deletions', ...(parsed.source ? ['--source', parsed.source] : []), '--json']);
      parsed.afterPage = Number(value);
    }
    else if (flag === '--day') {
      const [year, month, date] = value.split('-').map(Number);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || new Date(Date.UTC(year!, month! - 1, date)).toISOString().slice(0, 10) !== value) throw invalid(`--day takes a calendar day as YYYY-MM-DD (got "${value}").`,
        'Pass the UTC day doctor fact_bulk_dates reports, e.g. --day 2026-01-15, or omit --day to repair every detected day.',
        ['gbrain', 'repair', 'fact-claim-dates', ...(parsed.source ? ['--source', parsed.source] : []), '--json']);
      parsed.day = value;
    }
    else if (flag === '--cwd') {
      if (!isAbsolute(value)) throw invalid(`--cwd takes an absolute directory prefix (got "${value}").`, 'Pass the directory the agent sessions ran under, e.g. --cwd /srv/agent-workers.',
        ['gbrain', 'repair', 'agent-session-facts', '--json']);
      parsed.cwdPrefixes.push(value);
    }
    else if (flag === '--session') {
      if (!/^[A-Za-z0-9._:-]{1,200}$/.test(value)) throw invalid(`--session takes a harness session id (got "${value}").`, 'Pass the session id the preview lists, e.g. --session SESSION_ID.',
        ['gbrain', 'repair', 'agent-session-facts', '--json']);
      parsed.sessions.push(value);
    }
    else if (flag === '--principal') {
      const label = normalizeSeatLabel(value);
      if (!label) throw invalid(`--principal takes a label of lowercase letters, digits, dot, dash and underscore (got "${value}").`, 'Pass the agent\'s label, e.g. --principal worker-a.',
        ['gbrain', 'repair', 'agent-session-facts', '--json']);
      parsed.principal = label;
    }
    else if (flag === '--rules') parsed.rules = resolveSecretRules(value.split(',').map(rule => rule.trim()).filter(Boolean)).rules;
    else if (flag === '--kind') parsed.generationKind = value;
    else if (flag === '--mode') parsed.generationMode = value;
    else if (flag === '--run') parsed.run = value;
    else if (flag === '--key') parsed.key = value;
    else if (flag === '--generation') {
      if (!/^[1-9]\d{0,15}$/.test(value)) throw invalid(`--generation takes the generation id a preview printed (got "${value}").`, 'Pass the generation id from the preview, e.g. --generation 42.',
        ['gbrain', 'repair', 'generations', ...(parsed.generationKind ? ['--kind', parsed.generationKind] : []), '--json']);
      parsed.generation = Number(value);
    }
    else if (flag === '--keep') keepText = value;
    else if (flag === '--request-id') {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) throw invalid(`--request-id must be a request UUID (got "${value}").`,
        'Pass the request_id the stuck-recovery preview (or gbrain sources writer status --json) lists, e.g. --request-id 123e4567-e89b-42d3-a456-426614174000.', ['gbrain', 'repair', 'stuck-recovery', '--json']);
      parsed.requestId = value.toLowerCase();
    }
    else parsed.limit = value;
  }
  if (positional.length > 1) throw new OperationError('invalid_params', `Unexpected argument '${positional[1]}'; gbrain repair takes at most one kind.`,
    `Kinds: ${REPAIR_KINDS.join(', ')}.`);
  parsed.kind = positional[0];
  if (parsed.dryRun && parsed.apply) throw dryRunApplyRefusal(args);
  if (keepText !== undefined && parsed.kind === 'file-drift') throw fileDriftKeepRefusal(args, keepText);
  if (parsed.readers === undefined && (parsed.slugsFile !== undefined || parsed.allowWithoutOwner)) {
    throw invalid(`${parsed.slugsFile !== undefined ? '--slugs-file' : '--allow-without-owner'} applies only with --readers.`,
      'Set readers on named pages: gbrain repair visibility --slugs-file <file> --readers <ids> (or --slug <slug>).', ['gbrain', 'repair', 'visibility', '--json']);
  }
  if (parsed.kind === IMPORT_ORIGINALS_LANE) {
    const list = ['gbrain', 'repair', IMPORT_ORIGINALS_LANE, ...(parsed.source ? ['--source', parsed.source] : []), '--json'];
    const extra = args.map(token => token.split('=')[0]!).find(flag => flag.startsWith('-') && !['--source', '--out', '--json'].includes(flag));
    if (extra) throw invalid(`${extra} does not apply to gbrain repair import-originals: it never changes a note, so it takes only --source, --out and --json.`,
      'Leave out --out to list the earlier texts, or name a new folder with --out to write them there.', list);
    if (!parsed.source) throw invalid('gbrain repair import-originals needs --source.', 'Name one source with --source (gbrain sources list --json lists them).', ['gbrain', 'sources', 'list', '--json']);
    return parsed;
  }
  if (parsed.out !== undefined && !parsed.propose) throw invalid('--out applies only with --propose.', 'Preview proposed readers: gbrain repair visibility --propose --out <dir>.', ['gbrain', 'repair', 'visibility', '--propose', '--json']);
  if (parsed.propose) {
    const extra = args.map(token => token.split('=')[0]!).find(flag => flag.startsWith('-') && !['--propose', '--dry-run', '--source', '--out', '--json'].includes(flag));
    if (extra) throw invalid(`${extra} does not apply with --propose: it only previews, so it takes --dry-run, --source, --out and --json.`,
      'Run gbrain repair visibility --propose, then preview and apply each printed --readers command on its own.', ['gbrain', 'repair', 'visibility', '--propose', ...(parsed.source ? ['--source', parsed.source] : []), '--json']);
  }
  if (parsed.slugsFile !== undefined && parsed.slugs.length) throw invalid('Pass --slug or --slugs-file, not both.', 'List every page in the slugs file, or name them with --slug.', ['gbrain', 'repair', 'visibility', '--json']);
  if (used.has('--yes') && REPAIR_REGISTRY.find(spec => spec.kind === parsed.kind)?.consent !== 'destructive') throw invalid('`--yes` is not accepted by gbrain repair; pass --apply to write.',
    `Preview first with gbrain repair${parsed.kind ? ` ${parsed.kind}` : ''}, then run the same command with --apply instead of --yes.`,
    ['gbrain', 'repair', ...(parsed.kind ? [parsed.kind] : []), ...(parsed.source ? ['--source', parsed.source] : []), '--json']);
  const kindOnly = [...used].find(flag => flag !== '--yes' && !KIND_FLAGS[flag]!.includes(parsed.kind ?? ''));
  if (kindOnly) {
    const kinds = KIND_FLAGS[kindOnly]!;
    throw new OperationError('invalid_params', `${kindOnly} applies only to gbrain repair ${kinds.join(' or ')}.`,
      `Preview it by name: gbrain repair ${kinds[kinds.length - 1]}${parsed.source ? ` --source ${parsed.source}` : ''}`);
  }
  if (keepText !== undefined) {
    if (keepText !== 'prior' && keepText !== 'disk' && keepText !== 'withdrawn') throw invalid(`--keep must be prior, disk or withdrawn (got "${keepText}").`,
      'Pass --keep prior to write the recorded prior bytes back, --keep disk to keep the bytes on disk, or --keep withdrawn to write a withdrawal mirror\'s withdrawn bytes; the preview lists which are available.', ['gbrain', 'repair', 'stuck-recovery', '--json']);
    parsed.keep = keepText;
  }
  if (batchSizeText !== undefined) {
    if (parsed.kind === BACKFILL_ATTENDED_LANE) {
      if (!/^[1-9]\d{0,3}$/.test(batchSizeText) || Number(batchSizeText) > 500) {
        throw opError('invalid_params', `--batch-size must be an integer between 1 and 500 (got "${batchSizeText}").`,
          'Pass --batch-size as a positive whole number up to 500, e.g. --batch-size 100.');
      }
      parsed.batchSize = Number(batchSizeText);
    } else if (parsed.kind === CHUNK_FTS_LANE) {
      const n = Number(batchSizeText);
      if (!/^[1-9]\d{0,4}$/.test(batchSizeText) || !Number.isSafeInteger(n) || n < 100 || n > 10_000) {
        throw opError('invalid_params', `--batch-size must be an integer between 100 and 10000 (got "${batchSizeText}").`,
          'Pass --batch-size as an integer between 100 and 10000, e.g. --batch-size 2000.');
      }
      parsed.batchSize = n;
    } else {
      const parsedBatch = Number(batchSizeText);
      if (!/^[1-9]\d{0,6}$/.test(batchSizeText) || !Number.isSafeInteger(parsedBatch) || parsedBatch < 1 || parsedBatch > MAX_PRUNE_BATCH_SIZE) {
        throw invalid(`--batch-size must be an integer between 1 and ${MAX_PRUNE_BATCH_SIZE} (got "${batchSizeText}").`,
          `Pass a bounded batch size such as --batch-size ${DEFAULT_PRUNE_BATCH_SIZE}.`,
          ['gbrain', 'repair', 'prune-noisy-mentions', ...(parsed.source ? ['--source', parsed.source] : []), '--json']);
      }
      parsed.batchSize = parsedBatch;
    }
  }
  const llmKind = LLM_REPAIR_REGISTRY.some(spec => spec.kind === parsed.kind) || parsed.kind === CONTENT_LANE;
  if (maxUsdFlag) {
    if (!llmKind) throw maxUsdRefusal(maxUsdFlag, maxUsdText, parsed.kind);
    const cap = Number(maxUsdText);
    if (!/^\d+(\.\d+)?$/.test(maxUsdText!.trim()) || !Number.isFinite(cap)) {
      throw invalid(`--max-usd must be a non-negative USD amount such as 0.50 (got "${maxUsdText}").`, 'Pass --max-usd as a decimal number of US dollars; 0 keeps the run to the free tiers.',
        ['gbrain', 'repair', parsed.kind!, ...(parsed.source ? ['--source', parsed.source] : []), '--json']);
    }
    parsed.maxUsd = cap;
  }
  if (parsed.noLlm && !llmKind) throw new OperationError('invalid_params', `--no-llm applies only to a kind that may call a paid model (${llmKinds}).`,
    `Preview it by name: gbrain repair ${LLM_REPAIR_REGISTRY[0]?.kind ?? 'fences'}${parsed.source ? ` --source ${parsed.source}` : ''}`);
  if (parsed.expect !== undefined && parsed.kind !== CONTENT_LANE && !PREVIEW_BOUND_REPAIR_REGISTRY.some(spec => spec.kind === parsed.kind)) {
    throw new OperationError('invalid_params', `--expect applies only to an explicit-only or preview-bound kind named on the command line (${previewBoundKinds}).`,
      `Preview one by name: ${repairPreviewCommand(PREVIEW_BOUND_REPAIR_REGISTRY[0]!.kind)}`);
  }
  if (parsed.includeAmbiguous && !EXPLICIT_REPAIR_REGISTRY.some(spec => spec.kind === parsed.kind)) {
    throw new OperationError('invalid_params', `--include-ambiguous applies only to an explicit-only kind named on the command line (${explicitKinds}).`,
      `Preview one by name: ${repairPreviewCommand(EXPLICIT_REPAIR_REGISTRY[0]!.kind)}`);
  }
  if (parsed.kind === 'conversation-run') {
    const preview = ['gbrain', 'repair', 'conversation-run', ...(parsed.source ? ['--source', parsed.source] : [])];
    if (parsed.undo !== undefined && (parsed.since !== undefined || parsed.until !== undefined || parsed.model !== undefined)) {
      throw invalid('--undo takes only --source: it restores the whole group it names.', `Preview the undo on its own: ${shellQuote([...preview, '--undo', parsed.undo])}`, [...preview, '--undo', parsed.undo, '--json']);
    }
    if (parsed.undo === undefined && parsed.since === undefined) {
      throw invalid('gbrain repair conversation-run needs --since: when the run to take back started.', 'gbrain extract-conversation-facts prints the exact command when it ends. --since takes an instant (2026-12-30T08:00:00Z) or an age (6h, 2d).', [...preview, '--since', '1d', '--json']);
    }
    if (parsed.since !== undefined && parsed.until !== undefined && parsed.since >= parsed.until) {
      throw invalid(`--until (${parsed.until}) must be after --since (${parsed.since}).`, 'Pass the start of the run as --since and its end as --until.', [...preview, '--since', parsed.since, '--json']);
    }
    if (parsed.apply && parsed.undo === undefined && parsed.until === undefined) {
      throw invalid('An apply of conversation-run needs the --until its preview printed.', 'Preview without --apply, then run the apply command it prints after the user agrees.', [...preview, '--since', parsed.since!, '--json']);
    }
  }
  if (parsed.kind === 'open-facts') {
    const bad = parsed.classes.find(cls => cls !== 'fenced' && cls !== 'unfenced' && !(cls.startsWith('unpaged:') && cls.slice('unpaged:'.length).trim() !== ''));
    if (bad !== undefined) throw opError('invalid_params', `--class for gbrain repair open-facts is fenced, unfenced or unpaged:<lane> (got "${bad}").`,
      'Pass a class the preview counts under eligible, e.g. --class unpaged:mail:extract, or omit --class for fenced and unfenced facts.', { reason: 'class_invalid' });
    if (parsed.undo !== undefined && (parsed.createdBefore !== undefined || parsed.classes.length || parsed.idsFile !== undefined || parsed.afterPage !== undefined)) {
      throw invalid('--undo takes only --source: it re-privates what its ledger recorded.', `Preview the undo on its own: gbrain repair open-facts${parsed.source ? ` --source ${parsed.source}` : ''} --undo ${parsed.undo}`,
        ['gbrain', 'repair', 'open-facts', ...(parsed.source ? ['--source', parsed.source] : []), '--undo', parsed.undo, '--json']);
    }
  }
  return parsed;
}

/**
 * `gbrain repair file-drift --held --side <side> --prefer file --whole-class [--apply --expect <hash> --yes]` (file-drift-class.ts):
 * the preview prints the manifest summary (`details.class_manifest`) and, once complete, the data-loss card and the apply command;
 * the apply asks for the user's consent on the hash, stops after the current page on SIGTERM or SIGHUP, and a stopped apply
 * prints its resume command first and exits 1.
 */
async function runFileDriftClassCommand(engine: BrainEngine, a: { apply: boolean; json: boolean; source?: string; expect?: string; only: string[]; skip: string[]; slugs: string[];
  requests: string[]; allDrifted: boolean; held: boolean; side?: string; state?: string; provenance?: string; cursor?: string; prefer?: string; args: string[] }): Promise<void> {
  const { applyFileDriftClass, assertWholeClassSelection, classApplyLines, classConsentText, classPreviewArgv, previewFileDriftClass } = await import('../core/repair/file-drift-class.ts');
  assertWholeClassSelection({ ...a, sourceId: a.source });
  if (!a.source) throw invalid('gbrain repair file-drift --whole-class needs exactly one --source.', 'Name the source: gbrain repair file-drift --source <id> --held --side unknown --prefer file --whole-class');
  const scope = await resolveRepairScope(engine, a.source);
  const sel = { sourceId: a.source, side: a.side!, only: [...new Set(a.only)].sort(), skip: [...new Set(a.skip)].sort() };
  if (!a.apply) {
    if (a.expect) throw invalid('--expect only binds an --apply.', `Preview with ${shellQuote(classPreviewArgv(sel))}, then apply the hash it prints.`);
    resetPreviewApprovalSuppressed(engine);
    const preview = await previewFileDriftClass(engine, scope, sel, { remote: false, ...(a.cursor ? { cursor: a.cursor } : {}), progress: createProgress(cliOptsToProgressOptions(getCliOptions())) });
    const approvalSuppressed = wasPreviewApprovalSuppressed(engine);
    const approvalNote = 'read-only/dry-run did not persist an approval set; re-run the preview writable before running --apply --expect <hash>.';
    const result = preview.none ? { kind: 'file-drift', complete: true, message: 'no held pages', details: {} }
      : { kind: 'file-drift', complete: preview.class_manifest!.complete, residuals: preview.other, details: { class_manifest: preview.class_manifest! },
        ...(preview.resume_command ? { resume_command: preview.resume_command } : {}), ...(preview.apply_command ? { apply_command: preview.apply_command, card: preview.card } : {}) };
    if (a.json) { console.log(JSON.stringify({ scope, mode: 'dry_run', results: [result], ...(approvalSuppressed ? { approval_persisted: false, approval_note: approvalNote } : {}) }, null, 2)); return; }
    if (preview.none) { console.log(`file-drift: no held pages in source ${a.source}`); return; }
    const m = preview.class_manifest!;
    const lines = [`file-drift --whole-class: ${m.pages} page(s) in the class, ${m.lost_lines_total} line(s) lost in total, ${m.complete ? 'complete' : 'NOT complete'}`,
      `  manifest: ${m.path}`, `  hash: ${m.hash}`,
      `  kept_newer_page: ${m.residual.kept_newer_page.count} (next: ${m.residual.kept_newer_page.next})`,
      `  kept_protected_parts: ${m.residual.kept_protected_parts.count} (next: ${m.residual.kept_protected_parts.next})`];
    const other = Object.entries(preview.other).map(([k, v]) => `${k}=${v}`).join(', ');
    if (other) lines.push(`  not in the class: ${other}`);
    for (const page of m.top.slice(0, 10)) lines.push(`  loses ${page.lost_lines} line(s): ${page.slug} (${page.path})`);
    if (preview.resume_command) lines.push(`  The preview stopped before its last window; no apply command until it completes. Resume: ${preview.resume_command}`);
    if (preview.card) lines.push('', ...preview.card);
    if (approvalSuppressed) lines.push(`Note: ${approvalNote}`);
    console.log(lines.join('\n'));
    return;
  }
  if (!a.expect) throw invalid('gbrain repair file-drift --whole-class --apply applies only the manifest a complete preview printed.', `Preview first: ${shellQuote(classPreviewArgv(sel))}, then run the apply command it prints after the user agrees.`,
    [...classPreviewArgv(sel), '--json']);
  const consent = classConsentText(a.expect);
  const auth = await consentGate({ command: 'repair file-drift', effects: ['destructive'], actor: 'agent', ...consent,
    argv: [...classPreviewArgv(sel), '--apply', '--expect', a.expect, ...(a.json ? ['--json'] : [])], preview_argv: [...classPreviewArgv(sel), '--json'], plan_hash: a.expect, args: a.args },
    { json: a.json, env: engineConsentEnv(engine) });
  if (!auth) return;
  const stop = new AbortController();
  const release = registerSignalOwner('repair apply', signal => {
    if (!stop.signal.aborted) { process.stderr.write(`[repair] ${signal}: stopping after the current page; send it again to exit now\n`); stop.abort(signal); return; }
    release(); process.kill(process.pid, signal);
  });
  const ctx = { engine, config: loadConfig() ?? { engine: engine.kind }, logger: { info: console.error, warn: console.error, error: console.error }, dryRun: false, remote: false,
    sourceId: a.source, writeWaitMs: currentCliWriteWait().waitMs } as OperationContext;
  const result = await applyFileDriftClass(ctx, scope, sel, a.expect, { stop: stop.signal }).finally(release);
  clearHealthMemo(engine);
  if (!result.complete) setCliExitVerdict(1);
  if (a.json) { console.log(JSON.stringify({ scope, mode: 'apply', results: [{ kind: 'file-drift', ...result }] }, null, 2)); return; }
  const lines = classApplyLines(result);
  console.log(lines.join('\n'));
}

export function renderRepairResult(result: RepairResult, opts: { diff: boolean } = { diff: false }): string {
  const lines = [`${result.kind}: ${result.affected} item(s) ${result.mode === 'apply' ? 'pending before this run' : 'to repair'}`];
  for (const warning of result.warnings ?? []) lines.push(`  WARNING: ${warning}`);
  if (result.sample.length) lines.push(`  e.g. ${result.sample.join(', ')}`);
  const residuals = Object.entries(result.residuals).map(([k, v]) => `${k}=${v}`).join(', ');
  if (residuals) lines.push(`  ${residuals}`);
  const { llm_usd: llmUsd, llm_cap_remaining_usd: llmLeft } = result.cost;
  lines.push(`  cost: ${result.cost.lifetime_ids} request ID(s), ${result.cost.receipt_bytes} receipt bytes, `
    + `${result.cost.embedding_pages} page(s) to re-embed${result.cost.embedding_usd === null ? '' : ` (~$${result.cost.embedding_usd.toFixed(4)})`}`
    + `${llmUsd === undefined ? '' : `, paid model ${llmUsd === null ? 'unpriced' : result.mode === 'apply' ? `$${llmUsd.toFixed(4)} spent` : `~$${llmUsd.toFixed(4)}`}`
      + `${typeof llmLeft === 'number' ? ` ($${llmLeft.toFixed(4)} left under today's cap)` : ''}`}`);
  for (const c of result.capacity) lines.push(`  capacity ${c.scope} ${c.resource}: ${c.used} of ${c.limit} (stops at ${c.stop_at})`);
  if (result.resumed_from) lines.push(`  resuming after item ${result.resumed_from.phase}:${result.resumed_from.id}`);
  if (result.mode === 'apply') lines.push(`  applied ${result.applied}, skipped ${result.skipped}, failed ${result.failed.length}${result.complete ? ', complete' : ''}`);
  for (const failed of result.mode === 'apply' ? result.failed : []) lines.push(`  FAILED ${failed.item} (${failed.reason}): ${failed.message}`);
  if (result.mode === 'apply' && result.failed.length) {
    lines.push(`  ${result.failed.length} item(s) left unchanged; a resumed run skips past them, the next full scan retries them: ${result.apply_command}`);
  }
  if (result.mode === 'apply' && result.declined) lines.push(`  declined (the page refused the write; left unchanged): ${Object.entries(result.declined).map(([k, v]) => `${k}=${v}`).join(', ')}`);
  if (result.mode === 'apply' && result.repaired !== undefined) {
    const left = Object.entries(result.remaining ?? {}).map(([k, v]) => `${k}=${v}`).join(', ');
    lines.push(`  repaired ${result.repaired}; ${left ? `still waiting: ${left}` : 'nothing left in this selection'}`);
  }
  if (result.scan?.partial) lines.push('  scan: partial (the census did not finish within its bound; more candidates may exist, rerun to resume it)');
  if (result.stopped) lines.push(`  STOPPED: ${result.stopped.message}`);
  const fixLine = (indent: string, fix: { argv?: string[]; consent?: string[] } | undefined) => {
    if (fix?.argv) lines.push(`${indent}fix: ${shellQuote(fix.argv)}${fix.consent?.length ? ` (asks the user first: ${fix.consent.join(', ')})` : ''}`);
  };
  fixLine('  ', result.stopped?.fix);
  for (const entry of result.listing ?? []) {
    lines.push(`  ${entry.class}: ${entry.item}${entry.detail ? ` (${entry.detail})` : ''}`);
    fixLine('    ', entry.fix);
  }
  const render = repairSpec(result.kind).handler.render;
  if (result.details && render) lines.push(...render(result.details, opts));
  if (result.mode === 'apply' && result.outcomes) lines.push(`  outcomes: ${Object.entries(result.outcomes).map(([k, v]) => `${k}=${v}`).join(', ')}`);
  if (result.mode === 'apply' && result.outcomes?.fact_left_readable) {
    lines.push(`  NOT CLOSED: ${result.outcomes.fact_left_readable} fact row(s) could not be made private and stay readable by remote callers (listed below).`);
  }
  if (result.mode === 'apply' && result.outcomes?.fact_left_world) {
    lines.push(`  NOT CLOSED: ${result.outcomes.fact_left_world} fact row(s) could not be made private and are still world; only their page's privacy hides them from remote callers (listed below).`);
  }
  for (const outcome of result.mode === 'apply' ? result.outcome_items ?? [] : []) {
    if (!outcome.detail) continue;
    lines.push(`  ${outcome.outcome}: ${outcome.item} ${Object.entries(outcome.detail).filter(([key]) => key !== 'commit_step' && key !== 'fix').map(([k, v]) => `${k}=${v && typeof v === 'object' && !Array.isArray(v) ? JSON.stringify(v) : v}`).join(', ')}${outcome.reason ? ` (${outcome.reason})` : ''}`);
    if (typeof outcome.detail.commit_step === 'string') lines.push(`    commit: ${outcome.detail.commit_step}`);
    fixLine('    ', outcome.detail.fix as { argv?: string[]; consent?: string[] } | undefined);
  }
  if (result.mode === 'dry_run' && result.affected) lines.push(`  apply: ${result.apply_command}`);
  return lines.join('\n');
}

export async function runRepairCommand(engine: BrainEngine, args: string[]): Promise<void> {
  if (args.includes('--help') || args.includes('-h')) { console.log(REPAIR_HELP); return; }
  const { kind, apply, all, json, noEmbed, includeAmbiguous, includeCrossEntity, source, expect, only, skip, slugs, diff, noLlm, maxUsd, limit: limitText, batchSize,
    prefer, requests, allDrifted, driftClass, since, held, side, state, provenance, cursor, wholeClass, keep, requestId, olderThan, includeFailures, force, from, close, afterPage,
    generationKind, generationMode, run, key, generation, day, rules, cwdPrefixes, sessions, principal, readers, slugsFile, allowWithoutOwner, propose, out,
    classes, createdBefore, idsFile, undo, until, model } = parseRepairArgs(args);
  if (kind === 'open-facts') {
    if (process.env.GBRAIN_ENFORCED_MEMBER !== undefined) throw memberModeRefused();
    if (!source) throw opError('invalid_params', 'gbrain repair open-facts opens facts in one named source.', 'Name one source with --source (gbrain sources list --json lists them).',
      { reason: 'source_required' });
    if (undo === undefined && createdBefore === undefined) throw createdBeforeRequired();
  }
  const conversationRun = kind !== 'conversation-run' ? undefined
    : undo !== undefined ? { undo } : { since, until: until ?? await databaseInstant(engine), ...(model ? { model } : {}) };
  const openFactIds = kind === 'open-facts' && idsFile !== undefined ? readFactIdsFile(idsFile) : undefined;
  if (propose) {
    if (source) await resolveRepairScope(engine, source);
    const { proposeVisibility, proposalLines } = await import('./repair-propose.ts');
    const proposal = await proposeVisibility(engine, { ...(source ? { source } : {}), ...(out ? { out } : {}) });
    console.log(json ? JSON.stringify(proposal, null, 2) : proposalLines(proposal).join('\n'));
    return;
  }
  const readersRequest = readers === undefined ? undefined : { readers, ...(allowWithoutOwner ? { allowWithoutOwner } : {}), ...(slugsFile ? { slugsFile: { path: slugsFile, slugs: readSlugsFile(slugsFile) } } : {}) };
  const generations: GenerationsSelection | undefined = kind === 'generations' ? { kind: generationKind ?? '', mode: (generationMode ?? 'restore') as GenerationMode,
    ...(run ? { run } : {}), ...(since ? { since } : {}), ...(key ? { key } : {}), ...(generation !== undefined ? { generation } : {}), ...(held ? { held } : {}) } : undefined;
  if (generations) {
    const refusal = generationsSelectionRefusal({ ...generations, kind: generationKind });
    if (refusal) throw refusal;
  }
  const limit = limitText === undefined ? undefined : Number(limitText);
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) throw invalid('--limit must be a positive integer.', 'Pass --limit as a positive whole number, e.g. --limit 50, or omit it to repair every item.');
  // #6712 PR 2: a repair apply is a soak intervention; a file-drift apply is a content decision (soak-counters.ts).
  if (apply && (kind === CONTENT_LANE || REPAIR_KINDS.includes(kind as RepairKind) || (!kind && all))) await (await import('../core/persistence/soak-counters.ts')).recordSoakEvent(engine, kind === 'file-drift' ? 'file_drift_apply' : 'repair_apply');
  if (kind === CONTENT_LANE) {
    if (all) throw invalid('Pass either content or --all, not both.', 'Drop --all to run the content lane, or drop content to run every automatic kind.', ['gbrain', 'repair', CONTENT_LANE, ...(source ? ['--source', source] : []), '--json']);
    const { runRepairContentCommand } = await import('./repair-content.ts');
    return runRepairContentCommand(engine, { apply, json, diff, noLlm, noEmbed, source, expect, maxUsd, only, skip, limit });
  }
  if (kind === BACKFILL_ATTENDED_LANE) {
    if (all) throw opError('invalid_params', 'Pass either backfill-attended or --all, not both.', 'Drop --all to run backfill-attended, or drop backfill-attended to run every automatic kind.');
    const { runRepairBackfillAttendedCommand } = await import('./repair-backfill-attended.ts');
    await runRepairBackfillAttendedCommand(engine, { apply, json, source, batchSize, limit, afterPage });
    return;
  }
  if (kind === CHUNK_FTS_LANE) {
    if (all) throw opError('invalid_params', 'Pass either chunk-fts or --all, not both.', 'Drop --all to run chunk-fts, or drop chunk-fts to run every automatic kind.');
    const { runRepairChunkFtsCommand } = await import('./repair-chunk-fts.ts');
    await runRepairChunkFtsCommand(engine, { apply, json, batchSize });
    return;
  }
  if (kind === IMPORT_ORIGINALS_LANE) {
    const found = await runRepairImportOriginals(engine, { source: source!, ...(out !== undefined ? { out } : {}) });
    console.log(json ? JSON.stringify(found, null, 2) : importOriginalsLines(found).join('\n'));
    return;
  }
  if (kind && !REPAIR_KINDS.includes(kind as RepairKind)) {
    throw new OperationError('invalid_params', `Unknown repair kind '${kind}'.`, `Kinds: ${REPAIR_KINDS.join(', ')}; lanes: ${CONTENT_LANE}, ${BACKFILL_ATTENDED_LANE}, ${CHUNK_FTS_LANE}, ${IMPORT_ORIGINALS_LANE}.`);
  }
  if (kind && all) throw invalid('Pass either a kind or --all, not both.', `Drop --all to repair only ${kind}, or drop ${kind} to run every automatic kind.`,
    ['gbrain', 'repair', kind, ...(source ? ['--source', source] : []), '--json']);
  if (!kind && apply && !all) throw invalid('Name a kind or pass --all with --apply.',
    'Review the preview of every automatic kind, then apply one by name (gbrain repair KIND --apply) or all of them with --all --apply.',
    ['gbrain', 'repair', ...(source ? ['--source', source] : []), '--json']);
  if (kind === 'file-drift' && wholeClass) {
    return runFileDriftClassCommand(engine, { apply, json, source, expect, only, skip, slugs, requests, allDrifted, held, side, state, provenance, cursor, prefer, args });
  }
  const kinds: RepairKind[] = kind ? [kind as RepairKind] : AUTO_REPAIR_REGISTRY.map(spec => spec.kind);
  const explicitKindsNotRun = kind ? [] : explicitRepairNotices({ source });
  const scope = await resolveRepairScope(engine, source);
  if (apply && kind && expect && repairSpec(kind as RepairKind).consent === 'destructive') {
    const preview = ['gbrain', 'repair', kind, ...(source ? ['--source', source] : []), ...only.flatMap(path => ['--only', path]), ...skip.flatMap(path => ['--skip', path]),
      ...(includeAmbiguous ? ['--include-ambiguous'] : []), ...(includeCrossEntity ? ['--include-cross-entity'] : []), ...(requestId ? ['--request-id', requestId] : []),
      ...(olderThan ? ['--older-than', olderThan] : []), ...(includeFailures ? ['--include-failures'] : []), ...(force ? ['--force'] : []),
      ...(afterPage !== undefined ? ['--after', String(afterPage)] : []), ...(day ? ['--day', day] : []),
      ...(kind === 'rename-identity' ? [...slugs.flatMap(slug => ['--slug', slug]), ...(from ? ['--from', from] : []), ...(close ? ['--close'] : [])] : []),
      ...(kind === 'origin-twins' || kind === 'moved-pages' || kind === 'timeline-order' || kind === 'contact-rows' || kind === 'provenance' || kind === 'hidden-derived-pages' ? slugs.flatMap(slug => ['--slug', slug]) : []),
      ...(generations ? generationsSelectionArgv(generations) : []), ...(conversationRun ? conversationRunArgs(conversationRun) : []),
      ...(kind === 'agent-session-facts' ? agentSessionFlagArgs({ cwdPrefixes, sessions, principal }) : []),
      ...(kind === 'file-drift' ? [...slugs.flatMap(slug => ['--slug', slug]), ...requests.flatMap(id => ['--request', id]), ...(allDrifted ? ['--all-drifted'] : []),
        ...(driftClass ? ['--class', driftClass] : []), ...(since ? ['--since', since] : []), ...(held ? ['--held'] : []), ...(side ? ['--side', side] : []),
        ...(state ? ['--state', state] : []), ...(provenance ? ['--provenance', provenance] : []), ...(cursor ? ['--cursor', cursor] : []), ...(prefer ? ['--prefer', prefer] : [])] : [])];
    // GST-2579: a file-drift consent names the unimported file edits its database-wins pages overwrite.
    const custom = kind === 'file-drift' ? fileDriftConsentText(expect, source) : repairSpec(kind as RepairKind).consentText;
    const text = custom ? { ...custom, why: `Preview ${expect}: ${custom.why}`, user_message: `${custom.user_message} (preview ${expect.slice(0, 12)}${keep ? `, keep ${keep}` : ''})` } : {
      what: `Rewrite the previewed ${kind} changes on disk and import them`,
      why: `The preview ${expect} listed each file change; applying it rewrites those files in place and publishes them.`,
      risk: 'Only the previewed lines change; a file that changed since the preview is skipped. Managed sources commit through the Git effect (undo with git revert); legacy sources keep a backup under ~/.gbrain/backups/frontmatter/.',
      user_message: `Apply the previewed ${kind} repair (preview ${expect.slice(0, 12)})? Each listed file is rewritten on disk exactly as the preview showed and imported again.` };
    const auth = await consentGate({ command: `repair ${kind}`, effects: ['destructive'], actor: 'agent', ...text,
      argv: [...preview, ...(keep ? ['--keep', keep] : []), '--apply', '--expect', expect, ...(json ? ['--json'] : [])], preview_argv: [...preview, '--json'], plan_hash: expect, args }, { json, env: engineConsentEnv(engine) });
    if (!auth) return;
  }
  if (!apply) resetPreviewApprovalSuppressed(engine);
  const runner = await repairRunner(engine, { apply, noEmbed });
  // GBRA-133: a SIGTERM or SIGHUP (an outer timeout, a closed terminal) stops an apply before its next item, so the run still
  // prints its result (what it applied and the resume command); a second signal takes the ordinary cleanup-and-exit path.
  const stop = new AbortController();
  const releaseSignals = apply ? registerSignalOwner('repair apply', signal => {
    if (!stop.signal.aborted) { process.stderr.write(`[repair] ${signal}: stopping after the current item; send it again to exit now\n`); stop.abort(signal); return; }
    releaseSignals?.(); process.kill(process.pid, signal);
  }) : undefined;
  const results = await runRepairKinds(kinds, scope, { apply, source, noEmbed, named: kind !== undefined }, k => runner.run(k, scope, { limit, sourceFlag: source, explicit: k === kind, expect, includeAmbiguous, ...(k === kind && includeCrossEntity ? { includeCrossEntity } : {}),
    ...(k === kind && KIND_FLAGS['--only']!.includes(k) ? { only, skip } : {}), ...(k === kind && slugs.length ? { slugs } : {}),
    ...(k === kind && noLlm ? { noLlm } : {}), ...(k === kind && maxUsd !== undefined ? { maxLlmUsd: maxUsd } : {}),
    ...(k === kind && (k === 'visibility' || k === 'private-labels' || k === 'long-numbers') && driftClass ? { driftClass } : {}),
    ...(k === kind && k === 'private-labels' ? { privateLabelsLedger: privateLabelsLedger(scope.brain_id) } : {}),
    ...(k === kind && k === 'long-numbers' ? { longNumbers: longNumbersFiles(scope.brain_id), progress: createProgress(cliOptsToProgressOptions(getCliOptions())) } : {}),
    ...(k === kind && k === 'open-facts' ? { openFacts: { classes, ledger: undo !== undefined ? openFactsUndoLedger(undo) : openFactsLedger(scope.brain_id), ...(createdBefore !== undefined ? { createdBefore } : {}),
      ...(openFactIds ? { ids: openFactIds } : {}), ...(idsFile !== undefined ? { idsFile } : {}), ...(undo !== undefined ? { undo } : {}) } } : {}),
    ...(k === kind && k === 'file-drift' ? { prefer, requests, allDrifted, driftClass, since, ...(held ? { held } : {}), ...(side ? { side } : {}), ...(state ? { state } : {}), ...(provenance ? { provenance } : {}), ...(cursor ? { cursor } : {}),
      progress: createProgress(cliOptsToProgressOptions(getCliOptions())) } : {}),
    ...(k === kind && keep ? { keep } : {}), ...(k === kind && requestId ? { requestId } : {}),
    ...(k === kind && k === 'receipt-compaction' ? { olderThan, includeFailures, force } : {}),
    ...(k === kind && k === 'rename-identity' ? { from, close } : {}), ...(k === kind && afterPage !== undefined ? { afterPage } : {}),
    ...(k === kind && generations ? { generations } : {}), ...(k === kind && conversationRun ? { conversationRun } : {}), ...(k === kind && day ? { day } : {}), ...(k === kind && rules ? { rules } : {}),
    ...(k === kind && k === 'agent-session-facts' ? { cwdPrefixes, sessions, principal } : {}), ...(k === kind && readersRequest ? { readers: readersRequest } : {}),
    ...(k === kind && k === 'prune-noisy-mentions' && batchSize !== undefined ? { batchSize } : {}),
    ...(apply ? { stop: stop.signal, recordDatabaseStops: true } : {}) })).finally(() => releaseSignals?.());
  if (apply) clearHealthMemo(engine);
  const paidKinds = results.filter(r => r.paid).map(r => r.kind);
  const approvalSuppressed = !apply && wasPreviewApprovalSuppressed(engine);
  const approvalNote = 'read-only/dry-run did not persist an approval set; re-run the preview writable before running --apply --expect <hash>.';
  if (json) {
    console.log(JSON.stringify({ scope, mode: apply ? 'apply' : 'dry_run', results, paid_kinds: paidKinds,
      ...(approvalSuppressed ? { approval_persisted: false, approval_note: approvalNote } : {}),
      ...(explicitKindsNotRun.length ? { explicit_kinds: explicitKindsNotRun } : {}) }, null, 2));
  } else {
    console.log(`Scope: brain ${scope.brain_id}; sources ${scope.source_ids.join(', ') || '(none)'}`);
    for (const result of results) console.log(renderRepairResult(result, { diff }));
    if (approvalSuppressed) console.log(`Note: ${approvalNote}`);
    const embedKinds = results.filter(r => repairMayEmbed(repairSpec(r.kind), noEmbed)).map(r => r.kind);
    if (!apply && embedKinds.length) console.log(`Kinds that may queue paid embeddings: ${embedKinds.join(', ')} (pass --no-embed to skip; `
      + 'page-write kinds are re-embedded by their publication either way; cap spend with gbrain doctor --remediate --yes --include-repairs --max-usd <n> --expect <plan_hash> from gbrain doctor --remediation-plan --json).');
    const llmResults = results.filter(r => r.cost.llm_usd !== undefined);
    if (!apply && llmResults.length) {
      const usd = llmResults.some(r => r.cost.llm_usd === null) ? null : llmResults.reduce((sum, r) => sum + (r.cost.llm_usd ?? 0), 0);
      const left = llmResults.map(r => r.cost.llm_cap_remaining_usd).filter((cap): cap is number => typeof cap === 'number');
      console.log(`Kinds that may call a paid model: ${llmResults.map(r => r.kind).join(', ')} (${usd === null ? 'estimate unavailable: the model is unpriced' : `estimated $${usd.toFixed(4)}`}`
        + `${left.length ? `; $${Math.min(...left).toFixed(4)} left under today's cap` : ''}).`);
    }
    if (explicitKindsNotRun.length) console.log(`Explicit-only kinds (not run without their name; preview each): ${explicitKindsNotRun.map(n => n.preview_command).join('; ')}`);
  }
  if (repairExitVerdict(results, { previewBound: apply && expect !== undefined }) !== 0) setCliExitVerdict(1);
}

/**
 * Runs each kind in order; a kind that stops (capacity, a held writer, a pending write) ends the loop. A kind whose plan
 * or apply throws item-scoped (GBRA-130 A-45) is reported as a result stopped with reason `error` and the loop goes on;
 * a run-scoped error, or most kinds failing (`item_failures_systemic`), stops the command. `named`: the operator named
 * one kind, whose error is the command's error. `registry`: the kinds' specs (tests pass stubs).
 */
export async function runRepairKinds(kinds: readonly RepairKind[], scope: RepairScope, opts: { apply: boolean; source?: string; noEmbed: boolean; named: boolean; registry?: readonly RepairKindSpec[] },
  run: (kind: RepairKind) => Promise<RepairResult>): Promise<Array<RepairResult & { paid: boolean }>> {
  const results: Array<RepairResult & { paid: boolean }> = [];
  const kindRun = new ItemRun('repair.all_kinds');
  for (const k of kinds) {
    let result: RepairResult;
    try {
      result = await run(k);
      kindRun.succeed();
    } catch (error) {
      if (opts.named) throw error;
      kindRun.fail(k, error);
      results.push({ ...kindErrorResult(k, scope, { apply: opts.apply, error, source: opts.source }), paid: false });
      continue;
    }
    results.push({ ...result, paid: repairMaySpend(repairSpec(k, opts.registry), opts.noEmbed) });
    if (result.stopped) break;
  }
  return results;
}

/**
 * Exit 1 when any kind stopped early or refused an item; 0 when every pending item was attempted and applied or skipped.
 * GBRA-443: a preview-bound apply (`--expect`) that attempted every item, stopped for nothing, and whose every failure is the
 * page declining the write (REPAIR_DECLINE_CODES) exits 0: those pages were left unchanged, `declined` counts them by reason
 * and the next preview lists them again, so the caller working through windows moves on. An apply bound to no preview
 * keeps exit 1 for them: nobody approved its set, and the exit is often its caller's only sign that pages were left.
 */
export function repairExitVerdict(results: ReadonlyArray<Pick<RepairResult, 'stopped' | 'failed' | 'complete'>>, opts: { previewBound?: boolean } = {}): 0 | 1 {
  const declinedOnly = (r: Pick<RepairResult, 'failed' | 'complete'>) => opts.previewBound === true && r.complete && r.failed.every(failed => REPAIR_DECLINE_CODES.has(failed.reason));
  return results.some(r => r.stopped || (r.failed.length > 0 && !declinedOnly(r))) ? 1 : 0;
}
