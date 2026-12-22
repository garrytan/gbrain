/**
 * #13375: which sources a person claimed for managed writing before activating it (`gbrain sources writer claim`), as a
 * JSON list of source incarnations. The claim a save makes by itself is not listed: classic sync runs under it
 * (claimed-sync.ts), while a listed claim keeps refusing. Deactivation, which releases every claim, clears the list.
 */
import type { BrainEngine } from '../engine.ts';

export const DELIBERATE_CLAIMS_KEY = 'persistence.deliberate_claims';

export function parseDeliberateClaims(value: string | null | undefined): string[] {
  try {
    const parsed: unknown = JSON.parse(value ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
  } catch { return []; }
}

export async function recordDeliberateClaim(tx: Pick<BrainEngine, 'getConfig' | 'setConfig'>, incarnation: string): Promise<void> {
  const listed = parseDeliberateClaims(await tx.getConfig(DELIBERATE_CLAIMS_KEY));
  if (!listed.includes(incarnation)) await tx.setConfig(DELIBERATE_CLAIMS_KEY, JSON.stringify([...listed, incarnation]));
}
