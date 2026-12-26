#!/usr/bin/env bash
# Classify a full-ci dispatch's changed files (one path per line on stdin) for
# test.yml's platform cells: native-locks' win32-arm64 cell and its Windows ACL
# probe (the macos-scope job). Prints `run` when any path can
# change platform behavior: everything scripts/ci-native-scope.sh selects (native,
# lock, IPC, publication, backup, export, sync), the security-regression and
# platform suites the native and security cells run, every repository file they name (imports,
# mocked modules, spawned helpers; test/scripts/macos-runner-events.test.ts
# fails when one is missing), bunfig.toml and the test/helpers files those
# suites and its preloads reach, helper to helper (the same test computes that
# closure; a helper only other suites use skips, GST-4399), the
# installer and self-update, the CLI entry the binary build compiles, the
# install and bounded-run helpers, the workflows that wire
# the cells, and every file test.yml's `macos-scope` job reads (a change to one
# voids that job's GSTACK_SKIP for the native-locks.yml/native pregate profile,
# so the cell runs instead). Otherwise prints `skip`.
# An empty or unreadable list prints `run`: an unknown diff never narrows
# validation. It doesn't decide the macOS cells, which run nightly
# (docs/ci-event-parity.md#macos-runners); its name dates from when it did.
set -euo pipefail

MACOS_PATHS='^(install\.sh$|scripts/install[^/]*$|src/cli\.ts$|scripts/ci-(bun-install|bounded-run)\.ts$|scripts/(ci-macos-scope|ci-native-scope)\.sh$|\.gstack/pregate\.json$|\.github/workflows/(test|native-locks|full-ci|macos-validation)\.yml$|apple/)|^src/commands/(init|setup|upgrade|self-update|install|auth)[^/]*\.ts$|^src/core/backup/|^src/core/minions/(child-worker-supervisor|detached-stderr|job-isolation|tools/brain-allowlist)\.ts$|^src/core/(db|operations|capture-content|runtime-version|agent-output|workspace-push|ssrf-validate|ops/contract|agent-install/state|bootstrap/verify)\.ts$|^src/mcp/(dispatch|server)\.ts$|^src/cli/main\.ts$|^test/helpers/(audit-dir-preload|check-shown|database-url-guard-preload|db-guard|default-timeout-preload|end-pool-bounded-probe|export-publication-cases|first-run-preload|gbrain-home-preload|git-hermetic-preload|git-identity-env|git-publication|legacy-embedding-config|legacy-embedding-preload|operator-env-policy|operator-env-preload|persistence-postgres|postgres-template|provider-env|provider-keys-preload|real-home-guard-preload|sync-failures-preload|telemetry-block-preload|wait-for|win32-flush-semantics|with-env|write-attribution)\.ts$|^bunfig\.toml$|self-upgrade|^src/core/(config|bun-start-flags|creds/redirect|ai/gateway|minions/submission-authority|minions/queue|git-env|audit/audit-writer)\.ts$|^src/commands/sync/perform\.ts$|^test/(cross-lane-5081-5032|backup-[^/]*)\.test\.ts$|darwin|macos|apple|windows|win32|platform|posix|signal|spawn|durable|fsync|socket|ipc|tls|proxy|guarded-http|url-safety|authoriz|frontmatter|bundle-files|colon-slug|console|local-writer|self-update|binary|postgres-disconnect|security'

dir=$(cd "$(dirname "$0")" && pwd)
files=$(cat) || { echo run; exit 0; }
if [ -z "$files" ]; then echo run; exit 0; fi
native=$(printf '%s\n' "$files" | bash "$dir/ci-native-scope.sh") || { echo run; exit 0; }
if [ "$native" != smoke ]; then echo run; exit 0; fi
# Consume the full input: grep -q closes an early match's pipe and printf
# then fails with SIGPIPE under pipefail, incorrectly selecting skip.
if grep -E "$MACOS_PATHS" >/dev/null <<< "$files"; then
  echo run
else
  status=$?
  if [ "$status" -eq 1 ]; then echo skip; else echo run; fi
fi
