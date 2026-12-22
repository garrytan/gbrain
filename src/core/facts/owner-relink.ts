import type { GBrainConfig } from '../config.ts';
import type { BrainEngine, FactAttribution } from '../engine.ts';
import type { Page } from '../types.ts';
import type { FactVisibility } from './visibility.ts';
import type { OwnerEntityBasis } from '../identity/owner.ts';
import { ownerEntityBasis, readRecordedOwnerEntities, recordOwnerEntityChoice } from '../identity/owner-entity-record.ts';
import { readSpeakerOwners } from '../identity/speaker-owner.ts';
import { OperationError, opError } from '../ops/contract.ts';
import { readFix } from '../ops/op-fix.ts';
import { lockPageKeys } from '../page-state/guards.ts';
import { authorizeStoredRequest, authorizeWrite } from '../persistence/authority.ts';
import { withTrustKeep } from '../persistence/context.ts';
import type { PreparedMutation } from '../persistence/coordinator.ts';
import { writeDerivedFacts } from '../persistence/derived-facts.ts';
import { getWriteRequest } from '../persistence/journal.ts';
import { isTerminal, type WriteRequest } from '../persistence/model.ts';
import { managedPersistenceEnabled } from '../persistence/ownership.ts';
import { maintenancePreflight, submitDatabaseMaintenanceIntent, type MaintenanceAuthority } from '../persistence/prepared-maintenance.ts';
import { clearApprovedSet, loadApprovedSet, previewChangedError, previewHash, saveApprovedSet } from '../persistence/preview-approval.ts';
import { waitForWrite, writeResponse } from '../persistence/service.ts';
import { readSummaryBody } from '../conversation-parser/body.ts';
import { parseConversation } from '../conversation-parser/parse.ts';
import { AUDIT_ROW_SOURCES } from './audit-sources.ts';
import { ownerOf, sourceIdentity, isOwnerSubject, OWNER_MENTION_UNVERIFIED_NOTE, OWNER_MOVE_NOTE, OWNER_RELINK_NOTE, SPEAKER_UNKNOWN_NOTE } from './conversation-owner-guard.ts';
import { derivedConversationRow } from './conversation-relink.ts';
import { inferConversationSubject } from './conversation-subject-infer.ts';
import { outcomeSession, regularPageVersionToken } from './conversation-window-extract.ts';
import { MAX_PAGE_SEGMENT_GAP_MINUTES, ownerHasSurvivingTextInSegment, splitIntoSegments } from './conversation-windows.ts';
import { pasteCarriedInto } from '../transcripts/pasted-turns.ts';
import { resolveNoiseScrubberConfig } from './noise-scrubber-config.ts';
import { dropRekeyDuplicates } from './ontology-rekey.ts';
import { appendContextNote, CONTEXT_NOTE_SEPARATOR } from './subject-infer.ts';
import { isFactWithdrawn } from './withdrawal.ts';

export const OWNER_RELINK_INTENT = 'managed_maintenance_owner_relink';
export const OWNER_RELINK_ANCHOR = '.maintenance/owner-relink';
export const OWNER_MOVE_INTENT = 'managed_maintenance_owner_move';
export const OWNER_MOVE_ANCHOR = '.maintenance/owner-move';
export { OWNER_RELINK_NOTE, OWNER_MOVE_NOTE };

const MOVE_APPROVAL = 'facts-relink-owner-move';
const ACTIVE = 'f.expired_at IS NULL AND (f.valid_until IS NULL OR f.valid_until > now())';
const DERIVED = derivedConversationRow('$2');
const UNLINKED = `f.entity_slug IS NULL AND position('${SPEAKER_UNKNOWN_NOTE}' in COALESCE(f.context,'')) > 0`;
const COLUMNS = `f.id, f.source_markdown_slug AS page, f.entity_slug, f.fact, f.context, f.attributed_to, f.visibility, f.superseded_by,
  encode(sha256(convert_to(jsonb_build_array(f.fact,f.context,f.attributed_to,f.visibility,f.source,f.source_session,f.row_num,f.entity_slug,
      f.superseded_by,f.dimension,f.value_hash,extract(epoch FROM f.valid_from),extract(epoch FROM f.valid_until))::text,'UTF8')),'hex') AS revision`;
type SkipCounts = Record<string, number>;
const skip = (counts: SkipCounts, reason: string, n = 1) => { counts[reason] = (counts[reason] ?? 0) + n; };
const gbrainCmd = (brainFlag?: string) => brainFlag ? ['gbrain', '--brain', brainFlag] : ['gbrain'];

