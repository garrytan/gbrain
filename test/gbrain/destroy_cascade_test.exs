defmodule GBrain.DestroyCascadeTest do
  @moduledoc """
  Regression coverage for the metering-tier FK cascade migration
  (20260519021000_cascade_metering_fks). Pins the behavior: deleting
  a harness or an org pulls every dependent metering row with it.

  The pre-migration shape was `ON DELETE RESTRICT` everywhere, which
  silently broke the destroy flow once a brain had any inference
  history — the user saw "Tearing down" forever and the Oban job
  retried 5x then gave up. These tests fail loudly if anyone walks
  that back.
  """
  use GBrain.DataCase, async: true
  import GBrain.TestHelpers
  import Ecto.Query

  alias GBrain.{Credits, Harnesses, Orgs, Repo}
  alias GBrain.Credits.{AllowancePeriod, CreditTransaction}
  alias GBrain.Harnesses.{Entitlement, Harness}
  alias GBrain.Inference.Anthropic
  alias GBrain.Inference.Usage
  alias GBrain.Orgs.Org

  defp insert_usage(harness, paid_by_org_id, allowance_period_id) do
    %Usage{}
    |> Usage.changeset(%{
      harness_id: harness.id,
      paid_by_org_id: paid_by_org_id,
      allowance_period_id: allowance_period_id,
      provider: "anthropic",
      model: "claude-haiku-4-5-20251001",
      endpoint: "messages",
      status: "ok",
      upstream_status: 200,
      input_tokens: 10,
      output_tokens: 20,
      cost_cents: 1,
      duration_ms: 50
    })
    |> Repo.insert!()
  end

  defp insert_daily(ent_id, period_id) do
    Repo.query!(
      """
      INSERT INTO inference_daily
        (date, entitlement_id, allowance_period_id, cost_cents, call_count, inserted_at, updated_at)
      VALUES (CURRENT_DATE, $1, $2, 1, 1, NOW(), NOW())
      ON CONFLICT (date, entitlement_id) DO NOTHING
      """,
      [ent_id, period_id]
    )
  end

  defp count_daily(ent_id) do
    %{rows: [[n]]} =
      Repo.query!("SELECT COUNT(*) FROM inference_daily WHERE entitlement_id = $1", [ent_id])

    n
  end

  describe "Harnesses.delete/2 — cascade pulls every metering row" do
    test "destroying a brain with allowance period + daily rollup + inference rows succeeds" do
      org = org_fixture()
      harness = harness_fixture(org)
      {:ok, _ent} = Harnesses.record_entitlement(harness, "sub_cascade_h", "explorer")
      ent = Repo.get_by!(Entitlement, harness_id: harness.id)

      {:ok, period} =
        Credits.mint_period(ent, %{
          period_start_at: DateTime.utc_now(),
          period_end_at: DateTime.utc_now() |> DateTime.add(30 * 86400, :second),
          allowance_cents: 10_000,
          stripe_invoice_id: "in_cascade_h"
        })

      insert_usage(harness, nil, period.id)
      insert_usage(harness, nil, period.id)
      insert_daily(ent.id, period.id)

      assert :ok = Harnesses.delete(harness, cancel_subscription: false)

      assert Repo.get(Harness, harness.id) == nil
      assert Repo.get(Entitlement, ent.id) == nil
      assert Repo.get(AllowancePeriod, period.id) == nil
      assert Repo.aggregate(from(u in Usage, where: u.harness_id == ^harness.id), :count) == 0
      assert count_daily(ent.id) == 0
    end

    test "destroying a brain with no metering data still succeeds (no-history regression)" do
      org = org_fixture()
      harness = harness_fixture(org)

      assert :ok = Harnesses.delete(harness, cancel_subscription: false)
      assert Repo.get(Harness, harness.id) == nil
    end
  end

  describe "Orgs.delete/1 — cascade pulls credit_transactions + customer keys" do
    test "destroying an org with deposits + BYOK keys + BYOK-attributed usage succeeds" do
      payor = user_fixture()
      org = org_fixture(creator: payor)

      # Customer credit deposits
      {:ok, _} =
        Credits.add_customer_credits(org.id, %{
          kind: "admin_grant",
          amount_cents: 1000,
          source: "ministry",
          idempotency_key: "cascade_test_grant_#{org.id}"
        })

      # BYOK keys (auto-attach to nothing — no brains in this org)
      {:ok, _key} =
        Anthropic.Keys.set_customer_key(payor, "sk-ant-cascade-TEST", validator: fn _ -> :ok end)

      # BYOK-attributed inference row on a brain in a DIFFERENT org
      # (so the usage rows survive that brain's existence but
      # `paid_by_org_id` points at the org we're about to delete)
      other_org = org_fixture()
      other_harness = harness_fixture(other_org)
      insert_usage(other_harness, org.id, nil)

      # All brains in this org must be gone before Orgs.delete runs.
      # No brains here — go.
      assert :ok = Orgs.delete(org)

      assert Repo.get(Org, org.id) == nil
      assert Repo.aggregate(from(t in CreditTransaction, where: t.org_id == ^org.id), :count) == 0

      assert Repo.aggregate(
               from(k in Anthropic.Key, where: k.custodian_org_id == ^org.id),
               :count
             ) == 0

      # Usage rows whose paid_by_org_id == this org cascade out too.
      assert Repo.aggregate(from(u in Usage, where: u.paid_by_org_id == ^org.id), :count) == 0

      # The unrelated brain stays put — its harness_id is fine.
      assert Repo.get(Harness, other_harness.id) != nil
    end

    test "Orgs.delete refuses while brains still belong (existing invariant)" do
      org = org_fixture()
      _harness = harness_fixture(org)

      assert {:error, :brains_remaining} = Orgs.delete(org)
      assert Repo.get(Org, org.id) != nil
    end
  end
end
