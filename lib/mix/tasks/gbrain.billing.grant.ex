defmodule Mix.Tasks.Gbrain.Billing.Grant do
  @moduledoc """
  Manually grant customer credits to an org. Used for support
  remediation (refund-as-credit), comp accounts, or VIP top-ups.

  Routes through `Credits.add_customer_credits/2` so the deposit lands
  on the running balance AND a `credit_transactions` row is written
  (`kind: "admin_grant"`, `source: "ministry"`, idempotency_key
  unique per call).

  ## Usage

      mix gbrain.billing.grant ORG=42 CENTS=5000 NOTE="refund — case 1234"

  CENTS is the amount in cents (5000 = \$50.00). NOTE is optional and
  goes into the ledger row's metadata.
  """
  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  alias GBrain.Credits

  @shortdoc "Grant customer credits to an org via the ministry ledger"

  def run(args) do
    Mix.Task.run("app.start")

    org_id =
      case args |> arg("ORG") |> Integer.parse() do
        {n, ""} -> n
        _ -> Mix.raise("ORG=<id> is required (an integer org id)")
      end

    cents =
      case args |> arg("CENTS") |> Integer.parse() do
        {n, ""} when n > 0 -> n
        _ -> Mix.raise("CENTS=<positive integer> is required")
      end

    note = arg(args, "NOTE")

    idempotency_key =
      "ministry_grant:#{org_id}:#{System.system_time(:second)}:#{:rand.uniform(1_000_000)}"

    case Credits.add_customer_credits(org_id, %{
           kind: "admin_grant",
           amount_cents: cents,
           source: "ministry",
           idempotency_key: idempotency_key,
           metadata: %{"note" => note, "issued_by" => "mix gbrain.billing.grant"}
         }) do
      {:ok, %{balance_cents: balance}} ->
        Mix.shell().info("✓ Granted $#{dollars(cents)} to org #{org_id}.")
        Mix.shell().info("  New balance: $#{dollars(balance)}")
        Mix.shell().info("  Ledger row idempotency_key: #{idempotency_key}")

      {:ok, :duplicate} ->
        Mix.raise("Idempotency key collision — try again in a second.")

      {:error, changeset} ->
        Mix.raise("Grant failed: #{inspect(changeset.errors)}")
    end
  end

  defp arg(args, key) do
    Enum.find_value(args, "", fn arg ->
      case String.split(arg, "=", parts: 2) do
        [^key, val] -> val
        _ -> nil
      end
    end)
  end

  defp dollars(cents),
    do:
      "#{div(cents, 100)}.#{rem(cents, 100) |> Integer.to_string() |> String.pad_leading(2, "0")}"
end
