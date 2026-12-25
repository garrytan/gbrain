import type { BrainEngine } from '../../../core/engine.ts';
import { readSharedSkillsSourceView } from '../../../core/shared-skills/source-opt-out.ts';
import { SHARED_SKILLS_OPT_OUT_DOCS } from '../../../core/shared-skills/setup-source-policy.ts';
import type { Check } from '../../doctor.ts';
import { agentFix } from '../check-fix.ts';
import { putBackSkillsSettings, SKILL_SOURCE_KINDS, sourcesMissingSkillsSettings } from '../../../core/backup/restored-sources.ts';
import { parseSourceConfig } from '../../../core/sources-load.ts';
import { hasCapability } from '../../../core/engine-capabilities.ts';
import { isMissingSchemaObject } from '../../../core/utils.ts';

/**
 * Sources opted out of shared-skills adoption (`config.shared_skills=false`)
 * and sources the 0.53.0 migration parked because their pack exceeds an
 * inventory bound. Null when neither exists. Opting out is a choice (ok);
 * a parked source waits for the operator (warn). After a backup restore (#13602) it also names a skills source that lost
 * its settings, which `--fix` puts back, and one that holds pages: a skills source keeps bundles, not pages, so these are
 * notes saved there without naming a source. It counts them and never moves one.
 */
export async function checkSharedSkillsSources(engine: BrainEngine, opts: { fix?: boolean } = {}): Promise<Check | null> {
  try {
    const restored = await restoredSkillsCheck(engine, opts.fix === true);
    if (!hasCapability(engine, 'raw_sql')) return restored;
    const ids = (await engine.executeRaw<{ id: string }>('SELECT id FROM sources WHERE NOT archived ORDER BY id')).map(row => row.id);
    const views = await Promise.all(ids.map(id => readSharedSkillsSourceView(engine, id)));
    const optedOut = views.filter(view => view.configured === false).map(view => view.source_id);
    const parked = views.filter(view => view.parked);
    if (!optedOut.length && !parked.length) return restored;
    const details = { opted_out: optedOut, parked: parked.map(view => ({ source_id: view.source_id, limit: view.parked!.limit, parked_at: view.parked!.parked_at })), docs: SHARED_SKILLS_OPT_OUT_DOCS, ...restored?.details };
    const putBackOnly = restored?.status === 'ok' ? `${restored.message} ` : '';
    const off = `${putBackOnly}${optedOut.length ? `Opted out of shared-skills adoption (config.shared_skills=false): ${optedOut.join(', ')}; turn one back on with gbrain sources shared-skills <id> on.` : ''}`.trim();
    if (restored?.status === 'warn') return { ...restored, message: `${restored.message} ${off}${parked.length ? ` Parked by the shared-skills migration: ${parked.map(view => view.source_id).join(', ')}.` : ''}`.trim(), details };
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

async function restoredSkillsCheck(engine: BrainEngine, fix: boolean): Promise<Check | null> {
  const putBack = fix ? await putBackSkillsSettings(engine) : [];
  const missing = [...(await sourcesMissingSkillsSettings(engine)).keys()], holding: Array<{ source_id: string; pages: number }> = [];
  for (const source of hasCapability(engine, 'raw_sql') ? await engine.listAllSources() : []) {
    if (!missing.includes(source.id) && !SKILL_SOURCE_KINDS.has(parseSourceConfig(source.config).kind)) continue;
    const [row] = await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND type<>'skill' AND '/' || slug NOT LIKE '%/skills/%'", [source.id]);
    if (Number(row?.n) > 0) holding.push({ source_id: source.id, pages: Number(row!.n) });
  }
  if (!missing.length && !holding.length && !putBack.length) return null;
  const first = holding[0]?.source_id;
  const message = [
    putBack.length ? `Put back the settings of ${putBack.join(', ')}, which a backup restore had dropped.` : '',
    missing.length ? `A backup restore dropped the settings of ${missing.join(', ')}, so a note saved without naming a source can land among the skills. gbrain doctor --fix --only shared_skills_sources puts them back. Until then gbrain config set sources.default default sends such notes to default.` : '',
    first ? `${holding.map(h => `${h.source_id} (${h.pages})`).join(', ')}: skills source(s) holding pages that are not skills, such as notes saved without naming a source. List them with gbrain list --source ${first}. To have one in the default source too, check first who can read that source, then read it with gbrain get <slug> --source ${first} and save that text with gbrain put <slug> --source default. The copy has the text, but not the old page's history, the links other pages make to it (gbrain backlinks <slug> --source-id ${first}) or its links to pages that only ${first} holds. Do not delete the old page because of this check: once a deleted page is purged, after 72 hours by default, those are gone for good. Ask the user whether to keep both.` : '',
  ].filter(Boolean).join(' ');
  const details = { missing_settings: missing, holding_pages: holding, put_back: putBack };
  if (!missing.length && !holding.length) return { name: 'shared_skills_sources', status: 'ok', message, details };
  return {
    name: 'shared_skills_sources', status: 'warn', message, details,
    ...(missing.length
      ? { fix: agentFix(['gbrain', 'doctor', '--fix', '--only', 'shared_skills_sources'], 'Puts the settings back from the record the restore kept; it moves no page.', 'shared_skills_sources') }
      : { fix_unavailable_reason: 'operator_judgement' as const }),
  };
}
