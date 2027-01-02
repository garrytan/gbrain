/**
 * Deterministic, non-LLM OpenClaw / GHome Triage V1 adapter for `gbrain relay listen`.
 *
 * Security invariants:
 *   - Strictly deterministic with zero LLM calls, zero OpenClaw session turns,
 *     and zero coupling to the owner database or context engine.
 *   - Every parent-triaged `bobochang.*.v1` intent is mapped deterministically
 *     to a GHome Triage `binary_decision` card tagged `untrusted_external: true`
 *     and `inert_plain_text: true`, with server-minted `queue_id: "bobochang:<op_id>"`.
 *   - `bobochang.ask_dad.note.v1` is scrubbed to inert plain text (<=280 chars)
 *     and NEVER concatenated into any prompt or shell string.
 *   - Card writes use mode-0700 directories and atomic mode-0600 temp+rename.
 *   - Any optional binary trigger uses `spawn` from `src/core/spawn.ts` with an
 *     explicit argv array (never `shell: true`). It never blocks the listener:
 *     a slow program keeps running until it answers or reaches the hang limit.
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from '../../core/spawn.ts';
import { sanitizePlainText } from '../sanitize.ts';
import type { RelayAnyIntentName, RelayUpstreamWorkItem } from '../types.ts';
import type { VideoPermissionPolicyVerdict } from '../video-permission-policy.ts';
import { readGHomeResolvedFile } from './ghome-reconciler.ts';
import type {
  HarnessHealth,
  RelayTriageCard,
  ResolvedReadResult,
  TriageSubmitResult,
  UpstreamHarnessAdapter,
} from './types.ts';

/** A program still running after this long is hung: it is killed and the card is handed over again later. */
export const HANDOFF_HANG_LIMIT_MS = 120_000;

const HEX_OP_ID_RE = /^[0-9a-f]{32}$/;

function strField(obj: Record<string, unknown> | null, key: string, maxLen: number): string {
  const raw = obj?.[key];
  return typeof raw === 'string' ? sanitizePlainText(raw, maxLen) : '';
}

function numField(obj: Record<string, unknown> | null, key: string): number {
  const raw = obj?.[key];
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : 0;
}

function strArrayField(obj: Record<string, unknown> | null, key: string, maxItems: number, maxItemLen: number): string[] {
  const raw = obj?.[key];
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw.slice(0, maxItems)) {
    if (typeof item === 'string') {
      const clean = sanitizePlainText(item, maxItemLen);
      if (clean) out.push(clean);
    }
  }
  return out;
}

/**
 * Deterministically build a GHome Triage `binary_decision` card from a leased
 * relay work item. Never invokes an LLM and never includes `channel.description`.
 */
