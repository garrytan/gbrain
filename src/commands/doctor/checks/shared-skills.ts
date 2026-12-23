import type { BrainEngine } from '../../../core/engine.ts';
import { readSharedSkillsSourceView } from '../../../core/shared-skills/source-opt-out.ts';
import { SHARED_SKILLS_OPT_OUT_DOCS } from '../../../core/shared-skills/setup-source-policy.ts';
import type { Check } from '../../doctor.ts';
import { agentFix } from '../check-fix.ts';
import { SKILL_SOURCE_KINDS, skillsKindLostOnRestore } from '../../../core/backup/restored-sources.ts';
import { parseSourceConfig } from '../../../core/sources-load.ts';
import { isMissingSchemaObject } from '../../../core/utils.ts';

/**
 * Sources opted out of shared-skills adoption (`config.shared_skills=false`)
 * and sources the 0.53.0 migration parked because their pack exceeds an
 * inventory bound. Null when neither exists. Opting out is a choice (ok);
 * a parked source waits for the operator (warn). After a backup restore (#13602) it also names a skills source that lost
 * its kind, and one that holds pages: a skills source keeps bundles, not pages, so these are notes saved there without
 * naming a source. It counts them and never moves one.
 */
export async function checkSharedSkillsSources(engine: BrainEngine): Promise<Check | null> {
  try {
    const ids = (await engine.executeRaw<{ id: string }>('SELECT id FROM sources WHERE NOT archived ORDER BY id')).map(row => row.id);
    const views = await Promise.all(ids.map(id => readSharedSkillsSourceView(engine, id)));
    const optedOut = views.filter(view => view.configured === false).map(view => view.source_id);
    const parked = views.filter(view => view.parked);
    const restored = await restoredSkillsCheck(engine);
    if (!optedOut.length && !parked.length) return restored;
    const details = { opted_out: optedOut, parked: parked.map(view => ({ source_id: view.source_id, limit: view.parked!.limit, parked_at: view.parked!.parked_at })), docs: SHARED_SKILLS_OPT_OUT_DOCS };
    const off = optedOut.length ? `Opted out of shared-skills adoption (config.shared_skills=false): ${optedOut.join(', ')}; turn one back on with gbrain sources shared-skills <id> on.` : '';
    if (restored) return { ...restored, message: `${restored.message} ${off}${parked.length ? ` Parked by the shared-skills migration: ${parked.map(view => view.source_id).join(', ')}.` : ''}`.trim(), details: { ...details, ...restored.details } };
    if (!parked.length) return { name: 'shared_skills_sources', status: 'ok', message: off, details };
    return {
      name: 'shared_skills_sources', status: 'warn', details,
      message: `${parked.length} source(s) parked by the shared-skills migration because the pack exceeds an inventory bound: `
        + `${parked.map(view => `${view.source_id} (${view.parked!.limit})`).join(', ')}. The migration completes and skips them until the bound is raised, the source opts out, or it is released. ${off}`.trim(),
      fix: agentFix(['gbrain', 'sources', 'shared-skills', parked[0]!.source_id, 'status', '--json'],
        'Shows the parked bound and the three ways to resume (raise the bound, opt out, or shrink and release); it changes nothing.', 'shared_skills_sources', { docs: SHARED_SKILLS_OPT_OUT_DOCS }),
    };
  } catch (error) {
    if (isMissingSchemaObject(error, 'column', ['archived', 'incarnation'])) return null;
    return { name: 'shared_skills_sources', status: 'warn', fix_unavailable_reason: 'check_errored',
      message: `Shared-skills source settings could not be read: ${error instanceof Error ? error.message : String(error)}. Health is unknown.` };
  }
}

async function restoredSkillsCheck(engine: BrainEngine): Promise<Check | null> {
  const unmarked: string[] = [], holding: Array<{ source_id: string; pages: number }> = [];
  const routed = await engine.getConfig('sources.default');
  for (const source of await engine.listAllSources()) {
    const lost = await skillsKindLostOnRestore(engine, source.id, source.config);
    if (!lost && !SKILL_SOURCE_KINDS.has(parseSourceConfig(source.config).kind)) continue;
    if (lost && !routed) unmarked.push(source.id);
    const [row] = await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND type<>'skill' AND '/' || slug NOT LIKE '%/skills/%'", [source.id]);
    if (Number(row?.n) > 0) holding.push({ source_id: source.id, pages: Number(row!.n) });
  }
  if (!unmarked.length && !holding.length) return null;
  const first = holding[0]?.source_id;
  const message = [
    unmarked.length ? `A backup restore dropped the mark that makes ${unmarked.join(', ')} a skills source, so a note saved without naming a source can land there. gbrain config set sources.default default keeps such notes in default; gbrain post-upgrade puts the mark back.` : '',
    first ? `${holding.map(h => `${h.source_id} (${h.pages})`).join(', ')}: skills source(s) holding pages that are not skills, such as notes saved without naming a source. List them with gbrain list --source ${first}. To move one, save it with gbrain get <slug> --source ${first} > note.md and gbrain put <slug> --source default < note.md, check it with gbrain get <slug> --source default, then remove the old one with gbrain delete <slug> --source ${first} --force.` : '',
  ].filter(Boolean).join(' ');
  return {
    name: 'shared_skills_sources', status: 'warn', message, details: { unmarked, holding_pages: holding },
    ...(unmarked.length
      ? { fix: agentFix(['gbrain', 'config', 'set', 'sources.default', 'default'], 'Notes saved without naming a source go to default, never to a skills source; it moves no page.', 'shared_skills_sources') }
      : { fix_unavailable_reason: 'operator_judgement' as const }),
  };
}
