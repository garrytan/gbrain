/**
 * Public CLI and MCP operations for engine-neutral Revision Delivery Receipts
 * (get_revision_receipt) and idempotent dry-run-by-default effect replay
 * (replay_revision_effects).
 */
import type { Operation, OperationContext } from './contract.ts';
import { opError } from './contract.ts';
import { currentEmbeddingSignature } from '../embedding.ts';
import { isValidSourceId } from '../source-id.ts';
import { appliesRemoteReadPolicy, callerIsOwner, currentCallerAccess } from '../search/private-visibility.ts';
import { buildReceiptWithPages } from '../receipts/sql-adapter.ts';
import { replayRevisionEffects } from '../receipts/replay-plan.ts';
import type { CallerRole, ReceiptCallerContext, RevisionEffectName } from '../receipts/types.ts';

const VALID_EFFECTS: ReadonlySet<string> = new Set([
  'git',
  'worktree',
  'index',
  'embed',
  'facts_backstop',
  'loops',
]);

function optNonEmptyString(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw opError('invalid_params', 'Expected a string parameter.', 'Pass a string value or omit the optional parameter.');
  const trimmed = v.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Strings are returned exactly as given: a path may begin or end with a space, and trimming it would name another file. */
function optStringArray(v: unknown): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v === 'string') return v.length > 0 ? [v] : undefined;
  if (!Array.isArray(v) || !v.every((x): x is string => typeof x === 'string')) throw opError('invalid_params', 'Expected an array of strings.', 'Pass an array of path or effect strings.');
  return v.length > 0 ? v : undefined;
}

function optNonNegInt(v: unknown, name: string): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
  if (!Number.isSafeInteger(n) || n < 0) {
    throw opError('invalid_params', `${name} must be a non-negative integer.`, `Pass a non-negative integer for ${name}, or omit it.`);
  }
  return n;
}

function resolveCallerContext(ctx: OperationContext, authorityMode: 'read_only' | 'mutate'): ReceiptCallerContext {
  const remote = appliesRemoteReadPolicy(ctx.remote);
  if (!remote) {
    return {
      principals: ['owner:local-cli'],
      role: 'owner',
      remote: false,
      grant_epoch: 0,
      confidential_opt_in: true,
      authority_mode: authorityMode,
      authorizedSourceIds: null,
    };
  }
  const access = currentCallerAccess();
  const isOwner = callerIsOwner();
  const role: CallerRole = isOwner
    ? 'owner'
    : ctx.auth?.member
      ? 'member'
      : access.identity.length > 0
        ? 'collaborator'
        : 'world';
  const principals = access.identity.length > 0
    ? [...access.identity]
    : ctx.auth?.member
      ? [`member:${ctx.auth.member.id}`, ...ctx.auth.member.groups.map((g) => `group:${g}`)]
      : ctx.auth?.clientId
        ? [`client:${ctx.auth.clientId}`]
        : [`${role}:remote`];

  return {
    principals,
    role,
    remote: true,
    grant_epoch: ctx.auth?.grantRevision ?? 0,
    confidential_opt_in: false,
    authority_mode: authorityMode,
    authorizedSourceIds: [],
  };
}

function embeddingConfigured(ctx: OperationContext): boolean {
  const cfg = ctx.config as unknown as Record<string, unknown> | undefined;
  if (!cfg || cfg.embedding_disabled === true) return false;
  const model = cfg.embedding_model;
  if (typeof model === 'string' && model.trim().length > 0 && model.trim().toLowerCase() !== 'none') {
    return true;
  }
  const provider = cfg.embedding_provider ?? (cfg.embedding as Record<string, unknown> | undefined)?.provider;
  return typeof provider === 'string' && provider.trim().length > 0 && provider.trim().toLowerCase() !== 'none';
}

