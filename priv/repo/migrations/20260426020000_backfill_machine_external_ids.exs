defmodule GBrain.Repo.Migrations.BackfillMachineExternalIds do
  use Ecto.Migration

  @moduledoc """
  Pre-existing `machines` rows have no `external_id` because the column
  was added after they were provisioned. Without it, `OpenClaw.send_message/3`
  can't address the container/VM and chat silently rejects with
  `:no_machine` even though status reads `:running`.

  Backfill per adapter:
    * docker — name is `gbrain-b<brain_id>` (see
      `GBrain.Infra.Adapters.Docker.machine_name/1`).
    * fly    — id was already stored in `machine_fly_details.fly_machine_id`;
      copy it across.
  """

  def up do
    execute("""
    UPDATE machines
    SET external_id = 'gbrain-b' || brain_id::text
    WHERE adapter = 'docker' AND external_id IS NULL
    """)

    execute("""
    UPDATE machines m
    SET external_id = d.fly_machine_id
    FROM machine_fly_details d
    WHERE d.machine_id = m.id
      AND m.adapter = 'fly'
      AND m.external_id IS NULL
    """)
  end

  def down do
    # Reversible by clearing back to NULL — the data is reconstructible
    # from the same sources on re-run.
    execute("UPDATE machines SET external_id = NULL")
  end
end
