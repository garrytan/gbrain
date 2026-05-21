defmodule GBrain.HealthMonitorTest do
  use GBrain.DataCase, async: true

  import GBrain.TestHelpers

  alias GBrain.{HealthMonitor, Machines}
  alias GBrain.Machines.Machine

  describe "maybe_recover_lifecycle/4" do
    # Behavior contract: this is what used to happen on Phoenix.Presence
    # agent-channel rejoin (`maybe_recover_from_degraded/1`). Lost when
    # we removed the channel; restored here with the monitor's tick as
    # the trigger. A stuck `:degraded` lifecycle that's now reachable
    # must self-heal — otherwise users see a wrong "Degraded" pill on
    # a brain whose gateway is fine.

    test "flips :degraded → :running when derived health is :healthy" do
      harness = harness_fixture(org_fixture())
      {harness, machine} = with_machine(harness, %{status: :degraded})

      assert :ok =
               HealthMonitor.maybe_recover_lifecycle(
                 :harness,
                 harness,
                 machine,
                 %{status: :healthy}
               )

      assert %Machine{status: :running} = Machines.current_machine_for(harness)
    end

    test "no-op when lifecycle is already :running" do
      harness = harness_fixture(org_fixture())
      {harness, machine} = with_machine(harness, %{status: :running})

      assert :ok =
               HealthMonitor.maybe_recover_lifecycle(
                 :harness,
                 harness,
                 machine,
                 %{status: :healthy}
               )

      assert %Machine{status: :running} = Machines.current_machine_for(harness)
    end

    test "no-op when derived health is :degraded (still bad)" do
      harness = harness_fixture(org_fixture())
      {harness, machine} = with_machine(harness, %{status: :degraded})

      assert :ok =
               HealthMonitor.maybe_recover_lifecycle(
                 :harness,
                 harness,
                 machine,
                 %{status: :degraded}
               )

      assert %Machine{status: :degraded} = Machines.current_machine_for(harness)
    end
  end

  describe "interval_seconds_for/1 — per-status probe cadence" do
    test "unreachable + starting + degraded probe at sub-30s intervals" do
      assert HealthMonitor.interval_seconds_for(:unreachable) == 5
      assert HealthMonitor.interval_seconds_for(:starting) == 10
      assert HealthMonitor.interval_seconds_for(:degraded) == 10
    end

    test "healthy + unknown probe at 30s" do
      assert HealthMonitor.interval_seconds_for(:healthy) == 30
      assert HealthMonitor.interval_seconds_for(:unknown) == 30
    end

    test "unknown atom falls back to default" do
      assert HealthMonitor.interval_seconds_for(:something_new) == 30
    end

    test "binary status works (e.g. when called with a stringified field)" do
      assert HealthMonitor.interval_seconds_for("unreachable") == 5
      assert HealthMonitor.interval_seconds_for("does-not-exist") == 30
    end
  end

  describe "due?/2 — probe scheduling predicate" do
    test "no health row at all → due (newly-provisioned machine)" do
      assert HealthMonitor.due?(nil, DateTime.utc_now())
    end

    test "health row without last_probed_at → due" do
      assert HealthMonitor.due?(%{status: :healthy, last_probed_at: nil}, DateTime.utc_now())
    end

    test "healthy and just probed → NOT due (saves 5 ticks of work)" do
      now = ~U[2026-05-12 22:00:00Z]
      health = %{status: :healthy, last_probed_at: ~U[2026-05-12 21:59:55Z]}
      refute HealthMonitor.due?(health, now)
    end

    test "healthy and 30s+ since last probe → due" do
      now = ~U[2026-05-12 22:00:00Z]
      health = %{status: :healthy, last_probed_at: ~U[2026-05-12 21:59:29Z]}
      assert HealthMonitor.due?(health, now)
    end

    test "unreachable and just probed (<5s ago) → NOT due" do
      now = ~U[2026-05-12 22:00:00Z]
      health = %{status: :unreachable, last_probed_at: ~U[2026-05-12 21:59:58Z]}
      refute HealthMonitor.due?(health, now)
    end

    test "unreachable and 5s+ since last probe → due (recovery hits hard)" do
      now = ~U[2026-05-12 22:00:00Z]
      health = %{status: :unreachable, last_probed_at: ~U[2026-05-12 21:59:55Z]}
      assert HealthMonitor.due?(health, now)
    end

    test "degraded probes at 10s, not 30s — half as long under repair" do
      now = ~U[2026-05-12 22:00:00Z]
      not_yet = %{status: :degraded, last_probed_at: ~U[2026-05-12 21:59:55Z]}
      refute HealthMonitor.due?(not_yet, now)

      due = %{status: :degraded, last_probed_at: ~U[2026-05-12 21:59:48Z]}
      assert HealthMonitor.due?(due, now)
    end
  end

  describe "maybe_alert_plugin_failure/5 — internal-only Sentry alert" do
    # The plugin probe sits alongside (not inside) the customer-derived
    # health pipeline. These tests pin the predicate: only alert when
    # the gateway looks healthy but the plugin doesn't, so we catch
    # silent runtime-image regressions (the openclaw 2026.5.12 case).

    import ExUnit.CaptureLog

    defp dummy_owner, do: %{id: 42}
    defp dummy_machine, do: %Machine{id: 7}

    test "alerts when derived is :healthy but plugin is :unreachable" do
      log =
        capture_log(fn ->
          assert :ok =
                   HealthMonitor.maybe_alert_plugin_failure(
                     :harness,
                     dummy_owner(),
                     dummy_machine(),
                     :healthy,
                     :unreachable
                   )
        end)

      assert log =~ "plugin port probe failed"
      assert log =~ "machine_id=7"
    end

    test "alerts when derived is :healthy but plugin is :degraded" do
      log =
        capture_log(fn ->
          HealthMonitor.maybe_alert_plugin_failure(
            :harness,
            dummy_owner(),
            dummy_machine(),
            :healthy,
            :degraded
          )
        end)

      assert log =~ "plugin port probe failed"
    end

    test "silent when plugin probe succeeded — no alert is the happy path" do
      log =
        capture_log(fn ->
          HealthMonitor.maybe_alert_plugin_failure(
            :harness,
            dummy_owner(),
            dummy_machine(),
            :healthy,
            :ok
          )
        end)

      refute log =~ "plugin port probe failed"
    end

    test "silent when the customer-facing pill is already bad — don't double-page" do
      # If derived is :degraded or :unreachable, the customer-visible
      # status already reflects a problem. Don't alert separately on
      # the plugin port — that's downstream noise.
      for derived <- [:degraded, :unreachable, :starting, :unknown] do
        log =
          capture_log(fn ->
            HealthMonitor.maybe_alert_plugin_failure(
              :harness,
              dummy_owner(),
              dummy_machine(),
              derived,
              :unreachable
            )
          end)

        refute log =~ "plugin port probe failed",
               "should not alert when derived=#{derived} (customer already sees a problem)"
      end
    end

    test "silent when plugin probe was :unknown — no signal, no alert" do
      # :unknown means we couldn't probe at all (no machine, no
      # external_id). Treating it as failure would page on every
      # newly-provisioned brain before its row is fully populated.
      log =
        capture_log(fn ->
          HealthMonitor.maybe_alert_plugin_failure(
            :harness,
            dummy_owner(),
            dummy_machine(),
            :healthy,
            :unknown
          )
        end)

      refute log =~ "plugin port probe failed"
    end
  end

  describe "handle_cast({:probe_now, ...}) — out-of-band probe" do
    # Calls handle_cast/2 directly to avoid starting the supervised
    # singleton (which would compete with the supervision tree).

    test "no-op when the harness id doesn't resolve" do
      assert {:noreply, %{}} =
               HealthMonitor.handle_cast({:probe_now, {:harness, -1}}, %{})
    end

    test "no-op when the harness has no machine" do
      harness = harness_fixture(org_fixture())

      assert {:noreply, %{}} =
               HealthMonitor.handle_cast({:probe_now, {:harness, harness.id}}, %{})
    end
  end
end
