defmodule GBrain.Repo.Migrations.CreateHealthTables do
  @moduledoc """
  Phase 7.1 — health schema for both runtimes (Harness + Memory).
  Per-runtime tables (per the existing pattern: per-agent tables, not
  generic agent tables).

  Four tables:

    * `memory_health` — 1:1 with `memory_machines`. Current observed
      state + per-tick mutable counters. Updated every tick (cheap
      column writes); status only flips on transitions.
    * `memory_health_transitions` — append-only history. One row per
      status change, never per probe.
    * `harness_health` — 1:1 with `machines` (the Harness machine
      table — kept name from before the rename for backward compat).
    * `harness_health_transitions` — append-only history.

  Reversible (`def change`).

  See `docs/healthcheck.md` for the contract; `docs/plans/healthcheck.md`
  for the design rationale.
  """
  use Ecto.Migration

  def change do
    create table(:memory_health) do
      add :machine_id, references(:memory_machines, on_delete: :delete_all), null: false

      # Derived status. Default :unknown until first probe lands.
      add :status, :string, null: false, default: "unknown"

      # Human-readable explanation for the current status (e.g.
      # "app degraded for 3 ticks", "machine unhealthy"). Nullable
      # for :healthy.
      add :reason, :string

      # Which layer caused the current status: "machine" | "app" |
      # "both" | NULL (when status is :healthy).
      add :layer, :string

      # Hysteresis counter — increments per tick where derivation
      # returned status != :healthy; resets on :healthy. Persisted
      # so it survives mothership restart.
      add :consecutive_failures, :integer, null: false, default: 0

      # Timestamp of the most recent probe attempt — written every
      # tick regardless of whether status changed. Lets operators
      # see "is the monitor still probing this machine?"
      add :last_probed_at, :utc_datetime_usec

      # Most recent raw probe results, for diagnostic display in
      # `mix gbrain.brain.info`. Strings rather than enums so we
      # don't have to migrate when adapters add atoms.
      add :last_l1, :string
      add :last_l2, :string

      timestamps(type: :utc_datetime_usec)
    end

    create unique_index(:memory_health, [:machine_id])
    create index(:memory_health, [:status])

    create table(:memory_health_transitions) do
      add :machine_id, references(:memory_machines, on_delete: :delete_all), null: false

      add :from_status, :string
      add :to_status, :string, null: false
      add :reason, :string
      add :layer, :string

      # Snapshot of probe inputs at transition time, for retrospective
      # debugging. {l1: ..., l2: ..., consecutive_failures: ...}.
      add :payload, :map

      # When the transition happened. Distinct from inserted_at so
      # it's clear this is the *event* time, not the row write time.
      add :at, :utc_datetime_usec, null: false

      timestamps(type: :utc_datetime_usec)
    end

    create index(:memory_health_transitions, [:machine_id, :at])

    create table(:harness_health) do
      add :machine_id, references(:machines, on_delete: :delete_all), null: false
      add :status, :string, null: false, default: "unknown"
      add :reason, :string
      add :layer, :string
      add :consecutive_failures, :integer, null: false, default: 0
      add :last_probed_at, :utc_datetime_usec
      add :last_l1, :string
      add :last_l2, :string

      timestamps(type: :utc_datetime_usec)
    end

    create unique_index(:harness_health, [:machine_id])
    create index(:harness_health, [:status])

    create table(:harness_health_transitions) do
      add :machine_id, references(:machines, on_delete: :delete_all), null: false
      add :from_status, :string
      add :to_status, :string, null: false
      add :reason, :string
      add :layer, :string
      add :payload, :map
      add :at, :utc_datetime_usec, null: false

      timestamps(type: :utc_datetime_usec)
    end

    create index(:harness_health_transitions, [:machine_id, :at])
  end
end
