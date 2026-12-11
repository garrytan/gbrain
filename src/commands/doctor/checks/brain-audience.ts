/**
 * brain_audience doctor check (#11372): warns when `brain.audience` is undeclared
 * (or invalid) so operators see that archive/writeback posture is relying on the
 * client-count heuristic instead of an explicit declaration — even when ambient
 * writeback is off. Classified as hygiene in src/core/doctor-priority.ts.
 */
import type { Check } from '../../doctor.ts';
import type { BrainEngine } from '../../../core/engine.ts';
import { loadConfigFileOnly } from '../../../core/config.ts';
import { classifyBrainAudience, readDeclaredBrainAudience } from '../../../core/facts/writeback-audience.ts';
import { agentFix, checkError } from '../check-fix.ts';
import { connectedEngine, type DoctorContext, type DoctorEntry } from '../context.ts';

const name = 'brain_audience';

export async function checkBrainAudience(engine: BrainEngine): Promise<Check> {
  try {
    let fileCfg = null;
    try {
      fileCfg = loadConfigFileOnly();
    } catch { // silent-read-ok: missing or unreadable config file falls back to DB declaration
    }
    const declared = await readDeclaredBrainAudience(engine, fileCfg);
    if (declared.unreadable) {
      return checkError(name, 'read brain.audience', new Error('config read failed'));
    }
    if (declared.value) {
      return {
        name,
        status: 'ok',
        message: `brain.audience is declared as '${declared.value}'.`,
        details: { declared: declared.value, source: declared.source },
      };
    }
    const inferred = await classifyBrainAudience(engine, fileCfg);
    const reasonPrefix = declared.invalid
      ? `brain.audience='${declared.invalid}' is unrecognized`
      : 'brain.audience is not declared';
    const suggested = inferred.audience === 'shared' ? 'shared' : 'personal';
    const inferredUnknown = inferred.unproven || inferred.audience === 'unknown';
    const archiveNote = inferredUnknown
      ? ' (client-usage evidence is unavailable, so the audience could not be inferred)'
      : inferred.audience === 'shared'
        ? ' (currently classified as shared by the client-count heuristic, so default-on conversation archiving is off)'
        : ' (currently classified as personal by the heuristic; >=3 unbound MCP clients or >=2 members will flip it to shared)';
    return {
      name,
      status: 'warn',
      message: `${reasonPrefix}${archiveNote}. Declare it with: gbrain config set brain.audience personal|shared`,
      details: {
        declared: null,
        ...(declared.invalid ? { invalid_value: declared.invalid } : {}),
        inferred_audience: inferredUnknown ? 'unknown' : inferred.audience,
        ...(inferred.unproven ? { unproven: true } : {}),
        reasons: inferred.reasons,
      },
      ...(inferredUnknown
        ? { fix_unavailable_reason: 'operator_judgement' as const }
        : {
            fix: agentFix(
              ['gbrain', 'config', 'set', 'brain.audience', suggested],
              'Declares whether this brain is personal or shared so conversation archiving and writeback follow an explicit choice instead of the client-count heuristic. Ask the user before running.',
              name,
              { ask_user: true },
            ),
          }),
    };
  } catch (error) {
    return checkError(name, 'check brain.audience declaration', error);
  }
}

async function runBrainAudience(ctx: DoctorContext): Promise<Check[]> {
  const checks: Check[] = [];
  checks.push(await checkBrainAudience(connectedEngine(ctx)));
  return checks;
}

export const brainAudienceEntry: DoctorEntry = {
  name: 'brain_audience',
  emits: ['brain_audience'],
  run: runBrainAudience,
};
