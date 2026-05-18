defmodule GBrain.Inference.ReportsTest do
  @moduledoc """
  Pins the SQL aggregations that back the operator surface
  (`mix gbrain.harness.inference.usage` + `mix gbrain.inference.hot`).
  Costs come from hardcoded `GBrain.Inference.Pricing` — these tests
  use the real rates so they also pin "this model is priced" as a side
  effect.
  """
  use GBrain.DataCase, async: true

  alias GBrain.Inference
  alias GBrain.Inference.Reports
  alias GBrain.Harnesses.Entitlement, as: HarnessEntitlement
  alias GBrain.Repo

  import GBrain.TestHelpers

  # Real hardcoded rates from GBrain.Inference.Pricing:
  #   claude-haiku-4-5-20251001:  100c input / 500c output per M
  #   claude-sonnet-4-6:          300c input / 1500c output per M
  @haiku "claude-haiku-4-5-20251001"
  @sonnet "claude-sonnet-4-6"

  setup do
    org = org_fixture()
    harness = harness_fixture(org)
    {:ok, _} = HarnessEntitlement.changeset(%{harness_id: harness.id}) |> Repo.insert()

    %{harness: harness}
  end

  describe "summary/2 — per-consumer breakdown" do
    test "sums calls + tokens + cost; groups by model", %{harness: h} do
      base = %{
        provider: "anthropic",
        endpoint: "messages",
        duration_ms: 100,
        status: "ok",
        input_tokens: 1_000_000,
        output_tokens: 500_000
      }

      {:ok, _} = Inference.record_call({:harness, h.id}, Map.put(base, :model, @haiku))
      {:ok, _} = Inference.record_call({:harness, h.id}, Map.put(base, :model, @haiku))
      {:ok, _} = Inference.record_call({:harness, h.id}, Map.put(base, :model, @sonnet))

      summary = Reports.summary(h.id, ~U[2026-01-01 00:00:00Z])

      assert summary.calls == 3
      assert summary.input_tokens == 3_000_000
      assert summary.output_tokens == 1_500_000

      # Haiku: 2 × (1M × 100c + 500K × 500c) = 2 × 350 = 700
      # Sonnet: 1 × (1M × 300c + 500K × 1500c) = 1050
      # Total: 1750
      assert summary.cost_cents == 1750

      assert [haiku, sonnet] = summary.by_model
      assert haiku.model == @haiku and haiku.calls == 2 and haiku.cost_cents == 700
      assert sonnet.model == @sonnet and sonnet.calls == 1 and sonnet.cost_cents == 1050
    end

    test "ignores non-ok rows (shutoff, model_denied, upstream_error)", %{harness: h} do
      base = %{
        provider: "anthropic",
        model: @haiku,
        endpoint: "messages",
        duration_ms: 100,
        input_tokens: 1_000_000,
        output_tokens: 0
      }

      {:ok, _} = Inference.record_call({:harness, h.id}, Map.put(base, :status, "ok"))
      {:ok, _} = Inference.record_call({:harness, h.id}, Map.put(base, :status, "shutoff"))
      {:ok, _} = Inference.record_call({:harness, h.id}, Map.put(base, :status, "upstream_error"))

      summary = Reports.summary(h.id, ~U[2026-01-01 00:00:00Z])
      assert summary.calls == 1
      assert summary.cost_cents == 100
    end

    test "returns zeros + empty by_model when no calls", %{harness: h} do
      summary = Reports.summary(h.id, ~U[2026-01-01 00:00:00Z])

      assert summary.calls == 0
      assert summary.input_tokens == 0
      assert summary.output_tokens == 0
      assert summary.cost_cents == 0
      assert summary.by_model == []
    end

    test "unknown model → cost is 0 (fail-open; we log but don't block)", %{harness: h} do
      {:ok, _} =
        Inference.record_call({:harness, h.id}, %{
          provider: "anthropic",
          model: "claude-imaginary-2099",
          endpoint: "messages",
          duration_ms: 100,
          status: "ok",
          input_tokens: 1_000_000,
          output_tokens: 500_000
        })

      summary = Reports.summary(h.id, ~U[2026-01-01 00:00:00Z])
      assert summary.calls == 1
      assert summary.input_tokens == 1_000_000
      # Unknown model: Pricing.rate returns nil → cost_cents returns 0.
      # Surfaces as $0.00 in usage reports — operator should notice
      # tokens-without-dollars and add the model to the rate table.
      assert summary.cost_cents == 0
    end
  end

  describe "hot/2 — fleet-wide top spenders" do
    test "sorts consumers by cost desc", %{harness: h} do
      org = org_fixture()
      other = harness_fixture(org)

      {:ok, _} =
        HarnessEntitlement.changeset(%{harness_id: other.id}) |> Repo.insert()

      base = %{
        provider: "anthropic",
        model: @haiku,
        endpoint: "messages",
        duration_ms: 100,
        status: "ok"
      }

      # h: 5M input × 100c/M = 500 cents
      {:ok, _} =
        Inference.record_call(
          {:harness, h.id},
          Map.merge(base, %{input_tokens: 5_000_000, output_tokens: 0})
        )

      # other: 1M input × 100c/M = 100 cents
      {:ok, _} =
        Inference.record_call(
          {:harness, other.id},
          Map.merge(base, %{input_tokens: 1_000_000, output_tokens: 0})
        )

      rows = Reports.hot(~U[2026-01-01 00:00:00Z], 10)

      assert length(rows) == 2
      assert [first, second] = rows
      assert first.harness_id == h.id
      assert first.cost_cents == 500
      assert second.harness_id == other.id
      assert second.cost_cents == 100
    end

    test "limit caps the row count", %{harness: h} do
      {:ok, _} =
        Inference.record_call({:harness, h.id}, %{
          provider: "anthropic",
          model: @haiku,
          endpoint: "messages",
          duration_ms: 100,
          status: "ok",
          input_tokens: 1_000_000
        })

      assert [_one] = Reports.hot(~U[2026-01-01 00:00:00Z], 1)
    end

    test "empty when no calls in window", _ do
      assert Reports.hot(DateTime.utc_now(), 25) == []
    end
  end

  describe "platform-vs-customer-key split (paid_by_org_id)" do
    test "by_harness/1 splits cents by NULL (system) vs populated (customer-key)", %{harness: h} do
      org = h.org_id

      base = %{
        provider: "anthropic",
        model: @haiku,
        endpoint: "messages",
        duration_ms: 100,
        status: "ok",
        input_tokens: 1_000_000,
        output_tokens: 0
      }

      # System-paid call: paid_by_org_id = nil. Cost = 1M × 100c/M = 100c.
      {:ok, _} = Inference.record_call({:harness, h.id}, base)

      # customer-key-paid call: paid_by_org_id = harness.org_id. Cost = same shape.
      {:ok, _} =
        Inference.record_call({:harness, h.id}, Map.put(base, :paid_by_org_id, org))

      assert [row] = Reports.by_harness(~U[2026-01-01 00:00:00Z])
      assert row.harness_id == h.id
      assert row.platform_cents == 100
      assert row.customer_cents == 100
      assert row.customer_paid?
    end

    test "totals/1 sums platform and customer-key totals separately", %{harness: h} do
      org = h.org_id

      base = %{
        provider: "anthropic",
        model: @haiku,
        endpoint: "messages",
        duration_ms: 100,
        status: "ok",
        input_tokens: 1_000_000,
        output_tokens: 0
      }

      {:ok, _} = Inference.record_call({:harness, h.id}, base)
      {:ok, _} = Inference.record_call({:harness, h.id}, base)

      {:ok, _} =
        Inference.record_call({:harness, h.id}, Map.put(base, :paid_by_org_id, org))

      totals = Reports.totals(~U[2026-01-01 00:00:00Z])
      assert totals.platform_cents == 200
      assert totals.customer_cents == 100
      assert totals.calls == 3
    end

    test "by_provider/1 groups by provider and source", %{harness: h} do
      org = h.org_id

      base = %{
        provider: "anthropic",
        model: @haiku,
        endpoint: "messages",
        duration_ms: 100,
        status: "ok",
        input_tokens: 1_000_000,
        output_tokens: 0
      }

      {:ok, _} = Inference.record_call({:harness, h.id}, base)

      {:ok, _} =
        Inference.record_call({:harness, h.id}, Map.put(base, :paid_by_org_id, org))

      rows = Reports.by_provider(~U[2026-01-01 00:00:00Z])

      assert length(rows) == 2

      sys = Enum.find(rows, &(&1.provider == "anthropic" and not &1.customer_paid?))
      customer_key = Enum.find(rows, &(&1.provider == "anthropic" and &1.customer_paid?))

      assert sys.cost_cents == 100 and sys.calls == 1
      assert customer_key.cost_cents == 100 and customer_key.calls == 1
    end
  end
end