const get_revision_receipt: Operation = {
  name: 'get_revision_receipt',
  mutating: false,
  idempotent: true,
  outputRedaction: 'no_stored_text',
  description: 'Return an engine-neutral revision delivery receipt (gbrain.revision_receipt.v1) with per-path applied evidence and a fail-closed verdict. Whatever the receipt cannot prove reads incomplete with a reason; only pass is proof, and the command exits 0 for every verdict, so read verdict. A path with status indexed proves only the text index; only embedding_complete with matched embed evidence proves embeddings, and a brain with a custom embedding column, a dropped one included, can never prove them (custom_embedding_column), because a chunk does not record which model filled which column. The same holds for a page whose text also has a vector in a built-in image column, as after gbrain reindex --multimodal. A vector counts only when the embedding input recorded with it (column, model, title, text) is the one the page has now; otherwise the page reads embed_input_not_proven. That covers a vector left over from before a brain was restored from a dump, and one stored before gbrain recorded this. It does not resolve by itself: only embedding the page again does (gbrain embed --all --source <id>; --stale skips it), which costs money at the provider, so ask the owner first. A page embedded without its title, as in the conservative search mode, never proves its embeddings, because gbrain also records that input for a vector it only assumes is current. It keeps that mode when it is embedded again and after the search mode changes. A page that records no contextual mode gets one from gbrain repair contextual-mode --source <id> --apply. In tokenmax mode gbrain reindex --synopsis --source <id> --yes moves pages over; in any other mode a page gets its title when its text next changes. These cost money too. The search text stored for a page is compared with what gbrain would build from the page now. A page where they differ, or whose rebuild is queued, reads index_stale, and its embeddings do not count either. This also happens after an upgrade or a new model that splits text differently. To rebuild it, run gbrain replay-revision-effects --source-id <id> --paths <path> --effects index --dry-run false and then gbrain projections drain. A page counts for a Git revision only when the file committed there carries its current text; otherwise revision_matched is false and reason_code says why. Markdown is compared by its text, title and stored details, and an image by its bytes. So a pass does not mean that a Markdown file has the same bytes: a change in formatting alone can still pass. A page over 1 MiB never passes, because its stored search text is not compared; it reads index_text_not_checked, and so does an image page that holds words read from the picture. Sync after gbrain commits a page itself; a Git source with no synced commit proves nothing (no_synced_commit), nor does a source whose files are not found here unless it clearly has no Git (no_checkout), and in a Git source code pages and pages kept only in the database stay incomplete. With or without Git, a page also counts only while its file on disk carries its current text, so an edit that is not synced yet keeps the pages it touches incomplete (text_not_in_file, file_not_in_folder). An effect reads complete only when it holds for everything asked for. A hold keeps git, worktree, index and embed pending, and so do pages left out by limit. A file that was never imported, a revision that is not the synced one, or a source with no pages keeps the index and the embeddings pending. effects.worktree reads complete only when the file of every page asked for was read on disk and matches. It also reads pending when one differs, when one is missing, as after its local copy was cleared for storage.db_only, and when the checkout is not on this machine or gbrain cannot tell where the source keeps its files (no_checkout). It reads not_applicable only when no page asked for has a file that could differ; in a source that names no folder, a page that records no file can then pass by name. A new file on disk does not count until it is committed and synced. Where Git converts line endings on checkout, as it can on Windows, a page can read text_not_in_file even right after a clean sync, because the file on disk no longer has the committed line endings. A source without Git never passes as a whole (source_not_versioned). An item that a connector failed to bring in counts as a hold on its page, and one that names no page as a hold on every page. When the list the connector keeps of such items is not found here, as on another machine or after its settings changed, no page of its source passes until it syncs again (connector_state_not_found). A chat conversation or an archived day whose newer messages gbrain could not save counts as a hold on its page (conversation_not_saved, or the reason the archive recorded), and one that was never saved as a hold on the whole source only. A page with a write that gbrain accepted and has not published yet reads write_not_published until it is. A connector, chat or archive import that gbrain accepted and that failed after its sync had moved on reads import_not_saved until a later import of the page is saved. On a source with a connector, a failed job whose kind gbrain no longer records may have been such an import, so its page reads failed_write_not_identified until then too. Any other write that was refused or failed is not counted: its answer, or gbrain write-request for one that was still pending, says so. No deletion passes: a deleted path is always incomplete, and its deletion_proof.kind and reason_code say whether the page was deleted, cleaned up or purged and what is left of it. path_set.covers says what the receipt speaks for: named_paths covers only the paths you listed, whole_source every page, including the ones removed. One page that cannot be proven keeps its whole source incomplete, and paths names each such page with its status and reason_code. A page with embed_skip is never embedded, so in a brain with embeddings it reads embed_pending for good, and so does its source as a whole; name the other paths instead. A page over 1 MiB, or an image page with words read from the picture, does the same. When every path is proven and an effect is still pending, a queued job has usually not finished yet. So a source that ever had a page removed stays incomplete as a whole, as does one with no pages (no_pages_to_check) or one whose earlier removals may have gone unrecorded (removals_not_recorded: the source is older than managed writing, or managed writing was off for a time). The receipt trusts the vectors in the database: if someone changes or swaps them there by hand, it does not notice and can still pass. A receipt is not signed, so it counts only when it comes straight from this command, not from a file or a message. Evidence is returned to the local gbrain command only: every MCP caller, the brain owner and local stdio included, gets a redacted fail_closed receipt.',
  scope: 'read',
  area: 'pages',
  cliHints: { name: 'revision-receipt' },
  params: {
    source_id: { type: 'string', description: 'Source id to inspect (default: active source).' },
    revision: { type: 'string', description: 'Requested revision token (default: HEAD).' },
    paths: { type: 'array', items: { type: 'string' }, cliExactItems: true, description: 'Optional list of paths or slugs to inspect; omit it to cover the whole source. On the command line, a name that contains a comma or starts or ends with a space needs a JSON array. A name ending in a file extension is read as a path and must equal the one the page records: from the source folder, or from the repository root when page slugs start there. A path that names a different file from each, or that two pages record, is refused with path_ambiguous_use_slug; name the page by its slug.' },
    write_request_id: { type: 'string', description: 'Optional write request id to bind into the receipt.' },
    expected_brain_id: { type: 'string', description: 'Optional brain_id assertion; mismatch forces fail_closed.' },
    expected_write_request_id: { type: 'string', description: 'Optional write_request_id assertion; mismatch forces fail_closed.' },
    expected_source_incarnation: { type: 'string', description: 'Optional source_incarnation assertion; mismatch forces fail_closed.' },
    expected_min_generation_seq: { type: 'number', description: 'Optional minimum generation_seq assertion; regression forces fail_closed.' },
    limit: { type: 'number', description: 'Optional page limit when paths is omitted (truncation forces fail_closed).' },
    cursor: { type: 'string', description: 'Optional pagination cursor.' },
  },
  handler: async (ctx, params) => {
    const rawSource = optNonEmptyString(params.source_id) ?? ctx.sourceId ?? 'default';
    if (!isValidSourceId(rawSource)) {
      throw opError('invalid_params', `Invalid source_id: ${rawSource}`, 'Pass a valid source id (lowercase alphanumeric, dashes, underscores).');
    }
    const limit = optNonNegInt(params.limit, 'limit');
    if (limit !== undefined && limit === 0) {
      // Treat 0 as omitted for empty-optional parity.
    }
    const { receipt, notes } = await buildReceiptWithPages(ctx.engine, {
      source_id: rawSource,
      revision: optNonEmptyString(params.revision),
      paths: optStringArray(params.paths),
      write_request_id: optNonEmptyString(params.write_request_id) ?? null,
      expected_brain_id: optNonEmptyString(params.expected_brain_id) ?? null,
      expected_write_request_id: optNonEmptyString(params.expected_write_request_id) ?? null,
      expected_source_incarnation: optNonEmptyString(params.expected_source_incarnation) ?? null,
      expected_min_generation_seq: optNonNegInt(params.expected_min_generation_seq, 'expected_min_generation_seq') ?? null,
      limit: limit && limit > 0 ? limit : undefined,
      cursor: optNonEmptyString(params.cursor) ?? null,
      embedding_enabled: embeddingConfigured(ctx),
      embedding_signature: currentEmbeddingSignature(),
      embedding_columns: ctx.config,
      caller: resolveCallerContext(ctx, 'read_only'),
    });
    for (const note of notes) ctx.logger.warn(note);
    return receipt;
  },
};

