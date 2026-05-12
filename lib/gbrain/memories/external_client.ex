defmodule GBrain.Memories.ExternalClient do
  @moduledoc """
  An OAuth client we minted on a tenant's Memory so an external agent
  (Claude Desktop, ChatGPT, a third-party harness) can reach the
  hosted gbrain through the mothership's proxy at `/brains/:id/mcp`.

  Two layers of credentials:

    * `our_token_hash` — SHA-256 of the bearer token *we* issue. Caller
      presents the raw token; we hash and look it up. Raw token is
      shown to the user once at creation, never stored.
    * `upstream_client_id` / `upstream_client_secret_enc` — the
      OAuth client_credentials we registered on the upstream gbrain
      instance. The proxy exchanges these for a short-lived access
      token on each request before forwarding. The tenant never sees
      the upstream secret; rotating *our* token doesn't require
      reaching back into the machine.
  """

  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  schema "memory_external_clients" do
    field :name, :string
    field :our_token_hash, :binary
    field :upstream_client_id, :string
    field :upstream_client_secret_enc, GBrain.Encrypted.Binary
    field :enabled, :boolean, default: true
    field :revoked_at, :utc_datetime_usec
    field :last_used_at, :utc_datetime_usec

    belongs_to :memory, GBrain.Memories.Memory

    timestamps(type: :utc_datetime_usec)
  end

  def create_changeset(attrs) do
    %__MODULE__{}
    |> cast(attrs, [
      :memory_id,
      :name,
      :our_token_hash,
      :upstream_client_id,
      :upstream_client_secret_enc
    ])
    |> validate_required([
      :memory_id,
      :name,
      :our_token_hash,
      :upstream_client_id,
      :upstream_client_secret_enc
    ])
    |> unique_constraint(:our_token_hash)
    |> foreign_key_constraint(:memory_id)
  end

  def revoke_changeset(%__MODULE__{} = client, now) do
    client
    |> cast(%{revoked_at: now}, [:revoked_at])
  end

  def touch_changeset(%__MODULE__{} = client, now) do
    client
    |> cast(%{last_used_at: now}, [:last_used_at])
  end

  def enabled_changeset(%__MODULE__{} = client, enabled) when is_boolean(enabled) do
    client
    |> cast(%{enabled: enabled}, [:enabled])
  end
end