interface Candidate {
  id: number | string; page: string; entity_slug: string | null; fact: string; context: string | null;
  attributed_to: FactAttribution | null; visibility: FactVisibility; revision: string; superseded_by: number | string | null;
}
interface Item { id: number; page: string; revision: string; next: number | null; slot: string | null; after?: string }
interface Target { source_id: string; source_incarnation: string; member: string | null; to_entity: string; to_basis: OwnerEntityBasis }
interface Batch extends Target { rows: Item[]; approval?: string }
interface MoveOpts { sourceId: string; brainId?: string; brainFlag?: string; from?: string; apply?: boolean; expect?: string; limit?: number }
const asItem = (r: Candidate): Item => ({ id: Number(r.id), page: r.page, revision: r.revision, next: r.superseded_by === null ? null : Number(r.superseded_by), slot: null });
const pagesOf = (rows: Item[]) => [...new Set(rows.map(r => r.page))];
const moveArgv = (opts: MoveOpts) => [...gbrainCmd(opts.brainFlag), 'facts', 'relink', '--owner', '--move-entity', '--source', opts.sourceId,
  ...(opts.from === undefined ? [] : ['--from', opts.from]), ...(opts.limit === undefined ? [] : ['--limit', String(opts.limit)])];
const previewFix = (argv: string[]) => readFix('Preview the rows again without changing them.', { argv });
const changed = (expect: string, argv: string[]) => Object.assign(previewChangedError(expect, argv.join(' ')), { fix: previewFix(argv) });
const moveEvidence = (r: Candidate, context: string | null) => previewHash([r.page, r.fact, context, r.attributed_to, r.visibility]);
function movedContext(context: string | null): string {
  const history = context?.split(CONTEXT_NOTE_SEPARATOR).map(part => part.replace(/^entity relinked from /, 'previous subject linked from ')
    .replace(/^entity promoted from candidate /, 'previous subject promoted from candidate ')).join(CONTEXT_NOTE_SEPARATOR);
  return appendContextNote(history, OWNER_MOVE_NOTE);
}
function writerFailure(error: unknown, sourceId: string, brainFlag?: string): never {
  if (error instanceof OperationError && error.code === 'writer_coordinator_required' || error instanceof Error && error.message.startsWith('writer_coordinator_required:')) {
    const failure = error instanceof OperationError ? error : new OperationError('writer_coordinator_required', error.message,
      `Run gbrain sources writer status --source ${sourceId} --json, then resume through the source's canonical writer.`);
    failure.fix ??= readFix('Inspect the source writer and its canonical owner.', { argv: [...gbrainCmd(brainFlag), 'sources', 'writer', 'status', '--source', sourceId, '--json'] });
    throw failure;
  }
  throw error;
}

async function resolveTarget(db: BrainEngine, sourceId: string, brainFlag?: string) {
  const [source] = await db.executeRaw<{ incarnation: string }>('SELECT incarnation FROM sources WHERE id=$1 AND archived IS NOT TRUE', [sourceId]);
  if (!source) throw opError('invalid_params', 'The source is missing or archived.', 'Choose an active source.', { fix: previewFix([...gbrainCmd(brainFlag), 'sources', 'list', '--json']) });
  const identity = await sourceIdentity(db, sourceId);
  if (identity.degraded) throw Object.assign(new OperationError('owner_degraded', 'The owner entity could not be resolved reliably. No facts were changed.',
    'Run gbrain identity --json and fix the reported owner identity issue before retrying.'),
    { fix: readFix('Inspect the owner identity before retrying.', { argv: [...gbrainCmd(brainFlag), 'identity', '--json'] }) });
  const owner = ownerOf(identity, sourceId);
  const target: Target = { source_id: sourceId, source_incarnation: source.incarnation, member: identity.member, to_entity: owner.entity, to_basis: ownerEntityBasis(identity, sourceId, owner.entity) };
  return { identity, owner, target };
}

