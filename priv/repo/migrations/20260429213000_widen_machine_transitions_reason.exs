defmodule GBrain.Repo.Migrations.WidenMachineTransitionsReason do
  use Ecto.Migration

  @moduledoc """
  `reason` was varchar(255). Provision-failure reasons embed a
  formatted adapter error and overflow that limit, which crashes the
  transition logger and leaves the machine row stranded in the
  intermediate status. Switch to text so any human-readable reason
  fits.
  """

  def up do
    alter table(:machine_transitions) do
      modify :reason, :text
    end
  end

  def down do
    alter table(:machine_transitions) do
      modify :reason, :string
    end
  end
end
