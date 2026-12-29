// v0.42 Type Unification (T10) — unify-types PROTECTED Minion handler.
//
// Lifecycle (non-interactive per Codex F14; the CLI orchestrator
// `gbrain onboard` owns the prompt):
//   1. Preflight: load target pack; refuse if no mapping_rules; pack-load
//      validation already rejected cyclic aliases + invalid subtype_field.
//   2. Stats snapshot (pre-state for celebration summary).
//   3. Acquire `gbrain-unify` db-lock (mirrors gbrain-sync pattern).
//   4. Apply in dependency order:
//        a. Explicit retype rules
//        b. Catch-all retype (D12: from_type='*unknown*' expanded per-type)
//        c. page_to_link rules
//        d. page_to_alias rules
//   5. Final sync (runSyncCore) for residual UNTYPED rows.
//   6. Active-pack flip (D13): write schema_pack config = target_pack.
//   7. Verify: re-run stats; assert distinct typed count ≤ pack.page_types.length + 5.
//   8. Celebration summary to stderr.
//   9. Audit JSONL.
//   10. Resume via per-batch op_checkpoint (deferred: v0.43+; v0.42 ships
//       the lifecycle but resume is best-effort via the primitives' own
//       idempotency — retype skips already-retyped rows; page-to-link and
//       page-to-alias each replace a page in one transaction).
//
// PROTECTED (joins src/core/minions/protected-names.ts). manual_only via
// src/core/onboard/render.ts:MANUAL_ONLY_PROTECTED_JOBS allowlist.

// Handlers receive `engine` via the worker registration closure (jobs.ts);
// this module exports `runUnifyTypes` as a pure function consuming
// OperationContext, and jobs.ts wires it.

import type { OperationContext } from '../operations.ts';
import { runRetypeCore, type RetypeRule, UNKNOWN_TYPE_SENTINEL, ORIGINAL_TYPE_SENTINEL } from './retype.ts';
import { runPageToLinkCore, type PageToLinkKeptReason, type PageToLinkRule } from './page-to-link.ts';
import { runPageToAliasCore, type PageToAliasKeptReason, type PageToAliasRule } from './page-to-alias.ts';
import { pageRef, type KeptPage } from './page-conversion.ts';
import { loadActivePack } from './load-active.ts';
import { runStatsCore } from './stats.ts';
import { runSyncCore } from './sync.ts';
import { tryAcquireDbLock, type DbLockHandle } from '../db-lock.ts';
import type { PackMappingRule } from './manifest-v1.ts';
import { opError } from '../ops/contract.ts';
import { readFix } from '../ops/op-fix.ts';
import { managedPersistenceEnabled } from '../persistence/ownership.ts';

export interface UnifyTypesInput {
  /** The pack name to upgrade TO (e.g. 'gbrain-base-v2'). */
  target_pack: string;
  /** Apply mutations. Default false (dry-run). */
  apply?: boolean;
  /** Source ID to scope (codex C5 write-side). Omit for whole-brain. */
  sourceId?: string;
  /** Stderr/audit progress hook. */
  onProgress?: (msg: string) => void;
}

/**
 * The pages of a phase that have no replacement and so stay (#13393). A job's result, warnings and progress are read
 * without a check of each page, so the pages that not everyone may read are only counted.
 */
interface KeptPages<Reason extends string> { kept: KeptPage<Exclude<Reason, 'restricted'>>[]; kept_restricted: number }

export interface UnifyTypesResult {
  schema_version: 1;
  apply: boolean;
  target_pack: string;
  pack_identity_before: string | null;
  pack_identity_after: string | null;
  stats_before: { total_pages: number; distinct_types: number };
  stats_after: { total_pages: number; distinct_types: number };
  per_phase: {
    retype_explicit: { rules: number; would_apply: number; applied: number };
    retype_catch_all: { synthesized_rules: number; would_apply: number; applied: number };
    page_to_link: { rules: number; would_convert: number; converted: number } & KeptPages<PageToLinkKeptReason>;
    page_to_alias: { rules: number; would_alias: number; aliased: number } & KeptPages<PageToAliasKeptReason>;
    final_sync: { total_would_apply: number; total_applied: number };
  };
  active_pack_flipped: boolean;
  warnings: string[];
}