async function pageProof(db: BrainEngine, sourceId: string, page: Page) {
  const [read] = await readSpeakerOwners(db, [{ source_id: sourceId, slug: page.slug }]);
  if (read?.status !== 'trusted') return { skip: 'untrusted_speaker_owner' } as const;
  if (page.frontmatter.raw_transcript || page.body_storage === 'segmented') return { skip: 'window_unprovable' } as const;
  const { findFreshExtractionOutcomes, pageSegmentGapMinutes } = await import('../../commands/extract-conversation-facts.ts');
  const audits = await db.executeRaw<{ source: string; source_session: string | null }>(
    'SELECT source,source_session FROM facts WHERE source_id=$1 AND source_markdown_slug=$2 AND source=ANY($3::text[]) AND expired_at IS NULL', [sourceId, page.slug, [...AUDIT_ROW_SOURCES]]);
  const token = regularPageVersionToken(page);
  if (!audits.length || audits.some(a => a.source_session !== outcomeSession(a.source, page.slug, token)) ||
    !(await findFreshExtractionOutcomes(db, sourceId, [page], { allowSidecar: false })).has(page.slug)) return { skip: 'stale_outcome' } as const;
  const body = readSummaryBody(page);
  const parsed = parseConversation(body, { page });
  if (parsed.phase !== 'regex_match' || parsed.unrecognized_headings?.length || parsed.date_fallback_count) return { skip: 'window_unprovable' } as const;
  const segments = splitIntoSegments(parsed.messages, { pageTitle: page.title || page.slug, pasteCarriedAt: await pasteCarriedInto(db, page, body), gapMinutes: pageSegmentGapMinutes(page) ??
    (parsed.matched_pattern_id === 'email-thread-heading' ? MAX_PAGE_SEGMENT_GAP_MINUTES : undefined) });
  const scrubber = await resolveNoiseScrubberConfig(db);
  if (scrubber.modeReadError) return { skip: 'window_unprovable' } as const;
  const chatType = (page.frontmatter?.transcript_archive as { chat_type?: unknown } | undefined)?.chat_type;
  const preserveGroupSender = chatType === 'group' || chatType === 'room';
  const label = read.marker!.label;
  const ownerSpoke = (s: (typeof segments)[number]) => ownerHasSurvivingTextInSegment({ label }, s, scrubber.mode, { preserveGroupSender });
  const sameInstant = (a: string, b: string) => a === b || (Number.isFinite(Date.parse(a)) && Date.parse(a) === Date.parse(b));
  const matchSegments = (head: string) => {
    const span = /^from (\S+) segment (\S+)\.\.(\S+)$/.exec(head);
    if (!span) return null;
    if (span[1] !== page.slug) return [];
    return segments.filter(s => sameInstant(s.startIso, span[2]!) && sameInstant(s.endIso, span[3]!));
  };
  return {
    provesWindow: (context: string | null) => {
      const head = (context ?? '').split(CONTEXT_NOTE_SEPARATOR, 1)[0]!;
      const matching = matchSegments(head);
      if (matching) return matching.length > 0 && matching.every(ownerSpoke);
      return !/\bsegment\b/.test(head) && segments.length === 1 && ownerSpoke(segments[0]!);
    },
    hasWindow: (context: string | null) => {
      const head = (context ?? '').split(CONTEXT_NOTE_SEPARATOR, 1)[0]!;
      const matching = matchSegments(head);
      return matching ? matching.length > 0 : !/\bsegment\b/.test(head);
    },
  } as const;
}

async function provenRows(db: BrainEngine, sourceId: string, rows: Candidate[], owner: ReturnType<typeof ownerOf>, skipped: SkipCounts) {
  const eligible: Candidate[] = [];
  const fallback = new Set<string>();
  const byPage = Map.groupBy(rows, r => r.page);
  for (const [slug, group] of byPage) {
    const page = await db.getPage(slug, { sourceId });
    if (!page) continue;
    const proof = await pageProof(db, sourceId, page);
    if (proof.skip) { skip(skipped, proof.skip); continue; }
    for (const row of group) {
      if (!row.context?.split(CONTEXT_NOTE_SEPARATOR).includes(SPEAKER_UNKNOWN_NOTE)) continue;
      if (row.context.includes(OWNER_MENTION_UNVERIFIED_NOTE) || row.context.split(CONTEXT_NOTE_SEPARATOR).includes('entity inferred from mention') ||
          isOwnerSubject(owner, (await inferConversationSubject(db, sourceId, row.visibility, row.fact)).slug)) {
        skip(skipped, 'inferred_owner_mention'); fallback.add(slug); continue;
      }
      const windowOk = (row.attributed_to === 'assistant' || row.attributed_to === 'other')
        ? proof.hasWindow(row.context) : proof.provesWindow(row.context);
      if (!windowOk) { skip(skipped, 'window_unprovable'); continue; }
      if (await isFactWithdrawn(db, sourceId, row.visibility, row.fact, owner.entity)) { skip(skipped, 'withdrawn_or_purged'); continue; }
      eligible.push(row);
    }
  }
  return { eligible, fallback: [...fallback] };
}

