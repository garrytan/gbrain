/**
 * Opt-in observable experience capture wakeup for Stop and SessionEnd hooks
 * (GST-5807). Strictly off by default; returns immediately with zero
 * disk I/O unless `experience.capture.enabled === true`, fails closed when no
 * source scope can be established, and fails open so hooks never block or fail a user turn.
 */
import { isClaudeCliSelfTranscriptPath } from '../core/ai/providers/claude-cli-scratch.ts';
import { loadConfig, type GBrainConfig } from '../core/config.ts';
import { confineTranscriptPath } from '../core/transcripts/claude-code-jsonl.ts';

/** Opt-in observable experience hook deadline (strictly off by default; fail-open always). */
export const EXPERIENCE_HOOK_DEADLINE_MS = 1200;

async function withHookDeadline<T>(ms: number, work: Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function maybeCaptureExperienceFromHook(
  cfg: GBrainConfig | null,
  harness: string | undefined,
  transcriptPath: string | undefined,
  sourceId: string | undefined,
  transcriptRoot?: string,
): Promise<string | undefined> {
  if (cfg?.experience?.capture?.enabled !== true) return undefined;
  if (!transcriptPath) return undefined;
  // Fail closed when no explicit or frozen workspace/session source can be established:
  // never file another source's observations under 'default'.
  const trimmedSource = sourceId?.trim();
  if (!trimmedSource) return 'exp_no_source';
  const normalizedHarness = harness === 'codex' ? 'codex' : 'claude-code';
  try {
    const { captureExperience } = await import('../core/experience/capture.ts');
    const res = await captureExperience({
      harness: normalizedHarness,
      inputPath: transcriptPath,
      sourceId: trimmedSource,
      requireOptIn: false,
      ...(transcriptRoot ? { transcriptRoot } : {}),
    });
    return res.quarantined.length > 0 ? 'exp_quarantined' : (res.events_captured > 0 ? 'exp_captured' : 'exp_noop');
  } catch { // silent-read-ok: opt-in hook experience wakeup is fail-open by contract so it never blocks a user turn
    return 'exp_failed';
  }
}

export async function runStopExperienceWakeup(
  payload: Record<string, unknown> | null | undefined,
  opts: {
    harness?: string;
    transcriptRoot?: string;
    env?: Record<string, string | undefined>;
    resolveSource: () => Promise<string | undefined>;
  },
): Promise<void> {
  try {
    const expCfg = loadConfig();
    if (expCfg?.experience?.capture?.enabled !== true) return;
    if (typeof payload?.transcript_path !== 'string') return;
    const expConf = confineTranscriptPath(payload.transcript_path, {
      ...(opts.transcriptRoot ? { root: opts.transcriptRoot } : {}),
      allowOversize: true,
    });
    if (!expConf.ok || expConf.absent || isClaudeCliSelfTranscriptPath(expConf.path)) return;
    const explicitSource = opts.env?.GBRAIN_SOURCE?.trim() || undefined;
    const resolvedSource = explicitSource ?? (await withHookDeadline(EXPERIENCE_HOOK_DEADLINE_MS, opts.resolveSource()));
    if (!resolvedSource) return;
    await withHookDeadline(
      EXPERIENCE_HOOK_DEADLINE_MS,
      maybeCaptureExperienceFromHook(expCfg, opts.harness, expConf.path, resolvedSource, opts.transcriptRoot),
    );
  } catch { // silent-read-ok: fail-open Stop hook wakeup must never disrupt the caller's session turn
    return;
  }
}

export async function runSessionEndExperienceWakeup(
  cfg: GBrainConfig | null,
  harness: string | undefined,
  transcriptPath: string,
  source: string | undefined,
  transcriptRoot?: string,
): Promise<void> {
  if (cfg?.experience?.capture?.enabled !== true) return;
  if (!source?.trim()) return;
  try {
    await withHookDeadline(
      EXPERIENCE_HOOK_DEADLINE_MS,
      maybeCaptureExperienceFromHook(cfg, harness, transcriptPath, source, transcriptRoot),
    );
  } catch { // silent-read-ok: fail-open SessionEnd hook wakeup must never disrupt session cleanup
    return;
  }
}
