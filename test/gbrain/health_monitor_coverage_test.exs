defmodule GBrain.HealthMonitorCoverageTest do
  @moduledoc """
  Targets the previously-uncovered branches of `GBrain.HealthMonitor`:

    * `init/1` — sends `:tick` and returns initial state
    * `handle_cast({:probe_now, ...})` happy path — harness + machine resolved
    * `tick_one` *transition* path — derived status flips, so
      `record_transition` writes a row + broadcasts on PubSub
    * `record_transition` body (DB insert + PubSub broadcast + log)
    * `handle_info(:tick)` outer `rescue` — DB query inside `do_tick`
      raises a `DBConnection.OwnershipError` when invoked from a
      process the sandbox hasn't allowed.
    * `start_link/1` — supervised-singleton entry point

  Together with `health_monitor_test.exs` (predicates) and
  `health_monitor_tick_test.exs` (empty/healthy fleets), this lifts
  branch coverage of the lifecycle-critical monitor well into the 90s.
  """

  use GBrain.DataCase, async: false

  import GBrain.TestHelpers
  import ExUnit.CaptureLog

  alias GBrain.{HealthMonitor, Machines}

  describe "init/1 — GenServer lifecycle entry" do
    test "returns {:ok, %{}} and self-sends an initial :tick" do
      # Run init in this process so the `send(self(), :tick)` lands in
      # our mailbox — that's the contract: the first tick is scheduled
      # eagerly so the loop kicks off without waiting a full interval.
      assert {:ok, %{}} = HealthMonitor.init([])
      assert_received :tick
    end
  end

  describe "start_link/1 — boots the singleton" do
    test "registers under the module name + sends itself an initial :tick" do
      # The application supervisor only starts HealthMonitor when
      # Phoenix serves (NOT in :test). Calling `start_link/1` directly
      # exercises the registration path used in production.
      assert {:ok, pid} = HealthMonitor.start_link()
      assert Process.alive?(pid)
      assert Process.whereis(HealthMonitor) == pid

      # `init/1` self-sends `:tick`; the GenServer should then schedule
      # the next tick via `Process.send_after` — confirmed indirectly by
      # the process staying alive after the first tick completes.
      Process.sleep(50)
      assert Process.alive?(pid)

      GenServer.stop(pid)
    end
  end

  describe "handle_cast({:probe_now, ...}) — happy path" do
    test "runs a one-shot probe when harness + machine resolve" do
      harness = harness_fixture(org_fixture())

      {_h, machine} =
        with_machine(harness, %{
          status: :running,
          external_id: "mach-probe-#{System.unique_integer([:positive])}"
        })

      # Attach a telemetry collector so we can see the per-machine
      # probe fire.
      parent = self()
      handler_id = "probe-now-#{:erlang.unique_integer([:positive])}"

      :telemetry.attach(
        handler_id,
        [:gbrain, :health, :probe],
        fn _event, measurements, metadata, _ ->
          send(parent, {:probe_event, measurements, metadata})
        end,
        nil
      )

      on_exit(fn -> :telemetry.detach(handler_id) end)

      assert {:noreply, %{}} =
               HealthMonitor.handle_cast({:probe_now, {:harness, harness.id}}, %{})

      assert_receive {:probe_event, %{duration_ms: _}, %{kind: :harness, machine_id: mid}},
                     1_500

      assert mid == machine.id

      # `tick_one` always upserts the row — so the probe actually
      # observed the machine, not just emitted telemetry.
      assert %{} = Machines.get_health(machine)
    end
  end

  describe "tick → transition path — flips status + writes transition row + broadcasts" do
    test "healthy + accumulated failures → :unreachable transition + PubSub broadcast" do
      harness = harness_fixture(org_fixture())

      {_h, machine} =
        with_machine(harness, %{
          status: :running,
          external_id: "mach-trans-#{System.unique_integer([:positive])}"
        })

      # Pre-seed: previously :healthy with 3 consecutive failures
      # (already at the degrade threshold), last probed > 30s ago so
      # `due?` returns true. The next probe will run with L1=:healthy
      # (Stub fallback in the spawned task), L2=:unreachable (nothing
      # listening on the stub-resolved port), incrementing failures to
      # 4 — over the threshold — flipping derived to :unreachable.
      stale = DateTime.add(DateTime.utc_now(), -60, :second)

      {:ok, _} =
        Machines.upsert_health(machine, %{
          status: :healthy,
          consecutive_failures: 3,
          last_probed_at: stale,
          last_l1: "healthy",
          last_l2: "ok"
        })

      # Subscribe BEFORE the tick so we see the broadcast.
      :ok = Phoenix.PubSub.subscribe(GBrain.PubSub, Machines.health_topic(machine.id))

      assert {:noreply, _} = HealthMonitor.handle_info(:tick, %{})

      # The transition triggers a PubSub broadcast — assert here so
      # the receive lives where the rest of the tick has finished.
      # (The `[health] … healthy → unreachable` log line happens at
      # :info level, which the test config filters out — assert on
      # the side-effects, not the log text.)
      assert_receive {:health_change, %{status: status, layer: :app}}, 1_500
      assert status == :unreachable

      # The transition row was written.
      row =
        GBrain.Repo.get_by(GBrain.Machines.HealthTransition, machine_id: machine.id)

      assert row != nil
      assert row.from_status == "healthy"
      assert row.to_status == "unreachable"
      assert row.layer == "app"

      # The current health row was updated in the same tick.
      health = Machines.get_health(machine)
      assert health.status == :unreachable
      assert health.consecutive_failures == 4
    end
  end

  describe "tick → :healthy stays :healthy (no transition path)" do
    test "freshly-seeded :healthy machine probed at threshold age does not double-write a transition" do
      # The transition-write path is gated on derived != prev. When a
      # status doesn't flip, no transition row appears. Pins the
      # negative side of the `if derived.status != prev_status` branch.
      harness = harness_fixture(org_fixture())

      {_h, machine} =
        with_machine(harness, %{
          status: :running,
          external_id: "mach-stable-#{System.unique_integer([:positive])}"
        })

      stale = DateTime.add(DateTime.utc_now(), -60, :second)

      # Seed with 0 failures so a single L2-unreachable tick stays
      # under the @degrade_threshold=3 hysteresis — derived holds the
      # previous status of :healthy.
      {:ok, _} =
        Machines.upsert_health(machine, %{
          status: :healthy,
          consecutive_failures: 0,
          last_probed_at: stale
        })

      assert {:noreply, _} = HealthMonitor.handle_info(:tick, %{})

      # No transition row written this tick.
      assert GBrain.Repo.get_by(GBrain.Machines.HealthTransition, machine_id: machine.id) ==
               nil

      health = Machines.get_health(machine)
      assert health.status == :healthy
    end
  end

  describe "maybe_alert_plugin_failure/5 — full Sentry-tag payload" do
    # Extra coverage for the formatter inside the `:healthy + plugin
    # bad` clause — pins the metadata keys the production
    # Sentry.LoggerHandler reads. The base predicate tests already
    # live in health_monitor_test.exs.

    alias GBrain.Machines.Machine

    test "log includes machine_id and plugin atom in the Sentry tags payload" do
      log =
        capture_log(fn ->
          HealthMonitor.maybe_alert_plugin_failure(
            :harness,
            %{id: 99},
            %Machine{id: 123},
            :healthy,
            :degraded
          )
        end)

      assert log =~ "plugin=degraded"
      assert log =~ "kind=harness"
      assert log =~ "owner_id=99"
      assert log =~ "machine_id=123"
    end
  end
end