export async function runOwnerFactRelink(engine: BrainEngine, config: GBrainConfig,
  opts: { sourceId: string; slugs?: string[]; apply?: boolean; limit?: number; brainFlag?: string }) {
  const { owner, target } = await resolveTarget(engine, opts.sourceId, opts.brainFlag);
  const limit = checkedLimit(opts.limit, 50);
  const skipped: SkipCounts = {};
  const eligible: Candidate[] = [];
  const fallbackSet = new Set<string>();
  const eligiblePages = new Set<string>();
  let slugCursor = '';
  let hasMore = false;
  for (;;) {
    const batch = await engine.executeRaw<Candidate>(`WITH candidates AS (
      SELECT DISTINCT p.slug FROM pages p JOIN facts f ON f.source_id=p.source_id AND f.source_markdown_slug=p.slug
      WHERE p.source_id=$1 AND p.deleted_at IS NULL AND ($3::text[] IS NULL OR p.slug=ANY($3::text[])) AND p.slug > $4
        AND ${DERIVED} AND ${ACTIVE} AND ${UNLINKED} ORDER BY p.slug LIMIT 50)
      SELECT ${COLUMNS} FROM facts f JOIN candidates c ON c.slug=f.source_markdown_slug
      WHERE f.source_id=$1 AND ${DERIVED} AND ${ACTIVE} AND ${UNLINKED} ORDER BY c.slug, f.id`,
    [opts.sourceId, [...AUDIT_ROW_SOURCES], opts.slugs ?? null, slugCursor]);
    if (!batch.length) break;
    const byPage = [...Map.groupBy(batch, r => r.page).entries()];
    for (const [slug, group] of byPage) {
      slugCursor = slug;
      const res = await provenRows(engine, opts.sourceId, group, owner, skipped);
      for (const s of res.fallback) fallbackSet.add(s);
      if (!res.eligible.length) continue;
      if (eligiblePages.size >= limit) { hasMore = true; break; }
      eligiblePages.add(slug);
      eligible.push(...res.eligible);
    }
    if (hasMore || byPage.length < 50) break;
  }
  const fallback = [...fallbackSet];
  let linked = eligible.length;
  if (opts.apply === true && eligible.length) {
    const authority = await maintenancePreflight(engine, opts.sourceId).catch(e => writerFailure(e, opts.sourceId, opts.brainFlag));
    linked = 0;
    for (const group of Map.groupBy(eligible, r => r.page).values()) {
      linked += await publish(engine, config, authority, { ...target, rows: group.map(asItem) }, opts.brainFlag);
    }
  }
  const cmd = gbrainCmd(opts.brainFlag);
  const argv = [...cmd, 'facts', 'relink', '--owner', '--source', opts.sourceId,
    ...(opts.slugs ? ['--slugs', opts.slugs.join(',')] : []), ...(opts.limit ? ['--limit', String(opts.limit)] : [])];
  return { ...target, dry_run: opts.apply !== true, estimated_spend_usd: 0, eligible: eligible.length, linked, changed: eligible.length - linked,
    has_more: hasMore, skipped, reextract_slugs: fallback,
    ...(fallback.length ? { paid_reextract_preview_argv: [...cmd, 'extract-conversation-facts', '--source-id', opts.sourceId, '--slugs', fallback.join(','), '--force', '--dry-run'] } : {}),
    apply_argv: [...argv, '--apply'] };
}

function checkedLimit(n: number | undefined, fallback: number) {
  if (n === undefined) return fallback;
  if (!Number.isSafeInteger(n) || n < 1 || n > 1000) throw opError('invalid_params', 'The repair limit must be between 1 and 1000.', 'Set --limit to a whole number from 1 to 1000.');
  return n;
}

async function previousEntities(db: BrainEngine, resolved: Awaited<ReturnType<typeof resolveTarget>>) {
  const { owner, target } = resolved;
  const recorded = (await readRecordedOwnerEntities(db, target.source_id)).filter(r => r.member === target.member).map(r => r.entity_slug);
  return [...new Set([...owner.also, ...recorded])].filter(s => s !== owner.entity).sort();
}

