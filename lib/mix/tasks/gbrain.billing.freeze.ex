defmodule Mix.Tasks.Gbrain.Billing.Freeze do
  @moduledoc """
  Freeze credit operations on an org. Halts inference debit and any
  auto-recharge until `mix gbrain.billing.unfreeze ORG=<id>` clears.

  Stripe disputes already do this automatically (see the
  `charge.dispute.created` webhook handler); this is the manual lever
  for support situations (compromised account suspected, customer
  asked us to pause, etc.).

  ## Usage

      mix gbrain.billing.freeze ORG=42 REASON="customer requested pause"
  """
  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  alias GBrain.Credits

  @shortdoc "Halt an org's credit operations"

  def run(args) do
    Mix.Task.run("app.start")

    org_id =
      case args |> arg("ORG") |> Integer.parse() do
        {n, ""} -> n
        _ -> Mix.raise("ORG=<id> is required (an integer org id)")
      end

    reason = arg(args, "REASON")
    reason = if reason == "", do: "manual_freeze:ministry", else: reason

    :ok = Credits.freeze_org_credits(org_id, reason)

    Mix.shell().info("✓ Org #{org_id} credit operations frozen.")
    Mix.shell().info("  Reason: #{reason}")
    Mix.shell().info("  Unfreeze with: mix gbrain.billing.unfreeze ORG=#{org_id}")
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
