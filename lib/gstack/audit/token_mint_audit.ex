defmodule GStack.Audit.TokenMintAudit do
  @moduledoc """
  Audit log for every Google access-token mint. Written from
  `GStack.OAuth.Google.Tokens.mint/3` on both success and failure so
  operators can answer "what Gmail data did tenant X pull, and when?"
  during incident response.
  """
  use Ecto.Schema
  import Ecto.Changeset

  @outcomes ~w(success not_connected no_refresh_token refresh_failed invalid_account other)a

  schema "token_mint_audit" do
    field :tenant_id, :integer
    field :account_email, :string
    field :scope, :string
    field :outcome, Ecto.Enum, values: @outcomes
    field :error_reason, :string
    field :caller_ip, :string

    timestamps(type: :utc_datetime_usec, updated_at: false)
  end

  def changeset(record, attrs) do
    record
    |> cast(attrs, [:tenant_id, :account_email, :scope, :outcome, :error_reason, :caller_ip])
    |> validate_required([:tenant_id, :account_email, :outcome])
  end

  def outcomes, do: @outcomes
end