async function filterSafeMoves(db: BrainEngine, sourceId: string, target: string, rows: Candidate[], skipped: SkipCounts): Promise<Item[]> {
  const eligible: Candidate[] = [];
  for (const r of rows) {
    if (await isFactWithdrawn(db, sourceId, r.visibility, r.fact, target)) skip(skipped, 'withdrawn_or_purged');
    else eligible.push(r);
  }
  const ids = eligible.map(r => Number(r.id));
  if (!ids.length) return [];
  const crosses = await db.executeRaw<{ id: number }>(`WITH RECURSIVE crossing(id) AS (
    SELECT f.id FROM facts f WHERE f.id=ANY($1::bigint[]) AND (
      (f.superseded_by IS NOT NULL AND NOT(f.superseded_by=ANY($1::bigint[]))) OR
       EXISTS (SELECT 1 FROM facts other WHERE other.superseded_by=f.id AND NOT(other.id=ANY($1::bigint[]))))
    UNION SELECT f.id FROM crossing c JOIN facts neighbour ON neighbour.id=c.id JOIN facts f ON f.id=neighbour.superseded_by OR f.superseded_by=c.id
      WHERE f.id=ANY($1::bigint[])) SELECT id FROM crossing`, [ids]);
  const bad = new Set(crosses.map(r => Number(r.id)));
  if (bad.size) skip(skipped, 'supersession_crosses', bad.size);
  return eligible.filter(r => !bad.has(Number(r.id))).map(r => ({ ...asItem(r), after: moveEvidence(r, movedContext(r.context)) }));
}

async function stampSlots(db: BrainEngine, sourceId: string, target: string, items: Item[]): Promise<void> {
  if (!items.length) return;
  const slots = await db.executeRaw<{ id: number; slot: string }>(`SELECT f.id,
      md5(jsonb_agg(jsonb_build_array(t.id,t.entity_slug,t.source,t.expired_at IS NULL) ORDER BY t.id)::text) AS slot
    FROM facts f JOIN facts t ON t.source_id=f.source_id AND t.id<>f.id AND t.source_markdown_slug=f.source_markdown_slug
      AND t.dimension=f.dimension AND t.value_hash=f.value_hash AND t.valid_from=f.valid_from
    WHERE f.source_id=$1 AND f.id=ANY($2::bigint[]) AND (t.entity_slug=$3 OR t.id=ANY($2::bigint[])) GROUP BY f.id`,
    [sourceId, items.map(r => r.id), target]);
  const collisions = new Map(slots.map(r => [Number(r.id), r.slot]));
  for (const r of items) r.slot = collisions.get(r.id) ?? null;
}

function selectMoveBatch(items: Item[], limit: number, skipped: SkipCounts): { selected: Item[]; hasMore: boolean } {
  if (items.length <= limit) return { selected: items, hasMore: false };
  const byId = new Map(items.map(r => [r.id, r]));
  const parent = new Map(items.map(r => [r.id, r.id]));
  const find = (x: number): number => { while (parent.get(x) !== x) x = parent.get(x)!; return x; };
  for (const r of items) if (r.next !== null && byId.has(r.next)) parent.set(find(r.id), find(r.next));
  const components = [...Map.groupBy(items, r => find(r.id)).values()];
  const selected: Item[] = [];
  let oversized = 0;
  for (const comp of components) {
    if (comp.length > limit) { oversized += comp.length; continue; }
    if (selected.length + comp.length > limit) {
      if (oversized) skip(skipped, 'supersession_exceeds_limit', oversized);
      return { selected, hasMore: true };
    }
    selected.push(...comp);
  }
  if (oversized) skip(skipped, 'supersession_exceeds_limit', oversized);
  return { selected, hasMore: selected.length + oversized < items.length };
}

