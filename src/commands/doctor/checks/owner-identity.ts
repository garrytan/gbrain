/**
 * owner_identity doctor check (GST-3216): who gbrain takes the brain's owner to be. Warns when an identifier is claimed
 * by two members (it then counts for neither), when a Google source on a brain with several people is bound to no
 * member (its account is not counted), when the schema pack's person types cannot be loaded (no person page was
 * searched), or when a source's current owner entity differs from the recorded owner entity choice (read-only: never
 * writes the checkpoint; points at `gbrain facts relink --owner --move-entity`). Details carry counts, slugs and
 * kinds only; the identifiers themselves are printed by `gbrain identity` on the local CLI. Several person pages
 * carrying an owner email are not a problem: each counts as the owner and facts go to the fallback owner page.
 */
import type { BrainEngine } from '../../../core/engine.ts';
import type { Check } from '../../doctor.ts';
import { agentFix } from '../check-fix.ts';
import { connectedEngine, type DoctorContext, type DoctorEntry } from '../context.ts';
import { ownerIdentity, type OwnerEntityBasis, type OwnerIdentity } from '../../../core/identity/owner.ts';
import { listRecordedOwnerEntities, ownerEntityBasis } from '../../../core/identity/owner-entity-record.ts';
import { ownerOf } from '../../../core/facts/conversation-owner-guard.ts';

export interface OwnerEntityFlip {
  source_id: string;
  from_entity: string;
  to_entity: string;
  from_basis: OwnerEntityBasis;
  to_basis: OwnerEntityBasis;
}

async function detectOwnerEntityFlips(engine: BrainEngine, defaultIdentity: OwnerIdentity): Promise<OwnerEntityFlip[]> {
  const recorded = await listRecordedOwnerEntities(engine);
  if (!recorded.length) return [];
  const byMember = new Map<string, OwnerIdentity>([[defaultIdentity.member ?? '', defaultIdentity]]);
  const flips: OwnerEntityFlip[] = [];
  for (const rec of recorded) {
    const key = rec.member ?? '';
    let identity = byMember.get(key);
    if (!identity) {
      identity = await ownerIdentity(engine, rec.member ? { member: rec.member } : {});
      byMember.set(key, identity);
    }
    if (identity.degraded) continue;
    const current = ownerOf(identity, rec.source_id);
    if (current.entity === rec.entity_slug) continue;
    flips.push({
      source_id: rec.source_id,
      from_entity: rec.entity_slug,
      to_entity: current.entity,
      from_basis: rec.basis,
      to_basis: ownerEntityBasis(identity, rec.source_id, current.entity),
    });
  }
  return flips;
}

export async function ownerIdentityCheck(engine: BrainEngine): Promise<Check> {
  try {
    const id = await ownerIdentity(engine);
    const kinds = [...new Set(id.identifiers.map(i => i.kind))].sort();
    const shared = id.conflicts.filter(c => c.kind === 'identifier_shared').length;
    const severalPages = id.pages.length > 1;
    const unbound = id.skipped_sources.filter(s => s.reason === 'unbound_on_shared_brain').length;
    const noTypes = id.degraded === 'person_types_unavailable';
    const flips = await detectOwnerEntityFlips(engine, id);
    const details: Record<string, unknown> = {
      owner_member_set: id.member !== null, identifiers: id.identifiers.length, identifier_kinds: kinds,
      entity_basis: id.entity.basis, identifier_shared: shared, several_pages: severalPages, unbound_google_sources: unbound,
      person_types_unavailable: noTypes,
      ...(flips.length ? { owner_entity_changed: flips } : {}),
    };
    const where = `The owner page is ${id.entity.slug}.`;
    const alsoOwner = severalPages ? ` ${id.pages.length} person pages carry an owner email; each counts as the owner.` : '';
    const flipSummary = flips.map(f => `source ${f.source_id} (${f.from_entity} -> ${f.to_entity})`).join(', ');
    if (shared === 0 && unbound === 0 && !noTypes && flips.length === 0) {
      return { name: 'owner_identity', status: 'ok', details,
        message: id.identifiers.length
          ? `gbrain knows the owner by ${id.identifiers.length} identifier(s) (${kinds.join(', ')}). ${where}${alsoOwner}`
          : `No owner identifier yet: set the owner member's email (gbrain access member set <id> --email <addr>) or connect a Google source. ${where}` };
    }
    if (shared === 0 && unbound === 0 && !noTypes && flips.length > 0) {
      const first = flips[0]!;
      return {
        name: 'owner_identity',
        status: 'warn',
        details,
        message: `Owner entity changed on ${flipSummary}. ${where}${alsoOwner} Preview moving existing owner facts with gbrain facts relink --owner --move-entity --source ${first.source_id}.`,
        fix: agentFix(
          ['gbrain', 'facts', 'relink', '--owner', '--move-entity', '--source', first.source_id, '--json'],
          'Previews moving existing owner facts from the previous owner entity onto the current owner entity without changing anything.',
          'owner_identity',
        ),
      };
    }
    const problems = [
      shared ? `${shared} identifier(s) are claimed by two members and count for neither` : '',
      unbound ? `${unbound} Google source(s) are bound to no member on a brain with several people, so their accounts are not counted` : '',
      noTypes ? 'the schema pack\'s person types could not be loaded, so no person page was searched for an owner email' : '',
      flips.length ? `owner entity changed on ${flipSummary}` : '',
    ].filter(Boolean);
    return { name: 'owner_identity', status: 'warn', details,
      message: `Owner identity is ambiguous: ${problems.join('; ')}. ${where}${alsoOwner} Run gbrain identity to see each one.`,
      fix: agentFix(['gbrain', 'identity', '--json'],
        'Lists every owner identifier, the member that claims it, the pages that carry it and the sources left out, so the conflict can be resolved by hand.',
        'owner_identity') };
  } catch (error) {
    return { name: 'owner_identity', status: 'warn', message: `Owner identity could not be read: ${error instanceof Error ? error.message : String(error)}. Health is unknown.`,
      details: { health: 'unknown' }, fix_unavailable_reason: 'check_errored' };
  }
}

async function runOwnerIdentity(ctx: DoctorContext): Promise<Check[]> {
  const checks: Check[] = [];
  checks.push({ ...(await ownerIdentityCheck(connectedEngine(ctx))), name: 'owner_identity' });
  return checks;
}

export const ownerIdentityEntry: DoctorEntry = {
  name: 'owner_identity',
  emits: ['owner_identity'],
  run: runOwnerIdentity,
};
