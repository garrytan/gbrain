/**
 * GST-363 `unscoped_multi_user_token` (read-only, warn): credentials and local
 * agents that can read chat from several channels and read the same pages
 * whoever talks to their agent (unbound, or bound to one member).
 * An agent several people talk to through one such grant may answer one
 * person with another person's messages (HARN-13 host-harness pilot). The
 * detection is src/core/grants/shared-exposure.ts, the same module the install
 * routes warn from.
 *
 * Warns only when chat from MULTI_CHANNEL_MIN+ channels is in reach of an
 * active legacy token, a live OAuth client, or the stdio server of a wired bot
 * harness (or of Claude Code with a chat-channel plugin). A bot harness with
 * no such chat in reach is reported as information, so a brain with nothing
 * to separate yet is not marked unhealthy. A credential holding --may-act-for
 * is skipped: the per-person fix names it, and its notice says a call that
 * names no audience reads its full grant. So are the bot harnesses' stdio servers once config mcp.stdio_may_act_for is
 * set (GST-4043): their fix sets it, and each turn's audience then bounds what the server reads; a Claude Code channel
 * plugin keeps its finding, since its fix is setup claude-code --serves several.
 * A remote caller (run_doctor only) gets counts, never credential names.
 * Not applicable on a brain that serves one person (access.serves).
 */
import { grantFromClient, grantFromRow, grantFromTokenRow, type PrincipalGrant } from '../../../core/grants/model.ts';
import { BOT_HARNESSES, NOTICE_CODE, chatChannelCensus, credentialReadSources, exposureFix, exposureReasons,
  stdioReadSources, subjectLabel, type ChatCensus, type ExposureSubject } from '../../../core/grants/shared-exposure.ts';
import { claudeCodeChannelPlugins } from '../../shared-exposure-local.ts';
import { readBrainFirstLedger } from '../../../core/setup/brain-first.ts';
import type { Check } from '../../doctor.ts';
import { connectedEngine, type DoctorContext, type DoctorEntry } from '../context.ts';
import { infoCheck } from '../check-fix.ts';
import { brainServes } from '../../../core/access/serves.ts';
import { STDIO_MAY_ACT_FOR_KEY } from '../../../core/access/audience.ts';
import { normalizePrincipal } from '../../../core/access/principals.ts';
import { isEngineCapabilityRefusal } from '../../../core/engine-capability-refusal.ts';
import { observeDoctorCapabilities } from '../capability-evidence.ts';

interface Finding { subject: ExposureSubject; label: string; reasons: string[]; census: ChatCensus }

