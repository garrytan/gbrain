/**
 * Detect whether a harness CLI binary (`claude` or `codex`) is installed on
 * this machine, so `gbrain setup` reports truthfully when only the brain and
 * config files were written.
 *
 * Lookup order:
 *   1. `PATH` via `Bun.which(binary, { PATH })` (explicit PATH so runtime
 *      `process.env.PATH` changes take effect; see #4325).
 *   2. Standard user-scoped install locations under `HOME` (macOS/Linux/Windows)
 *      that may not yet be on a non-interactive shell's PATH.
 *   3. Process-scoped in-harness env markers (`CLAUDECODE` /
 *      `CLAUDE_CODE_ENTRYPOINT` for Claude Code; `CODEX_SANDBOX` / `CODEX_CI`
 *      for Codex — never `CODEX_HOME`, matching `src/core/interaction.ts`),
 *      so running `gbrain setup` from inside a GUI harness whose PATH was
 *      stripped still recognizes the active harness.
 *
 * A `~/.claude` or `~/.codex` config directory alone is never treated as an
 * installed binary because `gbrain setup` itself creates those directories.
 */
import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Notice } from '../core/agent-output.ts';

export type BinaryHarnessId = 'claude-code' | 'codex';

export interface HarnessBinaryCheck {
  binary: 'claude' | 'codex';
  found: boolean;
  path: string | null;
  source: 'path' | 'known_location' | 'running_harness' | 'not_found';
}

export interface HarnessBinaryDeps {
  pathEnv?: string;
  home?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  which?: (bin: string, pathEnv: string) => string | null;
}

const HARNESS_BINARY_NAME: Record<BinaryHarnessId, 'claude' | 'codex'> = {
  'claude-code': 'claude',
  codex: 'codex',
};

const HARNESS_DISPLAY_NAME: Record<BinaryHarnessId, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
};

function knownBinaryPaths(harness: BinaryHarnessId, home: string, platform: NodeJS.Platform): string[] {
  if (!home) return [];
  if (harness === 'claude-code') {
    return platform === 'win32'
      ? [
          join(home, '.local', 'bin', 'claude.exe'),
          join(home, '.claude', 'local', 'claude.exe'),
          join(home, '.claude', 'local', 'claude.cmd'),
          join(home, '.claude', 'local', 'node_modules', '.bin', 'claude.cmd'),
          join(home, '.bun', 'bin', 'claude.exe'),
          join(home, '.npm-global', 'bin', 'claude.cmd'),
        ]
      : [
          join(home, '.local', 'bin', 'claude'),
          join(home, '.claude', 'local', 'claude'),
          join(home, '.claude', 'local', 'node_modules', '.bin', 'claude'),
          join(home, '.bun', 'bin', 'claude'),
          join(home, '.npm-global', 'bin', 'claude'),
        ];
  }
  return platform === 'win32'
    ? [
        join(home, '.local', 'bin', 'codex.exe'),
        join(home, '.bun', 'bin', 'codex.exe'),
        join(home, '.npm-global', 'bin', 'codex.cmd'),
      ]
    : [
        join(home, '.local', 'bin', 'codex'),
        join(home, '.bun', 'bin', 'codex'),
        join(home, '.npm-global', 'bin', 'codex'),
      ];
}

function isRunningInsideHarness(harness: BinaryHarnessId, env: NodeJS.ProcessEnv): boolean {
  if (harness === 'claude-code') return Boolean(env.CLAUDECODE || env.CLAUDE_CODE_ENTRYPOINT);
  return Boolean(env.CODEX_SANDBOX || env.CODEX_CI);
}

