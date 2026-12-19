import type { BrainHealth } from '../../core/types.ts';
import type { Check } from '../doctor.ts';
import { brainScorePlanFix } from './check-fix.ts';
import { timelineScopeLabel } from '../../core/timeline-grading.ts';

export const KEYLESS_BRAIN_SCORE_MAX_RAW = 65;

export interface DoctorBrainScore {
  score: number;
  keyless: boolean;
  rawScore: number;
}

type BrainScoreInput = Partial<Pick<
  BrainHealth,
  | 'page_count'
  | 'brain_score'
  | 'embed_coverage_score'
  | 'link_density_score'
  | 'timeline_coverage_score'
  | 'timeline_graded_scope'
  | 'no_orphans_score'
  | 'no_dead_links_score'
>>;

export function computeDoctorBrainScore(
  health: BrainScoreInput,
  keylessDisabled: boolean,
): DoctorBrainScore {
  const rawScore = health.brain_score ?? 0;
  const hasParts =
    typeof health.link_density_score === 'number' &&
    typeof health.timeline_coverage_score === 'number' &&
    typeof health.no_orphans_score === 'number' &&
    typeof health.no_dead_links_score === 'number';

  if (!keylessDisabled || !hasParts) {
    return { score: rawScore, keyless: false, rawScore };
  }

  const nonEmbed =
    health.link_density_score! +
    health.timeline_coverage_score! +
    health.no_orphans_score! +
    health.no_dead_links_score!;
  const score = Math.min(100, Math.max(0, Math.round((nonEmbed / KEYLESS_BRAIN_SCORE_MAX_RAW) * 100)));
  return { score, keyless: true, rawScore };
}


export function formatDoctorBrainScoreCheck(
  health: BrainScoreInput,
  keylessDisabled: boolean,
  opts: { breakdown: boolean },
): Check {
  const { score, keyless } = computeDoctorBrainScore(health, keylessDisabled);
  const hasPages = (health.page_count ?? 0) > 0;
  const keylessSuffix = keyless && hasPages ? ' (embed off by choice)' : '';

  if (!opts.breakdown) {
    return {
      name: 'brain_score',
      status: score >= 70 ? 'ok' : score >= 50 ? 'warn' : 'fail',
      message: `Brain score ${score}/100${keylessSuffix}`,
      ...(score >= 70 ? {} : { fix: brainScorePlanFix() }),
    };
  }

  if (score >= 100) {
    return {
      name: 'brain_score',
      status: 'ok',
      message: `Brain score 100/100${keylessSuffix}`,
    };
  }

  const parts = [
    keyless ? 'embed off by choice' : `embed ${health.embed_coverage_score}/35`,
    `links ${health.link_density_score}/25`,
    `timeline density (${timelineScopeLabel(health.timeline_graded_scope)}) ${health.timeline_coverage_score}/15`,
    `orphans ${health.no_orphans_score}/15`,
    `dead-links ${health.no_dead_links_score}/10`,
  ];
  return {
    name: 'brain_score',
    status: score >= 70 ? 'ok' : 'warn',
    message: `Brain score ${score}/100 (${parts.join(', ')})`,
    ...(score >= 70 ? {} : { fix: brainScorePlanFix() }),
  };
}