export function buildTriageCardFromWork(
  work: RelayUpstreamWorkItem,
  aiAudit?: VideoPermissionPolicyVerdict,
): RelayTriageCard {
  const intent = work.intent as RelayAnyIntentName;
  const payload = work.payload;
  let title = 'Child request';
  let summary = '';
  let metadata: Record<string, string | number | boolean | null> = {
    child_id: sanitizePlainText(work.child_id, 64),
    intent,
  };

  switch (intent) {
    case 'bobochang.youtube.channel_request.v1': {
      const channelId = strField(payload, 'channel_id', 24);
      const sampleVideoId = strField(payload, 'sample_video_id', 11) || null;
      const reason = strField(payload, 'reason', 300);
      const channelTitle = sanitizePlainText(work.channel_title || 'Title unavailable', 80) || 'Title unavailable';
      title = sanitizePlainText(`Channel request: ${channelTitle}`, 100);
      summary = sanitizePlainText(`Channel ${channelId}. Reason: ${reason}`, 400);
      metadata = {
        ...metadata,
        channel_id: channelId,
        channel_title: channelTitle,
        sample_video_id: sampleVideoId,
      };
      break;
    }
    case 'bobochang.chore.checkin.v1': {
      const ruleId = strField(payload, 'rule_id', 64);
      const localDate = strField(payload, 'local_date', 10);
      const evidenceKind = strField(payload, 'evidence_kind', 32) || 'unspecified';
      title = sanitizePlainText(`Chore check-in: ${ruleId}`, 100);
      summary = sanitizePlainText(`Completed on ${localDate} (${evidenceKind})`, 300);
      metadata = {
        ...metadata,
        rule_id: ruleId,
        local_date: localDate,
        evidence_kind: evidenceKind,
      };
      break;
    }
    case 'bobochang.reward.redeem.v1': {
      const rewardId = strField(payload, 'reward_id', 64);
      const redemptionId = strField(payload, 'redemption_id', 128);
      const costStars = numField(payload, 'cost_stars');
      title = sanitizePlainText(`Reward redeem: ${rewardId}`, 100);
      summary = sanitizePlainText(`Cost: ${costStars} stars (redemption ${redemptionId})`, 300);
      metadata = {
        ...metadata,
        reward_id: rewardId,
        redemption_id: redemptionId,
        cost_stars: costStars,
      };
      break;
    }
    case 'bobochang.watch_digest.submit.v1': {
      const dateIso = strField(payload, 'date_iso', 10);
      const totalMinutes = numField(payload, 'total_minutes');
      const topics = strArrayField(payload, 'topic_slugs', 20, 32);
      const flags = strArrayField(payload, 'safety_flag_codes', 20, 32);
      const nonMfkCount = Array.isArray(payload?.non_mfk_video_ids) ? payload.non_mfk_video_ids.length : 0;
      title = sanitizePlainText(`Watch digest (${dateIso})`, 100);
      summary = sanitizePlainText(
        `${totalMinutes} min; topics: ${topics.join(', ') || 'none'}; flags: ${flags.join(', ') || 'none'}; non-MFK videos: ${nonMfkCount}`,
        400,
      );
      metadata = {
        ...metadata,
        date_iso: dateIso,
        total_minutes: totalMinutes,
        non_mfk_video_count: nonMfkCount,
        safety_flag_count: flags.length,
      };
      break;
    }
    case 'bobochang.crisis.alert.v1': {
      const flagCode = strField(payload, 'flag_code', 32);
      const occurredAt = strField(payload, 'occurred_at', 64);
      title = sanitizePlainText(`Urgent safety alert: ${flagCode}`, 100);
      summary = sanitizePlainText(`Safety flag ${flagCode} triggered at ${occurredAt}`, 300);
      metadata = {
        ...metadata,
        flag_code: flagCode,
        occurred_at: occurredAt,
        urgent: true,
      };
      break;
    }
    case 'bobochang.ask_dad.note.v1': {
      const noteId = strField(payload, 'note_id', 128);
      const inertText = strField(payload, 'text', 280);
      title = 'Child note (plain text)';
      summary = inertText;
      metadata = {
        ...metadata,
        note_id: noteId,
        inert_text_length: [...inertText].length,
      };
      break;
    }
    case 'bobochang.youtube.steering_action.v1': {
      const action = strField(payload, 'action', 32);
      const targetId = strField(payload, 'target_id', 64);
      const reasonCode = strField(payload, 'reason_code', 32) || null;
      title = sanitizePlainText(`YouTube steering: ${action}`, 100);
      summary = sanitizePlainText(`Target ${targetId}${reasonCode ? ` (${reasonCode})` : ''}`, 300);
      metadata = {
        ...metadata,
        action,
        target_id: targetId,
        reason_code: reasonCode,
      };
      break;
    }
    case 'bobochang.youtube.video_permission.v1': {
      const requestId = strField(payload, 'request_id', 64);
      const videoId = strField(payload, 'video_id', 11);
      const videoTitle = strField(payload, 'video_title', 160) || 'Untitled video';
      const channelTitle = strField(payload, 'channel_title', 100) || 'Channel';
      const mode = strField(payload, 'explanation_mode', 24) || 'written';
      const explanation = strField(payload, 'explanation_text', 500);
      const safety = (payload?.safety_scan && typeof payload.safety_scan === 'object'
        ? (payload.safety_scan as Record<string, unknown>)
        : null);
      const riskLevel = strField(safety, 'risk_level', 16) || 'medium';
      const profanityCount = numField(safety, 'profanity_count');
      const flags = strArrayField(safety, 'flags', 16, 32);
      const prefix = aiAudit && aiAudit.action !== 'escalate'
        ? `Video permission (${aiAudit.decision})`
        : 'Video permission request';
      title = sanitizePlainText(`${prefix}: ${videoTitle}`, 120);
      summary = sanitizePlainText(
        `Channel: ${channelTitle} | Risk: ${riskLevel} (profanity: ${profanityCount}${flags.length ? `, flags: ${flags.join(', ')}` : ''}) | Mode: ${mode} | Reason: ${explanation}`,
        560,
      );
      metadata = {
        ...metadata,
        request_id: requestId,
        video_id: videoId,
        channel_title: channelTitle,
        explanation_mode: mode,
        risk_level: riskLevel,
        profanity_count: profanityCount,
        intelligibility_score: numField(payload, 'intelligibility_score'),
        ...(aiAudit && aiAudit.action !== 'escalate'
          ? {
              ai_decision: aiAudit.decision,
              decided_by: aiAudit.decided_by,
              undoable_until: aiAudit.undoable_until,
              requires_parent_pin: aiAudit.requires_parent_pin,
              audit_only: true,
            }
          : {}),
      };
      break;
    }
    case 'bobochang.activity.detailed_digest.v1': {
      const digestId = strField(payload, 'digest_id', 64);
      const ageBand = strField(payload, 'child_age_band', 16);
      const totalMinutes = numField(payload, 'total_watch_minutes');
      const watchedCount = Array.isArray(payload?.watched_items) ? payload.watched_items.length : 0;
      const emergingRaw = Array.isArray(payload?.emerging_interests) ? payload.emerging_interests : [];
      const interestTopics = emergingRaw
        .slice(0, 8)
        .map((item) => (item && typeof item === 'object' ? sanitizePlainText(String((item as Record<string, unknown>).topic ?? ''), 48) : ''))
        .filter(Boolean);
      const mod = (payload?.blocked_moderation_summary && typeof payload.blocked_moderation_summary === 'object'
        ? (payload.blocked_moderation_summary as Record<string, unknown>)
        : null);
      const totalBlocked = numField(mod, 'total_blocked');
      const sampleBlocked = strArrayField(mod, 'sample_blocked_titles', 5, 80);
      title = sanitizePlainText(`Activity digest (${ageBand || 'child'}): ${totalMinutes} min`, 100);
      summary = sanitizePlainText(
        `Watched ${watchedCount} items (${totalMinutes} min). Interests: ${interestTopics.join(', ') || 'none'}. Blocked: ${totalBlocked}${sampleBlocked.length ? ` (e.g. ${sampleBlocked.join('; ')})` : ''}.`,
        480,
      );
      metadata = {
        ...metadata,
        digest_id: digestId,
        child_age_band: ageBand,
        total_watch_minutes: totalMinutes,
        watched_count: watchedCount,
        total_blocked: totalBlocked,
        digest_card: true,
      };
      break;
    }
    default: {
      title = sanitizePlainText(`Relay request: ${intent}`, 100);
      summary = 'Structured relay workflow request';
      break;
    }
  }

  return {
    queue_id: work.queue_id,
    op_id: work.op_id,
    message_id: work.message_id,
    child_id: work.child_id,
    device_id: work.device_id,
    intent,
    card_kind: 'binary_decision',
    untrusted_external: true,
    inert_plain_text: true,
    title,
    summary,
    metadata,
    created_at: work.created_at,
    expires_at: work.expires_at,
  };
}