const MANAGED_PREVIEW_WARNING = 'unify-types apply is not supported on a managed brain while pages need retyping, linking or aliasing; with nothing to change, apply only switches the pack. This dry run is a preview.';

/**
 * #5634 / #6196: the retype, link and alias phases write canonical tables
 * outside the persistence coordinator, which a managed brain refuses mid-run.
 * A managed apply runs the dry run first: with nothing to change it only
 * switches the active pack (config writes are allowed there); otherwise it
 * refuses with the counts before the lock or any write.
 */
async function applyOnManagedBrain(ctx: OperationContext, input: UnifyTypesInput): Promise<UnifyTypesResult> {
  const preview = await runUnifyTypes(ctx, { ...input, apply: false });
  const p = preview.per_phase;
  const counts = [
    [p.retype_explicit.would_apply + p.retype_catch_all.would_apply + p.final_sync.total_would_apply, 'to retype'],
    [p.page_to_link.would_convert, 'to convert to links'],
    [p.page_to_alias.would_alias, 'to convert to aliases'],
  ] as const;
  if (counts.some(([n]) => n > 0)) {
    throw opError('writer_coordinator_required',
      `unify-types apply is not supported on a managed brain while pages need changing (${counts.filter(([n]) => n > 0).map(([n, what]) => `${n} page(s) ${what}`).join(', ')}): its retype runs outside the persistence coordinator. No page was changed.`,
      'Coordinated retype is not available yet; keep the current pack and preview the upgrade read-only.',
      { fix: readFix('Previews the pack upgrade read-only; applying waits for coordinated retype on a managed brain.', { argv: ['gbrain', 'onboard', '--check', '--explain'] }) });
  }
  const warnings = preview.warnings.filter((w) => w !== MANAGED_PREVIEW_WARNING);
  const pack_identity_after = await flipActivePack(ctx, input.target_pack, warnings, input.onProgress ?? (() => {}), preview.pack_identity_before);
  return { ...preview, apply: true, pack_identity_after, active_pack_flipped: true, warnings };
}

/** D13: write schema_pack to the DB config and the file plane; returns the new pack identity. */
async function flipActivePack(ctx: OperationContext, targetPack: string, warnings: string[], onProgress: (msg: string) => void, identityBefore: string | null): Promise<string> {
  // Write to BOTH:
  //   - DB config (engine.setConfig) — covers federated/multi-source brains
  //     where future loadActivePack calls thread dbConfig from `config` table.
  //   - File-plane config (saveConfig) — covers loadActivePack({ cfg, ... })
  //     callers that read from ~/.gbrain/config.json (homeConfig tier).
  // Without the file-plane write the local CLI loadActivePack callers
  // wouldn't see the flip and pack_upgrade_available would keep firing.
  await ctx.engine.setConfig('schema_pack', targetPack);
  try {
    const { loadConfigFileForSave, saveConfig } = await import('../config.ts');
    const existing = loadConfigFileForSave() ?? ({} as Record<string, unknown>);
    saveConfig({ ...existing, schema_pack: targetPack } as never);
  } catch (e) {
    warnings.push(
      `Active-pack flip wrote to DB but file-plane saveConfig failed: ` +
      `${(e as Error).message}. Run \`gbrain schema use ${targetPack}\` ` +
      `manually to ensure local CLI sees the flip.`,
    );
  }
  const activeAfter = await loadActivePack({ cfg: { schema_pack: targetPack } as never, remote: false });
  onProgress(`[unify-types] active pack flipped: ${identityBefore} → ${activeAfter.identity}`);
  return activeAfter.identity;
}

