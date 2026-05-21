defmodule GBrain.Inference.DailyTest do
  @moduledoc """
  Schema-level validations for the inference_daily rollup. The
  upsert path is exercised through the proxy/metering tests; here
  we pin the changeset's defensive guards.
  """

  use GBrain.DataCase, async: true

  alias GBrain.Inference.Daily

  describe "changeset/2" do
    test "valid attrs produce a valid changeset" do
      cs =
        Daily.changeset(%Daily{}, %{
          date: ~D[2026-05-12],
          entitlement_id: 1,
          cost_cents: 0,
          call_count: 0
        })

      assert cs.valid?
    end

    test "missing required fields fail validation" do
      cs = Daily.changeset(%Daily{}, %{})
      refute cs.valid?
      assert {:date, _} = List.keyfind(cs.errors, :date, 0)
      assert {:entitlement_id, _} = List.keyfind(cs.errors, :entitlement_id, 0)
    end

    test "negative cost_cents and call_count are rejected (defensive — DB has CHECKs too)" do
      cs =
        Daily.changeset(%Daily{}, %{
          date: ~D[2026-05-12],
          entitlement_id: 1,
          cost_cents: -1,
          call_count: -1
        })

      refute cs.valid?
      assert {:cost_cents, _} = List.keyfind(cs.errors, :cost_cents, 0)
      assert {:call_count, _} = List.keyfind(cs.errors, :call_count, 0)
    end
  end
end