function ensurePrivateDir(dirPath: string): void {
  if (!existsSync(dirPath)) {
    mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  }
  const st = lstatSync(dirPath);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Refusing unsafe relay triage directory: ${dirPath}`);
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (uid !== null && st.uid !== uid) {
    throw new Error(`Relay triage directory owner mismatch: ${dirPath}`);
  }
  if ((st.mode & 0o077) !== 0) {
    throw new Error(`Relay triage directory must be mode 0700: ${dirPath}`);
  }
}

/** True when the file holds this very card and only its answer time is older. */
function isSameCard(data: Buffer, card: RelayTriageCard): boolean {
  try {
    const saved = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
    return JSON.stringify({ ...saved, expires_at: card.expires_at }) === JSON.stringify(card);
  } catch { // silent-read-ok: an unreadable card is not one to hand over; the write error is reported instead
    return false;
  }
}

/**
 * Leaves an identical file alone; a card tried again with a new answer time
 * replaces the old one. When that can't be saved (the disk is full), the card
 * already there is handed over instead: an older answer time is better than no card.
 */
function writeCardFile(destPath: string, card: RelayTriageCard & { priority?: string }): void {
  const tmpPath = `${destPath}.tmp-${process.pid}-${Date.now()}`;
  const data = Buffer.from(`${JSON.stringify(card, null, 2)}\n`, 'utf8');
  const saved = existsSync(destPath) ? readFileSync(destPath) : null;
  if (saved?.equals(data)) return;
  try {
    writeFileSync(tmpPath, data, { flag: 'wx', mode: 0o600 });
    renameSync(tmpPath, destPath);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    if (!saved || !isSameCard(saved, card)) throw err;
  }
}

export interface OpenClawAdapterOptions {
  ghomeDir: string;
  resolvedPath?: string;
  triageInboxDir?: string;
  /** Optional trusted local CLI binary invoked with argv (never shell). */
  openclawBin?: string;
  /** Extra fixed argv flags passed before the card file path when invoking openclawBin. */
  submitArgs?: string[];
  /** Override HANDOFF_HANG_LIMIT_MS in tests. */
  hangLimitMs?: number;
  /** Override uid check in tests when needed (default: true). */
  checkUid?: boolean;
}

export class OpenClawAdapter implements UpstreamHarnessAdapter {
  readonly id = 'openclaw';
  readonly version = '1.0.0';

  private readonly ghomeDir: string;
  private readonly resolvedPath: string;
  private readonly triageInboxDir: string;
  private readonly openclawBin?: string;
  private readonly submitArgs: string[];
  private readonly checkUid: boolean;
  private readonly hangLimitMs: number;
  private readonly runningPrograms = new Set<(reason: string) => void>();

  constructor(opts: OpenClawAdapterOptions) {
    this.ghomeDir = opts.ghomeDir;
    this.resolvedPath = opts.resolvedPath ?? join(opts.ghomeDir, 'resolved.json');
    this.triageInboxDir = opts.triageInboxDir ?? join(opts.ghomeDir, 'triage-inbox');
    this.openclawBin = opts.openclawBin;
    this.submitArgs = opts.submitArgs ?? ['triage', 'enqueue', '--file'];
    this.checkUid = opts.checkUid ?? true;
    this.hangLimitMs = opts.hangLimitMs ?? HANDOFF_HANG_LIMIT_MS;
  }

  async probeHealth(): Promise<HarnessHealth> {
    try {
      ensurePrivateDir(this.ghomeDir);
      ensurePrivateDir(this.triageInboxDir);
      return { status: 'online' };
    } catch {
      // silent-read-ok: explicit offline health state returned to caller
      return { status: 'offline', detail: 'triage_dir_unavailable' };
    }
  }

  async submitTriageCard(card: RelayTriageCard): Promise<TriageSubmitResult> {
    if (!HEX_OP_ID_RE.test(card.op_id)) {
      return { accepted: false, detail: 'invalid_op_id' };
    }
    ensurePrivateDir(this.ghomeDir);
    ensurePrivateDir(this.triageInboxDir);

    const cardPath = join(this.triageInboxDir, `${card.op_id}.json`);
    writeCardFile(cardPath, card);

    if (this.openclawBin) {
      await this.runProgram(this.openclawBin, [...this.submitArgs, cardPath]);
    }

    return { accepted: true, external_id: card.queue_id };
  }

  /** Resolves only on exit 0. The program leads its own process group, so killing a hung wrapper script also kills what it started. */
  private runProgram(bin: string, args: string[]): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const ownGroup = process.platform !== 'win32';
      const child = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'], detached: ownGroup });
      let stderrTail = '';
      child.stderr?.on('data', (chunk) => {
        stderrTail = `${stderrTail}${String(chunk)}`.slice(-1000);
      });
      const finish = (err?: Error): void => {
        clearTimeout(hangTimer);
        this.runningPrograms.delete(kill);
        child.stderr?.destroy();
        if (err) reject(err);
        else resolve();
      };
      const kill = (reason: string): void => {
        try {
          if (ownGroup && child.pid) process.kill(-child.pid, 'SIGKILL');
          else child.kill('SIGKILL');
        } catch { // silent-read-ok: the program exited between the decision to kill it and the signal
        }
        finish(new Error(reason));
      };
      const hangTimer = setTimeout(() => kill(`triage program did not finish within ${this.hangLimitMs} ms`), this.hangLimitMs);
      this.runningPrograms.add(kill);
      child.once('error', finish);
      child.once('exit', (code, signal) => {
        if (code === 0) finish();
        else setTimeout(() => finish(new Error(`triage program ended with ${code ?? signal}: ${stderrTail.trim()}`)), 50);
      });
    });
  }

  async notifyCrisisAlert(card: RelayTriageCard): Promise<TriageSubmitResult> {
    if (!HEX_OP_ID_RE.test(card.op_id)) {
      return { accepted: false, detail: 'invalid_op_id' };
    }
    ensurePrivateDir(this.ghomeDir);
    ensurePrivateDir(this.triageInboxDir);

    const crisisPath = join(this.triageInboxDir, `crisis-${card.op_id}.json`);
    writeCardFile(crisisPath, { ...card, priority: 'urgent_crisis' });
    return this.submitTriageCard(card);
  }

  async readResolvedEntries(): Promise<ResolvedReadResult> {
    return readGHomeResolvedFile(this.resolvedPath, { checkUid: this.checkUid });
  }

  async close(): Promise<void> {
    for (const kill of [...this.runningPrograms]) kill('relay listener stopped');
  }
}
