/** Own-write receipt controls. UUID knowledge alone never grants access. */
import { OperationError, opError, type Operation, type OperationContext } from './contract.ts';
import { invalidParam, readFix } from './op-fix.ts';
import { isValidSourceId } from '../source-id.ts';
import { callerReadsSource, enforceBoundClientOpAllowList, enforceClientSlugFence, enforceSubagentSlugFence, normalizeSlugPrefix, parseSourceIdParam, readPolicyOpts, resolveRequestedScope } from './context.ts';
import { hasScope } from '../scope.ts';
import { normalizeTokenScopes } from '../legacy-token-scope.ts';
import { parseWriteRequestId } from '../persistence/preconditions.ts';
import { publicWriteReceipt, isWriteErrorCode } from '../persistence/types.ts';
import type { Principal, WriteRequest } from '../persistence/model.ts';
import type { LocalGrant } from '../persistence/identity.ts';
import type { WriteHealthFacts } from '../persistence/health.ts';

const RECEIPT_NAMES = ['get_write_request', 'list_write_requests', 'cancel_write_request'] as const;
/** The receipt read path, shared with watch_write_request (ops/wakeshift.ts) so a watch sees exactly what get_write_request sees. */
export { receiptAccess, visible as receiptVisible, missing as receiptNotFound, callerSource as receiptCallerSource };
type ReceiptOperation = typeof RECEIPT_NAMES[number];
const denied = () => opError('permission_denied', 'This writer grant does not include the requested receipt operation.',
  'Explicitly regrant the required receipt operation. Existing operation snapshots do not expand during upgrades.');
function callerSource(ctx: OperationContext): string | undefined {
  const id = ctx.auth?.sourceId ?? ctx.sourceId;
  return isValidSourceId(id) ? id : undefined;
}
/** Foreign, missing and inaccessible requests share one answer (anti-enumeration); the fix lists the caller's own receipts. */
const missing = (sourceId?: string) => opError('not_found', 'No accessible write request has that request_id.',
  'Check the request_id; list_write_requests shows the receipts this connection can read in its source, newest first.',
  { fix: readFix('Lists your own write receipts in this source, newest first.', {
    argv: ['gbrain', 'write-requests', ...(sourceId ? ['--source', sourceId] : [])],
    mcp: { tool: 'list_write_requests', arguments: sourceId ? { source_id: sourceId } : {} },
  }) });

function operationAllowed(operations: unknown, operation: string): boolean {
  return operations == null || Array.isArray(operations) && operations.every(value => typeof value === 'string') && operations.includes(operation);
}
function stringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

interface ReceiptAccess { principal: Principal; operations?: string[]; slugPrefixes?: string[]; sourceIds?: string[]; }
function intersection(a: string[] | undefined, b: string[] | null | undefined): string[] | undefined {
  return b == null ? a : a === undefined ? [...b] : a.filter(value => b.includes(value));
}
function intersectPrefixes(a: string[] | undefined, b: string[] | null | undefined): string[] | undefined {
  if (b == null) return a;
  const normalized = b.map(normalizeSlugPrefix).filter(Boolean);
  if (a === undefined) return normalized;
  const contains = (outer: string, inner: string) => outer === inner || inner.startsWith(outer.endsWith('/') ? outer : `${outer}/`);
  return [...new Set(a.flatMap(left => normalized.flatMap(right => contains(left, right) ? [right] : contains(right, left) ? [left] : [])))];
}

/** Receipt permissions are current capabilities, independent of the original write snapshot. */
async function receiptAccess(ctx: OperationContext, operation: ReceiptOperation, lock = false): Promise<ReceiptAccess> {
  enforceBoundClientOpAllowList(ctx.auth, { name: operation, scope: 'write', mutating: operation === 'cancel_write_request' });
  if (ctx.auth?.scopes && !hasScope(ctx.auth.scopes, 'write')) throw denied();
  const { requestPrincipalForContext } = await import('../persistence/page-mutations.ts');
  const principal = await requestPrincipalForContext(ctx);
  const access: ReceiptAccess = { principal,
    operations: ctx.auth?.allowedOperations ?? undefined,
    slugPrefixes: ctx.auth?.boundSlugPrefixes?.map(normalizeSlugPrefix),
    sourceIds: ctx.auth?.sourceId ? [ctx.auth.sourceId]
      : ctx.remote !== false && ctx.sourceId ? [ctx.sourceId] : undefined,
  };
  const suffix = lock ? ' FOR SHARE' : '';
  if (principal.kind === 'oauth_client') {
    const [row] = await ctx.engine.executeRaw<{ scope: string; deleted_at: unknown; allowed_operations: string[] | null; source_id: string | null; bound_slug_prefixes: string[] | null }>(
      `SELECT scope,deleted_at,allowed_operations,source_id,bound_slug_prefixes FROM oauth_clients WHERE client_id=$1${suffix}`, [principal.id]);
    if (!row || row.deleted_at != null || typeof row.scope !== 'string' || !hasScope(row.scope.split(/\s+/), 'write')
      || !operationAllowed(row.allowed_operations, operation)
      || row.bound_slug_prefixes != null && !stringArray(row.bound_slug_prefixes)) throw denied();
    access.operations = intersection(access.operations, row.allowed_operations);
    access.slugPrefixes = intersectPrefixes(access.slugPrefixes, row.bound_slug_prefixes);
    access.sourceIds = intersection(access.sourceIds, row.source_id ? [row.source_id] : []);
  } else if (principal.kind === 'legacy_token') {
    const [row] = await ctx.engine.executeRaw<{ scopes: unknown; revoked_at: unknown }>(
      `SELECT scopes,revoked_at FROM access_tokens WHERE id=$1${suffix}`, [principal.id]);
    if (!row || row.revoked_at != null || !hasScope(normalizeTokenScopes(row.scopes) ?? ['read', 'write', 'admin'], 'write')) throw denied();
  } else if (principal.kind === 'local_cli' || principal.kind === 'local_stdio') {
    const [row] = await ctx.engine.executeRaw<{ lane: string; revoked_at: unknown; grant_ceiling: LocalGrant }>(
      `SELECT lane,revoked_at,grant_ceiling FROM persistence_local_writers WHERE id=$1::uuid${suffix}`, [principal.id]);
    const lane = principal.kind === 'local_cli' ? 'cli' : 'stdio';
    if (!row || row.revoked_at != null || row.lane !== lane || (ctx.remote !== false) !== (lane === 'stdio')
      || !stringArray(row.grant_ceiling?.scopes) || !hasScope(row.grant_ceiling.scopes, 'write')
      || !stringArray(row.grant_ceiling.sourceIds)
      || row.grant_ceiling.slugPrefixes != null && !stringArray(row.grant_ceiling.slugPrefixes)
      || !operationAllowed(row.grant_ceiling.operations, operation)) throw denied();
    access.operations = intersection(access.operations, row.grant_ceiling.operations);
    access.slugPrefixes = intersectPrefixes(access.slugPrefixes, row.grant_ceiling.slugPrefixes);
    access.sourceIds = intersection(access.sourceIds, row.grant_ceiling.sourceIds.includes('*') ? undefined : row.grant_ceiling.sourceIds);
  } else throw denied();
  return access;
}

