/** File-plane init guards: ambient connection/provider values must never become persisted state. */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { configPath, gbrainPath, isThinClient, loadConfigFileForSave } from '../config.ts';
import { privateWrite, readFileConfigState } from './state.ts';
import { hostedOptionMuted, writeHostedOption } from '../onboard/hosted-option.ts';
import { shellQuote } from '../agent-output.ts';
import { diagnoseInvalidGbrainHome } from '../gbrain-home-guard.ts';

/** Safe fresh-install probe that never throws on an invalid GBRAIN_HOME before init's own guard runs. */
export function isFreshInitHome(): boolean {
  try {
    return !existsSync(configPath());
  } catch { // silent-read-ok: invalid GBRAIN_HOME is diagnosed by readInitConfigState right after
    return false;
  }
}

/** `onInvalid` lets init's `--json` writer report the refusal (agent contract v1 D2). */
export function readInitConfigState(
  json: boolean,
  onInvalid?: (message: string, reason?: string, suggestion?: string) => never,
) {
  const badHome = diagnoseInvalidGbrainHome();
  const refusal = badHome
    ? { reason: badHome.reason, message: badHome.message, suggestion: badHome.suggestion, human: `Error [config_error]: ${badHome.message}\nFix: ${badHome.suggestion}` }
    : null;
  const state = refusal ? null : readFileConfigState(configPath());
  const finalRefusal = refusal ?? (state?.kind === 'invalid'
    ? {
        reason: 'invalid_existing_config',
        message: `Existing configuration at ${configPath()} is unreadable or malformed. Preserve and repair it before initialization; it will not be overwritten.`,
        suggestion: `Repair or move ${configPath()} aside, then re-run gbrain init.`,
        human: `Existing configuration at ${configPath()} is unreadable or malformed. Preserve and repair it before initialization; it will not be overwritten.`,
      }
    : null);
  if (finalRefusal) {
    if (onInvalid) onInvalid(finalRefusal.message, finalRefusal.reason, finalRefusal.suggestion);
    if (json) console.log(JSON.stringify({ status: 'error', reason: finalRefusal.reason, message: finalRefusal.message }));
    else console.error(finalRefusal.human);
    process.exit(1);
  }
  return state!;
}

/** Preserve exact bytes before an explicitly requested topology conversion. */
export function preserveConversionConfig(nextRemote: boolean): void {
  const prior = readFileConfigState(configPath());
  if (prior.kind === 'present' && isThinClient(prior.config) !== nextRemote) {
    const backup = `${configPath()}.before-conversion-${crypto.randomUUID()}`;
    privateWrite(backup, readFileSync(configPath()));
    console.error(`[init] Previous configuration preserved at ${backup}`);
  }
}

export function inspectRemoteInitState(force: boolean, fail: (reason: string, message: string, extra?: Record<string, unknown>) => never) {
  const state = readFileConfigState(configPath());
  if (state.kind === 'invalid') fail('invalid_existing_config', 'Existing configuration is malformed; repair it before initialization.');
  const existing = loadConfigFileForSave();
  if (isThinClient(existing) && !force) {
    const url = existing!.remote_mcp!.mcp_url;
    fail('thin_client_config_present', `Thin-client config already present at ${configPath()} (remote_mcp.mcp_url=${url}).\nRe-running --mcp-only would overwrite. Use --force to refresh.`, { mcp_url: url });
  }
  if (!force && (existing || existsSync(gbrainPath('brain.pglite')))) fail('local_config_present', `A local brain already exists at ${configPath()}. Use a separate GBRAIN_HOME, or --force to explicitly convert this installation. The database is preserved.`);
  return existing;
}

/** The setup subprocess retains real init warnings and the search-mode matrix,
 * then points to the native skill instead of another harness's bootstrap. */
export function printInAgentReady(databasePath: string, createdBrain = false): void {
  const root = dirname(dirname(databasePath));
  console.log(`\nBrain ready at ${databasePath}\nLocal personal-agent setup will finish at ${join(root, 'bin', 'gbrain')}.\nAttach the generated memory skill in your app, then test a fresh conversation.\nExplicit memory is available; automatic capture and paid maintenance remain separate choices.`);
  if (createdBrain) writeHostedOption('in_agent', hostedOptionMuted(), { tty: false, mute: `${shellQuote([join(root, 'bin', 'gbrain')])} notices mute hosted_option` });
}
