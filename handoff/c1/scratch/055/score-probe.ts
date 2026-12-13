import { readFileSync } from 'node:fs';
import { computeDoctorReport, type Check } from '/code/garrytan/gbrain/src/commands/doctor.ts';
import { alertExitCode } from '/code/garrytan/gbrain/src/commands/doctor/alert.ts';
import { PAGE_CHECK_NAMES, categorizeCheck } from '/code/garrytan/gbrain/src/core/doctor-categories.ts';
import { READ_MEMBERS, WRITE_MEMBERS, SELF_ADMITTED_MEMBERS } from '/code/garrytan/gbrain/src/core/rust-engine/member-access.ts';
import { STORE_MEMBERS } from '/code/garrytan/gbrain/src/core/rust-engine/store-members/index.ts';
import { RUST_ENGINE_MEMBERS } from '/code/garrytan/gbrain/src/core/rust-engine/members.ts';
const names = 'legacy_job_authority legacy_token_grant_shape unscoped_multi_user_token git_convergence checkout_lagging foreign_writers memory_proposals_pending rules_regression auto_chronicle wakeshift write_gate_hold_ambiguous skill_conformance memorable_relay_health cross_modal_modality_backfill unattended_maintenance image_assets local_edit_adoptions'.split(' ');
const entries = (k: string) => readFileSync(`/var/tmp/c1/054/raw/${k}-sync-inventory.entries.jsonl`, 'utf8').trim().split('\n').map(s => JSON.parse(s));
const pg = entries('pglite'); const rust = entries('rust');
const warning = (name: string): Check => ({ name, status: 'warn', message: 'Evidence unavailable (engine_capability_missing); unknown, not zero.', fix_unavailable_reason: 'check_errored', details: { health: 'unknown', count: 'unknown', reason: 'engine_capability_missing', docs: 'rust/README.md#named-limits' } });
function result(label: string, checks: Check[]) {
  const report = computeDoctorReport(checks, { run: { tier: 'standard', startedAt: Date.now(), budgetMs: null }, alertRan: PAGE_CHECK_NAMES });
  return { label, check_count: checks.length, status: report.status, health_score: report.health_score, brain_checks_score: report.brain_checks_score,
    category_scores: report.category_scores, unknown_count: report.unknown_count ?? 0, unknown_scores: report.unknown_scores ?? [], complete: report.complete,
    unknown_sections: report.unknown_sections, priority_counts: report.priority_counts,
    ordinary_exit_by_source_rule: report.status === 'unhealthy' || checks.some(c => c.name === 'engine_db_checks') ? 1 : 0,
    alert_level: report.alert?.level, alert_exit: alertExitCode(report.alert!.level), alert_unknown: report.alert?.unknown.map(x=>x.check) };
}
const touchedPg = pg.filter(d => names.includes(d.name)).flatMap(d => d.checks ?? []);
const nonDbSiblings = touchedPg.filter((c: Check) => ['skill_conformance','skill_brain_first','skills_manifest_integrity','skill_currency','memorable_relay_health','ocr_health','unified_multimodal_coverage'].includes(c.name));
// Scope-conservative projection: one warning for each target entry, except real non-DB sibling checks kept,
// credential three diagnostics, Git root four/two diagnostics and Chronicle affected data only.
const warnNames = ['legacy_job_authority','legacy_token_grant_shape','legacy_token_grant_drift','legacy_token_null_scope','unscoped_multi_user_token',
'git_convergence','tracked_ownership_marker','foreign_writers','memory_proposals_pending','auto_chronicle','chronicle_duplicate_events','wakeshift',
'write_gate_hold_ambiguous','skill_preconditions','memory_writeback','cross_modal_modality_backfill','unattended_maintenance','image_assets','local_edit_adoptions'];
// Recommended two a-routes: checkout emits none on fresh empty roots; rules returns real ok.
const realPreserved = touchedPg.filter((c: Check)=>['chronicle_config_invalid','auto_chronicle_default_on','rules_regression'].includes(c.name));
const proposed = [...nonDbSiblings, ...realPreserved, ...warnNames.map(warning)];
const pgAll = pg.flatMap(d=>d.checks??[]);
const rustAll = rust.flatMap(d=>d.checks??[]);
const unaffected = rust.filter(d=>!names.includes(d.name)).flatMap(d=>d.checks??[]);
const summaries = [result('one known ok', [{name:'write_gate_hold_ambiguous',status:'ok',message:'ok'}]), result('one capability unknown', [warning('write_gate_hold_ambiguous')]),
 result('affected entries saved PGLite', touchedPg),result('affected entries synthetic recommendation', proposed), result('all saved PGLite direct-entry results',pgAll),
 result('saved Rust direct-entry returned only; 12 throws omitted', rustAll),result('synthetic recommended target replacement; remaining returned unchanged', [...unaffected,...proposed])];
const served=Object.keys(RUST_ENGINE_MEMBERS).filter(k=>k in STORE_MEMBERS);
const allUnlisted=served.filter(k=>![READ_MEMBERS,WRITE_MEMBERS,SELF_ADMITTED_MEMBERS].some(s=>s.has(k)));
const perTarget=warnNames.map(name=>({name,category:categorizeCheck(name),page_class:PAGE_CHECK_NAMES.has(name)}));
const us = [{id:'a',at:'2026-01-01T00:00:00.000900Z'},{id:'z',at:'2026-01-01T00:00:00.000100Z'}];
console.log(JSON.stringify({note:'Synthetic computation with real report functions, not an implemented diagnostic fix or CLI run. Source unchanged outside owner soak change. alertRan marks all page checks run to isolate target warning impact.',summaries,perTarget,served:served.length,unclassified:allUnlisted,
 tokenPrecision:{nativeDesc:us,sqlAsc:[...us].reverse(),jsDateSort:us.map(x=>({...x,at:new Date(x.at)})).sort((a,b)=>a.at.getTime()-b.at.getTime()||(a.id<b.id?-1:1)), exactTimeTieReversal:[{id:'a',at:us[0].at},{id:'z',at:us[0].at}].reverse()}
},null,2));