/**
 * #9426: the brain host's operator reading a receipt another principal owns. `gbrain sources writer failures` (trusted
 * local CLI only) lists every principal's terminal receipts and names `gbrain write-request <id> --json` as each row's
 * inspect step, but an owner write runs under the principal that submitted it (a fact extraction under the page write's
 * MCP client), so the own-principal lookup answered not_found. The same trusted local CLI, inside its own grant, reads
 * the receipt by request_id; a request_id two principals share stays not_found, and so does a receipt another local
 * writer registration owns (local writers stay isolated from each other). Every other caller is unchanged.
 */
async function hostOperatorReceipt(ctx: OperationContext, access: ReceiptAccess, requestId: string): Promise<WriteRequest | null> {
  if (ctx.remote !== false || ctx.auth || ctx.viaSubagent === true || access.principal.kind !== 'local_cli') return null;
  const { currentVerifiedLocalWriter } = await import('../persistence/identity.ts');
  if (currentVerifiedLocalWriter()?.remote) return null;
  const rows = await ctx.engine.executeRaw<WriteRequest>('SELECT * FROM persistence_requests WHERE request_id=$1::uuid LIMIT 2', [requestId]);
  const row = rows.length === 1 ? rows[0]! : null;
  if (!row || row.principal_kind === 'local_cli' || row.principal_kind === 'local_stdio') return null;
  if (access.sourceIds && !access.sourceIds.includes(row.source_id)) return null;
  if (access.operations && !access.operations.includes(row.operation)) return null;
  const slug = String(row.slug ?? '').toLowerCase();
  if (access.slugPrefixes && !access.slugPrefixes.some(prefix => prefix.endsWith('/') ? slug.startsWith(prefix) : slug === prefix || slug.startsWith(`${prefix}/`))) return null;
  return row;
}

async function visible(ctx: OperationContext, row: WriteRequest): Promise<boolean> {
  const { ownRequestAccessible } = await import('../persistence/authority.ts');
  if (!await ownRequestAccessible(ctx, row)) return false;
  try {
    enforceClientSlugFence(ctx, row.slug, 'write_request');
    enforceSubagentSlugFence(ctx, row.slug, 'write_request');
    return true;
  } catch (error) {
    if (error instanceof OperationError && error.code === 'permission_denied') return false;
    throw error;
  }
}

/** redactHiddenCitationDiff, or, past the citation budget (carbon r16 MUST 2), the diff with every content line blanked. */
async function redactHiddenCitationDiffOrBlank(ctx: OperationContext, row: WriteRequest, diff: string): Promise<string> {
  const { isCitationLimit } = await import('../persistence/citation-budget.ts');
  try {
    return await redactHiddenCitationDiff(ctx, row, diff);
  } catch (error) { // carbon r16 MUST 2: past the citation budget the diff's content is withheld (fail closed)
    if (!isCitationLimit(error)) throw error;
    return diff.split('\n').map(line => (/^[-+ ]/.test(line) ? `${line.slice(0, 1)}[hidden]` : line)).join('\n');
  }
}

/**
 * A receipt's edit diff quotes the page text the edit changed. For a remote reader, every line of a citation block
 * whose cited page that reader can no longer read (a page revoked after the edit committed, a trust floor raised, a
 * re-derivation hold or the filter policy) is blanked, keeping the diff's structure; the receipt itself stays
 * readable. Indented lines continue the block above them. The stored body's own hidden lines decide as well, so a
 * hunk that starts inside a hidden block (its bullet sits in a previous hunk) still blanks its continuation lines.
 * The body's line ranges are the diff's own coordinates only while the page still sits at the revision the receipt's
 * edit produced; once anything else has written the page, the whole diff's content is withheld instead of mapped.
 */
