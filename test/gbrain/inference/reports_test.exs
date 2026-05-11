defmodule GBrain.Inference.ReportsTest do
  @moduledoc """
  Pins the SQL aggregations that back the operator surface
  (`mix gbrain.{brain,harness}.inference.usage` + `mix gbrain.inference.hot`).
  These queries do LEFT JOIN against `inference_pricing` with
  COALESCE-heavy SUMs and GROUP BY — exactly the shape that "works in
  dev, returns wrong number when an edge case hits" without tests.
  """
  use GBrain.DataCase, async: true

  alias GBrain.Inference
  alias GBrain.Inference.{Pricing, Reports}
  alias GBrain.Memories.Entitlement, as: MemoryEntitlement
  alias GBrain.Harnesses.Entitlement, as: HarnessEntitlement
  alias GBrain.Repo

  import GBrain.TestHelpers

  defp seed_pricing!(provider, model, attrs) do
    attrs =
      Map.merge(
        %{
          provider: provider,
          model: model,
          valid_from: ~D[2026-01-01],
          input_cents_per_million: 100
        },
        attrs
      )

    {:ok, p} = %Pricing{} |> Pricing.changeset(attrs) |> Repo.insert()
    p
  end

  setup do
    org = org_fixture()
    memory = memory_fixture(org)
    {:ok, _} = MemoryEntitlement.changeset(%{memory_id: memory.id}) |> Repo.insert()
    harness = harness_fixture(org)
    {:ok, _} = HarnessEntitlement.changeset(%{harness_id: harness.id}) |> Repo.insert()

    %{memory: memory, harness: harness}
  end

  describe "summary/2 — per-consumer breakdown" do
    test "sums calls + tokens + cost; groups by model", %{memory: m} do
      _ =
        seed_pricing!("anthropic", "claude-haiku-4-5", %{
          input_cents_per_million: 100,
          output_cents_per_million: 500
        })

      _ =
        seed_pricing!("anthropic", "claude-sonnet-4-6", %{
          input_cents_per_million: 300,
          output_cents_per_million: 1500
        })

      base = %{
        provider: "anthropic",
        endpoint: "messages",
        duration_ms: 100,
        status: "ok",
        input_tokens: 1_000_000,
        output_tokens: 500_000
      }

      {:ok, _} = Inference.record_call({:memory, m.id}, Map.put(base, :model, "claude-haiku-4-5"))
      {:ok, _} = Inference.record_call({:memory, m.id}, Map.put(base, :model, "claude-haiku-4-5"))

      {:ok, _} =
        Inference.record_call({:memory, m.id}, Map.put(base, :model, "claude-sonnet-4-6"))

      summary = Reports.summary({:memory, m.id}, ~U[2026-01-01 00:00:00Z])

      assert summary.calls == 3
      # 3 × 1M input + 3 × 500K output
      assert summary.input_tokens == 3_000_000
      assert summary.output_tokens == 1_500_000

      # Haiku: 2 × (1M × 100c + 500K × 500c) = 2 × (100 + 250) = 700
      # Sonnet: 1 × (1M × 300c + 500K × 1500c) = 1 × (300 + 750) = 1050
      # Total: 1750
      assert summary.cost_cents == 1750

      # Sorted by call count desc, so Haiku (2) before Sonnet (1).
      assert [haiku, sonnet] = summary.by_model
      assert haiku.model == "claude-haiku-4-5"
      assert haiku.calls == 2
      assert haiku.cost_cents == 700
      assert sonnet.model == "claude-sonnet-4-6"
      assert sonnet.calls == 1
      assert sonnet.cost_cents == 1050
    end

    test "ignores non-ok rows (capped, model_denied, etc.)", %{memory: m} do
      _ =
        seed_pricing!("anthropic", "claude-haiku-4-5", %{
          input_cents_per_million: 100,
          output_cents_per_million: 500
        })

      base = %{
        provider: "anthropic",
        model: "claude-haiku-4-5",
        endpoint: "messages",
        duration_ms: 100,
        input_tokens: 1_000_000,
        output_tokens: 0
      }

      {:ok, _} = Inference.record_call({:memory, m.id}, Map.put(base, :status, "ok"))
      {:ok, _} = Inference.record_call({:memory, m.id}, Map.put(base, :status, "capped"))
      {:ok, _} = Inference.record_call({:memory, m.id}, Map.put(base, :status, "upstream_error"))

      summary = Reports.summary({:memory, m.id}, ~U[2026-01-01 00:00:00Z])
      assert summary.calls == 1
      assert summary.cost_cents == 100
    end

    test "returns zeros + empty by_model when no calls", %{memory: m} do
      summary = Reports.summary({:memory, m.id}, ~U[2026-01-01 00:00:00Z])

      assert summary.calls == 0
      assert summary.input_tokens == 0
      assert summary.output_tokens == 0
      assert summary.cost_cents == 0
      assert summary.by_model == []
    end

    test "missing pricing row → cost is 0 (the load-bearing gotcha — caps DO NOT FIRE without seed data)",
         %{memory: m} do
      # No pricing seeded.
      {:ok, _} =
        Inference.record_call({:memory, m.id}, %{
          provider: "anthropic",
          model: "claude-haiku-4-5",
          endpoint: "messages",
          duration_ms: 100,
          status: "ok",
          input_tokens: 1_000_000,
          output_tokens: 500_000
        })

      summary = Reports.summary({:memory, m.id}, ~U[2026-01-01 00:00:00Z])

      assert summary.calls == 1
      assert summary.input_tokens == 1_000_000
      # Without pricing, the LEFT JOIN produces null cents-per-million,
      # COALESCE collapses to 0 — cost is 0 and dollar caps will never
      # fire. This test pins the precondition so a deployer notices
      # before tenants start burning.
      assert summary.cost_cents == 0
    end
  end

  describe "hot/2 — fleet-wide top spenders" do
    test "sorts consumers by cost desc; covers both consumer kinds", %{memory: m, harness: h} do
      _ =
        seed_pricing!("anthropic", "claude-haiku-4-5", %{
          input_cents_per_million: 100,
          output_cents_per_million: 500
        })

      base = %{
        provider: "anthropic",
        model: "claude-haiku-4-5",
        endpoint: "messages",
        duration_ms: 100,
        status: "ok"
      }

      # Memory: 5M input → 500 cents
      {:ok, _} =
        Inference.record_call(
          {:memory, m.id},
          Map.merge(base, %{input_tokens: 5_000_000, output_tokens: 0})
        )

      # Harness: 1M input → 100 cents
      {:ok, _} =
        Inference.record_call(
          {:harness, h.id},
          Map.merge(base, %{input_tokens: 1_000_000, output_tokens: 0})
        )

      rows = Reports.hot(~U[2026-01-01 00:00:00Z], 10)

      assert length(rows) == 2
      assert [first, second] = rows
      assert first.consumer_type == "memory" and first.consumer_id == m.id
      assert first.cost_cents == 500
      assert second.consumer_type == "harness" and second.consumer_id == h.id
      assert second.cost_cents == 100
    end

    test "limit caps the row count", %{memory: m} do
      _ = seed_pricing!("anthropic", "claude-haiku-4-5", %{input_cents_per_million: 100})

      # Two records for the same consumer — hot/2 groups by consumer, so
      # this counts as one row. Limit doesn't really matter here, but
      # exercise the parameter.
      {:ok, _} =
        Inference.record_call({:memory, m.id}, %{
          provider: "anthropic",
          model: "claude-haiku-4-5",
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
end