async function previewMove(db: BrainEngine, opts: MoveOpts, resolved: Awaited<ReturnType<typeof resolveTarget>>, brainId: string) {
  const { target } = resolved;
  const all = await previousEntities(db, resolved);
  if (opts.from !== undefined && !all.includes(opts.from)) throw opError('invalid_params', '--from is not a prior or alternate entity of this owner.',
    'Preview without --from to list the eligible owner entities.', { fix: previewFix(moveArgv({ ...opts, from: undefined })) });
  const from = opts.from === undefined ? all : [opts.from];
  const [excluded] = await db.executeRaw<{ excluded_fenced: number; excluded_non_conversation: number }>(`SELECT
      count(*) FILTER(WHERE f.row_num IS NOT NULL AND f.source_markdown_slug IS NOT NULL)::int AS excluded_fenced,
      count(*) FILTER(WHERE f.row_num IS NULL OR f.source_markdown_slug IS NULL)::int AS excluded_non_conversation
    FROM facts f WHERE f.source_id=$1 AND f.entity_slug=ANY($3::text[]) AND ${ACTIVE} AND ((${DERIVED}) IS NOT TRUE OR f.source_markdown_slug IS NULL)`,
    [opts.sourceId, [...AUDIT_ROW_SOURCES], from]);
  const limit = checkedLimit(opts.limit, 200);
  const chunkLimit = Math.min(250, Math.max(limit * 2, 50));
  const skipped: SkipCounts = {};
  const safePool: Item[] = [];
  const seen = new Set<number>();
  let cursor = 0, sawAny = false, moreChunks = false;
  for (;;) {
    const chunk = await db.executeRaw<Candidate & { seed_max: number; seed_count: number }>(`WITH RECURSIVE seed AS (
        SELECT f.id FROM facts f WHERE f.source_id=$1 AND ${DERIVED} AND ${ACTIVE}
          AND f.entity_slug=ANY($3::text[]) AND f.source_markdown_slug IS NOT NULL AND f.id > $4 ORDER BY f.id LIMIT $5),
      chain(id) AS (
        SELECT id FROM seed
        UNION
        SELECT f.id FROM chain c JOIN facts cur ON cur.id=c.id JOIN facts f ON (f.id=cur.superseded_by OR f.superseded_by=cur.id)
        WHERE f.source_id=$1 AND ${DERIVED} AND ${ACTIVE} AND f.entity_slug=ANY($3::text[]) AND f.source_markdown_slug IS NOT NULL)
      SELECT ${COLUMNS}, (SELECT max(id) FROM seed) AS seed_max, (SELECT count(*)::int FROM seed) AS seed_count
      FROM facts f JOIN (SELECT DISTINCT id FROM chain) c ON c.id=f.id ORDER BY f.id`,
      [opts.sourceId, [...AUDIT_ROW_SOURCES], from, cursor, chunkLimit]);
    if (!chunk.length) break;
    sawAny = true;
    const fresh = chunk.filter(r => !seen.has(Number(r.id)));
    for (const r of fresh) seen.add(Number(r.id));
    cursor = Number(chunk[0]!.seed_max);
    if (fresh.length) safePool.push(...(await filterSafeMoves(db, opts.sourceId, target.to_entity, fresh, skipped)));
    if (selectMoveBatch(safePool, limit, {}).hasMore) { moreChunks = true; break; }
    if (Number(chunk[0]!.seed_count) < chunkLimit) break;
  }
  const batch = selectMoveBatch(safePool, limit, skipped);
  const items = batch.selected;
  for (const group of moveGroups(items)) await stampSlots(db, opts.sourceId, target.to_entity, group);
  const recorded = await readRecordedOwnerEntities(db, opts.sourceId);
  const advanceEmpty = !sawAny && recorded.some(r => r.member === target.member && from.includes(r.entity_slug));
  return { kind: 'owner-move-entity-v1', brain_id: brainId, ...target, from_entities: from, from_filter: opts.from ?? null, limit, rows: items,
    advance_empty_record: advanceEmpty, skipped, ...excluded!, slot_collisions: items.filter(i => i.slot !== null).length, has_more: batch.hasMore || moreChunks };
}
type Manifest = Awaited<ReturnType<typeof previewMove>>;

function moveGroups(rows: Item[]): Item[][] {
  const group = new Map(pagesOf(rows).map(p => [p,p]));
  const root = (page: string) => { while (group.get(page) !== page) page = group.get(page)!; return page; };
  const byId = new Map(rows.map(r => [r.id,r]));
  for (const r of rows) if (r.next !== null && byId.has(r.next)) group.set(root(r.page), root(byId.get(r.next)!.page));
  return [...Map.groupBy(rows, r => root(r.page)).values()];
}

export async function runOwnerMoveEntity(engine: BrainEngine, config: GBrainConfig, opts: MoveOpts) {
  const argv = moveArgv(opts);
  if (opts.apply === true && !opts.expect) throw opError('invalid_params', 'Moving owner facts requires the preview hash.', 'Preview first, then use --apply --expect with its hash.', { fix: previewFix(argv) });
  const resolved = await resolveTarget(engine, opts.sourceId, opts.brainFlag);
  const brainId = opts.brainId ?? await engine.readPersistenceBrainId() ?? 'host';
  const key = { command: MOVE_APPROVAL, hash: opts.expect ?? '', previewCommand: argv.join(' ') } as const;
  let manifest: Manifest | undefined;
  if (opts.apply === true) {
    try { [manifest] = (await loadApprovedSet<Manifest>(engine, key)).items; }
    catch (error) { if (!(error instanceof OperationError && error.code === 'preview_changed')) throw error; }
  }
  const resumed = manifest !== undefined;
  if (manifest && (manifest.brain_id !== brainId || !sameTarget(resolved.target, manifest) || manifest.from_filter !== (opts.from ?? null) ||
    manifest.limit !== checkedLimit(opts.limit, 200))) throw changed(key.hash, argv);
  manifest ??= await previewMove(engine, opts, resolved, brainId);
  const hash = previewHash(manifest);
  let moved = manifest.rows.length;
  if (opts.apply === true) {
    if (hash !== key.hash) throw changed(key.hash, argv);
    if (moved || manifest.advance_empty_record) {
      const authority = await maintenancePreflight(engine, opts.sourceId).catch(e => writerFailure(e, opts.sourceId, opts.brainFlag));
      if (!resumed) await saveApprovedSet(engine, key, [manifest]);
      moved = 0;
      const groups = manifest.advance_empty_record ? [[]] : moveGroups(manifest.rows);
      for (const rows of groups) moved += await publish(engine, config, authority, { ...resolved.target, rows, approval: hash }, opts.brainFlag);
      await clearApprovedSet(engine, key);
    }
  }
  return { ...manifest, eligible: manifest.rows.length, moved, changed: manifest.rows.length - moved, estimated_spend_usd: 0, preview_hash: hash,
    dry_run: opts.apply !== true, apply_argv: [...argv, '--apply', '--expect', hash] };
}

