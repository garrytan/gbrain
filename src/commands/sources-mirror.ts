/**
 * `gbrain sources mirror-readonly <id>` / `gbrain sources mirror-writable <id>`
 * (#5409): set `sources.config.mirror_read_only`, the per-source read-only
 * mirror flag (default false). While it is true, managed publication never
 * writes a file into the source's checkout: sync imports canonical metadata
 * database-only and page writes are stored database-only, so a mirror kept
 * current by `git pull --ff-only` never gains local modifications.
 * Follows `federate` / `unfederate`. `--dry-run` prints the change and writes
 * nothing (#7086), as `sources remove --dry-run` does.
 */
import type { BrainEngine } from '../core/engine.ts';
import { normalizeSourceConfig, parseSourceConfig } from '../core/sources-load.ts';

export async function runMirrorMode(engine: BrainEngine, args: string[], readOnly: boolean): Promise<void> {
  const id = args[0];
  if (!id || id.startsWith('-')) {
    console.error(`Usage: gbrain sources ${readOnly ? 'mirror-readonly' : 'mirror-writable'} <id> [--dry-run]`);
    process.exit(2);
  }
  const [src] = await engine.executeRaw<{ config: unknown }>('SELECT config FROM sources WHERE id=$1', [id]);
  if (!src) {
    console.error(`Source "${id}" not found. List sources with: gbrain sources list`);
    process.exit(4);
  }
  const config = parseSourceConfig(src.config);
  if (args.includes('--dry-run')) {
    const current = config.mirror_read_only === true;
    console.log(current === readOnly
      ? `Source "${id}" is already ${readOnly ? 'a read-only mirror' : 'writable'}; nothing would change.`
      : `Source "${id}" would become ${readOnly ? 'a read-only mirror (mirror_read_only: false -> true)' : 'writable (mirror_read_only: true -> false)'}.`);
    console.log('(dry-run; no side effects)');
    return;
  }
  if (readOnly) config.mirror_read_only = true;
  else delete config.mirror_read_only;
  await engine.executeRaw('UPDATE sources SET config = $1::text::jsonb WHERE id = $2', [JSON.stringify(normalizeSourceConfig(config)), id]);
  console.log(readOnly
    ? `Source "${id}" is now a read-only mirror: managed sync and page writes never write files into its checkout; canonical metadata stays in the database.`
    : `Source "${id}" is writable again: managed sync and page writes publish canonical files into its checkout.`);
  if (!readOnly) return;
  const { getWorktreeBinding } = await import('../core/persistence/ownership.ts');
  const { existingHostIdFor } = await import('../core/persistence/identity.ts');
  const hostId = existingHostIdFor(engine);
  const binding = hostId ? await getWorktreeBinding(engine, id, hostId) : null;
  if (!binding || binding.owner_host_id !== hostId) return;
  const { gitWorkEnded, GIT_WORK_RUNNING } = await import('../core/persistence/git-durability-administration.ts');
  if (!await gitWorkEnded(engine, binding)) console.log(GIT_WORK_RUNNING);
}
