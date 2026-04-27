defmodule GBrain.Repo.Migrations.NullExistingMcpTokens do
  @moduledoc """
  The `tenants.mcp_token_encrypted` column stored plaintext tokens before
  the field type was switched to `GBrain.Encrypted.Binary`. Old plaintext
  values won't decrypt under Cloak and would crash on read.

  Null them out so `ProvisionJob.ensure_mcp_token!/1` regenerates an
  encrypted token on the next provision. Safe because no production
  tenants had their mcp_token in active use — it was declared on the
  schema but never populated until the central-mint work landed.
  """
  use Ecto.Migration

  def up do
    execute "UPDATE tenants SET mcp_token_encrypted = NULL"
  end

  def down, do: :ok
end