function sameTarget(a: Target, b: Target) {
  return a.source_id === b.source_id && a.source_incarnation === b.source_incarnation && a.member === b.member && a.to_entity === b.to_entity && a.to_basis === b.to_basis;
}

async function applyBatch(db: BrainEngine, batch: Batch): Promise<number> {
  const sourceId = batch.source_id;
  const resolved = await resolveTarget(db, sourceId);
  if (!sameTarget(resolved.target, batch) || (batch.to_basis === 'identifier_page' && !await db.getPage(batch.to_entity, { sourceId }))) return 0;
  const ids = batch.rows.map(r => r.id);
  const rows = await db.executeRaw<Candidate>(`SELECT ${COLUMNS} FROM facts f WHERE f.source_id=$1 AND ${DERIVED} AND ${ACTIVE}
      AND f.id=ANY($3::bigint[]) ORDER BY f.id FOR UPDATE OF f`, [sourceId, [...AUDIT_ROW_SOURCES], ids]);
  const planned = new Map(batch.rows.map(r => [r.id,r]));
  let pending = rows.filter(r => planned.get(Number(r.id))?.revision === r.revision && planned.get(Number(r.id))?.page === r.page);
  let manifest: Manifest | undefined;
  let already = 0;
  if (batch.approval) {
    const argv = moveArgv({ sourceId });
    [manifest] = (await loadApprovedSet<Manifest>(db, { command: MOVE_APPROVAL, hash: batch.approval, previewCommand: argv.join(' ') })).items;
    if (!manifest || previewHash(manifest) !== batch.approval || !sameTarget(manifest,batch) ||
      !(manifest.advance_empty_record ? [[]] : moveGroups(manifest.rows)).some(group => previewHash(group) === previewHash(batch.rows))) throw changed(batch.approval, argv);
    const from = manifest.from_entities;
    already = rows.filter(r => r.entity_slug === batch.to_entity && moveEvidence(r,r.context) === planned.get(Number(r.id))?.after).length;
    const allowed = await previousEntities(db, resolved);
    pending = pending.filter(r => r.entity_slug && from.includes(r.entity_slug) && allowed.includes(r.entity_slug));
    const stillSafe = await filterSafeMoves(db, sourceId, batch.to_entity, pending, {});
    await stampSlots(db, sourceId, batch.to_entity, stillSafe);
    if (stillSafe.some(r => r.slot !== planned.get(r.id)?.slot)) return 0;
    const safeIds = new Set(stillSafe.map(r => r.id));
    pending = pending.filter(r => safeIds.has(Number(r.id)));
  } else {
    pending = (await provenRows(db, sourceId, pending.filter(r => r.entity_slug === null), resolved.owner, {})).eligible;
  }
  const moving = pending.map(r => Number(r.id));
  if (moving.length) {
    await withTrustKeep(db, ['facts'], async () => {
      await dropRekeyDuplicates(db, sourceId, { where: 'f.id=ANY($2::bigint[])', entity: '$3::text', sms: 'f.source_markdown_slug', params: [moving, batch.to_entity] });
      const contexts = pending.map(r => batch.approval ? movedContext(r.context) :
        appendContextNote(r.context?.split(CONTEXT_NOTE_SEPARATOR).filter(note => note !== SPEAKER_UNKNOWN_NOTE).join(CONTEXT_NOTE_SEPARATOR), OWNER_RELINK_NOTE));
      const done = await db.executeRaw<{ id: number }>(`UPDATE facts f SET entity_slug=$2, context=x.ctx FROM unnest($3::bigint[],$4::text[]) AS x(id,ctx)
        WHERE f.source_id=$1 AND f.id=x.id RETURNING f.id`, [sourceId, batch.to_entity, moving, contexts]);
      if (done.length !== moving.length) throw opError('revision_conflict', 'A fact row disappeared during the repair.', 'Preview the owner repair again.');
    });
    if (!manifest) await recordOwnerEntityChoice(db, sourceId, resolved.identity, batch.to_entity);
  }
  if (manifest && moving.length + already === ids.length) {
    await recordOwnerEntityChoice(db, sourceId, resolved.identity, batch.to_entity, { prune: manifest.from_entities });
  }
  return moving.length + already;
}

