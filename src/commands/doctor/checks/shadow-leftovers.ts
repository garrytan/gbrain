/**
 * `shadow_leftovers`: triggers and side tables that Rust engine shadow mode left in a Postgres brain although shadow mode is off
 * here. They keep noting writers and, with the write capture, keep copying old page text into `engine_shadow_row_images`, which
 * nothing trims once no shadow runs. Reads the catalog only (src/core/shadow-leftovers.ts) and never removes anything: another
 * machine may be running shadow mode on the same database, so the person decides to run `gbrain engine shadow stop`.
 */
import type { Check } from '../../doctor.ts';
import { loadConfig } from '../../../core/config.ts';
import { readShadowLeftovers, type ShadowLeftovers } from '../../../core/shadow-leftovers.ts';
import type { EngineConfig } from '../../../core/types.ts';
import { shadowStateFor } from '../../../shadow/state.ts';
import { checkError, infoCheck } from '../check-fix.ts';
import { connectedEngine, type DoctorContext, type DoctorEntry } from '../context.ts';

const DOCS = 'docs/guides/troubleshooting.md#shadow-leftovers';

/** The verdict on what the catalog holds. `on` is whether shadow mode is on for this brain on this machine. */
export function shadowLeftoversVerdict(left: ShadowLeftovers, on: boolean): Omit<Check, 'name'> {
  const capture = left.capture_triggers > 0 || left.capture_function || left.capture_objects.length > 0;
  if (!capture && left.writer_hook_tables === 0) return { status: 'ok', message: 'No shadow mode triggers or side tables in this database' };
  if (on) return { status: 'ok', message: 'Shadow mode is on for this brain, so its triggers and side tables are in use' };
  const found = [
    left.writer_hook_tables > 0 ? `writer triggers on ${left.writer_hook_tables} table(s)` : '',
    left.capture_triggers > 0 ? `${left.capture_triggers} write capture trigger(s)` : '',
    left.capture_objects.length > 0 ? `side tables ${left.capture_objects.join(', ')}` : '',
    left.capture_triggers === 0 && left.capture_function ? 'the capture function' : '',
  ].filter(Boolean).join('; ');
  const growing = left.capture_triggers > 0 ? ' Every page save still copies the old text into engine_shadow_row_images, and nothing trims it.' : '';
  return {
    status: 'warn',
    message: `Shadow mode is off here, but this database still has ${found}.${growing} If no other machine runs shadow mode on this database, remove them with gbrain engine shadow stop; it changes no page. See ${DOCS}.`,
    fix_unavailable_reason: 'no_safe_automatic_fix',
    details: { ...left, docs: DOCS },
  };
}

async function runShadowLeftovers(ctx: DoctorContext): Promise<Check[]> {
  const engine = connectedEngine(ctx);
  const checks: Check[] = [];
  if (engine.kind !== 'postgres') {
    checks.push(infoCheck('shadow_leftovers', 'Not applicable: shadow mode adds triggers to Postgres brains only.', 'not_applicable'));
    return checks;
  }
  ctx.progress.heartbeat('shadow_leftovers');
  try {
    const config = loadConfig() as EngineConfig | null;
    checks.push({ name: 'shadow_leftovers', ...shadowLeftoversVerdict(await readShadowLeftovers(engine), !!config && !!shadowStateFor(config)) });
  } catch (e) {
    checks.push(checkError('shadow_leftovers', 'look for shadow mode leftovers', e));
  }
  return checks;
}

export const shadowLeftoversEntry: DoctorEntry = { name: 'shadow_leftovers', emits: ['shadow_leftovers'], run: runShadowLeftovers };
