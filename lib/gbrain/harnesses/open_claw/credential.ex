defmodule GBrain.Harnesses.OpenClaw.Credential do
  @moduledoc """
  Per-brain auth state for the openclaw gateway. The mothership reads
  this row, decrypts `auth_token`, and sends it as
  `connect.params.auth.token` when opening the operator-role WS to a
  brain's gateway.

  Per-agent on purpose — when hermes (or any future agent) lands, it
  gets `hermes_credentials` separately, with its own auth shape. We
  never collapse this into a polymorphic `agent_credentials` table
  with a `:type` column. See CLAUDE.md → "Per-agent tables, not
  generic agent tables" and `docs/architecture.md → "Two axes"`.

  The `auth_token` column is encrypted at rest via Cloak
  (`GBrain.Encrypted.Binary`). Plaintext only exists in mothership
  memory at the moment of WS connect; never in pg_dump output.
  """

  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  schema "openclaw_credentials" do
    field :auth_token, GBrain.Encrypted.Binary

    belongs_to :harness, GBrain.Harnesses.Harness

    timestamps(type: :utc_datetime_usec)
  end

  @doc """
  Generate a fresh 32-byte random token. Caller stamps it into both
  the credentials row (encrypted) and the brain's openclaw config (in
  the runtime container's volume) at provision time.
  """
  @spec generate_token() :: binary()
  def generate_token, do: :crypto.strong_rand_bytes(32) |> Base.url_encode64(padding: false)

  def create_changeset(attrs) do
    %__MODULE__{}
    |> cast(attrs, [:harness_id, :auth_token])
    |> validate_required([:harness_id, :auth_token])
    |> unique_constraint(:harness_id)
    |> foreign_key_constraint(:harness_id)
  end
end