async function publish(engine: BrainEngine, config: GBrainConfig, authority: MaintenanceAuthority | null, batch: Batch, brainFlag?: string): Promise<number> {
  const pages = [...new Set([...pagesOf(batch.rows), batch.to_entity])];
  if (!authority) return writeDerivedFacts(engine, batch.source_id, batch.rows[0]?.page ?? batch.to_entity, async tx => {
    await lockPageKeys(tx, pages.map(slug => ({ sourceId: batch.source_id, slug, incarnation: batch.source_incarnation })));
    if (await managedPersistenceEnabled(tx)) throw new OperationError('writer_coordinator_required', 'Managed owner facts must be updated through the coordinator.',
      `Run gbrain sources writer status --source ${batch.source_id} --json, then rerun through the canonical writer.`);
    return applyBatch(tx, batch);
  }).catch(e => writerFailure(e, batch.source_id, brainFlag));
  const kind = batch.approval ? OWNER_MOVE_INTENT : OWNER_RELINK_INTENT;
  const anchor = batch.approval ? OWNER_MOVE_ANCHOR : OWNER_RELINK_ANCHOR;
  for (let attempt = 0; ; attempt++) {
    const h = previewHash([kind,batch,attempt]);
    const id = `${h.slice(0,8)}-${h.slice(8,12)}-4${h.slice(13,16)}-a${h.slice(17,20)}-${h.slice(20,32)}`;
    const prior = await getWriteRequest(engine, authority.writer.principal, id);
    if (prior && isTerminal(prior) && prior.state !== 'committed') continue;
    try {
      if (prior) await authorizeStoredRequest(engine, prior);
      const receipt = prior ? writeResponse(await waitForWrite(engine, prior, config, authority.wait?.ms())) :
        await submitDatabaseMaintenanceIntent(engine, authority, anchor, { kind, expected_revision: null, batch }, id);
      return Number(receipt.updated);
    } catch (error) {
      if (error instanceof OperationError && error.code === 'write_pending') {
        error.fix = readFix('Read the pending receipt, then resume the same repair.', { argv: [...gbrainCmd(brainFlag), 'write-request', '--', id] });
        error.requestId = id;
      }
      writerFailure(error, batch.source_id, brainFlag);
    }
  }
}

async function prepare(engine: BrainEngine, row: WriteRequest, move: boolean): Promise<PreparedMutation> {
  const batch = row.intent?.batch as Batch | undefined;
  if (!batch || batch.source_id !== row.source_id || row.slug !== (move ? OWNER_MOVE_ANCHOR : OWNER_RELINK_ANCHOR) ||
      typeof batch.to_entity !== 'string' || !Array.isArray(batch.rows) || (!move && !batch.rows.length) ||
      batch.rows.some(r => !r || !Number.isSafeInteger(r.id) || typeof r.page !== 'string' || typeof r.revision !== 'string') ||
      (move ? !batch.approval : batch.approval !== undefined)) throw opError('invalid_params', 'Invalid owner fact repair intent.', 'Run the owner fact repair preview again.');
  const pages = [...new Set([...pagesOf(batch.rows), batch.to_entity])];
  const authorize = async (db: BrainEngine) => {
    for (const slug of [row.slug,...pages]) await authorizeWrite(db, row.authority, 'submit_job', slug);
  };
  await authorize(engine);
  return { observedRevision: null, noop: true, additionalPageKeys: pages.map(slug => ({ sourceId: row.source_id, slug })), validate: authorize,
    apply: async tx => ({ status: 'completed', updated: await applyBatch(tx, batch) }) };
}
export async function prepareOwnerRelink(engine: BrainEngine, row: WriteRequest): Promise<PreparedMutation> {
  return prepare(engine, row, false);
}
export async function prepareOwnerMove(engine: BrainEngine, row: WriteRequest): Promise<PreparedMutation> {
  return prepare(engine, row, true);
}
