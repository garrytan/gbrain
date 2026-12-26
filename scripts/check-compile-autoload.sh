#!/usr/bin/env bash
# CI guard: every `bun build --compile` invocation must carry
# `--no-compile-autoload-bunfig` and `--no-compile-autoload-dotenv`, and one that
# compiles src/cli.ts also `--define GBRAIN_DOTENV_AUTOLOAD_OFF=true`.
#
# Why: a compiled Bun binary auto-loads a `bunfig.toml` from the CURRENT
# DIRECTORY at startup and runs its `preload` scripts BEFORE any of the
# binary's own code — before cli-preflight.ts, before the cwd-.env quarantine.
# gbrain is a globally installed CLI that runs from arbitrary checkouts, so a
# hostile repository carrying `bunfig.toml` + `preload = ["./x.ts"]` would get
# code execution from a plain `gbrain --version` (verified on Bun 1.3.13 and 1.4.2). The
# flag makes a cwd bunfig.toml inert for the compiled binary. The same goes for
# the cwd's `.env`: gbrain reads the names it accepts itself (env-trust.ts), and
# the define tells it that Bun has not merged the file.
#
# Invocation shapes checked (one line each):
#   (a) shell / YAML / markdown: `bun build --compile … --outfile …`
#   (b) TS/JS spawn arrays:       ['build', '--compile', …] / ["build", "--compile", …]
# Prose that merely names `bun build --compile` (no --outfile) is not an
# invocation and is ignored.
#
# Scan set: package.json, CLAUDE.md, CONTRIBUTING.md, .github/, scripts/, docs/
# (relative to the guard root). test/ compile helpers are deliberately out of
# scope here — they build throwaway binaries run from temp dirs.
#
# Self-test seam: GBRAIN_GUARD_ROOT (fixture tree root) — guard-self-test.sh
# runs this against test/fixtures/guards/check-compile-autoload.sh/{bad,good}.
#
# Also (agent contract D3): every curated help record in src/cli/command-table.ts
# loads its module through a literal `() => import('./help/<name>.ts')`.
#
# Usage: scripts/check-compile-autoload.sh
# Exit:  0 when every invocation carries the flag (and help loads are literal), 2 when a file could not be read, 1 otherwise.

set -uo pipefail

ROOT="${GBRAIN_GUARD_ROOT:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}"
cd "$ROOT" || exit 1

# grep, where 1 only means no match: anything above it is a scan that did not happen.
matches() { local rc=0; grep "$@" || rc=$?; [ "$rc" -le 1 ]; }
unread() { echo "FAIL: could not read every $1, so $2 could be missed" >&2; exit 2; }

FLAGS=(--no-compile-autoload-bunfig --no-compile-autoload-dotenv)
CLI_DEFINE='GBRAIN_DOTENV_AUTOLOAD_OFF=true'
SELF="scripts/$(basename "$0")"

TARGETS=()
for t in package.json CLAUDE.md CONTRIBUTING.md .github scripts docs; do
  [ -e "$t" ] && TARGETS+=("$t")
done
if [ "${#TARGETS[@]}" -eq 0 ]; then
  echo "FAIL: nothing to scan under $ROOT (expected package.json / .github / scripts / docs)" >&2
  exit 1
fi

# (a) one-line CLI invocation: `bun build --compile` followed later on the line by `--outfile`
# (b) spawn-array form: 'build', '--compile' (either quote style, optional whitespace)
SHAPE_A='bun build --compile[^`]*--outfile'
SHAPE_B="['\"]build['\"],[[:space:]]*['\"]--compile['\"]"

invocations="$(matches -rnE --exclude="$(basename "$SELF")" -e "$SHAPE_A" -e "$SHAPE_B" "${TARGETS[@]}")" \
  || unread "file under ${TARGETS[*]}" "a build without ${FLAGS[*]}"
hits=""
for flag in "${FLAGS[@]}"; do
  hits+="$(printf '%s\n' "$invocations" | matches -v -e "$flag" | sed '/^$/d')"$'\n' || unread "build line" "a build without $flag"
done
hits+="$(printf '%s\n' "$invocations" | matches -F 'src/cli.ts' | matches -vF -e "$CLI_DEFINE")" || unread "build line" "a build without $CLI_DEFINE"
hits="$(printf '%s\n' "$hits" | sed '/^$/d')"

if [ -n "$hits" ]; then
  echo "ERROR: bun build --compile invocation(s) without ${FLAGS[*]} (and --define $CLI_DEFINE for src/cli.ts):" >&2
  echo "$hits" | sort -u >&2
  echo >&2
  echo "       A compiled binary otherwise loads the bunfig.toml and .env of the folder it is" >&2
  echo "       started in before any gbrain code. Add them to every compile invocation" >&2
  echo "       (CLI form: right after --compile; spawn arrays: as the elements after '--compile')." >&2
  exit 1
fi

# Lazy CLI help modules (agent contract D3): each `help:` record in the
# command table must be `() => import('./help/<name>.ts')` naming an existing
# file, and every spec module under src/cli/help/ must have a record. A
# computed specifier would drop the module from the compiled binary; an
# eager import would load it on `gbrain --version`.
TABLE="src/cli/command-table.ts"
if [ -f "$TABLE" ]; then
  help_hits="$(matches -nE "name: '.*[[:space:],]help:" "$TABLE" | matches -vE "help: \(\) => import\('\./help/[a-z0-9-]+\.ts'\)")" \
    || unread "line of $TABLE" "a help module"
  for spec in $(grep -oE "help: \(\) => import\('\./help/[a-z0-9-]+\.ts'\)" "$TABLE" | sed -E "s/.*'\.\/(help\/[a-z0-9-]+\.ts)'.*/\1/"); do
    [ -f "src/cli/$spec" ] || help_hits="$help_hits"$'\n'"$TABLE: help module src/cli/$spec does not exist"
  done
  for f in src/cli/help/*.ts; do
    [ -f "$f" ] || continue
    case "$(basename "$f")" in render.ts|validate.ts) continue ;; esac
    grep -qF "import('./help/$(basename "$f")')" "$TABLE" || help_hits="$help_hits"$'\n'"$f: no command-table record loads it lazily"
  done
  help_hits="$(printf '%s' "$help_hits" | sed '/^$/d')"
  if [ -n "$help_hits" ]; then
    echo "ERROR: lazy CLI help module(s) not loaded through a literal () => import('./help/<name>.ts'):" >&2
    echo "$help_hits" >&2
    echo "GBRAIN_CHECK_SHOWN: load each help module with a literal import in $TABLE, then bun run check:compile-autoload" >&2
    exit 1
  fi
fi

echo "OK: every bun build --compile invocation carries ${FLAGS[*]}; lazy help modules are literal imports"