const KEPT_BECAUSE: Record<Exclude<PageToLinkKeptReason | PageToAliasKeptReason, 'restricted'>, string> = {
  no_source: 'it does not say which page the link starts from',
  no_target: 'it does not say which page the link goes to',
  cycle: 'it links a page to itself',
  parse_failed: 'its frontmatter cannot be read',
  text_too_large: 'its text is too large to carry over',
  source_missing: 'the page its link starts from does not exist in its source',
  target_missing: 'the page its link goes to does not exist in its source',
  source_converted: 'the page its link starts from is itself of a type this upgrade replaces',
  target_converted: 'the page its link goes to is itself of a type this upgrade replaces',
  link_not_stored: 'its link was not stored',
  note_not_stored: 'its note could not be kept on the link or name that replaces it',
  still_linked: 'a saved link of this page, or another name that leads to it, would be lost',
  canonical_unreachable: 'it does not say which page it redirects to',
  canonical_missing: 'the page it redirects to does not exist in its source',
  canonical_converted: 'the page it redirects to is itself of a type this upgrade replaces',
  self_reference: 'it redirects to itself',
  alias_taken: 'the name already leads to a different page',
  page_changed: 'it changed while the job ran',
};

const KEPT_NAMED = 20;

/** The pages a phase kept, once each, without those a later rule converted. */
function keptPages<Reason extends string>(perRule: ReadonlyArray<{ unresolved: KeptPage<Reason>[] }>, replaced: ReadonlySet<string>): KeptPages<Reason> {
  const pages = [...new Map(perRule.flatMap(rule => rule.unresolved).map(page => [pageRef(page), page])).entries()].filter(([ref]) => !replaced.has(ref)).map(([, page]) => page);
  const kept = pages.filter((page): page is KeptPage<Exclude<Reason, 'restricted'>> => page.reason !== 'restricted');
  return { kept, kept_restricted: pages.length - kept.length };
}

function keptWarnings(phase: 'page_to_link' | 'page_to_alias', apply: boolean, { kept, kept_restricted }: KeptPages<PageToLinkKeptReason | PageToAliasKeptReason>, perRule: ReadonlyArray<{ from_type: string; unresolved: ReadonlyArray<{ reason: string }> }>): string[] {
  const stay = `${apply ? 'were' : 'would be'} kept, not turned into ${phase === 'page_to_link' ? 'links' : 'aliases'}`;
  const named = kept.slice(0, KEPT_NAMED).map(page => `${pageRef(page)} (${KEPT_BECAUSE[page.reason]})`).join('; ');
  const rest = kept.length > KEPT_NAMED ? `; and ${kept.length - KEPT_NAMED} more, all listed under per_phase.${phase}.kept in the job's result` : '';
  const lists = [...new Set(perRule.filter(rule => rule.unresolved.some(page => page.reason === 'restricted')).map(rule => `\`gbrain list --type ${rule.from_type} --source-id __all__ --limit 100000\``))].join(', ');
  return [
    ...(kept.length ? [`${kept.length} page(s) ${stay}: ${named}${rest}. Correct them, or create the page they need, and run the job again.`] : []),
    ...(kept_restricted ? [`${kept_restricted} page(s) that not everyone may read ${stay}. They are not named here, because others may see this result. To see them, run on the brain host: ${lists}. It lists every page of the type.`] : []),
  ];
}

/** The preview cannot show which pages a retype would move into, or out of, a type whose pages are then deleted. */
function refuseRetypeOfReplacedTypes(targetPack: string, replacedTypes: ReadonlySet<string>, retypes: ReadonlyArray<{ from_type: string; to_type: string }>): void {
  const clash = retypes.find(rule => replacedTypes.has(rule.from_type) || replacedTypes.has(rule.to_type));
  if (!clash) return;
  throw new Error(`[unify-types] target pack '${targetPack}' retypes '${clash.from_type}' to '${clash.to_type}' and also turns pages of one of these types into links or aliases; ` +
    'give the type to one kind of mapping rule. No page was changed.');
}

/**
 * Pure orchestrator for the unify-types handler. Engine is supplied via
 * OperationContext. Caller (jobs.ts wrapper) wires engine + onProgress.
 *
 * D13: at end of successful apply, flips `schema_pack` config to target_pack.
 * D17 (handled at submit/render layer): manual_only so autopilot never
 * auto-fires this.
 */
