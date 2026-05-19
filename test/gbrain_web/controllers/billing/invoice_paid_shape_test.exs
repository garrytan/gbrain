defmodule GBrainWeb.Billing.InvoicePaidShapeTest do
  @moduledoc """
  Recorded-fixture regression test for the `invoice.paid` event shape.

  Pins the parser against a real Stripe delivery captured from the
  staging account on Stripe API version `2026-03-25.dahlia`. That
  version moved subscription references off the top-level
  `invoice.subscription` (now `null`) onto
  `invoice.parent.subscription_details.subscription`, and made the
  top-level `period_start`/`period_end` fields degenerate (both set
  to the invoice's creation timestamp). The real billing-cycle window
  is on `lines.data[0].period`.

  Pre-dahlia code looked at the top-level fields and silently no-op'd
  on every paid invoice — paying customers got no allowance period
  minted. This test fails loudly if anyone ever walks the
  extractor back to the legacy-only shape.

  Re-record the fixture (`test/fixtures/stripe/invoice_paid_dahlia.json`)
  whenever Stripe changes the shape *again*, and update the assertions
  in the same commit.
  """
  use GBrainWeb.ConnCase, async: false
  import GBrain.TestHelpers
  alias GBrain.{Credits.AllowancePeriod, Harnesses, Repo}
  alias GBrain.Harnesses.Entitlement

  @fixture_path "test/fixtures/stripe/invoice_paid_dahlia.json"

  defp load_event_with_subscription(sub_id) do
    raw = File.read!(@fixture_path) |> Jason.decode!()

    # Swap the real sub_id from the captured event for one the test
    # owns. Keeps the rest of the shape intact.
    obj = raw["data"]["object"]
    {real_sub, _} = pop_in(obj, ["parent", "subscription_details", "subscription"])

    obj
    |> put_in(["parent", "subscription_details", "subscription"], sub_id)
    |> tap(fn _ -> _ = real_sub end)
    |> then(&put_in(raw, ["data", "object"], &1))
  end

  test "an invoice.paid in the dahlia shape mints an allowance period" do
    org = org_fixture()
    harness = harness_fixture(org)
    {:ok, _} = Harnesses.record_entitlement(harness, "sub_test_dahlia", "explorer")
    ent = Repo.get_by!(Entitlement, harness_id: harness.id)

    body = Jason.encode!(load_event_with_subscription("sub_test_dahlia"))

    conn =
      build_conn()
      |> put_req_header("content-type", "application/json")
      |> post(~p"/billing/webhooks/stripe", body)

    assert conn.status == 200

    period = Repo.one(AllowancePeriod)
    assert period != nil, "expected an allowance_periods row to be minted"
    assert period.entitlement_id == ent.id
    assert period.allowance_cents == ent.allowance_cents

    # Period must come from lines.data[0].period — top-level
    # period_start/period_end on dahlia invoices are degenerate.
    assert DateTime.compare(period.period_end_at, period.period_start_at) == :gt,
           "period_end_at must be after period_start_at; the degenerate top-level " <>
             "timestamps must NOT be used"
  end
end
