/**
 * `shadow_leftovers`: what shadow mode of the retired first Rust engine left behind. In a Postgres brain that is triggers and side
 * tables: they keep noting writers and, with the write capture, keep copying old page text into `engine_shadow_row_images`, which
 * nothing trims. On this machine it is a copy of the brain under `<gbrain home>/shadow/`, which a purge does not reach. Reads the
 * catalog (src/core/shadow-leftovers.ts) and one directory listing (src/commands/shadow-home.ts) and never removes anything: another
 * machine on an older release may still run shadow mode on the same database, so the person decides to run
 * `gbrain engine shadow stop`.
 */
import type { Check } from '../../doctor.ts';
import { shadowFolders } from '../../shadow-home.ts';
import { readShadowLeftovers, type ShadowLeftovers } from '../../../core/shadow-leftovers.ts';
import { checkError } from '../check-fix.ts';
import { connectedEngine, type DoctorContext, type DoctorEntry } from '../context.ts';

const DOCS = 'docs/guides/troubleshooting.md#shadow-leftovers';

/** The verdict on what the database (null: not a Postgres brain) and this machine hold. `folders` are names under `<gbrain home>/shadow/`. */
export function shadowLeftoversVerdict(left: ShadowLeftovers | null, folders: string[]): Omit<Check, 'name'> {
  const found = left ? [
    left.writer_hook_tables > 0 ? `writer triggers on ${left.writer_hook_tables} table(s)` : '',
    left.capture_triggers > 0 ? `${left.capture_triggers} write capture trigger(s)` : '',
    left.capture_objects.length > 0 ? `side tables ${left.capture_objects.join(', ')}` : '',
    left.capture_triggers === 0 && left.capture_function ? 'the capture function' : '',
  ].filter(Boolean) : [];
  if (found.length === 0 && folders.length === 0) return { status: 'ok', message: 'Nothing left of shadow mode here' };
  const parts = ['Shadow mode is retired.'];
  if (found.length > 0) {
    parts.push(`This database still has ${found.join('; ')}.`);
    if (left!.capture_triggers > 0) parts.push('Every page save still copies the old text into engine_shadow_row_images, and nothing trims it.');
    parts.push('If no other machine on an older gbrain runs shadow mode on this database, remove them with gbrain engine shadow stop; it changes no page.');
  }
  if (folders.length > 0) {
    parts.push(`<gbrain home>/shadow/ still holds a copy of page text that a purge does not reach (${folders.join(', ')}). gbrain engine shadow stop --delete removes this brain's copy; delete a copy of a brain this machine no longer uses by hand.`);
  }
  return { status: 'warn', message: `${parts.join(' ')} See ${DOCS}.`, fix_unavailable_reason: 'no_safe_automatic_fix', details: { ...left, folders, docs: DOCS } };
}

async function runShadowLeftovers(ctx: DoctorContext): Promise<Check[]> {
  const engine = connectedEngine(ctx);
  ctx.progress.heartbeat('shadow_leftovers');
  const checks: Check[] = [];
  try {
    const left = engine.kind === 'postgres' ? await readShadowLeftovers(engine) : null;
    checks.push({ name: 'shadow_leftovers', ...shadowLeftoversVerdict(left, shadowFolders()) });
  } catch (e) {
    checks.push(checkError('shadow_leftovers', 'look for shadow mode leftovers', e));
  }
  return checks;
}

export const shadowLeftoversEntry: DoctorEntry = { name: 'shadow_leftovers', emits: ['shadow_leftovers'], run: runShadowLeftovers };