export async function runUnifyTypes(
  ctx: OperationContext,
  input: UnifyTypesInput,
): Promise<UnifyTypesResult> {
  const apply = input.apply === true;
  const sourceId = input.sourceId;
  const onProgress = input.onProgress ?? (() => {});
  const managed = await managedPersistenceEnabled(ctx.engine);
  if (managed && apply) return applyOnManagedBrain(ctx, input);
  const warnings = managed ? [MANAGED_PREVIEW_WARNING] : [];

  onProgress(`[unify-types] starting (apply=${apply}, target_pack=${input.target_pack})`);

  // 1. Preflight — load target pack
  const targetPack = await loadActivePack({
    cfg: null,
    remote: false,
    perCall: input.target_pack,
  });
  if (!targetPack.manifest.mapping_rules || targetPack.manifest.mapping_rules.length === 0) {
    throw new Error(
      `[unify-types] target pack '${input.target_pack}' has no mapping_rules; ` +
      `nothing to unify. Did you mean a different pack?`,
    );
  }

  // 2. Stats snapshot
  const statsBeforeRaw = await runStatsCore(ctx, { sourceId });
  const stats_before = {
    total_pages: statsBeforeRaw.aggregate.total_pages,
    distinct_types: statsBeforeRaw.aggregate.by_type.length,
  };
  onProgress(
    `[unify-types] pre-state: ${stats_before.total_pages} pages, ` +
    `${stats_before.distinct_types} distinct types`,
  );

  // Pack identity capture
  const activePackBefore = await loadActivePack({ cfg: null, remote: false });
  const pack_identity_before = activePackBefore.identity;

  // 3. Acquire db-lock
  let lockHandle: DbLockHandle | null = null;
  if (apply) {
    lockHandle = await tryAcquireDbLock(ctx.engine, 'gbrain-unify', 60);
    if (lockHandle === null) {
      throw new Error(
        `[unify-types] could not acquire gbrain-unify db-lock (held by another process). ` +
        `Wait for the other unify run to complete (lock TTL: 60min).`,
      );
    }
    onProgress(`[unify-types] gbrain-unify lock acquired`);
  }

  try {
    // Partition mapping_rules by kind
    const explicitRetypeRules: RetypeRule[] = [];
    let catchAllRule: {
      to_type: string;
      subtype?: string;
      subtype_field?: string;
      path_filter?: string;
      slug_filter?: string;
    } | null = null;
    const pageToLinkRules: PageToLinkRule[] = [];
    const pageToAliasRules: PageToAliasRule[] = [];
    for (const rule of targetPack.manifest.mapping_rules as PackMappingRule[]) {
      if (rule.kind === 'retype') {
        if (rule.from_type === UNKNOWN_TYPE_SENTINEL) {
          if (catchAllRule) {
            warnings.push(`Multiple catch-all retype rules declared; last one wins.`);
          }
          catchAllRule = {
            to_type: rule.to_type,
            subtype: rule.subtype,
            subtype_field: rule.subtype_field,
            // #4651: carry the disambiguation filters through — dropping
            // them silently widened the catch-all's selection to every page
            // of an unknown type (the explicit-rule path below always
            // copied them).
            path_filter: rule.path_filter,
            slug_filter: rule.slug_filter,
          };
        } else {
          explicitRetypeRules.push({
            from_type: rule.from_type,
            to_type: rule.to_type,
            subtype: rule.subtype,
            subtype_field: rule.subtype_field,
            path_filter: rule.path_filter,
            slug_filter: rule.slug_filter,
          });
        }
      } else if (rule.kind === 'page_to_link') {
        pageToLinkRules.push({
          from_type: rule.from_type,
          link_type: rule.link_type,
          source_slug_from: rule.source_slug_from,
          target_slug_from: rule.target_slug_from,
          inverse: rule.inverse,
          preserve_notes: rule.preserve_notes,
        });
      } else if (rule.kind === 'page_to_alias') {
        pageToAliasRules.push({
          from_type: rule.from_type,
          canonical_from: rule.canonical_from,
          alias_slug_from: rule.alias_slug_from,
          notes_from: rule.notes_from,
        });
      }
    }

    const replacedTypes = new Set([...pageToLinkRules, ...pageToAliasRules].map(rule => rule.from_type));
    refuseRetypeOfReplacedTypes(input.target_pack, replacedTypes,
      [...explicitRetypeRules, ...(catchAllRule ? [{ from_type: UNKNOWN_TYPE_SENTINEL, to_type: catchAllRule.to_type }] : [])]);

    // 4a. Explicit retype rules
    onProgress(`[unify-types] phase: retype-explicit (${explicitRetypeRules.length} rules)`);
    const retypeExplicit = explicitRetypeRules.length === 0
      ? { total_would_apply: 0, total_applied: 0 }
      : await runRetypeCore(ctx, { rules: explicitRetypeRules, apply, sourceId });

    // 4b. Catch-all expansion: query for distinct types NOT in pack page_types
    //     AND NOT the target of any explicit retype rule AND NOT a page_to_link
    //     or page_to_alias from_type (those are handled by their own phases).
    //     Synthesize a rule per unknown type that retypes to catchAllRule.to_type
    //     with subtype = original_type (via the ORIGINAL_TYPE_SENTINEL substitution).
    let retypeCatchAll = { synthesized_rules: 0, total_would_apply: 0, total_applied: 0 };
    if (catchAllRule) {
      const declaredTypes = new Set(targetPack.manifest.page_types.map((pt) => pt.name));
      const explicitTargets = new Set(
        explicitRetypeRules.map((r) => r.from_type),
      );
      // Also exclude page_to_link + page_to_alias source types — those pages
      // are claimed by their dedicated phases (4c + 4d). Without this, the
      // catch-all retypes them to `note` BEFORE the alias/link phases can
      // process them, breaking the migration.
      // Find distinct types in the brain not covered by any other phase.
      const where = sourceId
        ? `WHERE deleted_at IS NULL AND type IS NOT NULL AND source_id = $1`
        : `WHERE deleted_at IS NULL AND type IS NOT NULL`;
      const params = sourceId ? [sourceId] : [];
      const rows = await ctx.engine.executeRaw<{ type: string }>(
        `SELECT DISTINCT type FROM pages ${where} ORDER BY type`,
        params,
      );
      const unknownTypes = rows
        .map((r) => r.type)
        .filter((t) => !declaredTypes.has(t)
          && !explicitTargets.has(t)
          && !replacedTypes.has(t));
      onProgress(
        `[unify-types] phase: retype-catch-all (${unknownTypes.length} synthesized rules)`,
      );
      if (unknownTypes.length > 0) {
        const synthesized: RetypeRule[] = unknownTypes.map((ut) => ({
          from_type: ut,
          to_type: catchAllRule!.to_type,
          subtype_field: (catchAllRule!.subtype_field ?? 'legacy_type') as RetypeRule['subtype_field'],
          subtype: catchAllRule!.subtype === ORIGINAL_TYPE_SENTINEL
            ? ut
            : catchAllRule!.subtype,
          // #4651: runRetypeCore honors both filters for explicit rules;
          // synthesized catch-all rules must respect the same boundaries.
          path_filter: catchAllRule!.path_filter,
          slug_filter: catchAllRule!.slug_filter,
        }));
        const result = await runRetypeCore(ctx, { rules: synthesized, apply, sourceId });
        retypeCatchAll = {
          synthesized_rules: synthesized.length,
          total_would_apply: result.total_would_apply,
          total_applied: result.total_applied,
        };
      }
    }

    const replaced = new Set<string>();

    // 4c. page_to_link rules
    onProgress(`[unify-types] phase: page-to-link (${pageToLinkRules.length} rules)`);
    const pageToLink = pageToLinkRules.length === 0
      ? { per_rule: [], total_convertible: 0, total_converted: 0 }
      : await runPageToLinkCore(ctx, { rules: pageToLinkRules, apply, sourceId, replacedTypes, replaced });

    // 4d. page_to_alias rules
    onProgress(`[unify-types] phase: page-to-alias (${pageToAliasRules.length} rules)`);
    const pageToAlias = pageToAliasRules.length === 0
      ? { per_rule: [], total_convertible: 0, total_aliased: 0 }
      : await runPageToAliasCore(ctx, { rules: pageToAliasRules, apply, sourceId, replacedTypes, replaced });
    const keptLinks = keptPages(pageToLink.per_rule, replaced);
    const keptAliases = keptPages(pageToAlias.per_rule, replaced);
    warnings.push(...keptWarnings('page_to_link', apply, keptLinks, pageToLink.per_rule), ...keptWarnings('page_to_alias', apply, keptAliases, pageToAlias.per_rule),
      ...[...pageToLink.per_rule, ...pageToAlias.per_rule].filter(rule => rule.limited)
        .map(rule => `There are more '${rule.from_type}' pages than one run looks at. Correct any that were kept, then run the job again for the rest.`));

    // 5. Final sync — typing residual UNTYPED rows by path prefix.
    onProgress(`[unify-types] phase: final-sync (path-prefix typing for untyped rows)`);
    const finalSync = await runSyncCore(ctx, { apply, sourceId });

    // 6. Active-pack flip (D13). Apply path only; dry-run leaves config alone.
    let active_pack_flipped = false;
    let pack_identity_after = pack_identity_before;
    if (apply) {
      pack_identity_after = await flipActivePack(ctx, input.target_pack, warnings, onProgress, pack_identity_before);
      active_pack_flipped = true;
    }

    // 7. Verify
    const statsAfterRaw = await runStatsCore(ctx, { sourceId });
    const stats_after = {
      total_pages: statsAfterRaw.aggregate.total_pages,
      distinct_types: statsAfterRaw.aggregate.by_type.length,
    };
    const expected = targetPack.manifest.page_types.length + 5; // safety margin
    if (apply && stats_after.distinct_types > expected) {
      warnings.push(
        `Post-unify distinct types (${stats_after.distinct_types}) exceeds pack declared ` +
        `(${targetPack.manifest.page_types.length}) + safety margin (5). ` +
        `Some types may not be covered by the catch-all rule; review with ` +
        `\`gbrain schema stats\`.`,
      );
    }

    // 8. Celebration summary
    if (apply) {
      const summaryLines = [
        '',
        '═══════════════════════════════════════════════════════════',
        `  ${input.target_pack} migration complete`,
        '═══════════════════════════════════════════════════════════',
        `  Before: ${stats_before.distinct_types} distinct page types`,
        `  After:  ${stats_after.distinct_types} distinct types`,
        ``,
        `  Retyped (explicit):  ${retypeExplicit.total_applied} pages`,
        `  Retyped (catch-all): ${retypeCatchAll.total_applied} pages (${retypeCatchAll.synthesized_rules} unknown types)`,
        `  Page→link:           ${pageToLink.total_converted} converted`,
        `  Page→alias:          ${pageToAlias.total_aliased} aliased`,
        `  Final sync:          ${finalSync.total_applied} residual untyped typed`,
        `  Active pack:         ${pack_identity_after}`,
        '═══════════════════════════════════════════════════════════',
        '',
      ];
      for (const line of [...summaryLines, ...warnings.map(warning => `  Warning: ${warning}`)]) onProgress(line);
    }

    return {
      schema_version: 1,
      apply,
      target_pack: input.target_pack,
      pack_identity_before,
      pack_identity_after,
      stats_before,
      stats_after,
      per_phase: {
        retype_explicit: {
          rules: explicitRetypeRules.length,
          would_apply: retypeExplicit.total_would_apply,
          applied: retypeExplicit.total_applied,
        },
        retype_catch_all: {
          synthesized_rules: retypeCatchAll.synthesized_rules,
          would_apply: retypeCatchAll.total_would_apply,
          applied: retypeCatchAll.total_applied,
        },
        page_to_link: {
          rules: pageToLinkRules.length,
          would_convert: pageToLink.total_convertible,
          converted: pageToLink.total_converted,
          ...keptLinks,
        },
        page_to_alias: {
          rules: pageToAliasRules.length,
          would_alias: pageToAlias.total_convertible,
          aliased: pageToAlias.total_aliased,
          ...keptAliases,
        },
        final_sync: {
          total_would_apply: finalSync.total_would_apply,
          total_applied: finalSync.total_applied,
        },
      },
      active_pack_flipped,
      warnings,
    };
  } finally {
    if (lockHandle !== null) {
      try {
        await lockHandle.release();
        onProgress(`[unify-types] gbrain-unify lock released`);
      } catch (e) {
        onProgress(
          `[unify-types] WARNING: lock release failed (${(e as Error).message}); ` +
          `will release automatically via TTL.`,
        );
      }
    }
  }
}