async function redactHiddenCitationDiff(ctx: OperationContext, row: WriteRequest, diff: string): Promise<string> {
  const sourceId = row.source_id;
  const slug = String(row.slug ?? '');
  const content = (line: string) => (line.startsWith('+') || line.startsWith('-') || line.startsWith(' ') ? line.slice(1) : null);
  const { citationBlocks, citationHidden } = await import('../persistence/page-edit.ts');
  const { continuesCitationBlock } = await import('../persistence/segmented-citation-lines.ts');
  const { ownerSpeaksForItselfForGrades, remoteTargetHiddenForRead, writerCannotRead } = await import('../persistence/page-visibility.ts');
  // The reader's own read rules decide: the stored writer's full cannot-read predicate (its read policy, the
  // stricter of its admission and live credential floor, the filter policy, the re-derivation hold) for the request's
  // own credential, and the full read policy for any other remote reader.
  const writer = row.authority?.remote ? writerCannotRead(ctx.engine, row.authority) : null;
  // Carbon r16 MUST 2: one citation budget for the whole redaction; the exempt caller is the one each reader rule exempts.
  const budget = (await import('../persistence/citation-budget.ts')).newCitationBudget(writer?.capExempt ?? (() => Promise.resolve(ownerSpeaksForItselfForGrades(ctx))));
  const hidden = new Map<string, Promise<boolean>>();
  const isHidden = (source: string) => {
    let check = hidden.get(source);
    if (!check) {
      // Review m1 finding 4: the cited page is judged in the source its citation names; another reader's reads must
      // reach that source, or the citation reads as hidden.
      check = citationHidden(ctx.engine, sourceId, slug, source, async (targetSlug, targetSource) => writer ? writer(targetSlug, targetSource)
        : (targetSource !== sourceId && !callerReadsSource(ctx, targetSource))
          || remoteTargetHiddenForRead(ctx.engine, ctx.remote !== false, ctx.auth, targetSource, targetSlug, () => Promise.resolve(ownerSpeaksForItselfForGrades(ctx))), budget);
      hidden.set(source, check);
    }
    return check;
  };
  // Hidden blocks keep their bytes across edits, so the stored page's hidden line ranges are the ranges the diff
  // quotes. The ranges are computed over the serialized page (head included) — the same text the diff's @@ numbers
  // count — so a hunk's old-side line number maps onto them directly and a '-' or context line the edit removed, or
  // one whose hunk opens below its block's bullet, is blanked too. A segmented page's diff carries segment-relative
  // numbers no header maps, so any hidden range withholds the whole diff's content (the receipt itself stays
  // readable).
  const blankContent = (text: string) => text.split('\n').map(line => (content(line) !== null ? `${line.slice(0, 1)}[hidden]` : line)).join('\n');
  // A diff is blanked only for a caller a cited page is hidden from: the diff's own quoted bullets name every
  // citation it carries, so a caller who can read them all — the owner, an allowed reader, a citation-free page's
  // author — gets the diff unchanged, exactly as master serves it, whether or not the page changed since. A caller
  // one quoted citation is hidden from keeps the fail-closed paths below.
  // MUST 1 (carbon r2): the diff's own lines name every citation it quotes — read with the leading +/-/space
  // marker stripped (content), or a removed dashed bullet ('-- **2025-06-18** | ...') or an added one would never
  // match the citation grammar and the diff would read as citation-free.
  const diffContent = diff.split('\n').map(content).filter((l): l is string => l !== null).join('\n');
  const diffCited = new Set(citationBlocks(diffContent).map(block => block.source).filter(Boolean));
  let diffHidden = false;
  for (const source of diffCited) {
    if (await isHidden(source)) { diffHidden = true; break; }
  }
  // The ranges are the diff's new side only while the page still sits at the revision this request produced: any
  // later write (another edit, a tag change, a deletion) shifts the lines below it, so a stored hunk that opens
  // inside a hidden block would then check positions the block no longer occupies and quote its continuation
  // text. The page row records the request that wrote its current revision; when that is not this request — a
  // later edit, a write the journal did not stamp, or a body this read cannot attribute at all — the mapping is
  // untrustworthy, so the whole diff's content is withheld (fail closed; the receipt itself stays readable).
  const sameRevision = await (async (): Promise<'same' | 'changed'> => {
    try {
      const [page] = await ctx.engine.executeRaw<{ writer: string | null }>(
        'SELECT revision_write_request_id::text AS writer FROM pages WHERE source_id=$1 AND slug=$2', [sourceId, slug]);
      return page?.writer === String(row.id) ? 'same' : 'changed';
    } catch { // capability-refusal-ok: on every engine the fallback is the same fail-closed blank — a body whose writer cannot be read back is all unknown
      return 'changed';
    }
  })();
  const stale = sameRevision !== 'same';
  if (diffHidden && stale) return blankContent(diff);
  let segmented = false;
  const hiddenScan = await (async (): Promise<{ lines: ReadonlySet<string>; baseNamesHidden: boolean }> => {
    const { hiddenCitationLineTexts } = await import('../persistence/page-edit.ts');
    const { segmentedHiddenCitationLineTexts } = await import('../persistence/segmented-citation-lines.ts');
    const { isSegmentedPage } = await import('../page-body/page-shape.ts');
    const { serializePageToMarkdown } = await import('../markdown.ts');
    // MUST A (carbon r3/r4): the base body this receipt's diff counts on its old side — the preimage the edit
    // itself archived (page_versions at the revision it applied to). A citation a later edit removed from the
    // stored body still names its page there, so a stale hunk quoting the removed block's continuation lines is
    // judged by the caller's own read of what the base body named. A base that cannot be read back (no expected
    // revision, no archived row, a NULL body, a pruned generation) reads as naming something hidden: the
    // fail-closed path stays. A segmented base streams from the archived generation
    // (page_versions.body_generation), never the live one.
    const baseNamesHidden = async (page: Parameters<typeof serializePageToMarkdown>[0]): Promise<boolean> => {
      const expected = row.intent?.expected_revision;
      if (typeof expected !== 'string' || row.page_id == null) return true;
      try {
        const [version] = await ctx.engine.executeRaw<{
          body_storage: string | null; body_generation: number | string | null; title: string | null; type: string | null;
          compiled_truth: string | null; timeline: string | null;
          frontmatter: Record<string, unknown> | null; tags: string[] | null;
        }>(`SELECT body_storage, body_generation, title, type, compiled_truth, timeline, frontmatter, tags FROM page_versions
            WHERE page_id=$1 AND knowledge_revision=$2::uuid ORDER BY id DESC LIMIT 1`, [row.page_id, expected]);
        if (!version) return true;
        if (version.body_storage === 'segmented') {
          if (version.body_generation == null) return true;
          const generation = Number(version.body_generation);
          const manifest = await ctx.engine.readManifest(row.page_id, { generation });
          if (manifest.length === 0) return true; // the archived generation is gone: unknown, not empty
          return (await segmentedHiddenCitationLineTexts(ctx.engine, sourceId, { id: row.page_id, generation }, isHidden, { any: true })).size > 0;
        }
        if (version.compiled_truth == null) return true;
        const body = serializePageToMarkdown({ ...page,
          ...(version.title != null ? { title: version.title } : {}), ...(version.type != null ? { type: version.type } : {}),
          compiled_truth: version.compiled_truth, ...(version.timeline != null ? { timeline: version.timeline } : {}),
          frontmatter: version.frontmatter ?? {} }, version.tags ?? []);
        for (const block of citationBlocks(body)) if (block.source && await isHidden(block.source)) return true;
        return false;
      } catch { // capability-refusal-ok: on every engine the fallback is the same fail-closed signal — a base that cannot be read back reads as naming something hidden, so the stale mid-block hunk gate stays rather than serving bytes
        return true;
      }
    };
    try {
      const snapshot = await ctx.engine.readPageSnapshot(slug, { sourceId });
      // A body that cannot be read back is all unknown: a soft-deleted page's snapshot reads as null while its
      // stored receipt still serves, so the diff's content is withheld instead of served unredacted.
      if (!snapshot || snapshot.page.deleted_at) { segmented = true; return { lines: new Set(['\u0000every-line-hidden']), baseNamesHidden: true }; }
      if (isSegmentedPage(snapshot.page)) {
        if (snapshot.page.id == null || snapshot.bodyGeneration == null) { segmented = true; return { lines: new Set(['\u0000every-line-hidden']), baseNamesHidden: true }; }
        segmented = true;
        // Review m1 finding 1: a segmented diff's content is withheld whole on any hidden line, so the scan stops at the first.
        return { lines: await segmentedHiddenCitationLineTexts(ctx.engine, sourceId, { id: snapshot.page.id, generation: snapshot.bodyGeneration }, isHidden, { any: true }), baseNamesHidden: await baseNamesHidden(snapshot.page) };
      }
      return { lines: await hiddenCitationLineTexts(serializePageToMarkdown(snapshot.page, snapshot.tags), isHidden), baseNamesHidden: await baseNamesHidden(snapshot.page) };
    } catch { // silent-read-ok: the lines decide blanking, and a body that cannot be read back is all unknown
      segmented = true;
      return { lines: new Set(['\u0000every-line-hidden']), baseNamesHidden: true };
    }
  })();
  const hiddenLines = hiddenScan.lines;
  // A stale hunk that opens inside an indented continuation block — its bullet sits outside the hunk, so no diff
  // line names the cited page and the stored body may no longer carry the block — quotes hidden bytes nothing
  // else can account for; that hunk's content is withheld (MUST 1 carbon r2).
  const midBlockHunks = (text: string): boolean => {
    const lines = text.split('\n');
    let hunkHasBullet = false;
    let midBlock = false;
    let inHeader = true;
    for (const line of lines) {
      if (line.startsWith('@@')) { hunkHasBullet = false; inHeader = false; continue; }
      const body = content(line);
      if (inHeader || body === null) continue;
      if (citationBlocks(body)[0]?.source) hunkHasBullet = true;
      else if (/^\s+\S/.test(body) && !hunkHasBullet) midBlock = true;
    }
    return midBlock;
  };
  // MUST A (carbon r3): the mid-block blank needs a hidden-citation signal of this caller's own — a citation the
  // diff names (diffHidden, above), a hidden line the stored body still carries (hiddenLines), or a citation the
  // base body named that this caller cannot read. Indented lines alone hide nothing: the owner and an allowed
  // reader editing plain indented markdown keep master's real diff, stale or not.
  if (stale && !diffHidden && (hiddenLines.size > 0 || (hiddenScan.baseNamesHidden && midBlockHunks(diff)))) return blankContent(diff);
  // A citation-free diff over a body with no hidden lines serves unchanged — master's bytes for the owner and
  // for allowed readers, stale or not.
  if (diffCited.size === 0 && !segmented && hiddenLines.size === 0) return diff;
  if (segmented && hiddenLines.size > 0) {
    return blankContent(diff);
  }
  // Lines are judged by the block grammar, not by line number or by text: a diff's @@ numbers count the writer's
  // view at edit time, which omits every block hidden at admission, so a range mapped onto the stored body would
  // drift; and a line blanked because its text equals a hidden line would answer a guess the writer placed in its
  // own prose (Ember r5 oracle a). A hidden bullet blanks its block. An indented line before any non-indented line
  // of its hunk continues a block the hunk opened inside, so it blanks whenever the stored body (or a stale
  // receipt's base) has a hidden line for this caller, or the diff itself names a citation hidden from it (a bullet
  // this edit removed, whose continuation a later hunk quotes: carbon r14 MUST 2), whatever its text; the caller's
  // own '+' line never opens it.
  // The old side (' ' and '-' lines) and the new side (' ' and '+' lines) each keep their own block state, so a '+'
  // line put in place of a hidden bullet never ends the old block: the removed bullet's continuation stays blanked
  // in its own hunk too (carbon r14 MUST 2). A context line belongs to both sides and blanks when either does.
  const opens = diffHidden || hiddenLines.size > 0 || (stale && hiddenScan.baseNamesHidden);
  const fresh = () => [{ skip: '+', hidden: false, anchored: false }, { skip: '-', hidden: false, anchored: false }];
  const out: string[] = [];
  let sides = fresh();
  for (const line of diff.split('\n')) {
    const text = content(line);
    if (text === null) { // hunk headers pass through; other markers ('\ No newline at end of file') keep the hunk state
      if (/^@@ /.test(line)) sides = fresh();
      out.push(line);
      continue;
    }
    const block = citationBlocks(text)[0];
    const indented = continuesCitationBlock(text);
    const bulletHidden = block?.source ? await isHidden(block.source) : false;
    let blank = false;
    for (const side of sides) {
      if (line.startsWith(side.skip)) continue;
      if (block?.source) side.hidden = bulletHidden;
      else if (!indented) side.hidden = false;
      else if (!side.anchored && !line.startsWith('+') && opens) side.hidden = true;
      if (!indented) side.anchored = true;
      blank ||= side.hidden;
    }
    out.push(blank ? `${line.slice(0, 1)}[hidden]` : line);
  }
  return out.join('\n');
}