async function runUnscopedMultiUserToken(ctx: DoctorContext): Promise<Check[]> {
  const checks: Check[] = [];
  const observed = observeDoctorCapabilities(connectedEngine(ctx));
  const engine = observed.engine;
  const capabilityRefusal = (error: unknown): boolean => {
    if (!isEngineCapabilityRefusal(error)) return false;
    observed.observe(error);
    return true;
  };
  const serves = await brainServes(engine).catch(() => null);
  if (serves?.serves === 'one') {
    return [infoCheck(NOTICE_CODE, `Not applicable: this brain serves one person (${serves.from === 'config' ? 'config access.serves is one' : `${serves.enabled_members.length} enabled member(s)`}), so every credential reads that person's own pages.`, 'not_applicable')];
  }
  const memo = new Map<string, Promise<ChatCensus>>();
  const census = (sources: string[]) => {
    const key = [...sources].sort().join(',');
    if (!memo.has(key)) memo.set(key, chatChannelCensus(engine, sources));
    return memo.get(key)!;
  };
  const credentials: Array<{ subject: ExposureSubject; grant: PrincipalGrant; member?: string | null }> = [];
  const actsForAudience = (row: Record<string, unknown>) => Array.isArray(row.may_act_for) && row.may_act_for.length > 0;
  try {
    for (const row of await engine.executeRaw<Record<string, unknown>>('SELECT * FROM access_tokens WHERE revoked_at IS NULL ORDER BY created_at, id')) {
      if (actsForAudience(row)) continue;
      credentials.push({ subject: { kind: 'legacy_token', name: String(row.name) }, grant: grantFromTokenRow(row), member: typeof row.member_id === 'string' ? row.member_id : null });
    }
  } catch (error) { // capability-refusal-ok: Doctor preserves proven findings and explicitly marks missing evidence unknown.
    if (!capabilityRefusal(error)) throw error;
  }
  try {
    for (const row of await engine.executeRaw<Record<string, unknown>>('SELECT * FROM oauth_clients WHERE deleted_at IS NULL ORDER BY client_id')) {
      if (actsForAudience(row)) continue;
      const grant = grantFromRow(row);
      credentials.push({ subject: { kind: 'oauth_client', id: grant.clientId, name: grant.clientName || undefined }, grant: grantFromClient(grant), member: typeof row.member_id === 'string' ? row.member_id : null });
    }
  } catch (error) { // capability-refusal-ok: Doctor preserves proven findings and explicitly marks missing evidence unknown.
    if (!capabilityRefusal(error)) throw error;
  }
  const findings: Finding[] = [];
  for (const { subject, grant, member } of credentials) {
    try {
      const c = await census(await credentialReadSources(engine, grant, member ?? null));
      const reasons = exposureReasons({ census: c });
      if (reasons.length) findings.push({ subject, label: subjectLabel(subject), reasons, census: c });
    } catch (error) { // capability-refusal-ok: Doctor preserves proven findings and explicitly marks missing evidence unknown.
      if (!capabilityRefusal(error)) throw error;
    }
  }
  const local: Finding[] = [];
  let mayActFor: string | null = null;
  let audienceRead = true;
  try { mayActFor = await engine.getConfig(STDIO_MAY_ACT_FOR_KEY); }
  catch (error) {
    if (!capabilityRefusal(error)) throw error;
    audienceRead = false;
  }
  const entries = mayActFor?.trim() === 'none' ? [] : (mayActFor ?? '').split(',').map(s => s.trim()).filter(Boolean);
  const actsForStdioAudience = entries.length > 0 && entries.every(e => e === '*' || e === 'guest' || !!normalizePrincipal(e));
  if (!ctx.remote) {
    const plugins = claudeCodeChannelPlugins();
    const harnesses = [...new Set([
      ...(!audienceRead || actsForStdioAudience ? [] : readBrainFirstLedger().filter(e => e.status === 'installed' && BOT_HARNESSES.includes(e.harness)).map(e => e.harness)),
      ...(plugins.length ? ['claude-code'] : []),
    ])];
    let stdio: ChatCensus | null = null;
    if (harnesses.length) {
      try { stdio = await census(await stdioReadSources(engine)); }
      catch (error) { if (!capabilityRefusal(error)) throw error; }
    }
    for (const harness of harnesses) {
      if (!stdio) continue;
      const subject: ExposureSubject = { kind: 'stdio', harness };
      local.push({ subject, label: subjectLabel(subject), census: stdio!,
        reasons: exposureReasons({ harness, channelPlugins: harness === 'claude-code' ? plugins : undefined, census: stdio }) });
    }
  }
  const flagged = [...findings, ...local.filter(f => f.reasons.includes('multi_channel_chat'))];
  const details = (list: Finding[]) => list.map(f => ({ subject: f.subject, reasons: f.reasons, read_sources: f.census.sources, chat_sources: f.census.chat_sources,
    chat_pages: f.census.chat_pages, channels: f.census.channels, fix: exposureFix(f.subject, f.census) }));
  if (flagged.length === 0) {
    const bots = local.map(f => f.subject.kind === 'stdio' ? f.subject.harness : '').filter(Boolean);
    if (bots.length) {
      checks.push({ name: 'unscoped_multi_user_token', status: 'ok', severity: 'info', readiness_state: 'ok',
        message: `${bots.join(', ')} serve${bots.length === 1 ? 's' : ''} a chat agent from this brain that reads the same pages whoever talks to it; no chat from several channels is in its reach now. `
          + 'Scope the agent before you add channel or DM pages (this check reports it then).',
        details: { local: details(local) } });
    } else {
      checks.push({ name: 'unscoped_multi_user_token', status: 'ok', message: 'No credential or local agent that reads the same pages for everyone can read chat from several channels.' });
    }
  } else {
    const first = flagged[0]!;
    checks.push({
      name: 'unscoped_multi_user_token', status: 'warn',
      message: ctx.remote
        ? `${flagged.length} credential(s) can read chat from several channels and read the same pages whoever talks to their agent, so an agent several people use may answer one person with another person's messages. Ask the brain host's operator to run gbrain doctor --only ${NOTICE_CODE}.`
        : `${flagged.length} credential(s) or local agent(s) can read chat from several channels and read the same pages whoever talks to their agent: ${first.label} reaches ${first.census.channels} channels in ${first.census.chat_sources.join(', ')}`
          + `${flagged.length > 1 ? `, and ${flagged.length - 1} more in details.flagged` : ''}. An agent several people use may answer one person with another person's messages.`,
      details: ctx.remote ? { flagged_count: flagged.length } : { flagged: details(flagged) },
      ...(ctx.remote ? {} : { fix: exposureFix(first.subject, first.census) }),
    });
  }
  if (observed.refused()) {
    if (checks.every(check => check.status === 'ok')) {
      checks.length = 0;
      checks.push({ name: 'unscoped_multi_user_token', status: 'warn',
        message: 'unscoped_multi_user_token could not be checked (engine_capability_missing); the result is unknown, not zero.',
        details: { reason: 'engine_capability_missing', health: 'unknown', count: 'unknown', docs: 'rust/README.md#named-limits' },
        fix_unavailable_reason: 'check_errored' });
    } else {
      const check = checks[0]!;
      checks[0] = { ...check,
        message: `${check.message} Supporting exposure evidence could not be checked (engine_capability_missing); the result is unknown, not zero.`,
        details: { ...check.details, reason: 'engine_capability_missing', health: 'unknown', count: 'unknown' } };
    }
  }
  return checks;
}

export const unscopedMultiUserTokenEntry: DoctorEntry = {
  name: 'unscoped_multi_user_token',
  emits: ['unscoped_multi_user_token'],
  run: runUnscopedMultiUserToken,
};
