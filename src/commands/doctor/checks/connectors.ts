/**
 * checks/connectors.ts — chat-connector health (D3.2).
 *
 * Surfaces silent-failure conditions the user would otherwise never see:
 *   - re-auth needed: `auth_error_at` newer than the credential's `savedAt`
 *   - sync stalled: `auto_sync` on but `last_sync_at` older than
 *     `connectors.doctor_stale_hours` (default 72 — NOT the dispatch floor, so
 *     a manual sync a few hours ago never nags)
 *   - list failed: the last sync could not read the whole conversation list
 *     (it still stamps `last_sync_at`, so staleness never shows it)
 *   - drift: the latest connector receipt reports skipped conversations
 *   - archive incomplete (#6387): the source's failed ledger holds
 *     conversations not archived yet; sync retries them on its own, and a
 *     legacy entry only a `--full` sync can retry carries an ask-first fix
 *     (a full sync re-downloads the whole history with the user's session)
 *
 * Gated on a credential existing; a manual-lane user (auto_sync off) is never
 * flagged for staleness. Never prints the credential value.
 */

import type { BrainEngine } from '../../../core/engine.ts';
import type { Check } from '../../doctor.ts';
import type { Action } from '../../../core/agent-output.ts';
import { doctorVerify } from '../check-fix.ts';
import { fullSyncArgv, readFailedLedger, toolResultsNote, undecided } from '../../../core/connectors/failed-ledger.ts';
import { getConnectorProvider } from '../../../core/connectors/registry.ts';
import { connectorProviderNames, whenBlocked } from '../../../core/connectors/registry.ts';
import { listConnectorAccounts, SIGN_INS_LOCKED, signInStatus } from '../../../core/connectors/credentials.ts';
import {
  authErrorAtKey,
  autoSyncKey,
  connectorRef,
  connectorRefArgs,
  doctorStaleHoursKey,
  DEFAULT_DOCTOR_STALE_HOURS,
  isTruthy,
  listErrorKey,
  readConnectorState,
  sourceOfSignIn, sourceNotChosen,
} from '../../../core/connectors/config-keys.ts';

export async function connectorsHealthCheck(engine: BrainEngine): Promise<Check> {
  const name = 'connectors';
  let staleHours = DEFAULT_DOCTOR_STALE_HOURS;
  const cfg = await engine.getConfig(doctorStaleHoursKey());
  if (cfg) {
    const n = Number(cfg);
    if (Number.isFinite(n) && n > 0) staleHours = n;
  }

  const problems: string[] = [];
  let anyCredential = false;
  const locked = connectorProviderNames().some(provider => listConnectorAccounts(provider).length === 0 && signInStatus(provider).problem);
  let fix: Action | undefined;
  const now = Date.now();

  for (const { provider, ref, args, savedAt } of connectorProviderNames().flatMap(provider => listConnectorAccounts(provider).map(saved => {
    const ref = connectorRef(provider, saved.account);
    return { ...saved, provider, ref, args: connectorRefArgs(ref).join(' ') };
  }))) {
    anyCredential = true;
    const sourceId = await sourceOfSignIn(engine, ref), authErrorAt = await engine.getConfig(authErrorAtKey(ref));
    if (sourceId === null) {
      if (authErrorAt && savedAt && authErrorAt > savedAt) problems.push(`${ref}: re-auth needed — run \`gbrain connectors auth ${args}\``);
      else if (isTruthy(await engine.getConfig(autoSyncKey(provider)))) problems.push(`${ref}: auto_sync leaves it out, because ${sourceNotChosen(ref)}`);
      continue; // nothing is brought in from it, so there is nothing else to report
    }

    const ledger = await readFailedLedger(engine, ref, sourceId);
    const waiting = new Set(undecided(ledger));
    if (waiting.size > 0) {
      problems.push(`${ref}: ${waiting.size} conversation(s) not saved until their owner decides about an older page ` +
        `(\`gbrain connectors status ${args}\` lists them and how to decide)`);
    }
    const failed = Object.entries(ledger).filter(([id]) => !waiting.has(id)).map(([, entry]) => entry);
    if (failed.length > 0) {
      const toolResults = toolResultsNote(failed);
      const needsFull = getConnectorProvider(provider)?.routesByOrg ? failed.filter((e) => !e.orgId).length : 0;
      problems.push(
        `${ref}: ${failed.length} unresolved conversation(s) — archive incomplete; sync retries them automatically ` +
          `(\`gbrain connectors status ${args} --json\` lists them)` +
          (toolResults ? `; ${toolResults}` : '') +
          (needsFull ? `; ${needsFull} need one full re-sync: ask the user, then run \`${fullSyncArgv(ref, sourceId).join(' ')}\`` : ''),
      );
      if (needsFull && !fix) {
        fix = {
          argv: fullSyncArgv(ref, sourceId),
          consent: ['credentials'],
          actor: 'agent',
          why: `${needsFull} ${provider} conversation(s) failed before gbrain recorded which organization they belong to, so only a full re-sync can fetch them.`,
          user_message:
            `${needsFull} ${provider} conversation(s) are missing from your archive. Recovering them re-downloads your whole ${provider} ` +
            'history with your saved session (many requests to the provider; changed pages are re-imported). Run it now?',
          verify: doctorVerify('connectors'),
          docs: 'docs/guides/chat-connectors.md#recovering-an-archive-synced-before-this-fix',
          requires_exclusive: false,
        };
      }
    }

    if (authErrorAt && savedAt && authErrorAt > savedAt) {
      problems.push(`${ref}: re-auth needed — run \`gbrain connectors auth ${args}\``);
      continue; // a dead credential subsumes staleness
    }

    const listError = await engine.getConfig(listErrorKey(ref, sourceId));
    if (listError) {
      problems.push(
        `${ref}: the last sync could not read the whole conversation list (${listError}), so conversations past that point are not archived; ` +
          `re-run \`gbrain connectors sync ${args}\`, or ${whenBlocked(provider)} if it persists`,
      );
    }

    if (isTruthy(await engine.getConfig(autoSyncKey(provider)))) {
      const lastSyncAt = await readConnectorState(engine, ref, sourceId, 'last_sync_at');
      const lastMs = lastSyncAt ? Date.parse(lastSyncAt) : NaN;
      if (!Number.isFinite(lastMs) || now - lastMs >= staleHours * 3_600_000) {
        problems.push(
          `${ref}: sync stalled — auto_sync is on but the last sync was ${lastSyncAt ? `at ${lastSyncAt}` : 'never'} (>${staleHours}h); check the worker/scheduler`,
        );
      }
    }
  }

  // Drift: latest connector receipt reports skipped conversations.
  try {
    // #7145: the newest connector receipt itself, not whichever falls inside the newest rows of every source type.
    const [latest] = await engine.executeRaw<{ summary: string }>("SELECT summary FROM ingest_log WHERE source_type = 'connector' ORDER BY created_at DESC, id DESC LIMIT 1");
    if (latest && /DRIFT/.test(latest.summary)) {
      problems.push('last connector sync reported format drift — the provider API shape may have changed');
    }
  } catch {
    // ingest_log read is best-effort
  }

  if (locked) problems.unshift(SIGN_INS_LOCKED);
  if (!anyCredential && !locked) {
    return { name, status: 'ok', message: 'No chat connectors configured (optional).' };
  }
  if (problems.length === 0) {
    return { name, status: 'ok', message: 'Chat connectors healthy.' };
  }
  return { name, status: 'warn', message: problems.join('; '), ...(fix ? { fix } : {}) };
}