function isExecutableFile(p: string, platform: NodeJS.Platform): boolean {
  try {
    const st = statSync(p);
    if (!st.isFile()) return false;
    if (platform !== 'win32') accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function defaultWhich(bin: string, pathEnv: string): string | null {
  if (!pathEnv) return null;
  try {
    return Bun.which(bin, { PATH: pathEnv });
  } catch {
    return null;
  }
}

export function detectHarnessBinary(harness: BinaryHarnessId, deps: HarnessBinaryDeps = {}): HarnessBinaryCheck {
  const binary = HARNESS_BINARY_NAME[harness];
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const pathEnv = deps.pathEnv ?? env.PATH ?? '';
  const which = deps.which ?? defaultWhich;
  const onPath = which(binary, pathEnv);
  if (onPath) return { binary, found: true, path: onPath, source: 'path' };

  const home = deps.home !== undefined
    ? deps.home
    : (env.HOME?.trim() || (platform === 'win32' ? env.USERPROFILE?.trim() : undefined) || homedir());
  for (const candidate of knownBinaryPaths(harness, home, platform)) {
    if (isExecutableFile(candidate, platform)) {
      return { binary, found: true, path: candidate, source: 'known_location' };
    }
  }
  if (isRunningInsideHarness(harness, env)) {
    return { binary, found: true, path: null, source: 'running_harness' };
  }
  return { binary, found: false, path: null, source: 'not_found' };
}

/** Human-readable line when an idempotent setup re-run had nothing to write. */
export function harnessUnchangedLine(harness: BinaryHarnessId, check: HarnessBinaryCheck): string {
  if (check.found) return 'Nothing changed: this install is already wired.';
  return `Nothing changed: ${HARNESS_DISPLAY_NAME[harness]} config files are already written (no \`${check.binary}\` binary was found on PATH or in standard user install locations).`;
}

/** Human-readable Harness status + Next lines for `gbrain setup` finish(). */
export function harnessFinishLines(
  harness: BinaryHarnessId,
  check: HarnessBinaryCheck | undefined,
  opts: { state: boolean; remove: boolean; dryRun: boolean; name?: string },
): string[] {
  if (opts.remove) return [];
  const missing = check !== undefined && !check.found;
  const mcpName = opts.name?.trim() || 'gbrain';
  const lines: string[] = [];
  if (missing) {
    const label = HARNESS_DISPLAY_NAME[harness];
    lines.push(opts.dryRun
      ? `Harness: ${label} (\`${check.binary}\`) was not found on PATH or in standard user install locations; previewing config writes only.`
      : opts.state
        ? `Harness: ${label} (\`${check.binary}\`) was not found on PATH or in standard user install locations. Brain and config files are ready; install ${label} (or add \`${check.binary}\` to PATH if it is already installed elsewhere) before starting a session.`
        : `Harness: ${label} (\`${check.binary}\`) was not found on PATH or in standard user install locations; ${label} wiring did not complete.`);
  }
  if (opts.state) {
    if (harness === 'codex') {
      lines.push(missing
        ? `Next: install Codex (or add \`codex\` to PATH if it is already installed elsewhere), then start a new Codex session (config and hooks are read at session start) and check that /mcp lists ${mcpName}.`
        : `Next: start a new Codex session (config and hooks are read at session start) and check that /mcp lists ${mcpName}.`);
    } else {
      lines.push(missing
        ? `Next: install Claude Code (or add \`claude\` to PATH if it is already installed elsewhere), then open a new Claude Code session (config is read at session start) and check that /mcp lists ${mcpName}.`
        : `Next: open a new Claude Code session (config is read at session start) and check that /mcp lists ${mcpName}.`);
    }
  }
  return lines;
}

/** Truthful first-run opening when the target harness CLI was not found on PATH or user install dirs. */
export function missingHarnessFirstRunLead(harnessLabel: string, binary: string): { why: string; userLead: string } {
  const openVerb = harnessLabel === 'Codex' ? 'start' : 'open';
  return {
    why: `The brain is ready and ${harnessLabel} config files were written, but no \`${binary}\` binary was found on PATH or in standard user install locations. `
      + `Do not tell the user ${harnessLabel} is wired or that memory works in ${harnessLabel} now; tell them the brain and config files are ready, and to install ${harnessLabel} (or add \`${binary}\` to PATH if it is already installed elsewhere) first.`,
    userLead: `gbrain is set up and ${harnessLabel} config files were written, but no \`${binary}\` binary was found on PATH or in standard user install locations. Install ${harnessLabel} (or add \`${binary}\` to PATH if it is already installed elsewhere), then ${openVerb} a new ${harnessLabel} session so it picks up gbrain.`,
  };
}

/**
 * Rewrite fallback `first_run_decisions` notices (created by brain-layout or
 * history steps when setup ran on an existing brain) so they never claim
 * memory works now when the harness CLI binary is absent.
 */
export function rewriteMissingHarnessNotices(
  notices: Notice[],
  harness: BinaryHarnessId,
  check: HarnessBinaryCheck | undefined,
  opts: { dryRun?: boolean; wired?: boolean } = {},
): Notice[] {
  if (!check || check.found) return notices;
  const label = HARNESS_DISPLAY_NAME[harness];
  const writtenLead = missingHarnessFirstRunLead(label, check.binary);
  const dryRun = opts.dryRun ?? false;
  const wired = opts.wired ?? true;
  const targetLead = dryRun
    ? {
        why: `Dry run only: no files were written. No \`${check.binary}\` binary was found on PATH or in standard user install locations.`,
        userLead: `Dry run only: no files were written, and no \`${check.binary}\` binary was found on PATH or in standard user install locations.`,
      }
    : wired
      ? writtenLead
      : {
          why: `The brain is ready, but no \`${check.binary}\` binary was found on PATH or in standard user install locations and ${label} wiring did not complete. Tell the user to install ${label} (or add \`${check.binary}\` to PATH if it is already installed elsewhere) and resolve the wiring error above.`,
          userLead: `gbrain created the brain, but no \`${check.binary}\` binary was found on PATH or in standard user install locations and ${label} wiring did not complete. Install ${label} (or add \`${check.binary}\` to PATH if it is already installed elsewhere), then fix the wiring error above.`,
        };
  const whyPrefixes = dryRun || !wired ? ['Setup is complete and memory works now.', writtenLead.why] : ['Setup is complete and memory works now.'];
  const msgPrefixes = dryRun || !wired ? ['gbrain is set up, so memory works now.', writtenLead.userLead] : ['gbrain is set up, so memory works now.'];
  return notices.map((n) => {
    if (n.code !== 'first_run_decisions') return n;
    let changed = false;
    let why = n.why;
    let user_message = n.user_message;
    for (const p of whyPrefixes) {
      if (why.startsWith(p)) {
        why = `${targetLead.why}${why.slice(p.length)}`;
        changed = true;
        break;
      }
    }
    if (user_message) {
      for (const p of msgPrefixes) {
        if (user_message.startsWith(p)) {
          user_message = `${targetLead.userLead}${user_message.slice(p.length)}`;
          changed = true;
          break;
        }
      }
    }
    return changed ? { ...n, why, user_message } : n;
  });
}
