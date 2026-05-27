defmodule GBrain.Repo.Migrations.AddRuntimeLayoutToMachines do
  use Ecto.Migration

  @moduledoc """
  Cache the brain's substrate version (read from /etc/gbrain-runtime-layout
  inside the container) on the machines row.

  Replaces the regex-on-image_ref detection that misrouted every Fly
  brain because the staging registry tag never matched the dev-only
  pattern (`:dev`). The brain itself knows what substrate it's on; the
  mothership reads from it on first exec and caches the result.

  Nullable: pre-existing rows fill in lazily on first exec after the
  migration. `recreate_machine` clears the column so the new image's
  layout is rediscovered.
  """

  def change do
    alter table(:machines) do
      add :runtime_layout, :string
    end
  end
end
