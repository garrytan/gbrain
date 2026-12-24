/** Thin wrapper over @gskills/core/safety judging only the behavior rules an edit drops or reverses, never whether its text holds a key. */
import {
  assessSkillSafetyDiff as coreAssessSkillSafetyDiff,
  describeSafetyFindings,
  type SafetyAssessment,
  type SafetyCategory,
  type SafetyFinding,
} from '@gskills/core/safety';

export { describeSafetyFindings, type SafetyAssessment, type SafetyCategory, type SafetyFinding };

export function assessSkillSafetyDiff(baseline: string, candidate: string): SafetyAssessment {
  return coreAssessSkillSafetyDiff(baseline, candidate, {
    scanSecrets: () => [],
    redactText: text => ({ text }),
  });
}
