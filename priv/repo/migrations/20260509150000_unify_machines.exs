defmodule GBrain.Repo.Migrations.UnifyMachines do
  @moduledoc """
  Collapse two parallel machine layers into one.

  Before this migration there were two independent machine tables —
  `machines` (with `harness_id`) and `memory_machines` (with `memory_id`)
  — each with its own id sequence and its own per-side health/fly_detail
  companions. That meant `id=5` could refer to two different rows, and
  on Fly the per-tenant app-name builder couldn't even disambiguate
  which side a machine belonged to.

  After this migration:

    * `machines` is the single infra table — pure compute (CPU/memory/
      volume/network/external_id/status). No FK to any application.
    * `harnesses.machine_id` and `memories.machine_id` point at it.
    * `harness_health` / `harness_health_transitions` are renamed to
      `machine_health` / `machine_health_transitions` since they're
      now keyed off the unified table.
    * `memory_machines`, `memory_machine_fly_details`, `memory_health`,
      and `memory_health_transitions` are dropped — those tables held
      zero rows in every environment when this migration shipped, so
      no data migration is needed.
    * The Memory side's OAuth pairing fields move from
      `memory_machines` (gone) to `memories` directly, since they
      describe the upstream gbrain instance, not the compute.

  Irreversible by design — once `machines.harness_id` is dropped the
  pre-migration association can't be reconstructed, even though we
  populate `harnesses.machine_id` from it on the way through. See
  CLAUDE.md → "Migrations must be reversible".
  """
  use Ecto.Migration

  def up do
    alter table(:harnesses) do
      add :machine_id, references(:machines, on_delete: :nilify_all)
    end

    execute """
    UPDATE harnesses h
       SET machine_id = m.id
      FROM machines m
     WHERE m.harness_id = h.id
    """

    create index(:harnesses, [:machine_id])

    drop_if_exists index(:machines, [:harness_id])

    alter table(:machines) do
      remove :harness_id
    end

    alter table(:memories) do
      add :machine_id, references(:machines, on_delete: :nilify_all)
      add :internal_client_id, :string
      add :internal_client_secret_enc, :binary
    end

    create index(:memories, [:machine_id])

    drop table(:memory_health_transitions)
    drop table(:memory_health)
    drop table(:memory_machine_fly_details)
    drop table(:memory_machines)

    rename table(:harness_health), to: table(:machine_health)
    rename table(:harness_health_transitions), to: table(:machine_health_transitions)
  end

  def down do
    raise Ecto.MigrationError,
      message:
        "irreversible: dropped machines.harness_id and the memory_* compute tables; " <>
          "the original per-side associations and any rows in the dropped tables can't be reconstructed."
  end
end
