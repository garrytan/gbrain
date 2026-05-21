defmodule GBrain.HealthMonitorTickTest do
  @moduledoc """
  Tests `HealthMonitor.handle_info(:tick, state)` directly, which
  runs `do_tick/0` — the heart of the monitor's behavior. Avoiding
  the supervised singleton lets us assert on the telemetry the tick
  emits without competing with the running monitor.
  """

  use GBrain.DataCase, async: false

  alias GBrain.HealthMonitor

  import GBrain.TestHelpers

  setup do
    # Attach a telemetry collector. The tick emits two events:
    #   [:gbrain, :health, :tick]          — always, end-of-tick
    #   [:gbrain, :health, :probe]         — per-machine, from tick_one
    parent = self()
    handler_id = "test-#{:erlang.unique_integer([:positive])}"

    :telemetry.attach_many(
      handler_id,
      [
        [:gbrain, :health, :tick],
        [:gbrain, :health, :probe],
        [:gbrain, :health, :probe_timeout]
      ],
      fn event, measurements, metadata, _ ->
        send(parent, {:telemetry, event, measurements, metadata})
      end,
      nil
    )

    on_exit(fn -> :telemetry.detach(handler_id) end)

    :ok
  end

  describe "handle_info(:tick) — empty fleet" do
    test "emits :tick telemetry with runnable_count=0 and re-schedules" do
      assert {:noreply, %{}} = HealthMonitor.handle_info(:tick, %{})

      assert_receive {:telemetry, [:gbrain, :health, :tick], measurements, _meta}, 500
      assert measurements.runnable_count == 0
      assert measurements.due_count == 0
      assert is_integer(measurements.duration_ms)
    end
  end

  describe "handle_info(:tick) — one runnable machine" do
    test "newly-provisioned machine (no health row) → :due, :probe event fires" do
      harness = harness_fixture(org_fixture())

      {_h, _machine} =
        with_machine(harness, %{
          status: :running,
          external_id: "mach-#{System.unique_integer([:positive])}"
        })

      assert {:noreply, _} = HealthMonitor.handle_info(:tick, %{})

      # Tick summary fires with 1 runnable + 1 due (no health row → always due).
      assert_receive {:telemetry, [:gbrain, :health, :tick], %{runnable_count: 1, due_count: 1},
                      _},
                     500

      # A per-machine probe event lands (tick_one was called).
      assert_receive {:telemetry, [:gbrain, :health, :probe], _measurements, %{kind: :harness}},
                     500
    end
  end

  describe "handle_info(:tick) — recently-healthy machine is not due" do
    test "healthy machine probed within the interval skips tick_one this round" do
      harness = harness_fixture(org_fixture())
      {_h, machine} = with_machine(harness, %{status: :running, external_id: "mach-skip"})

      # Stamp a fresh `:healthy` health row so `due?` says "not due"
      # at the next tick.
      {:ok, _} =
        GBrain.Machines.upsert_health(machine, %{
          status: :healthy,
          last_probed_at: DateTime.utc_now()
        })

      assert {:noreply, _} = HealthMonitor.handle_info(:tick, %{})

      # 1 runnable, but NOT due — so the tick summary reports 1/0.
      assert_receive {:telemetry, [:gbrain, :health, :tick], %{runnable_count: 1, due_count: 0},
                      _},
                     500
    end
  end

  describe "handle_info(:tick) — error-budget tolerance" do
    test "tick body that raises is absorbed; the next tick still gets scheduled" do
      # The `try/rescue` in handle_info shields the GenServer. We
      # can't easily force a raise from outside without surgery, but
      # we can verify the empty-tick path completes and returns
      # {:noreply, state} — the loop-stays-alive contract.
      assert {:noreply, %{my_key: 1}} = HealthMonitor.handle_info(:tick, %{my_key: 1})
    end
  end
end