/**
 * GST-687: a receipt read later (get_write_request, list_write_requests) echoes the timeline entry it wrote; an untrusted
 * reader gets that text (`bullet`, `entry.summary`, `entry.detail`) quoted, inner text byte-exact. The write's own response is unchanged.
 */
async function quotedOutcome(outcome: Record<string, unknown>, slug: string): Promise<Record<string, unknown>> {
  const entry = outcome.entry && typeof outcome.entry === 'object' ? outcome.entry as Record<string, unknown> : null;
  if (typeof outcome.bullet !== 'string' && typeof entry?.summary !== 'string' && typeof entry?.detail !== 'string') return outcome;
  const { fenceTranscriptText } = await import('../search/transcript-quote.ts');
  const fenced = (o: Record<string, unknown>, keys: string[]) =>
    Object.fromEntries(keys.flatMap(k => (typeof o[k] === 'string' && o[k] ? [[k, fenceTranscriptText(o[k] as string, slug)]] : [])));
  return { ...outcome, ...fenced(outcome, ['bullet']), ...(entry ? { entry: { ...entry, ...fenced(entry, ['summary', 'detail']) } } : {}), quoted: 'transcript' };
}

async function publicReceipt(ctx: OperationContext, row: WriteRequest, facts?: WriteHealthFacts, opts?: { includeDanglingLinks?: boolean }): Promise<Record<string, unknown>> {
  const { receiptFor } = await import('../persistence/journal.ts');
  const { gitReceiptState, publicEffectsForRequest } = await import('../persistence/effect-journal.ts');
  const { receiptDeliveredHint } = await import('../persistence/connector-errors.ts');
  const { CHECKPOINT_VALIDATION_TIMEOUT, checkpointTimeoutHint } = await import('../persistence/checkpoint-validation.ts');
  const { writeFailureDiagnostic } = await import('../persistence/verb-errors.ts');
  const intent = row.intent as Pick<import('../persistence/sync-prepare.ts').SyncIntent, 'processingOptions' | 'syncOptions' | 'repoPath'> | null;
  const checkpoint = row.error_code === CHECKPOINT_VALIDATION_TIMEOUT ? await checkpointTimeoutHint(ctx.engine, { requestId: row.request_id, sourceId: row.source_id,
    processingOptions: intent?.processingOptions, syncOptions: intent?.syncOptions, repoPath: intent?.repoPath }) : null;
  // #5929: a trusted local reader learns when the owner that ran the attempt is on another build.
  const mismatch = ctx.remote === false ? (await import('../persistence/publication-failure.ts')).ownerBuildMismatch(row.error_detail, (await import('../../version.ts')).VERSION) : null;
  // Only a trusted local reader sees a stored withdrawal's detail; a remote reader gets the receipt without it.
  const withdrawn = ctx.remote === false ? (await import('../facts/withdrawal.ts')).withdrawnFromDetail(row.error_detail) : undefined;
  const diagnostic = isWriteErrorCode(row.error_code) ? writeFailureDiagnostic(row.error_code, row.error_message) : null;
  // #6650: the classification the receipt's own columns support, with the structured next step (verify is read-only).
  const terminal = isTerminalOrRecovering(row) ? (await import('../persistence/terminal-classify.ts')).classifyTerminal({ request_id: row.request_id, source_id: row.source_id,
    slug: row.slug, operation: row.operation, state: row.state, error_code: row.error_code, error_detail: row.error_detail ?? null, recovery: row.recovery,
    blocked_reason: row.blocked_reason, compacted: row.compacted, publication_started: row.publication_started, error_message: row.error_message,
    intent_kind: typeof row.intent?.kind === 'string' ? row.intent.kind : null, build: (row as { admitter_version?: string | null }).admitter_version ?? null,
    schema_behind: await (await import('../persistence/schema-admission.ts')).readSchemaBehind(ctx.engine) }) : null;
  const { cliRenderContext, renderAction } = await import('../agent-output.ts');
  const render = ctx.remote === false ? cliRenderContext() : { transport: 'stdio' as const, isCallable: () => false, preapproved: () => false };
  const { liveSearchable } = await import('../persistence/searchable.ts');
  const stored = publicWriteReceipt(receiptFor(row, facts));
  // #9227: a classic write's `git_state: queued` is what its publication stored; the Git effect row says where Git is now.
  const git = stored.persistence?.git_state === 'queued' ? await gitReceiptState(ctx.engine, row.id) : null;
  const receipt = git ? { ...stored, persistence: { ...stored.persistence!, ...git } } : stored;
  // GBRA-217: a reason whose Git effect was superseded is reported as not committed.
  const settled = await (await import('../persistence/change-reason.ts')).settledReasonRecorded(ctx.engine, row);
  if (settled) ctx.emitNotice?.(settled.notice);
  const danglingLinks = opts?.includeDanglingLinks === true && row.state === 'committed'
    ? await (await import('../persistence/page-advisories.ts')).danglingLinksForCommittedWrite(ctx, row)
    : undefined;
  const outcome = settled ? { ...receipt.outcome, reason_recorded: settled.recorded } : receipt.outcome;
  const rawIntent = row.intent as { preconditions?: { expected_revision?: unknown }; expected_revision?: unknown } | null;
  const expectedRev = typeof rawIntent?.preconditions?.expected_revision === 'string' ? rawIntent.preconditions.expected_revision
    : typeof rawIntent?.expected_revision === 'string' ? rawIntent.expected_revision : null;
  const revisionHint = (row.state === 'failed' || row.state === 'conflict') && (row.error_code === 'revision_conflict' || row.error_code === 'revision_changed') && row.slug && expectedRev
    ? await (await import('./put-page-revision-source.ts')).findMatchingRevisionSource(ctx, row.source_id, row.slug, expectedRev)
    : null;
  const revisionFix = revisionHint ? { ...renderAction(revisionHint.fix, render), ...(revisionHint.fix.mcp ? { mcp: revisionHint.fix.mcp } : {}) } : null;
  // A receipt's edit diff quotes the page text the edit changed. A remote reader must not see the quoted text of a
  // citation whose cited page it can no longer read (revoked after the edit committed): those diff lines are blanked.
  const diffRedacted = ctx.remote !== false && row.operation === 'edit_page' && typeof (outcome as { diff?: unknown } | undefined)?.diff === 'string'
    ? { ...outcome, diff: await redactHiddenCitationDiffOrBlank(ctx, row, (outcome as { diff: string }).diff) }
    : outcome;
  return {
    ...receipt,
    ...(ctx.remote !== false && diffRedacted ? { outcome: await quotedOutcome(diffRedacted, String(row.slug ?? '')) } : settled ? { outcome } : {}),
    ...(danglingLinks ? { dangling_links: danglingLinks } : {}),
    operation: row.operation, source_id: row.source_id, slug: row.slug,
    ...await liveSearchable(ctx, { request_id: row.request_id, state: row.state, source_id: row.source_id, slug: row.slug, searchable: row.outcome?.searchable }),
    ...(mismatch ? { owner_build: mismatch } : {}),
    // #7112: the owner-side detail (an owner exception's class, errno, frame, redacted database error text and statement) for a trusted local reader only.
    ...(ctx.remote === false && row.error_detail ? { error_detail: row.error_detail } : {}),
    ...(diagnostic ? { write_error: row.error_code, write_error_message: diagnostic.message, write_error_reason: diagnostic.reason, suggestion: diagnostic.suggestion } : {}),
    ...(terminal ? { diagnosis: { category: terminal.category, public_category: terminal.public_category, code: terminal.code, class: terminal.class, safe_actions: terminal.safe_actions, needs_human: terminal.needs_human,
      ...(terminal.human_reason ? { human_reason: terminal.human_reason } : {}), escalate: terminal.escalate, historical: terminal.historical,
      fix: revisionFix ?? renderAction(terminal.action, render) } } : {}),
    ...(revisionHint ? { suggestion: revisionHint.suggestion, fix: revisionHint.fix } : {}),
    ...(withdrawn ? { withdrawn } : {}),
    ...(checkpoint ? { detail: checkpoint.detail, suggestion: checkpoint.suggestion, docs: checkpoint.docs } : {}),
    effects: (await publicEffectsForRequest(ctx.engine, row.id)).map(effect => {
      const hint = effect.reason ? receiptDeliveredHint({ error_code: effect.reason, source_id: row.source_id, slug: row.slug }) : null;
      return hint ? { ...effect, suggestion: hint.suggestion, docs: hint.docs } : effect;
    }),
  };
}

