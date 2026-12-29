/** What `gbrain doctor` and `gbrain engine status` say about a brain on the opt-in Rust engine. */
import { existsSync } from 'node:fs';
import type { GBrainConfig } from '../../core/config.ts';
import { OperationError } from '../../core/ops/contract.ts';
import { configuredEngine, enginePath } from '../../core/rust-next/program.ts';
import type { Check } from '../../commands/doctor.ts';
import { ask, rustNextConfig } from './client.ts';

/** Which program the brain uses. Starts and fetches nothing. */
export function engineProgramNow(config: GBrainConfig): { path: string; here: boolean; chosen: boolean } {
  const chosen = configuredEngine(config);
  const path = chosen ?? enginePath();
  return { path, here: existsSync(path), chosen: chosen !== null };
}

interface Source { trouble?: string | null; not_pushed_because?: string | null; saves_that_wait_for_a_person?: unknown }

/** The `connection` check. Starts the engine if none runs, as every other command does. */
export async function rustNextConnection(config: GBrainConfig, fast: boolean): Promise<Check> {
  const say = (status: Check['status'], message: string, more: object = {}): Check => ({ name: 'connection', status, message: `This brain is on the opt-in Rust engine. ${message}`, readiness_state: 'unknown', details: { engine: 'rust-next' }, ...more });
  try {
    const { dir } = rustNextConfig(config);
    if (fast) return say('warn', `Its folder is ${dir}. It wasn't opened (--fast).`);
    const { engine } = await ask(rustNextConfig(config), { op: 'version' }) as { engine?: { release?: string } };
    const { status } = await ask(rustNextConfig(config), { op: 'status' }) as { status: { pages_indexed: number; sources: Record<string, Source> } };
    const trouble = Object.entries(status.sources).flatMap(([name, s]) => (s.trouble ? [`${name}: ${s.trouble}`] : []));
    const which = `It answers from ${dir} with ${status.pages_indexed} pages, and its program is of release ${engine?.release || 'unknown'}${configuredEngine(config) ? ' (you chose it in rust_next_bin or GBRAIN_RUST_NEXT_BIN)' : ''}.`;
    return trouble.length ? say('warn', `${which} Git needs you: ${trouble.join('; ')}`, { readiness_state: undefined, details: { engine: 'rust-next', database_reached: true } }) : say('ok', which, { readiness_state: undefined });
  } catch (e) {
    if (!(e instanceof OperationError)) throw e;
    return say(e.code === 'rust_engine_starting' ? 'warn' : 'fail', `${e.message} ${e.suggestion ?? ''}`.trim(), { details: { engine: 'rust-next', code: e.code } });
  }
}
