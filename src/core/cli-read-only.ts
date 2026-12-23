/**
 * Shared CLI read-only / preview / dry-run invocation detection.
 *
 * Ensures preview, dry-run, plan, and read-only CLI commands connect with
 * { readOnly: true, probeOnly: true } so startup never applies migrations,
 * cleans up retired markers, or exposes a writable engine handle.
 */
import { isReadOnlyServeArgs } from './direct-pool-profile.ts';
import type { EngineKind } from './sql-engine-kind.ts';

/** The flags of `gbrain repair` that take no value; `parseRepairArgs` reads every other one with the token after it. */
export const REPAIR_BOOLEAN_FLAGS: ReadonlySet<string> = new Set(['--apply', '--dry-run', '--all', '--json', '--no-embed', '--include-ambiguous', '--include-cross-entity', '--diff', '--yes', '--no-llm', '--all-drifted', '--include-failures', '--force', '--close', '--held', '--allow-without-owner', '--propose', '--whole-class']);

/** The kind `gbrain repair` is asked for: its first token that is neither a flag nor a flag's value. */
function repairKind(args: readonly string[]): string | undefined {
  return args.find((token, at) => {
    const before = args[at - 1];
    return !token.startsWith('-') && !(before?.startsWith('-') && !before.includes('=') && !REPAIR_BOOLEAN_FLAGS.has(before));
  });
}

function serveSupportsReadOnlyConnect(kind: EngineKind | undefined): boolean {
  if (!kind) return false;
  switch (kind) {
    case 'postgres':
    case 'rust':
      return true;
    case 'pglite':
      return false;
    default: {
      const unreachable: never = kind;
      return unreachable;
    }
  }
}

function argsBeforeSeparator(args: readonly string[]): readonly string[] {
  const end = args.indexOf('--');
  return end >= 0 ? args.slice(0, end) : args;
}

function hasEnabledFlag(args: readonly string[], pattern: RegExp): boolean {
  const scoped = argsBeforeSeparator(args);
  return scoped.some((arg, i) => {
    const m = pattern.exec(arg);
    if (!m) return false;
    const explicit = m[1];
    if (explicit !== undefined) return explicit.toLowerCase() !== 'false' && explicit !== '0';
    return scoped[i + 1]?.toLowerCase() !== 'false';
  });
}

function hasExplicitDryRunFlag(args: readonly string[]): boolean {
  return hasEnabledFlag(args, /^--dry[-_]?run(?:=(.*))?$/i);
}

function hasMutatingFixFlag(args: readonly string[]): boolean {
  return hasEnabledFlag(args, /^--fix(?:=(.*))?$/i) || hasEnabledFlag(args, /^--remediate(?:=(.*))?$/i);
}

/** True when CLI args ask for a preview, dry run, plan, or no-migrate inspection. */
export function hasCliPreviewOrDryRunFlag(args: readonly string[]): boolean {
  const scoped = argsBeforeSeparator(args);
  if (hasExplicitDryRunFlag(scoped)) return true;
  if (hasEnabledFlag(scoped, /^--preview(?:=(.*))?$/i)) return true;
  if (hasEnabledFlag(scoped, /^--remediation-plan(?:=(.*))?$/i)) return true;
  if (hasEnabledFlag(scoped, /^--no-migrate(?:=(.*))?$/i) && !hasMutatingFixFlag(scoped)) return true;
  return false;
}

/**
 * True when a post-connect or own-engine CLI invocation must open the engine
 * in strict read-only / probe-only mode (no startup migrations, no marker
 * cleanup, fail-closed read-only engine proxy).
 */
export function isCliReadOnlyConnect(
  command: string,
  args: readonly string[],
  opts?: { rawDryRun?: boolean; engineKind?: EngineKind },
): boolean {
  const scoped = argsBeforeSeparator(args);

  // `gbrain profile import <file> --yes --preview <hash>` uses --preview <hash> as its
  // mandatory apply-confirmation binding, whereas bare `gbrain profile import <file>`
  // (without --yes or --resume) is the read-only preview.
  if (command === 'profile' && scoped[0] === 'import') {
    if (opts?.rawDryRun || hasExplicitDryRunFlag(scoped)) return true;
    const isApply = hasEnabledFlag(scoped, /^--yes(?:=(.*))?$/i) || hasEnabledFlag(scoped, /^--resume(?:=(.*))?$/i);
    return !isApply;
  }

  if (opts?.rawDryRun || hasCliPreviewOrDryRunFlag(scoped)) {
    return true;
  }

  // `gbrain repair --dry-run` / `--preview` is handled by hasCliPreviewOrDryRunFlag above (strict zero-write).
  // Bare `gbrain repair` (without --apply) is also read-only confined, with the single narrow ENG-O1
  // `allowPreviewApprovalWrite` boundary set in withCliReadOnlyConnectOpts so `--apply --expect <hash>` works.
  // `repair import-originals` never writes to the brain, so a flag it refuses must not migrate the database first (#13398).
  if (command === 'repair' && (repairKind(scoped) === 'import-originals' || !scoped.includes('--apply') && !scoped.includes('--yes'))) {
    return true;
  }

  if (
    (command === 'migrate' || command === 'reindex' || command === 'retrieval-upgrade' || command === 'maintain' || command === 'storage') &&
    hasEnabledFlag(scoped, /^--plan(?:=(.*))?$/i)
  ) {
    return true;
  }

  if (command === 'trust' && scoped[0] === 'backfill' && scoped.includes('--label-lowerings')) {
    return true;
  }

  if (command === 'transcripts' && scoped[0] === 'audit-unwritten') {
    return true;
  }

  if (command === 'serve' && isReadOnlyServeArgs(args) && serveSupportsReadOnlyConnect(opts?.engineKind)) {
    return true;
  }

  return false;
}

export function withCliReadOnlyConnectOpts<T extends { readOnly?: boolean; probeOnly?: boolean; allowPreviewApprovalWrite?: boolean; allowAuditLog?: boolean }>(
  opts: T | undefined,
  command: string,
  args: readonly string[],
  rawDryRun?: boolean,
  engineKind?: EngineKind,
): T | undefined {
  const scoped = argsBeforeSeparator(args);
  if (opts?.readOnly === false) {
    if (hasEnabledFlag(scoped, /^--no-migrate(?:=(.*))?$/i)) {
      return { ...(opts as T), probeOnly: true };
    }
    return opts;
  }
  const explicitDryRun = Boolean(rawDryRun) || hasCliPreviewOrDryRunFlag(scoped);
  if (opts?.readOnly === true || isCliReadOnlyConnect(command, args, { rawDryRun, engineKind })) {
    const allowPreviewApprovalWrite = opts?.allowPreviewApprovalWrite ?? (command === 'repair' && !scoped.includes('--apply') && !explicitDryRun);
    const allowAuditLog = opts?.allowAuditLog ?? (command === 'serve' && isReadOnlyServeArgs(args) && !explicitDryRun);
    return { ...(opts as T), readOnly: true, probeOnly: true, ...(allowPreviewApprovalWrite ? { allowPreviewApprovalWrite: true } : {}), ...(allowAuditLog ? { allowAuditLog: true } : {}) };
  }
  if (hasEnabledFlag(scoped, /^--no-migrate(?:=(.*))?$/i)) {
    return { ...(opts as T), probeOnly: true };
  }
  return opts;
}
