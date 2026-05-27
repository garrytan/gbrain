defmodule GBrain.Repo.Migrations.CreateHarnessSecurityFindings do
  use Ecto.Migration

  # Stores results of `openclaw security audit --fix --json` runs that
  # the brain entrypoint emits on every boot. The mothership scoops the
  # JSON out of the boot log (see GBrain.Harnesses.OpenClaw.SecurityAudit)
  # and inserts one row per finding.
  #
  # `runtime` is generic so a future hermes runtime can write to the
  # same table (with its own audit shape) — the column distinguishes
  # rows in case different runtimes report overlapping `check_id`s.
  #
  # `outcome` captures the operator-actionable distinction openclaw's
  # `--fix` introduces: some findings auto-remediate on this boot
  # (`:auto_fixed`), the rest just sit there until an operator does
  # something about them (`:requires_action`). Operators triage the
  # second set; the first set is informational.
  #
  # `raw` is the full audit-row jsonb for forensics: openclaw can add
  # fields to its audit output between releases, and we don't want to
  # lose detail by extracting only what we currently know how to
  # render. Cheap insurance.

  def change do
    create table(:harness_security_findings) do
      add :harness_id, references(:harnesses, on_delete: :delete_all), null: false
      add :runtime, :string, null: false, default: "openclaw"

      # openclaw's stable identifier for a finding class (e.g.
      # `gateway.bind.lan_without_auth`, `tools.exec.dangerous_safe_bin`).
      add :check_id, :string, null: false
      # openclaw's severity bucket: "info" | "warning" | "critical".
      add :severity, :string, null: false
      add :summary, :text, null: false
      add :outcome, :string, null: false

      # Full audit-row payload as openclaw emitted it. Lets us add new
      # rendering or queries later without re-running the audit. We do
      # NOT query on subfields of `raw`; queries go through the
      # promoted columns above (check_id, severity, outcome).
      add :raw, :map, null: false, default: %{}

      # `inserted_at` only — findings are append-only; an updated_at
      # would imply they're mutable, which they aren't.
      timestamps(type: :utc_datetime_usec, updated_at: false)
    end

    # Operator surfaces want the last-N findings for a brain ordered
    # newest-first.
    create index(:harness_security_findings, [:harness_id, :inserted_at])

    # The triage view filters by outcome (operators care about
    # `requires_action`); index it to keep that query cheap as the
    # table grows boot-by-boot.
    create index(:harness_security_findings, [:harness_id, :outcome, :inserted_at])
  end
end