/**
 * GST-1158: a memory proposal under this request id, when no journal row has it yet: visible to the same principal and the
 * same attested person only (OV8: not to the live attest ops, so a proposer keeps reading and cancelling its held rows after
 * memory_propose is revoked); every other caller gets the same not_found as a missing id.
 */
async function ownProposal(ctx: OperationContext, principal: Principal, requestId: string) {
  const { getProposal } = await import('../persistence/memory-proposals.ts');
  const proposal = await getProposal(ctx.engine, principal, requestId).catch(async error => {
    if ((await import('../utils.ts')).isMissingSchemaObject(error, 'table', 'memory_proposals')) return null;
    throw error;
  });
  const { sameAttestedActor } = await import('../access/member-facts.ts');
  return proposal && sameAttestedActor(proposal.authority.actingFor) ? proposal : null;
}

/** The proposal an approved write came from, on its journal receipt. */
async function approvedProposal(ctx: OperationContext, principal: Principal, row: WriteRequest): Promise<Record<string, unknown>> {
  if (row.authority?.attestedOp !== 'memory_propose') return {};
  const proposal = await ownProposal(ctx, principal, row.request_id);
  return proposal ? { proposal: { kind: proposal.kind, target: proposal.slug, ...(proposal.to_slug ? { to: proposal.to_slug } : {}), decided_at: proposal.decided_at } } : {};
}

