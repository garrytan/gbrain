defmodule GBrain.Harnesses.LogStreamerTest do
  use GBrain.DataCase, async: false

  import ExUnit.CaptureLog
  import GBrain.TestHelpers

  alias GBrain.Harnesses.{Events, LogStreamer}
  alias GBrain.Machines.FlyDetail
  alias GBrain.Repo

  # The streamer's docker/fly streaming paths require real
  # infrastructure (Docker daemon running, Fly machines API
  # responding). Those are exercised at the integration level
  # — see docs/runbooks/target-setup.md for the manual
  # smoke. The unit tests below cover the dispatch / safety
  # guards that should hold without infrastructure.

  @registry GBrain.Harnesses.LogStreamerRegistry

  # The spawned Task can take a few hundred ms to exit on the docker
  # path (the docker CLI has to start and fail). Keep the wait small
  # but generous enough that we're not racing flaky CI.
  @await_exit_ms 2_000

  describe "start/1 — dispatch guards" do
    test "no-ops when the brain has no machine" do
      # No machine → no streaming source → no Task spawn. The pre-check
      # in `start/1` keeps the Repo lookup in the caller's process so it
      # never races a test sandbox checkin.
      harness = harness_fixture(org_fixture())

      assert {:ok, :no_op} = LogStreamer.start(harness)
      assert Registry.lookup(@registry, harness.id) == []
    end

    test "no-ops when the brain doesn't exist (integer id path)" do
      assert {:ok, :no_op} = LogStreamer.start(999_999_999)
    end

    test "integer id loads the harness and routes through the same dispatch" do
      # The integer-id clause hits the Repo, finds the harness, and then
      # delegates to start/1 on the struct. A harness without a machine
      # still ends up as :no_op via start_with_machine(_, nil).
      harness = harness_fixture(org_fixture())

      assert {:ok, :no_op} = LogStreamer.start(harness.id)
    end
  end

  describe "start/1 — docker adapter" do
    test "spawns a Task that exits cleanly when there's no live container" do
      # adapter: :docker + a Harness pointing at it → start/1 schedules a
      # Task under LogStreamerSupervisor. The spawned task either fails
      # to find `docker` on PATH (logs + exits :ok) or runs `docker logs
      # -f` against a non-existent container (port reports exit_status,
      # docker_loop returns :ok). Either way the Task exits cleanly in
      # well under a second.
      {harness, _machine} = with_machine(harness_fixture(org_fixture()), %{adapter: :docker})

      assert {:ok, pid} = LogStreamer.start(harness)
      assert is_pid(pid)

      ref = Process.monitor(pid)
      assert_receive {:DOWN, ^ref, :process, ^pid, _reason}, @await_exit_ms
    end

    test "broadcasts a log line announcing the docker tail start (or the missing-binary fallback)" do
      # The streamer always emits at least one Events.log line on the
      # docker path — either the "following docker logs" announcement
      # or the "docker binary not on PATH" fallback. Subscribing first
      # gives us a deterministic anchor that the Task ran to its first
      # broadcast even though the rest of the stream is best-effort.
      {harness, _machine} = with_machine(harness_fixture(org_fixture()), %{adapter: :docker})

      :ok = Events.subscribe(harness)

      assert {:ok, _pid} = LogStreamer.start(harness)

      assert_receive {:harness_event, :log, line}, @await_exit_ms
      assert is_binary(line)
      assert String.starts_with?(line, "[streamer]")
    end
  end

  describe "start/1 — fly adapter" do
    test "spawns a Task that exits immediately when the machine has no fly_detail row" do
      # adapter: :fly with no machine_fly_details row → fly_machine_id/1
      # returns nil → poll_fly's `nil && fetch_fly_status(...)` short-
      # circuits to nil → first clause returns :ok. The Task exits
      # cleanly without ever calling out to Fly.
      {harness, _machine} = with_machine(harness_fixture(org_fixture()), %{adapter: :fly})

      assert {:ok, pid} = LogStreamer.start(harness)
      assert is_pid(pid)

      ref = Process.monitor(pid)
      assert_receive {:DOWN, ^ref, :process, ^pid, _reason}, @await_exit_ms
    end

    test "spawns a Task when fly_detail is present but the machine_id is unknown to Fly" do
      # fly_detail.fly_machine_id is set, but `Machines.get_by_external_id`
      # finds no row with that external_id → fetch_fly_status returns
      # {:error, :no_machine}. The poll loop logs the error and recurses
      # after a 2s sleep. We don't wait for the loop to terminate — we
      # just verify the Task started and is reachable, then kill it
      # (otherwise the global LogStreamerSupervisor would hold a busy-
      # looping task across tests).
      #
      # capture_log/1 swallows the DBConnection.OwnershipError warning
      # emitted by the Task's own log_streamer try/catch when the test
      # exits before the sleep-and-retry comes back to query.
      capture_log(fn ->
        {harness, machine} = with_machine(harness_fixture(org_fixture()), %{adapter: :fly})

        {:ok, _} =
          %{machine_id: machine.id, app_name: "gbrain-app-test", fly_machine_id: "ftest-no-such"}
          |> FlyDetail.changeset()
          |> Repo.insert()

        :ok = Events.subscribe(harness)

        assert {:ok, pid} = LogStreamer.start(harness)
        assert is_pid(pid)
        assert Process.alive?(pid)

        # First Events.log from the poll loop on the error path is the
        # "[streamer] fly poll error: …" broadcast.
        assert_receive {:harness_event, :log, line}, @await_exit_ms
        assert line =~ "[streamer] fly poll error"

        # Tear down the Task so we don't leave it sleeping in the global
        # supervisor between tests.
        ref = Process.monitor(pid)
        Process.exit(pid, :kill)
        assert_receive {:DOWN, ^ref, :process, ^pid, _}, @await_exit_ms
      end)
    end
  end

  describe "start/1 — idempotency" do
    test "second start returns the already-registered pid instead of spawning a duplicate" do
      # The Registry lookup in spawn_streamer is the one safety against a
      # provision-and-then-reprovision storm stacking streamers up. With
      # a fly machine + no fly_detail the Task usually exits fast, so we
      # need a fly_detail row that keeps the poll loop running long
      # enough for the second `start/1` to see it in the registry.
      capture_log(fn ->
        {harness, machine} = with_machine(harness_fixture(org_fixture()), %{adapter: :fly})

        {:ok, _} =
          %{machine_id: machine.id, app_name: "gbrain-app-test", fly_machine_id: "ftest-idem"}
          |> FlyDetail.changeset()
          |> Repo.insert()

        assert {:ok, pid1} = LogStreamer.start(harness)
        assert is_pid(pid1)

        assert {:ok, pid2} = LogStreamer.start(harness)
        assert pid2 == pid1

        # Cleanup.
        ref = Process.monitor(pid1)
        Process.exit(pid1, :kill)
        assert_receive {:DOWN, ^ref, :process, ^pid1, _}, @await_exit_ms
      end)
    end
  end

  describe "run/2 — direct invocations" do
    test "yields cleanly when another streamer already holds the registry key" do
      # Two `run/2` calls can race between the caller's Registry.lookup
      # and the Task's Registry.register. The loser's Registry.register
      # fails with {:already_registered, _}; the run/2 catch turns that
      # into a clean :ok exit. We exercise that branch directly by
      # pre-registering the key in the test pid and then calling run/2
      # from a separate process — its register will fail, the throw
      # fires, and run/2 returns :ok without crashing.
      harness = harness_fixture(org_fixture())

      {:ok, _} = Registry.register(@registry, harness.id, nil)

      # Bogus payload; we don't expect run/2 to fall through to the case
      # branch because the registry-conflict throw short-circuits first.
      task =
        Task.async(fn ->
          LogStreamer.run(harness.id, {:docker, :ignored, :ignored})
        end)

      assert :ok = Task.await(task, @await_exit_ms)
    end

    test "swallows non-Harness payloads without escalating to the supervisor" do
      # The try/catch in run/2 is the last line of defense against an
      # abnormal exit being charged to LogStreamerSupervisor's restart
      # budget. A malformed payload doesn't match either case clause →
      # CaseClauseError → catch handles it → :ok.
      harness = harness_fixture(org_fixture())

      log =
        capture_log(fn ->
          task =
            Task.async(fn ->
              LogStreamer.run(harness.id, :garbage_payload)
            end)

          assert :ok = Task.await(task, @await_exit_ms)
        end)

      # The catch-all clause writes a warning before returning :ok.
      assert log =~ "[log_streamer]"
    end
  end
end
