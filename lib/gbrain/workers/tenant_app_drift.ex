defmodule GBrain.Workers.TenantAppDrift do
  @moduledoc """
  Periodic Oban job that reconciles live Fly app state against the
  brains DB. Runs hourly via Oban Cron in deployed targets; a no-op
  in dev/test (Docker / Stub adapters return `[]` from
  `list_org_apps/0`).

  Findings categories — see `GBrain.Harnesses.audit_tenant_drift/0`:
    * `orphans` — Fly tenant apps with no matching Brain row.
    * `missing` — Brain rows whose Fly app doesn't exist.
    * `unknown` — Fly apps in our org that don't match any expected
      pattern and aren't in the operator allowlist
      (`:gbrain, :fly, :allowlisted_apps`).

  This job logs warnings; it does NOT auto-destroy or auto-create
  anything. Drift is the cue for a human to look at the data and
  decide whether to clean up or update the allowlist. Auto-deletion
  on the strength of a drift signal alone is exactly the kind of
  thing the safety layers in `Adapters.Fly.Safety` are designed to
  prevent.
  """

  use Oban.Worker, queue: :health, max_attempts: 1

  require Logger

  alias GBrain.Harnesses

  @impl Oban.Worker
  def perform(%Oban.Job{}) do
    case Harnesses.audit_tenant_drift() do
      {:ok, :not_applicable} ->
        :ok

      {:ok, %{orphans: [], missing: [], unknown: []}} ->
        Logger.info("[drift] Fly state matches DB — nothing to flag")
        :ok

      {:ok, findings} ->
        log_findings(findings)
        :ok

      {:error, reason} ->
        # Don't raise — Oban would retry, but with max_attempts: 1
        # it'd just discard the job. Log and move on; next hour's run
        # will retry naturally.
        Logger.error("[drift] audit failed: #{inspect(reason)}")
        :ok
    end
  end

  defp log_findings(%{orphans: orphans, missing: missing, unknown: unknown}) do
    if orphans != [] do
      Logger.warning("[drift] orphan tenant apps (Fly has, DB doesn't): #{inspect(orphans)}")
    end

    if missing != [] do
      Logger.warning("[drift] missing tenant apps (DB has, Fly doesn't): #{inspect(missing)}")
    end

    if unknown != [] do
      Logger.warning(
        "[drift] unknown apps in org (not mothership, not tenant, not allowlisted): " <>
          "#{inspect(unknown)}. If operator-managed, add to :gbrain, :fly, :allowlisted_apps."
      )
    end
  end
end
