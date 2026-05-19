defmodule GBrain.Workers.MeteringReconcileTest do
  @moduledoc """
  Pin the reconcile worker's three identities: a clean ledger reports
  zero drift, and each kind of deliberately-seeded mismatch surfaces
  in the right bucket of the drift report.
  """
  use GBrain.DataCase, async: true
  import GBrain.TestHelpers
  import Ecto.Query

  alias GBrain.{Credits, Harnesses, Repo}
  alias GBrain.Credits.AllowancePeriod
  alias GBrain.Harnesses.Entitlement
  alias GBrain.Inference.Usage
  alias GBrain.Orgs.Org
  alias GBrain.Workers.MeteringReconcile

  defp insert_usage!(harness, attrs) do
    base = %{
      harness_id: harness.id,
      provider: "anthropic",
      model: "claude-haiku-4-5-20251001",
      endpoint: "messages",
      status: "ok",
      upstream_status: 200,
      duration_ms: 50,
      input_tokens: 10,
      output_tokens: 20
    }

    %Usage{}
    |> Usage.changeset(Map.merge(base, attrs))
    |> Repo.insert!()
  end

  describe "run/0 — clean ledger" do
    test "fresh setup reports zero drift" do
      report = MeteringReconcile.run()

      assert report.balance_drift == []
      assert report.period_drift == []
      assert report.daily_drift == []
    end

    test "deposits + matching consumption nets to balance, no drift reported" do
      org = org_fixture()
      harness = harness_fixture(org)

      {:ok, _} =
        Credits.add_customer_credits(org.id, %{
          kind: "admin_grant",
          amount_cents: 1000,
          source: "ministry",
          idempotency_key: "rec_grant_#{org.id}"
        })

      # Drain 200¢ via inference_usage so balance reads 800¢.
      insert_usage!(harness, %{
        cost_cents: 200,
        paid_from: "customer_credits"
      })

      Repo.update_all(
        from(o in Org, where: o.id == ^org.id),
        set: [customer_credits_cents: 800]
      )

      report = MeteringReconcile.run()
      assert report.balance_drift == []
    end
  end

  describe "balance identity" do
    test "flags an org whose cached balance disagrees with the ledger" do
      org = org_fixture()

      {:ok, _} =
        Credits.add_customer_credits(org.id, %{
          kind: "admin_grant",
          amount_cents: 1000,
          source: "ministry",
          idempotency_key: "rec_drift_#{org.id}"
        })

      # Clobber the cache to simulate a missed cache update.
      Repo.update_all(
        from(o in Org, where: o.id == ^org.id),
        set: [customer_credits_cents: 999]
      )

      report = MeteringReconcile.run()
      org_id = org.id

      assert {^org_id, 1000, 999, -1} =
               Enum.find(report.balance_drift, fn {id, _, _, _} -> id == org_id end)
    end
  end

  describe "period identity" do
    test "flags a period whose consumed_cents disagrees with the usage sum" do
      org = org_fixture()
      harness = harness_fixture(org)
      {:ok, _} = Harnesses.record_entitlement(harness, "sub_recon", "explorer")
      ent = Repo.get_by!(Entitlement, harness_id: harness.id)

      {:ok, period} =
        Credits.mint_period(ent, %{
          period_start_at: DateTime.utc_now(),
          period_end_at: DateTime.utc_now() |> DateTime.add(30 * 86400, :second),
          allowance_cents: 10_000,
          stripe_invoice_id: "in_recon_p"
        })

      insert_usage!(harness, %{
        cost_cents: 5,
        paid_from: "allowance",
        allowance_period_id: period.id
      })

      # Granular sum = 5; cache says 99.
      Repo.update_all(
        from(p in AllowancePeriod, where: p.id == ^period.id),
        set: [consumed_cents: 99]
      )

      report = MeteringReconcile.run()

      assert Enum.any?(report.period_drift, fn {pid, expected, actual, diff} ->
               pid == period.id and expected == 5 and actual == 99 and diff == 94
             end)
    end
  end

  describe "daily-rollup identity" do
    test "flags an inference_daily row whose cost disagrees with the granular sum" do
      org = org_fixture()
      harness = harness_fixture(org)
      {:ok, _} = Harnesses.record_entitlement(harness, "sub_daily_recon", "explorer")
      ent = Repo.get_by!(Entitlement, harness_id: harness.id)

      insert_usage!(harness, %{cost_cents: 3, paid_from: "customer_credits"})
      insert_usage!(harness, %{cost_cents: 4, paid_from: "customer_credits"})

      # Granular sum = 7. Seed daily with 99 to simulate drift.
      Repo.query!(
        """
        INSERT INTO inference_daily
          (date, entitlement_id, cost_cents, call_count, inserted_at, updated_at)
        VALUES (CURRENT_DATE, $1, 99, 2, NOW(), NOW())
        """,
        [ent.id]
      )

      report = MeteringReconcile.run()

      assert Enum.any?(report.daily_drift, fn {_date, eid, expected, actual, diff} ->
               eid == ent.id and expected == 7 and actual == 99 and diff == 92
             end)
    end
  end

  describe "alert emission" do
    test "emits a telemetry event on drift" do
      org = org_fixture()

      {:ok, _} =
        Credits.add_customer_credits(org.id, %{
          kind: "admin_grant",
          amount_cents: 500,
          source: "ministry",
          idempotency_key: "rec_tele_#{org.id}"
        })

      Repo.update_all(
        from(o in Org, where: o.id == ^org.id),
        set: [customer_credits_cents: 0]
      )

      test_pid = self()
      handler_id = "test-recon-#{System.unique_integer([:positive])}"

      :telemetry.attach(
        handler_id,
        [:gbrain, :metering, :reconcile_drift],
        fn _event, measurements, _meta, _config ->
          send(test_pid, {:drift_telemetry, measurements})
        end,
        nil
      )

      MeteringReconcile.run()
      assert_receive {:drift_telemetry, %{balance_count: n}} when n > 0
      :telemetry.detach(handler_id)
    end

    test "no telemetry emitted when everything reconciles cleanly" do
      test_pid = self()
      handler_id = "test-clean-#{System.unique_integer([:positive])}"

      :telemetry.attach(
        handler_id,
        [:gbrain, :metering, :reconcile_drift],
        fn _event, measurements, _meta, _config ->
          send(test_pid, {:drift_telemetry, measurements})
        end,
        nil
      )

      MeteringReconcile.run()
      refute_receive {:drift_telemetry, _}, 100
      :telemetry.detach(handler_id)
    end
  end

  describe "perform/1" do
    test "the Oban-shaped entry point returns :ok regardless of drift" do
      assert :ok = MeteringReconcile.perform(%Oban.Job{args: %{}})
    end
  end
end
