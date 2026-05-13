defmodule GBrain.HealthDerivationTest do
  use ExUnit.Case, async: true

  alias GBrain.HealthDerivation

  describe "boot grace" do
    test "L1 :starting always returns :starting (don't consult L2)" do
      assert %{status: :starting, layer: :machine} =
               HealthDerivation.derive(%{l1: :starting, l2: :ok})

      assert %{status: :starting, layer: :machine} =
               HealthDerivation.derive(%{l1: :starting, l2: :unreachable})

      assert %{status: :starting, layer: :machine} =
               HealthDerivation.derive(%{l1: :starting, l2: :unknown})
    end
  end

  describe "machine layer trumps app" do
    test "L1 :unhealthy → :degraded with layer=:machine, even if L2 is :ok" do
      assert %{status: :degraded, layer: :machine, reason: "machine unhealthy"} =
               HealthDerivation.derive(%{l1: :unhealthy, l2: :ok})
    end

    test "L1 :unhealthy + L2 :unreachable still attributes to :machine" do
      assert %{status: :degraded, layer: :machine} =
               HealthDerivation.derive(%{l1: :unhealthy, l2: :unreachable})
    end
  end

  describe "happy path" do
    test "L1 :healthy + L2 :ok → :healthy" do
      assert %{status: :healthy, reason: nil, layer: nil} =
               HealthDerivation.derive(%{l1: :healthy, l2: :ok})
    end

    test "stays :healthy through repeated good ticks" do
      assert %{status: :healthy} =
               HealthDerivation.derive(%{l1: :healthy, l2: :ok, prev_status: :healthy})
    end
  end

  describe "hysteresis (3 to enter :degraded)" do
    test "1 bad tick: holds previous :healthy" do
      assert %{status: :healthy, reason: "transient app blip; not yet degraded"} =
               HealthDerivation.derive(%{
                 l1: :healthy,
                 l2: :degraded,
                 prev_status: :healthy,
                 consecutive_failures: 1
               })
    end

    test "2 bad ticks: still healthy" do
      assert %{status: :healthy} =
               HealthDerivation.derive(%{
                 l1: :healthy,
                 l2: :unreachable,
                 prev_status: :healthy,
                 consecutive_failures: 2
               })
    end

    test "3 bad ticks: flips to :degraded with layer=:app" do
      assert %{status: :degraded, layer: :app, reason: reason} =
               HealthDerivation.derive(%{
                 l1: :healthy,
                 l2: :degraded,
                 prev_status: :healthy,
                 consecutive_failures: 3
               })

      assert reason =~ "app degraded for 3 ticks"
    end

    test "L2 :unreachable at threshold → derived :unreachable" do
      assert %{status: :unreachable, layer: :app} =
               HealthDerivation.derive(%{
                 l1: :healthy,
                 l2: :unreachable,
                 prev_status: :healthy,
                 consecutive_failures: 3
               })
    end
  end

  describe "recovery from degraded" do
    test "first :ok tick after :degraded → :healthy" do
      assert %{status: :healthy} =
               HealthDerivation.derive(%{
                 l1: :healthy,
                 l2: :ok,
                 prev_status: :degraded
               })
    end

    test "first :ok tick after :unreachable → :healthy" do
      assert %{status: :healthy} =
               HealthDerivation.derive(%{
                 l1: :healthy,
                 l2: :ok,
                 prev_status: :unreachable
               })
    end
  end

  describe "no signal" do
    test "both probes :unknown → :unknown with layer=:both" do
      assert %{status: :unknown, layer: :both} =
               HealthDerivation.derive(%{l1: :unknown, l2: :unknown})
    end

    test "L1 :unknown + L2 :ok → :healthy regardless of prev status" do
      # A responding app is sufficient signal. Some machines have no
      # platform check configured (legacy fly machine bodies without
      # `services.checks`) so L1 is permanently :unknown — refusing to
      # call them healthy means they stay :unknown forever even though
      # their workload is fine.
      assert %{status: :healthy, layer: nil} =
               HealthDerivation.derive(%{
                 l1: :unknown,
                 l2: :ok,
                 prev_status: :healthy
               })

      assert %{status: :healthy, layer: nil} =
               HealthDerivation.derive(%{
                 l1: :unknown,
                 l2: :ok,
                 prev_status: :unknown
               })

      assert %{status: :healthy, layer: nil} =
               HealthDerivation.derive(%{l1: :unknown, l2: :ok})
    end
  end

  describe "ambiguous catch-all" do
    test "weird combinations hold previous status" do
      assert %{status: :degraded} =
               HealthDerivation.derive(%{
                 l1: :unknown,
                 l2: :degraded,
                 prev_status: :degraded,
                 consecutive_failures: 1
               })
    end

    test "no priors → :unknown" do
      assert %{status: :unknown} =
               HealthDerivation.derive(%{
                 l1: :unknown,
                 l2: :degraded,
                 consecutive_failures: 1
               })
    end
  end

  describe "thresholds are exposed" do
    test "matches the documented contract" do
      assert HealthDerivation.degrade_threshold() == 3
    end
  end
end
