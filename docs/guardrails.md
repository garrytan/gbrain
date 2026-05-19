# Guardrails

This project is set up with a deliberate stack of guardrails — compile-time checks and CI jobs that catch real bugs before they ship. The philosophy: **hard gates only for things that would break prod or leak secrets; everything else is a non-blocking report**. Full config in [`.github/workflows/ci.yml`](../.github/workflows/ci.yml).

## Run it all locally: `mix check`

Before pushing a non-trivial change, run `mix check` — it executes the full local gate set (compile-warnings-as-errors, format, credo, sobelow, dialyzer, mix_audit, xref cycles, migrations check, full test suite) in parallel via [ex_check](https://hex.pm/packages/ex_check). Same tools CI runs, so green locally = green in CI. Config in [`.check.exs`](../.check.exs).

## Iterate locally: `mix test.watch`

For tight inner-loop work (the fix-bug skill's "failing test → fix → green" cycle), run `mix test.watch path/to/file.exs:LINE` in a side terminal. It re-runs the target test on every save, so you stop having to type `mix test ...` after each edit. Provided by [mix_test_watch](https://hex.pm/packages/mix_test_watch), dev/test only.

## In-session BEAM introspection: Tidewave (dev only)

[Tidewave](https://tidewave.ai) is plugged into the dev endpoint at `/tidewave` (see `lib/gbrain_web/endpoint.ex`). It speaks MCP, so an agent attached to the dev session can eval Elixir, fetch logs, walk the supervision tree, and read docs directly — no IEx hop and no probe scripts. Dev-only (`only: :dev` in `mix.exs`); the plug is gated on `Mix.env() == :dev` so it never compiles into a release.

When an agent needs to "see what's happening in the running app," reach for Tidewave first. Reserve `mix gbrain.console` for cases where the human wants a remsh terminal.

## Hard gates (blocking — failure = red build)

| Gate | What it catches | Where |
|------|-----------------|-------|
| `mix compile --warnings-as-errors` | Unused vars, undefined references, `:boundary` violations, deprecation warnings | [ci.yml](../.github/workflows/ci.yml) `compile` job |
| `mix deps.get --check-locked` + `mix deps.unlock --check-unused` | `mix.lock` out of sync, orphaned entries in lockfile | `compile` job |
| `mix xref graph --format cycles --fail-above 6` | New module-level dependency cycles | `compile` job — ratcheted at 6 (structural Phoenix/Ecto patterns: web router ↔ LVs ↔ components, plus schema `belongs_to`/`has_one` clusters). See the comment on that step in `ci.yml` for the full list. |
| `mix test` (full suite, real Postgres) | Failing tests, coverage reports | `test` job |
| `bun test` per package under `packages/` | JS/TS test failures in any locally-authored npm-style package — see [packages.md](packages.md) | `packages` job |
| `.github/scripts/secret-scan.sh` | AWS/GitHub/Google/Slack/Stripe/OpenAI/Anthropic keys, private keys, JWTs — scans diff on PRs, full tree on push to `main` | `secret-scan` job |
| `mix migrations.check` | Migrations with broken `down/0` — see CLAUDE.md "Migrations must be reversible" | `migrations` job |

## Autofix tier (never blocks)

| Check | Behavior |
|-------|----------|
| `mix format` | Bot pushes `chore(autofix): mix format` commit back to the PR branch if formatting drifts. Only runs on in-repo PRs (not forks — token can't push). |

## Report tier (never blocks — findings appear as PR comments, inline review annotations, or GitHub Code Scanning)

| Report | Where the findings land |
|--------|------------------------|
| Credo (style/consistency lint) | Inline PR review comments via reviewdog |
| Sobelow (Phoenix security scanner) | GitHub Code Scanning alerts (SARIF) |
| Dialyzer (type check) | PR comment with collapsible report |
| mix_audit (dep CVE check) | PR comment listing known vulnerabilities |
| Coverage + slowest tests | PR comment (via ExCoveralls) |
| Reach (`mix reach.check --arch --smells`) | Architecture / data-flow / smell findings on top of `:boundary`. Local-only for now (no CI job yet); run `mix reach.inspect` for the interactive HTML report. |

## Nightly

| Job | Purpose |
|-----|---------|
| `mix test` × 10 with random seeds | Detects flaky tests. Opens a `flake`/`ci`-tagged GitHub issue on any failure. See [.github/workflows/nightly.yml](../.github/workflows/nightly.yml). |

## How the guardrails map to the code rules in CLAUDE.md

- **Tests required** → enforced by the `test` job (all PRs run the full suite)
- **Architecture boundaries** → enforced by `:boundary` during `mix compile`
- **Migration reversibility** → enforced by `mix migrations.check`
- **Git hygiene** → not automated; reviewed at PR time per [git.md](git.md)
- **Code style** → non-blocking (credo + format autofix) so style nits don't stall real work

## When a guardrail fires

- **Compile error / boundary warning**: the message names the file, line, and specific rule. Don't widen `exports:` to silence it — see CLAUDE.md "When you see a boundary warning".
- **Migration rollback fails in CI**: either fix the `down/0`, or if the migration is genuinely one-way, `raise Ecto.MigrationError` with `"irreversible: …"`.
- **Secret-scan hit**: remove the secret, rotate it, and if it's a false positive add the pattern to the scanner's allowlist (`.github/scripts/secret-scan.sh`).
- **Credo / Sobelow / Dialyzer / audit**: non-blocking. Address in a follow-up commit if the finding is real; ignore if false positive.
