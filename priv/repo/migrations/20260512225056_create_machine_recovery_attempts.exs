defmodule GBrain.Repo.Migrations.CreateMachineRecoveryAttempts do
  use Ecto.Migration

  def change do
    create table(:machine_recovery_attempts) do
      add :machine_id, references(:machines, on_delete: :delete_all), null: false
      add :attempt_count, :integer, null: false
      add :action, :string, null: false
      add :started_at, :utc_datetime_usec, null: false
      add :finished_at, :utc_datetime_usec
      add :result, :string
      add :reason, :text

      timestamps(type: :utc_datetime_usec, updated_at: false)
    end

    # Hot path: "give me the most recent attempt for this machine".
    # `Fleet.Recovery` calls this per candidate every tick to compute
    # the next attempt number + cooldown gate.
    create index(:machine_recovery_attempts, [:machine_id, :started_at])

    # Hot path: "is there an in-flight attempt for this machine?"
    # Partial index keeps the live set tiny — finished rows aren't in
    # it.
    create index(:machine_recovery_attempts, [:machine_id],
             where: "finished_at IS NULL",
             name: :machine_recovery_attempts_in_flight_idx
           )
  end
end
