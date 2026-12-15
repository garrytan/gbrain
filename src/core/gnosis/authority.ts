import type { BrainEngine } from '../engine.ts';
import { resolvePackPhaseGate } from '../cycle/pack-phase-gate.ts';
import { sourceAtomPolicySkip } from '../cycle/source-atom-policy.ts';
import { guestSourceSkip } from '../guests/derived.ts';
import { isStorageManifestSource } from '../storage-manifest/door.ts';
import { maintenancePreflight } from '../persistence/prepared-maintenance.ts';
import { getWorktreeBinding } from '../persistence/ownership.ts';
import { digest } from '../persistence/digest.ts';
import { opError } from '../ops/contract.ts';
import { Hold } from './editor.ts';

export function refuse(): never {
  throw opError('permission_denied', 'This private decision is not available.', 'A current local review is required.');
}

export function isSupportedGnosisEngine(kind: BrainEngine['kind']): boolean {
  switch (kind) {
    case 'pglite':
    case 'postgres':
      return true;
    case 'rust':
      return false;
    default: {
      const unreachable: never = kind;
      return unreachable;
    }
  }
}

export async function owner(engine: BrainEngine, source: string) {
  if (process.env.GBRAIN_ENFORCED_MEMBER !== undefined) refuse();
  if (!isSupportedGnosisEngine(engine.kind)) throw new Hold('unsupported');
  const authority = await maintenancePreflight(engine, source);
  const writer = authority?.writer;
  if (!authority || !writer || writer.remote !== false || writer.principal.kind !== 'local_cli' ||
      writer.delegated || writer.restrictedNamespace || writer.slugPrefixes || writer.operations ||
      (!authority.binding && writer.databaseOnlyReason !== 'no_repo_configured')) refuse();
  const [store] = await engine.executeRaw(`SELECT to_regclass('gnosis_profiles') AS installed`);
  if (!store?.installed) throw new Hold('unsupported');
  return authority;
}

export function bindingPin(binding: Awaited<ReturnType<typeof getWorktreeBinding>>) {
  return digest(binding ? [binding.worktree_id, String(binding.owner_epoch), String(binding.topology_generation)] : ['database_only']);
}

export async function checkSource(engine: BrainEngine, source: string) {
  const gate = await resolvePackPhaseGate(engine, 'extract_atoms', source);
  if (!gate.declared || gate.consent_required || await sourceAtomPolicySkip(engine, source) ||
      await guestSourceSkip(engine, 'extract_atoms', source) || await isStorageManifestSource(engine, source)) {
    throw new Hold('ineligible');
  }
}

export const primaryPage = `p.deleted_at IS NULL AND p.page_kind='markdown' AND p.compiled_truth IS NOT NULL
  AND p.body_storage='inline' AND p.withheld_source_path IS NULL AND p.page_readers IS NULL
  AND COALESCE(cardinality(p.folder_rule_ids),0)=0
  AND p.type IN ('meeting','article','note','book')
  AND p.slug !~ '^(atoms|concepts|synthesis|syntheses|generated)/'
  AND NOT (p.frontmatter ?| ARRAY['dream_generated','raw','generated_by','derived_from','quarantined'])
  AND COALESCE(p.frontmatter->>'imported_from','')<>'markdown-greenfield'
  AND NOT EXISTS (SELECT 1 FROM derived_generation_items i JOIN derived_generations g ON g.id=i.generation_id
    WHERE g.source_id=p.source_id AND i.item_key=p.slug)
  AND NOT EXISTS (SELECT 1 FROM owner_only_marks m WHERE m.row_table='pages' AND m.row_id=p.id::text)
  AND NOT EXISTS (SELECT 1 FROM write_gate_receipts r WHERE r.target_table='pages' AND r.verdict='quarantine'
    AND r.source_id=p.source_id AND r.target_id IN (p.slug,p.id::text) AND r.content_hash=p.content_hash)`;

export const classicBusy = `EXISTS (SELECT 1 FROM minion_jobs j WHERE j.status IN ('waiting','active','delayed','paused','waiting-children')
    AND COALESCE(j.data->>'sourceId',j.data->>'source_id','default')=s.id
    AND (j.name='extract-atoms-drain' OR (j.name IN ('autopilot-cycle','cycle')
      AND (j.data->'phases' IS NULL OR jsonb_typeof(j.data->'phases')<>'array' OR j.data->'phases' ? 'extract_atoms'))))
  OR EXISTS (SELECT 1 FROM model_batch_items b WHERE b.phase='extract_atoms' AND b.source_id=s.id
    AND b.state NOT IN ('applied','failed','cancelled','expired','discarded','superseded'))
  OR EXISTS (SELECT 1 FROM persistence_requests r WHERE r.source_incarnation=s.incarnation
    AND r.state IN ('queued','deferred','running','recovering') AND r.intent->>'kind' LIKE 'managed_atom_%')`;