const replay_revision_effects: Operation = {
  name: 'replay_revision_effects',
  mutating: true,
  idempotent: true,
  destructive: false,
  outputRedaction: 'no_stored_text',
  description: 'Plan (dry_run=true default) or idempotently replay missing/stale derived effects for a revision under a monotonic work lease. Runs from the local gbrain command only: every MCP caller is refused with receipt_fail_closed.',
  scope: 'write',
  area: 'pages',
  cliHints: { name: 'replay-revision-effects' },
  params: {
    source_id: { type: 'string', description: 'Source id to replay (default: active source).' },
    revision: { type: 'string', description: 'Revision token to replay (default: HEAD).' },
    paths: { type: 'array', items: { type: 'string' }, cliExactItems: true, description: 'Optional list of paths or slugs, read as revision-receipt reads them. Where the source files cannot be read, a file path is refused with path_unchecked_use_slug; use the slug.' },
    effects: { type: 'array', items: { type: 'string' }, description: 'Optional subset of effects (git, worktree, index, embed, facts_backstop, loops).' },
    write_request_id: { type: 'string', description: 'Optional write request id binding.' },
    expected_brain_id: { type: 'string', description: 'Optional brain_id assertion; mismatch refuses replay.' },
    expected_write_request_id: { type: 'string', description: 'Optional write_request_id assertion; mismatch refuses replay.' },
    expected_source_incarnation: { type: 'string', description: 'Optional source_incarnation assertion; mismatch refuses replay.' },
    expected_min_generation_seq: { type: 'number', description: 'Optional minimum generation_seq assertion; regression refuses replay.' },
    dry_run: { type: 'boolean', default: true, description: 'Preview planned actions without mutating state (default true).' },
  },
  handler: async (ctx, params) => {
    const rawSource = optNonEmptyString(params.source_id) ?? ctx.sourceId ?? 'default';
    if (!isValidSourceId(rawSource)) {
      throw opError('invalid_params', `Invalid source_id: ${rawSource}`, 'Pass a valid source id (lowercase alphanumeric, dashes, underscores).');
    }
    const rawEffects = optStringArray(params.effects)?.map((e) => e.trim());
    const effects = rawEffects?.map((e) => {
      if (!VALID_EFFECTS.has(e)) {
        throw opError('invalid_params', `Unknown effect: ${e}`, 'Valid effects are: git, worktree, index, embed, facts_backstop, loops.');
      }
      return e as RevisionEffectName;
    });
    const dryRun = ctx.dryRun === true || params.dry_run !== false;
    return replayRevisionEffects(ctx.engine, {
      source_id: rawSource,
      revision: optNonEmptyString(params.revision),
      paths: optStringArray(params.paths),
      effects,
      write_request_id: optNonEmptyString(params.write_request_id) ?? null,
      expected_brain_id: optNonEmptyString(params.expected_brain_id) ?? null,
      expected_write_request_id: optNonEmptyString(params.expected_write_request_id) ?? null,
      expected_source_incarnation: optNonEmptyString(params.expected_source_incarnation) ?? null,
      expected_min_generation_seq: optNonNegInt(params.expected_min_generation_seq, 'expected_min_generation_seq') ?? null,
      dry_run: dryRun,
      embedding_enabled: embeddingConfigured(ctx),
      embedding_signature: currentEmbeddingSignature(),
      embedding_columns: ctx.config,
      caller: resolveCallerContext(ctx, dryRun ? 'read_only' : 'mutate'),
    });
  },
};

export const revisionReceiptOperations: Operation[] = [
  get_revision_receipt,
  replay_revision_effects,
];
