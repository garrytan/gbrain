import type { RustEngine } from '../../rust-engine.ts';
import type { StoreBrain } from '../store.ts';
import { readTransactionSettings } from './transactions.ts';
export const readCurrentWriteTrust = async function readCurrentWriteTrust(this: RustEngine, brain: StoreBrain): Promise<{ tier: string | null; origin: string | null }> {
  const [tier, origin] = await readTransactionSettings.call(this, brain, ['gbrain.write_trust_tier', 'gbrain.write_origin']);
  return { tier: tier ?? null, origin: origin ?? null };
};
