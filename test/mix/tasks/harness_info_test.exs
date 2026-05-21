defmodule Mix.Tasks.Gbrain.Harness.InfoTest do
  use GBrain.DataCase, async: false

  import GBrain.TestHelpers

  alias GBrain.Harnesses.Lifecycle
  alias GBrain.Machines.Machine
  alias GBrain.Repo
  alias Mix.Tasks.Gbrain.Harness.Info

  setup do
    prior = System.get_env("HARNESS")

    on_exit(fn ->
      if prior, do: System.put_env("HARNESS", prior), else: System.delete_env("HARNESS")
    end)

    :ok
  end

  describe "run/1" do
    test "missing HARNESS env -> Mix.raise" do
      System.delete_env("HARNESS")
      assert_raise Mix.Error, ~r/HARNESS/, fn -> Info.run([]) end
    end

    test "unknown harness id -> Mix.raise" do
      System.put_env("HARNESS", "999999")
      assert_raise Mix.Error, ~r/No harness with id/, fn -> Info.run([]) end
    end

    test "non-integer HARNESS -> Mix.raise" do
      System.put_env("HARNESS", "not-a-number")
      assert_raise Mix.Error, ~r/positive integer/, fn -> Info.run([]) end
    end

    test "zero HARNESS id -> Mix.raise" do
      System.put_env("HARNESS", "0")
      assert_raise Mix.Error, ~r/positive integer/, fn -> Info.run([]) end
    end

    test "harness without a container prints headers + the 'no container' skip note" do
      harness = harness_fixture(org_fixture(), name: "Civic Watch")
      System.put_env("HARNESS", Integer.to_string(harness.id))

      out =
        ExUnit.CaptureIO.capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Info.run([])
        end)

      assert out =~ "Brain"
      assert out =~ "Civic Watch"
      assert out =~ "Machine"
      assert out =~ "Derived status"
      assert out =~ "no container"
      # machine_lines(nil) branch.
      assert out =~ "(no machine row)"
      # compute_health -> :missing %{reason: :no_machine_row} hits
      # extra_compute_lines(:missing, %{reason: ...}) branch.
      assert out =~ "reason"
      assert out =~ ":no_machine_row"
      # diagnose_compute_health for :missing/:no_machine_row.
      assert out =~ "never been provisioned"
      # Timeline empty-list branch -> "(none)" key.
      assert out =~ "(none)"
    end

    test "harness with machine row but no external_id stays in the no-container skip path" do
      # machine_fixture defaults to adapter: :docker, status: :pending,
      # external_id: nil. with_machine attaches without external_id, so
      # the `machine && machine.external_id` gate stays false and the
      # task still prints the skip note — but machine_lines/1 takes the
      # populated-machine branch instead of the (no machine row) one.
      harness = harness_fixture(org_fixture(), name: "Half Provisioned")
      {harness, _machine} = with_machine(harness)
      System.put_env("HARNESS", Integer.to_string(harness.id))

      out =
        ExUnit.CaptureIO.capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Info.run([])
        end)

      assert out =~ "Half Provisioned"
      # machine_lines/1 populated-machine branch (vs the no-machine-row
      # one): adapter / status / external_id (unset) / endpoint_url (unset).
      assert out =~ "adapter"
      assert out =~ "docker"
      assert out =~ "external_id"
      assert out =~ "(unset)"
      assert out =~ "endpoint_url"
      # format_datetime(nil) branch.
      assert out =~ "(never)"
      # compute_health -> :missing %{reason: :no_external_id} branch +
      # its diagnosis.
      assert out =~ ":no_external_id"
      assert out =~ "Provisioning is still in flight"
      # Still skips remote section.
      assert out =~ "no container"
    end

    test "harness with machine + external_id + endpoint_url runs remote sections" do
      harness = harness_fixture(org_fixture(), name: "Provisioned Brain")
      {harness, machine} = with_machine(harness, external_id: "stub-ext-id")

      {:ok, _machine} =
        machine
        |> Machine.endpoint_url_changeset("ws://127.0.0.1:18789")
        |> Repo.update()

      System.put_env("HARNESS", Integer.to_string(harness.id))

      out =
        ExUnit.CaptureIO.capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Info.run([])
        end)

      # Machine populated with external_id + endpoint_url.
      assert out =~ "stub-ext-id"
      assert out =~ "ws://127.0.0.1:18789"
      # run_remote/4 fires for each of the 5 sections.
      assert out =~ "Gateway health"
      assert out =~ "Cron status"
      assert out =~ "Cron list"
      assert out =~ "Tasks"
      assert out =~ "Active sessions"
      # The "(no container)" branch should NOT fire when external_id is
      # set.
      refute out =~ "no container"
      # Integration lines: list_pages + cron.list both fail with
      # :no_credentials (no AgentControl pairing in fixtures), exercising
      # the summarize_list/summarize_cron error branches.
      assert out =~ "list_pages"
      assert out =~ "cron.list"
      assert out =~ "error:"
    end

    test "crash-looping machine surfaces cap_reached and exit_code lines" do
      # The stub adapter only returns a meaningful snapshot when a
      # per-test agent is bound to the calling process. We seed the
      # agent's `machines` map with restart_count + recent exit events
      # so `classify_compute_health/2` flips to :crash_looping, which is
      # what `extra_compute_lines(:crash_looping, ...)` formats.
      {:ok, stub_agent} = GBrain.Infra.Adapters.Stub.start_link()

      harness = harness_fixture(org_fixture(), name: "Looping")
      {harness, _machine} = with_machine(harness, external_id: "loop-ext-id")

      now = DateTime.utc_now()

      events =
        for n <- 1..3 do
          %{
            type: "exit",
            status: "exit",
            timestamp: DateTime.add(now, -(n * 10), :second),
            exit_code: 1,
            oom_killed: false
          }
        end

      Agent.update(stub_agent, fn s ->
        put_in(s, [:machines, "loop-ext-id"], %{
          name: "loop-ext-id",
          status: :started,
          restart_count: 10,
          events: events,
          image_ref: "stub-image",
          exit_code: 1,
          oom_killed: false
        })
      end)

      System.put_env("HARNESS", Integer.to_string(harness.id))

      out =
        GBrain.Infra.Adapters.Stub.with_agent(stub_agent, fn ->
          ExUnit.CaptureIO.capture_io(fn ->
            Mix.shell(Mix.Shell.IO)
            Info.run([])
          end)
        end)

      # `compute_lines` :crash_looping branch surfaces restart_count
      # plus extra_compute_lines(:crash_looping, ...) fields.
      assert out =~ ":crash_looping"
      assert out =~ "restart_count"
      assert out =~ "cap_reached"
      assert out =~ "exit_code"
      # diagnose_compute_health matches on `%{exit_code: 1}` before
      # `%{cap_reached: true}` in the function head order, so with both
      # set we get the exit-code-1 diagnosis. cap_reached still shows
      # up in `extra_compute_lines/2` above the diagnosis line.
      assert out =~ "exiting with code 1"
    end

    test "timeline with transitions prints each row's arrow + source" do
      # Lifecycle.log_event/3 writes an append-only machine_transitions
      # row. With a real row in place, timeline_lines/1 takes the
      # `transitions` branch instead of the empty `(none)` branch.
      harness = harness_fixture(org_fixture(), name: "Has History")
      {harness, _machine} = with_machine(harness, external_id: "history-ext-id")

      {:ok, _} = Lifecycle.log_event(harness, :recovery_worker, reason: "manual recover ran")

      System.put_env("HARNESS", Integer.to_string(harness.id))

      out =
        ExUnit.CaptureIO.capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Info.run([])
        end)

      # The arrow + reason format that timeline_lines/1 emits.
      assert out =~ "Timeline"
      assert out =~ "recovery_worker"
      assert out =~ "manual recover ran"
      # from/to are equal on a log_event (no status change), and both
      # render as the current status :pending.
      assert out =~ "pending"
      # No empty-timeline placeholder.
      refute out =~ "(none)"
    end
  end
end
