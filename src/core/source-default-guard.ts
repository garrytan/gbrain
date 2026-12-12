import type { BrainEngine } from './engine.ts';
import { readSourceRowForShare } from './engine-sql/source-archive.ts';
import { opError } from './ops/contract.ts';
import { fetchSource } from './sources-load.ts';

export async function readSourceRowSafe(engine: BrainEngine, id: string) {
  return typeof engine.readSourceRow === 'function' ? await engine.readSourceRow(id) : await fetchSource(engine, id);
}

export async function readConfiguredDefaultSource(engine: BrainEngine): Promise<string | null> {
  return typeof engine.getConfig === 'function' ? await engine.getConfig('sources.default') : null;
}

function throwInactiveSourceSelection(
  id: string, row: { id: string; archived?: boolean } | null, opts: { target: 'default' | 'attach'; current?: string | null },
): never {
  const isDefault = opts.target === 'default';
  const unchanged = `${isDefault ? 'The current default (sources.default)' : 'The current .gbrain-source pin'} is unchanged${opts.current ? ` ("${opts.current}")` : ''}.`;
  const restore = row ? ` To use this source again, explicitly run gbrain sources restore ${id} first.` : '';
  const argv = ['gbrain', 'sources', 'list', '--json'];
  throw opError(row ? 'archived_source_default' : 'unknown_source',
    `Source "${id}" is ${row ? 'archived' : 'not registered'}. ${unchanged}${restore}`,
    `Run gbrain sources list --json and choose a verified active source.${restore}`, {
      fix: { argv, consent: [], actor: 'agent', requires_exclusive: false, why: 'Lists sources and their archived status without changing the selection.', verify: { argv } },
    });
}

export async function assertActiveSourceForSelection(
  engine: BrainEngine, id: string, opts: { target: 'default' | 'attach'; existingPin?: string | null },
): Promise<void> {
  const row = await readSourceRowSafe(engine, id);
  if (row && row.archived !== true) return;
  const current = opts.target === 'default' ? await readConfiguredDefaultSource(engine) : opts.existingPin;
  throwInactiveSourceSelection(id, row, { target: opts.target, current });
}

function supportsForShareLock(engine: BrainEngine): boolean {
  if (typeof engine.transaction !== 'function' || typeof engine.executeRaw !== 'function') return false;
  const kind = engine.kind;
  switch (kind) {
    case 'postgres':
    case 'pglite': return true;
    case 'rust': return false;
    default: { const unreachable: never = kind; return unreachable; }
  }
}

export async function setDefaultSourceSafely(engine: BrainEngine, id: string): Promise<void> {
  if (!supportsForShareLock(engine)) {
    await assertActiveSourceForSelection(engine, id, { target: 'default' });
    await engine.setConfig('sources.default', id);
    return;
  }
  await engine.transaction(async tx => {
    const row = typeof tx.executeRaw === 'function' ? await readSourceRowForShare(tx, id) : await readSourceRowSafe(tx, id);
    if (!row || row.archived === true) {
      const current = await readConfiguredDefaultSource(tx);
      throwInactiveSourceSelection(id, row, { target: 'default', current });
    }
    await tx.setConfig('sources.default', id);
  });
}

export function activeDefaultArchivedWarning(archivedId: string, activeDefault: string | null) {
  if (activeDefault !== archivedId) return null;
  const message = `sources.default still points at archived source "${archivedId}". Unqualified calls will fail until you choose a verified active source. `
    + 'Nothing was automatically restored or redirected. Run gbrain sources list --json, then gbrain sources default <active-id> and verify with gbrain sources current --json.';
  return { code: 'active_default_archived', kind: 'safety', source_id: archivedId, message, why: message };
}
