defmodule GStack.Audit do
  @moduledoc """
  Audit-log writers. Fire-and-forget persistence of security-relevant
  events. Never raises — audit failures must not break the thing being
  audited.
  """

  require Logger
  alias GStack.Repo
  alias GStack.Audit.TokenMintAudit

  @doc """
  Record one token-mint attempt (success or failure). Failures are
  recorded too so operators can spot suspicious access patterns.

  Never raises. Errors during insert are logged and swallowed — audit
  failures must not cascade into the operational path.
  """
  @spec record_token_mint(map()) :: :ok
  def record_token_mint(attrs) do
    try do
      %TokenMintAudit{}
      |> TokenMintAudit.changeset(attrs)
      |> Repo.insert()
    rescue
      err ->
        Logger.error("token_mint_audit insert failed: #{inspect(err)}")
    catch
      kind, reason ->
        Logger.error("token_mint_audit insert crashed: #{kind} #{inspect(reason)}")
    end

    :ok
  end
end
