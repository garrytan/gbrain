defmodule GBrain.Fleet.DriftTest do
  @moduledoc """
  Phase 3: drift detection between the image a machine is *running*
  and the image its plan *pins*. Observe-only — these tests cover
  the pure comparator only. The cross-fleet `Fleet.fleet_drift_status/0`
  is exercised at integration level when the admin dashboard
  (Phase 6) lands.
  """
  use ExUnit.Case, async: true

  alias GBrain.Fleet.Drift

  describe "compare/2" do
    test "exact match → aligned" do
      ref = "registry.fly.io/gbrain-runtime-openclaw:f91a320"
      assert Drift.compare(ref, ref) == :aligned
    end

    test "different tags on the same repo → drifted" do
      assert Drift.compare(
               "registry.fly.io/gbrain-runtime-openclaw:f91a320",
               "registry.fly.io/gbrain-runtime-openclaw:abc1234"
             ) == :drifted
    end

    test "tag vs digest on the same repo → drifted (false positive accepted for v1)" do
      # We don't resolve tags to digests at this layer; an operator
      # looking at the admin row decides whether to act. Phase 4
      # reconciliation does a registry lookup when it matters.
      assert Drift.compare(
               "registry.fly.io/gbrain-runtime-openclaw@sha256:abcd",
               "registry.fly.io/gbrain-runtime-openclaw:f91a320"
             ) == :drifted
    end

    test "either side missing → unknown (no false drift signal)" do
      assert Drift.compare(nil, "x:1") == :unknown
      assert Drift.compare("x:1", nil) == :unknown
      assert Drift.compare(nil, nil) == :unknown
    end

    test "either side blank → unknown" do
      assert Drift.compare("", "x:1") == :unknown
      assert Drift.compare("   ", "x:1") == :unknown
      assert Drift.compare("x:1", "  ") == :unknown
    end

    test "whitespace is trimmed before comparison" do
      assert Drift.compare("  x:1  ", "x:1") == :aligned
      assert Drift.compare("x:1", "\nx:1\n") == :aligned
    end

    test "non-binary inputs → unknown (defensive)" do
      assert Drift.compare(123, "x:1") == :unknown
      assert Drift.compare(:atom, "x:1") == :unknown
    end
  end

  describe "describe/2" do
    test "returns the comparison + a detail map with both normalized refs" do
      assert {:aligned, %{running: "x:1", expected: "x:1"}} =
               Drift.describe("  x:1 ", "x:1")
    end

    test "drifted carries both refs so the UI can render them" do
      assert {:drifted, %{running: "x:1", expected: "x:2"}} =
               Drift.describe("x:1", "x:2")
    end

    test "unknown carries the present-side ref, nil for the missing one" do
      assert {:unknown, %{running: "x:1", expected: nil}} =
               Drift.describe("x:1", nil)

      assert {:unknown, %{running: nil, expected: "x:1"}} =
               Drift.describe(nil, "x:1")
    end
  end
end
