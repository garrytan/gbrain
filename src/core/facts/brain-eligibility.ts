/** Whether a private owner correction may be saved and shown on this brain: only when nobody but its owner uses it. Fails closed. */
import type { BrainEngine } from '../engine.ts';
import { brainShared } from '../access/serves.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { OWNER_MEMBER_KEY, SERVES_DERIVED_KEY, SERVES_KEY, servesPolicyFrom } from '../search/private-visibility.ts';
import { classifyBrainAudience } from './writeback-audience.ts';

export type TenancyCheckDiagnostic = 'non_personal_brain_private_ceiling_blocked' | 'personal_tenancy_lookup_failed';

export type BrainEligibility =
  | { eligible: true }
  | { eligible: false; diagnostic: TenancyCheckDiagnostic; reason: string; why: string };

/** Whether this brain has one owner and no one else a private correction could reach, and if not, what says so. */
export async function personalBrainEligibility(engine: BrainEngine): Promise<BrainEligibility> {
  // Typed config reads only (zero executeRaw); fileCfg=null ignores an ambient host config.json.
  const no = (reason: string, why: string, diagnostic: TenancyCheckDiagnostic = 'non_personal_brain_private_ceiling_blocked'): BrainEligibility => ({ eligible: false, diagnostic, reason, why });
  try {
    const [explicitServes, derivedServes, shared, declaredAudience, owner, classified] = await Promise.all([
      engine.getConfig(SERVES_KEY),
      engine.getConfig(SERVES_DERIVED_KEY),
      brainShared(engine),
      engine.getConfig('brain.audience'),
      engine.getConfig(OWNER_MEMBER_KEY),
      classifyBrainAudience(engine, null),
    ]);
    const serves = servesPolicyFrom({
      [SERVES_KEY]: explicitServes ?? undefined,
      [SERVES_DERIVED_KEY]: derivedServes ?? undefined,
    });
    const audNorm = declaredAudience?.trim().toLowerCase() ?? '';
    if (serves.several) {
      return serves.from === 'config' ? no('serves_several', 'access.serves is set to several') : no('several_members', 'two or more people are enabled as members');
    }
    if (shared) {
      return owner?.trim() ? no('other_member', 'someone other than the owner is a member or holds a live access token')
        : no('owner_not_named', 'it has a member but no owner is named, so that member may not be the owner');
    }
    if (audNorm !== '' && audNorm !== 'personal') return no('audience_declared', 'brain.audience is not set to personal');
    if (classified.audience === 'shared') return no('shared_use', 'several different clients used it in the last 30 days, so it looks shared, and brain.audience is not set');
    if (classified.audience !== 'personal' || classified.unproven) return no('unproven', 'gbrain could not read who uses it', 'personal_tenancy_lookup_failed');
    return { eligible: true };
  } catch (err) { // silent-read-ok: fail closed to not eligible when a tenancy read errors
    rethrowCapabilityRefusal(err);
    return no('unproven', 'gbrain could not read who uses it', 'personal_tenancy_lookup_failed');
  }
}
