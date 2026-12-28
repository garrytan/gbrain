/**
 * `behavior_changes` doctor check: the one-time `behavior_changes` safety
 * notice, readable again (src/core/behavior-change-notice.ts): every change
 * newer than the brain's baseline, whatever the notice already showed,
 * labeled with the release that introduced it. Read-only: it
 * neither records the brain's baseline nor writes a shown marker, so the
 * notice itself is still delivered once per channel. Always `ok`: the changes
 * are on by design and the fix is the optional chain-removal guidance.
 */
import type { BrainEngine } from '../../../core/engine.ts';
import { loadConfig, type GBrainConfig } from '../../../core/config.ts';
import {
  BEHAVIOR_NOTICE_SINCE,
  behaviorBrainKey,
  behaviorChangesNotice,
  behaviorNoticeShown,
  brainBaseline,
  chainDisclosure,
  currentBrainId,
} from '../../../core/behavior-change-notice.ts';
import { retiredFeaturesNotice } from '../../../core/retired-feature-warnings.ts';
import { detectActiveRetiredFeatures } from '../../../cli/retired-feature-warnings-delivery.ts';
import type { Check } from '../../doctor.ts';
import { checkError } from '../check-fix.ts';
import { connectedEngine, type DoctorContext, type DoctorEntry } from '../context.ts';


export async function checkBehaviorChanges(engine: BrainEngine | null, opts: { cfg?: GBrainConfig | null; brainKey?: string } = {}): Promise<Check> {
  try {
    let cfg = opts.cfg;
    if (cfg === undefined) { try { cfg = loadConfig(); } catch { cfg = null; } }
    const brainKey = opts.brainKey ?? behaviorBrainKey(cfg, await currentBrainId());
    const baseline = await brainBaseline(engine, brainKey, { persist: false });
    const [notice, activeRetired] = await Promise.all([
      Promise.resolve(behaviorChangesNotice(await chainDisclosure(engine, cfg), { after: baseline })),
      detectActiveRetiredFeatures(engine, { cfg }),
    ]);
    const retiredNotice = retiredFeaturesNotice(activeRetired, { remote: false });
    if (!notice && !retiredNotice) {
      return { name: 'behavior_changes', status: 'ok', message: `Nothing to disclose: this brain is a fresh install at v${baseline}, after every disclosed behavior change, so the one-time behavior-change notice does not apply.` };
    }
    const message = [notice?.why, retiredNotice?.why].filter(Boolean).join(' ');
    const fix = notice?.fix ?? retiredNotice?.fix;
    return {
      name: 'behavior_changes',
      status: retiredNotice ? 'warn' : 'ok',
      message,
      ...(fix ? { fix } : {}),
      details: {
        since: BEHAVIOR_NOTICE_SINCE,
        baseline,
        shown: { cli: behaviorNoticeShown(brainKey, 'cli'), stdio: behaviorNoticeShown(brainKey, 'stdio') },
        ...(activeRetired.length > 0 ? { retired_features: activeRetired.map(a => ({ id: a.id, setting: a.setting, state: a.state, clear: a.clearCommand })) } : {}),
      },
    };
  } catch (e) {
    return checkError('behavior_changes', 'read the behavior-change disclosure', e);
  }
}

async function runBehaviorChanges(ctx: DoctorContext): Promise<Check[]> {
  const checks: Check[] = [];
  checks.push(await checkBehaviorChanges(connectedEngine(ctx)));
  return checks;
}

export const behaviorChangesEntry: DoctorEntry = {
  name: 'behavior_changes',
  emits: ['behavior_changes'],
  run: runBehaviorChanges,
};
