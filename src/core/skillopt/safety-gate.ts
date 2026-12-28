/** Thin wrapper over @gskills/core/safety injecting gbrain's secret scanner and opt-memory redactor. */
import {
  assessSkillSafetyDiff as coreAssessSkillSafetyDiff,
  describeSafetyFindings,
  type SafetyAssessment,
  type SafetyCategory,
  type SafetyFinding,
} from '@gskills/core/safety';
import { scanText } from '../secret-scan.ts';
import { redactOptMemoryText } from './opt-memory.ts';

export { describeSafetyFindings, type SafetyAssessment, type SafetyCategory, type SafetyFinding };

export function assessSkillSafetyDiff(baseline: string, candidate: string): SafetyAssessment {
  return coreAssessSkillSafetyDiff(baseline, candidate, {
    scanSecrets: scanText,
    redactText: redactOptMemoryText,
  });
}