/** A receipt the terminal classifier reads: ended without committing, or holding a publication recovery record outside an in-flight claim (committed or parked `recovering`). */
function isTerminalOrRecovering(row: WriteRequest): boolean {
  return ['failed', 'conflict', 'cancelled'].includes(row.state) || ((row.state === 'committed' || row.state === 'recovering') && row.recovery != null);
}

function requiredRequestId(value: unknown): string {
  const id = parseWriteRequestId(value);
  if (!id) throw opError('invalid_params', 'request_id is required.', 'Pass the request_id you sent with the write, or the one its receipt shows; list_write_requests shows recent ones.');
  return id;
}

const requestParam = { type: 'string' as const, required: true, description: 'The id you sent, or the receipt\'s.' };

export const persistenceOperations: Operation[] = [
  {
    name: 'get_write_request',
    idempotent: true,
    outputRedaction: 'no_stored_text',
    description: 'Your write\'s receipt by request_id (after write_pending or a lost reply). Poll at retry_after_ms until final.',
    params: { request_id: requestParam,
      applied: { type: 'boolean', fullSurfaceOnly: true, description: 'Also return applied: searchable yet, the gap, the write watermark.' } },
    scope: 'write', mutating: false, area: 'pages',
    cliHints: { name: 'write-request', positional: ['request_id'] },
    handler: async (ctx, params) => {
      const id = requiredRequestId(params.request_id);
      const access = await receiptAccess(ctx, 'get_write_request');
      const { principal } = access;
      const { getWriteRequest, writeHealthFacts } = await import('../persistence/journal.ts');
      const own = await getWriteRequest(ctx.engine, principal, id);
      if (own && !await visible(ctx, own)) throw missing(callerSource(ctx));
      let row = own;
      if (!row) {
        const proposal = await ownProposal(ctx, principal, id);
        if (proposal) return (await import('../persistence/memory-proposals.ts')).proposalReceipt(proposal);
        row = await hostOperatorReceipt(ctx, access, id);
        if (!row) throw missing(callerSource(ctx));
      }
      let receipt: Record<string, unknown> = { ...await publicReceipt(ctx, row, (await writeHealthFacts(ctx.engine, [row])).get(row.id), { includeDanglingLinks: true }), ...await approvedProposal(ctx, principal, row) };
      if (ctx.remote === false && row.state === 'committed' && (row.operation === 'forget' || row.operation === 'forget_fact')) {
        const affected = (row.outcome as { _affected_withdrawal?: { subject?: string; visibility?: string; pages?: string[]; pages_truncated?: boolean } } | null)?._affected_withdrawal;
        if (affected?.visibility === 'world') {
          try {
            const { findStaleCompiledViewsForWithdrawal } = await import('../context/compiled-core.ts');
            const storedPages = Array.isArray(affected.pages) ? affected.pages : [];
            const mergedPages = [...new Set([...storedPages, ...(row.slug ? [row.slug] : [])])];
            const stale = await findStaleCompiledViewsForWithdrawal(ctx.engine, {
              sourceId: row.source_id,
              subject: affected.pages_truncated ? '*' : (affected.subject ?? '*'),
              visibility: 'world',
              pages: mergedPages,
            });
            if (stale.length > 0) receipt = { ...receipt, stale_compiled_views: stale };
          } catch { // silent-read-ok: best-effort local compiled-view warning on receipt read must never fail get_write_request
          }
        }
      }
      if (params.applied !== true) return receipt;
      const applied = await (await import('../persistence/write-applied.ts')).readWriteApplied(ctx.engine, row).catch(() => null);
      return applied ? { ...receipt, applied } : receipt;
    },
  },
  {
    name: 'list_write_requests',
    idempotent: true,
    outputRedaction: 'no_stored_text',
    description: 'Your write receipts in one source, newest first (for a lost request_id).',
    params: {
      source_id: { type: 'string', description: 'Default: yours.' },
      limit: { type: 'number', default: 25, description: '1-100 (default 25).', fullSurfaceOnly: true },
      before: { type: 'string', description: "Previous page's next cursor." },
    },
    scope: 'write', mutating: false, area: 'pages',
    cliHints: { name: 'write-requests' },
    handler: async (ctx, params) => {
      const access = await receiptAccess(ctx, 'list_write_requests');
      const sourceId = parseSourceIdParam(params.source_id ?? ctx.sourceId, 'list_write_requests') ?? 'default';
      const limit = params.limit ?? 25;
      if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 100) throw invalidParam(ctx, 'list_write_requests', 'limit', 'limit must be an integer from 1 to 100.', { example: 25 });
      if (params.before !== undefined && (typeof params.before !== 'string' || !/^\d{1,19}$/.test(params.before)
        || BigInt(params.before) > 9_223_372_036_854_775_807n)) throw opError('invalid_params', 'Invalid write request cursor.', 'Pass `before` exactly as the previous response\'s `next` value, or omit it to start from the newest receipt.');
      if (access.sourceIds && !access.sourceIds.includes(sourceId)) return { requests: [], next: null };
      const { listWriteRequests } = await import('../persistence/control.ts');
      const slugAllowList = ctx.viaSubagent !== true ? undefined : ctx.allowedSlugPrefixes?.length ? ctx.allowedSlugPrefixes
        : typeof ctx.subagentId === 'number' ? [`wiki/agents/${ctx.subagentId}/*`] : [];
      const result = await listWriteRequests(ctx.engine, access.principal, {
        sourceId, before: params.before as string | undefined, limit,
        slugPrefixes: access.slugPrefixes, operations: access.operations, slugAllowList,
        authorize: row => visible(ctx, row),
      });
      const { writeHealthFacts } = await import('../persistence/journal.ts');
      const facts = await writeHealthFacts(ctx.engine, result.requests);
      return { requests: await Promise.all(result.requests.map(row => publicReceipt(ctx, row, facts.get(row.id)))), next: result.next };
    },
  },
  {
    // #6643 (B0): the conflict pile grouped by slug. Database-derived fields only for remote callers, filtered by source grant, slug fence
    // and page visibility in the aggregating SQL; the live file check runs only for the trusted local CLI on the canonical owner host.
    name: 'list_write_conflicts',
    idempotent: true,
    outputRedaction: 'no_stored_text',
    description: 'Pages whose writes keep ending in a source_changed conflict, grouped by slug.',
    params: {
      source_id: { type: 'string', description: 'Default: yours.' },
      limit: { type: 'number', minimum: 1, default: 25, description: '1-100 slugs (default 25).' },
      cursor: { type: 'string', description: "Previous page's next." },
    },
    scope: 'read', mutating: false, area: 'pages',
    cliHints: { name: 'write-conflicts' },
    handler: async (ctx, params) => {
      const sourceId = parseSourceIdParam(params.source_id ?? ctx.sourceId, 'list_write_conflicts') ?? 'default';
      // A remote caller naming a source outside its grant is refused like every source-scoped read (permission_denied, whether or not it exists).
      if (params.source_id !== undefined) resolveRequestedScope(ctx, sourceId);
      const limit = params.limit ?? 25;
      if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 100) throw invalidParam(ctx, 'list_write_conflicts', 'limit', 'limit must be an integer from 1 to 100.', { example: 25 });
      if (params.cursor !== undefined && typeof params.cursor !== 'string') throw opError('invalid_params', 'Invalid conflict cursor.', "Pass `cursor` exactly as the previous response's `next` value.");
      const policy = await readPolicyOpts(ctx);
      const trusted = ctx.remote === false;
      const sourceIds = policy.sourceIds ?? (!trusted && policy.sourceId ? [policy.sourceId] : undefined);
      const subagent = ctx.viaSubagent !== true ? undefined : ctx.allowedSlugPrefixes?.length ? ctx.allowedSlugPrefixes
        : typeof ctx.subagentId === 'number' ? [`wiki/agents/${ctx.subagentId}/`] : [];
      const bound = ctx.auth?.boundSlugPrefixes?.map(normalizeSlugPrefix);
      // Both fences apply: a slug must sit under each confinement this caller carries.
      const slugPrefixes = bound && subagent ? intersectPrefixes(bound, subagent) : bound ?? subagent?.map(normalizeSlugPrefix);
      const { auditDriftConflicts } = await import('../persistence/drift-conflicts.ts');
      return auditDriftConflicts(ctx.engine, sourceId, { trusted, sourceIds, slugPrefixes, excludePrivate: policy.excludePrivate === true },
        { limit, cursor: params.cursor as string | undefined });
    },
  },
  {
    name: 'cancel_write_request',
    idempotent: true,
    outputRedaction: 'no_stored_text',
    description: 'Cancel your accepted write before it publishes; returns the receipt.',
    params: { request_id: { ...requestParam, description: 'Sent or receipt id.' } },
    scope: 'write', mutating: true, area: 'pages',
    cliHints: { name: 'cancel-write-request', positional: ['request_id'] },
    handler: async (ctx, params) => {
      const id = requiredRequestId(params.request_id);
      const { principal } = await receiptAccess(ctx, 'cancel_write_request');
      const { getWriteRequest, writeHealthFacts } = await import('../persistence/journal.ts');
      const row = await getWriteRequest(ctx.engine, principal, id);
      if (!row) {
        const proposal = await ownProposal(ctx, principal, id);
        if (!proposal) throw missing(callerSource(ctx));
        if (ctx.dryRun) return { dry_run: true, action: 'cancel_write_request', request_id: id, state: proposal.state };
        const { cancelOwnProposal, proposalReceipt } = await import('../persistence/memory-proposals.ts');
        return proposalReceipt(await cancelOwnProposal(ctx.engine, proposal));
      }
      if (!await visible(ctx, row)) throw missing(callerSource(ctx));
      if (ctx.dryRun) return { dry_run: true, action: 'cancel_write_request', request_id: id, state: row.state };
      const { cancelWriteRequest } = await import('../persistence/control.ts');
      const cancelled = await cancelWriteRequest(ctx.engine, principal, id, {
        authorize: async (engine, current) => {
          const lockedCtx = { ...ctx, engine };
          await receiptAccess(lockedCtx, 'cancel_write_request', true);
          if (!await visible(lockedCtx, current)) throw missing(callerSource(ctx));
        },
      });
      if (!cancelled) throw missing(callerSource(ctx));
      return publicReceipt(ctx, cancelled, (await writeHealthFacts(ctx.engine, [cancelled])).get(cancelled.id));
    },
  },
];
