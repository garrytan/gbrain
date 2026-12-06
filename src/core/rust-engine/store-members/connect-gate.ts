/**
 * The connect gate's persistence reads (BrainEngine hasPersistenceTable, listManagedRootBindings,
 * readGraduationGateRow, listRetiredDeactivations), answered in TypeScript from what the store keeps.
 *
 * The store keeps one brain row with its stored mode (readManagedModeRows), so every persistence table reads as present.
 * A gate acts on the worktree bindings a claim keeps and on the committed writer deactivations; there is no graduation
 * custody row (no graduation targets this engine).
 * `listManagedRootBindings` lists this host's bound sources and the sources with a local path, as PGLite's UNION does.
 *
 * What each member answers and why: rust/docs/store/journal.md ("TypeScript journal members").
 */
import type { GraduationGateRow } from '../../engine-sql/connect-gate.ts';
import type { StoreMember } from './common.ts';

/** No graduation targets or leaves this engine, so there is no custody row. */
export const readGraduationGateRow: StoreMember<[opts?: { withRunSetting?: boolean }], GraduationGateRow | null> = async () => null;
