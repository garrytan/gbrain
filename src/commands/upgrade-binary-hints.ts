import { realpathSync } from 'node:fs';
import { dirname } from 'node:path';
import { INSTALL_PIN, INSTALL_RAW_BASE, INSTALL_REF } from '../core/install-ref.ts';

const BUN_STABLE_REINSTALL = `bun remove -g gbrain && bun add -g --backend=copyfile ${INSTALL_PIN}`;
const HOMEBREW_RECOVERY_CMD = 'brew upgrade gbrain && gbrain post-upgrade';

function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * Recovery instructions when an installed standalone binary cannot verify a
 * release because the release signing key was rotated (`pq_key_unknown`) or
 * revoked (`pq_key_revoked`). Points at the actual resolved install prefix via
 * `scripts/install.sh` from `INSTALL_RAW_BASE` (`stable`) and offers a pinned
 * `#stable` Bun alternative — never an unpinned default-branch reinstall or a
 * `--version` flag pinning a revoked release tag.
 */
export function binaryKeyRecoveryHint(opts: {
  execPath?: string;
  channel: 'stable' | 'alpha';
  reason: 'pq_key_unknown' | 'pq_key_revoked';
  targetVersion?: string | null;
}): string {
  const rawExec = opts.execPath ?? process.execPath;
  let resolvedExec = rawExec;
  try {
    resolvedExec = realpathSync(rawExec);
  } catch {
    // silent-read-ok: execPath may be synthetic in unit tests
  }
  const prefix = dirname(resolvedExec);
  const version = opts.targetVersion?.replace(/^v/, '').trim() || '';
  const validVersion = /^\d+\.\d+\.\d+(?:\.\d+)?$/.test(version) ? version : '';
  const versionFlag =
    opts.reason === 'pq_key_unknown' && opts.channel === 'alpha' && validVersion
      ? ` --version v${validVersion}`
      : '';
  const installCmd = `( f="$(mktemp)"; trap 'rm -f "$f"' EXIT; curl -fsSL ${INSTALL_RAW_BASE}/scripts/install.sh -o "$f" && bash "$f" --no-init --prefix ${shellSingleQuote(prefix)}${versionFlag} )`;
  return `Release signing key rotated or revoked. Reinstall the standalone binary into ${prefix}: ${installCmd} (or reinstall with Bun on #${INSTALL_REF}: ${BUN_STABLE_REINSTALL})`;
}

export interface BinaryFailureOutcome {
  error: string;
  recover: string;
}

export function printAlphaBinaryFailure(result: { reason?: string; error?: string; targetVersion?: string }): BinaryFailureOutcome {
  const reason = result.reason ?? 'unknown';
  if (reason === 'integrity_failed' || reason === 'integrity_unavailable' || reason === 'version_mismatch' || reason.startsWith('pq_')) {
    const keyRotated = reason === 'pq_key_unknown' || reason === 'pq_key_revoked';
    const detail =
      reason === 'integrity_failed' ? 'the downloaded binary did not match its build-provenance attestation (digest/builder mismatch)'
      : reason === 'version_mismatch' ? (result.error ?? 'the downloaded binary reported a different version than the release it was fetched for (possible downgrade)')
      : reason === 'integrity_unavailable' ? 'the build-provenance attestation could not be fetched (offline, rate-limited, or missing)'
      : `offline ML-DSA-65 release signature check failed (${reason}${result.error ? `: ${result.error}` : ''})`;
    const recover = keyRotated
      ? binaryKeyRecoveryHint({ channel: 'alpha', reason: reason as 'pq_key_unknown' | 'pq_key_revoked', targetVersion: result.targetVersion })
      : 'Retry later, or download + verify manually: https://github.com/garrytan/gbrain/releases';
    console.error(`Binary self-update rejected — integrity not confirmed: ${detail}.`);
    console.error('Your existing binary is unchanged and the download was discarded.');
    console.error(recover);
    return { error: result.error ? `${reason}: ${result.error}` : reason, recover };
  }
  const brew = reason === 'managed_by_homebrew';
  console.error(`Binary self-update failed (${reason}${result.error ? `: ${result.error}` : ''}).`);
  console.error(brew ? 'Your existing binary is unchanged. Upgrade it through Homebrew with the command above.' : 'Your existing binary is unchanged. Download manually if needed:');
  if (!brew) console.error('  https://github.com/garrytan/gbrain/releases');
  return {
    error: `${reason}${result.error ? `: ${result.error}` : ''}`,
    recover: brew ? HOMEBREW_RECOVERY_CMD : 'Download from https://github.com/garrytan/gbrain/releases',
  };
}

export function printStableBinaryFailure(
  targetVersion: string,
  result: { reason?: string; error?: string },
): BinaryFailureOutcome {
  const reason = result.reason ?? 'unknown';
  const brew = reason === 'managed_by_homebrew';
  const keyRotated = reason === 'pq_key_unknown' || reason === 'pq_key_revoked';
  const recover = brew
    ? HOMEBREW_RECOVERY_CMD
    : keyRotated
      ? binaryKeyRecoveryHint({ channel: 'stable', reason: reason as 'pq_key_unknown' | 'pq_key_revoked', targetVersion })
      : 'Retry gbrain upgrade --channel stable, or download the release asset manually.';
  console.error(`Binary self-update to the stable release ${targetVersion} failed (${reason}${result.error ? `: ${result.error}` : ''}). Your existing binary is unchanged.`);
  if (brew) console.error(`Upgrade it through Homebrew: ${recover}`);
  else if (keyRotated) console.error(recover);
  return { error: result.error ? `${reason}: ${result.error}` : reason, recover };
}
