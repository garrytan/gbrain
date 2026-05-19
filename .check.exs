# `mix check` runs the full local gate set in one go — same set CI
# runs, so a green `mix check` locally means CI will be green too.
#
# Curated defaults (compile, format, mix_audit, credo, sobelow, test,
# dialyzer) come from ex_check itself. We layer on the two
# project-specific gates that CI also runs: xref cycle ratchet and
# the migrations reversibility check. See docs/guardrails.md.
[
  parallel: true,
  skipped: true,
  tools: [
    # Module-level dependency cycle ratchet — same threshold the CI
    # `compile` job enforces. New cycles fail the build.
    {:xref_cycles, "mix xref graph --format cycles --fail-above 6"},
    # Each migration's `down/0` must either undo `up/0` cleanly or
    # `raise Ecto.MigrationError` with an `"irreversible: ..."` message.
    # CLAUDE.md "Migrations must be reversible".
    {:migrations_check, "mix migrations.check"}
  ]
]
