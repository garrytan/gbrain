defmodule GStack.Audit do
  @moduledoc """
  Audit-log writers. Fire-and-forget persistence of security-relevant
  events. Never raises — audit failures must not break the thing being
  audited.
  """

  require Logger
  alias GStack.Repo
  alias GStack.Audit.{EnrichmentAudit, TokenMintAudit}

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

  @doc """
  Record one email-enrich-loop run (either from first-boot catch-up burst or
  the steady-state 3-hour cycle). Same fire-and-forget posture as
  `record_token_mint/1` — never raises, never blocks the caller.
  """
  @spec record_enrichment(map()) :: :ok
  def record_enrichment(attrs) do
    try do
      %EnrichmentAudit{}
      |> EnrichmentAudit.changeset(attrs)
      |> Repo.insert()
    rescue
      err ->
        Logger.error("enrichment_audit insert failed: #{inspect(err)}")
    catch
      kind, reason ->
        Logger.error("enrichment_audit insert crashed: #{kind} #{inspect(reason)}")
    end

    :ok
  end
end
