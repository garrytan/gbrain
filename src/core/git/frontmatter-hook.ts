/** The pre-commit script `gbrain frontmatter install-hook` writes: rendering it, and telling it from a hook the user changed. */
import { createHash } from 'node:crypto';

export const HOOK_BANNER = '# gbrain frontmatter pre-commit hook (v0.22.4+)';
/** One line per guarded subdirectory (root-relative, trailing slash). No lines = whole repo. */
const SCOPE_MARKER = '# gbrain-scope: ';
const VERSION_MARKER = '# gbrain-hook-version: ';
/**
 * Bump when the generated script changes behavior. 2: one
 * `gbrain frontmatter validate --staged` process checks the staged blobs.
 * A gbrain hook without the marker is version 1 (validated working-tree bytes).
 */
export const FRONTMATTER_HOOK_VERSION = 2;

const shellQuote = (s: string): string => `'${s.replace(/'/g, "'\\''")}'`;

/**
 * A scope is rendered into a `#` comment line and a `'…'` pathspec: a line
 * terminator inside it would end the comment early and run the rest of the
 * path as hook code. Refused at the seam (path → scope) and again at render.
 */
export function assertNoLineTerminator(scope: string): void {
  if (/[\n\r\0]/.test(scope)) {
    throw new Error(`source path contains a line terminator; refusing to install hook: ${JSON.stringify(scope)}`);
  }
}

/**
 * Render the hook script. Empty `scopes` = the whole repo; otherwise
 * `git diff --cached` is limited to the listed pathspecs. Git runs hooks from
 * the worktree root, so the root-relative paths it lists resolve as-is for
 * `gbrain frontmatter validate --staged`, which checks the staged blobs (not
 * the working-tree bytes) of all of them in one process.
 */
export function renderHookScript(scopes: string[]): string {
  scopes.forEach(assertNoLineTerminator);
  const marker = scopes.map((s) => `${SCOPE_MARKER}${s}\n`).join('');
  const pathspec = scopes.length > 0 ? ` -- ${scopes.map(shellQuote).join(' ')}` : '';
  return `#!/bin/sh
${HOOK_BANNER}
${VERSION_MARKER}${FRONTMATTER_HOOK_VERSION}
${marker}# Validates the staged YAML frontmatter of .md / .mdx files. Bypass with
# 'git commit --no-verify'. Uninstall with 'gbrain frontmatter install-hook --uninstall'.

set -e

if ! command -v gbrain >/dev/null 2>&1; then
  echo "gbrain not on PATH; skipping frontmatter pre-commit (install gbrain to re-enable)." >&2
  exit 0
fi

# One path per line: -z disables git's quoting (a non-ASCII name would print
# as "caf\\303\\251.md"), tr turns the NUL terminators into newlines, and the
# read loop keeps spaces intact (a newline INSIDE a name is the one unsupported
# shape). The heredoc keeps the loop in this shell so the argument list survives it.
staged=$(git diff --cached --name-only -z --diff-filter=ACM${pathspec} | tr '\\0' '\\n' | grep -E '\\.mdx?$' || true)
[ -z "$staged" ] && exit 0

set --
while IFS= read -r f; do
  if [ -n "$f" ]; then set -- "$@" "$f"; fi
done <<EOF
$staged
EOF
[ $# -eq 0 ] && exit 0

if ! report=$(gbrain frontmatter validate --staged -- "$@" 2>&1); then
  printf '%s\\n' "$report" >&2
  echo "" >&2
  echo "Frontmatter validation failed for the staged content above. Fix each file ('gbrain frontmatter validate <file> --fix'; on a managed brain 'gbrain repair frontmatter --source <id>'), then restage it with 'git add <file>'. Bypass once with 'git commit --no-verify'." >&2
  exit 1
fi
`;
}

/**
 * The generated-script version of an installed hook: null when the content
 * is not a gbrain frontmatter hook, 1 for gbrain hooks written before the marker.
 */
export function frontmatterHookVersion(hook: string): number | null {
  if (!hook.includes(HOOK_BANNER)) return null;
  const line = hook.split('\n').find((l) => l.startsWith(VERSION_MARKER));
  const version = line ? Number(line.slice(VERSION_MARKER.length).trim()) : 1;
  return Number.isInteger(version) && version > 0 ? version : 1;
}

export function parseScopes(hook: string): string[] {
  return hook
    .split('\n')
    .filter((l) => l.startsWith(SCOPE_MARKER))
    .map((l) => l.slice(SCOPE_MARKER.length));
}

/** SHA-256 of the scripts earlier versions wrote, without their scope lines and pathspec. */
const EARLIER_HOOKS = new Set([
  '2479d1da66b43d94407190dac075e2679276d6c345bb6ed3f14117a03c90cf7d',
  'a90d0311ddf8a53fc70687dbc9a92aaf9c7fcfdf8cdf9561e064a88756e47498',
  '519f7523972591a9a815ab3f40aa6800d1bb99e94012169da1f444e22b36bfd1',
]);

/** Whether `hook` is, byte for byte, a script gbrain wrote, now or in an earlier version: a check the user added to it makes it the user's. */
export function isGeneratedFrontmatterHook(hook: string): boolean {
  if (!hook.includes(HOOK_BANNER)) return false;
  const scopes = parseScopes(hook);
  if (hook === renderHookScript(scopes)) return true;
  const plain = hook.split('\n').filter(line => !line.startsWith(SCOPE_MARKER)).join('\n');
  return EARLIER_HOOKS.has(createHash('sha256').update(scopes.length ? plain.replace(` -- ${scopes.map(shellQuote).join(' ')}`, () => '') : plain).digest('hex'));
}
