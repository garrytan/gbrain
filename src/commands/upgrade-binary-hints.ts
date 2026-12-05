import { realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { INSTALL_PIN, INSTALL_RAW_BASE, INSTALL_REF } from '../core/install-ref.ts';

const BUN_STABLE_REINSTALL = `bun remove -g gbrain && bun add -g --backend=copyfile ${INSTALL_PIN}`;
const HOMEBREW_RECOVERY_CMD = 'brew upgrade gbrain && gbrain post-upgrade';

function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * Recovery instructions when an installed standalone binary cannot verify a
 * release because the release signing key was rotated (`pq_key_unknown`) or
 * revoked (`pq_key_revoked`). Always bootstraps trust from `INSTALL_RAW_BASE`
 * (`#stable`, never pinning `--version` to an unauthenticated or revoked release
 * tag). On `alpha`, stages the `#stable` binary inside a private sibling temp
 * directory, runs `--swap-only` there to verify and upgrade to alpha with the
 * refreshed keyring, and atomically replaces the live executable only on
 * success (so a failed alpha fetch never leaves the live binary downgraded).
 * Treats only `gbrain` as canonical for `scripts/install.sh` (which always
 * writes `<prefix>/gbrain`) and offers a pinned `#stable` Bun alternative.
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
  const exeName = basename(resolvedExec);
  const isCanonicalName = exeName === 'gbrain';
  const canonicalBin = join(prefix, 'gbrain');

  if (opts.channel === 'alpha') {
    const recoveryTemplate = shellSingleQuote(join(prefix, '.gbrain-recover.XXXXXX'));
    const quotedExec = shellSingleQuote(resolvedExec);
    const alphaRecoveryCmd = `( d=''; f=''; trap '[ -n "$d" ] && rm -rf "$d"; [ -n "$f" ] && rm -f "$f"' EXIT; d="$(mktemp -d ${recoveryTemplate})" && f="$(mktemp)" && v="$(curl -fsSL ${INSTALL_RAW_BASE}/VERSION | tr -d '[:space:]')" && [ -n "$v" ] && curl -fsSL ${INSTALL_RAW_BASE}/scripts/install.sh -o "$f" && bash "$f" --no-init --prefix "$d" --version "v$v" && "$d/gbrain" upgrade --channel alpha --swap-only && mv -f "$d/gbrain" ${quotedExec} )`;
    return `Release signing key rotated or revoked. Bootstrap from #${INSTALL_REF} in a temporary sibling directory and atomically replace ${resolvedExec} only after alpha verifies: ${alphaRecoveryCmd} (or reinstall with Bun on #${INSTALL_REF}: ${BUN_STABLE_REINSTALL})`;
  }

  const stableInstallCmd = `( f=''; trap '[ -n "$f" ] && rm -f "$f"' EXIT; f="$(mktemp)" && curl -fsSL ${INSTALL_RAW_BASE}/scripts/install.sh -o "$f" && bash "$f" --no-init --prefix ${shellSingleQuote(prefix)} )`;
  if (!isCanonicalName) {
    return `Release signing key rotated or revoked. Your running binary is at non-standard path ${resolvedExec} (scripts/install.sh writes ${canonicalBin}, so running it directly will not replace ${exeName}). Download and verify the latest #${INSTALL_REF} release from https://github.com/garrytan/gbrain/releases to replace ${resolvedExec}, or install ${canonicalBin} with: ${stableInstallCmd} (or reinstall with Bun on #${INSTALL_REF}: ${BUN_STABLE_REINSTALL})`;
  }
  return `Release signing key rotated or revoked. Reinstall the standalone binary from #${INSTALL_REF} into ${prefix}: ${stableInstallCmd} (or reinstall with Bun on #${INSTALL_REF}: ${BUN_STABLE_REINSTALL})`;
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
