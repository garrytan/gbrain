defmodule Mix.Tasks.Gbrain.Billing.Unfreeze do
  @moduledoc """
  Clear the credit-frozen flag on an org. Resumes inference debit and
  auto-recharge.

  Use after a dispute has been resolved (lost a chargeback, customer
  settled, etc.) or after a manual freeze is no longer needed.

  ## Usage

      mix gbrain.billing.unfreeze ORG=42
  """
  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  alias GBrain.Orgs.Org
  alias GBrain.Repo

  import Ecto.Query

  @shortdoc "Resume credit operations on a previously-frozen org"

  def run(args) do
    Mix.Task.run("app.start")

    org_id =
      case args |> arg("ORG") |> Integer.parse() do
        {n, ""} -> n
        _ -> Mix.raise("ORG=<id> is required (an integer org id)")
      end

    org = Repo.get(Org, org_id) || Mix.raise("org #{org_id} not found")

    unless org.credit_frozen do
      Mix.shell().info("Org #{org_id} is not frozen. Nothing to do.")
      System.halt(0)
    end

    {1, _} =
      from(o in Org, where: o.id == ^org_id)
      |> Repo.update_all(
        set: [credit_frozen: false, credit_frozen_reason: nil, updated_at: DateTime.utc_now()]
      )

    Mix.shell().info("✓ Org #{org_id} credit operations resumed.")
    Mix.shell().info("  Previous reason: #{org.credit_frozen_reason || "(none)"}")
  end

  defp arg(args, key) do
    Enum.find_value(args, "", fn arg ->
      case String.split(arg, "=", parts: 2) do
        [^key, val] -> val
        _ -> nil
      end
    end)
  end
end
