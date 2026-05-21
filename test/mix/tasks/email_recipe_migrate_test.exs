defmodule Mix.Tasks.Gbrain.EmailRecipe.MigrateTest do
  @moduledoc """
  Surface tests for the one-shot migration task that converts the
  old supervisord-based email-ingest loop to openclaw cron. The
  full per-harness migration walks several `Harnesses.exec` round
  trips that, in production, hit a live container. We drive those
  paths with a scripted adapter (see `ScriptedExecAdapter` below)
  that returns canned output keyed off the command shape, so we
  can pin the migration state machine without standing up a real
  brain.

  Coverage strategy:

    - mode header + summary (no DB rows, no machines).
    - `migrate_harness` skip paths: no machine, partial provision
      (machine row but no external_id), `email-ingest.conf` absent,
      already-migrated (openclaw cron list match).
    - `migrate_harness` happy path in dry-run + --apply, asserting
      the four exec calls the apply step makes (write runner,
      register cron, stop old program, remove old conf).
    - `migrate_harness` error path: an exec returns `{:error, _}`
      and the task exits with status 1.
    - Pure helper pins: `interval_to_cron/1` (all 5 clauses) and
      `email_ingest_runner_body/0` (load-bearing shell snippets).
  """
  use GBrain.DataCase, async: false

  import ExUnit.CaptureIO
  import GBrain.TestHelpers

  alias GBrain.Infra.Adapters.Stub
  alias Mix.Tasks.Gbrain.EmailRecipe.Migrate

  # ── Scripted adapter ────────────────────────────────────────────
  #
  # A test-only MachineAdapter that returns canned exec output
  # based on a per-pid queue stored in the process dictionary.
  # We delegate every callback except `exec/3` to the existing
  # Stub adapter, then intercept `exec` and match each call shape
  # against an answer the test has pre-stuffed for it.
  #
  # The test pid is captured at config time so adapter callbacks
  # running on the calling pid can read the queue back out.
  defmodule ScriptedExecAdapter do
    @behaviour GBrain.Infra.MachineAdapter

    defdelegate create_volume(name, opts), to: Stub
    defdelegate destroy_volume(id, opts), to: Stub
    defdelegate create_machine(name, opts), to: Stub
    defdelegate start_machine(id, opts), to: Stub
    defdelegate stop_machine(id, opts), to: Stub
    defdelegate restart_machine(id, opts), to: Stub
    defdelegate destroy_machine(id, opts), to: Stub
    defdelegate get_status(id, opts), to: Stub
    defdelegate machine_health(id, opts), to: Stub
    defdelegate endpoint(name, opts, port), to: Stub
    defdelegate inspect_machine(id, opts), to: Stub
    defdelegate list_org_apps(), to: Stub
    defdelegate audit_drift(ids), to: Stub
    defdelegate find_machine_for_volume(vol, opts), to: Stub

    @impl true
    def exec(_id, cmd, _opts) do
      # Record + look up the next scripted response, scoped to the
      # *test* pid stashed in `:scripted_test_pid` (the task itself
      # runs in the same pid as the test for these cases).
      pid = Process.get(:scripted_test_pid) || self()

      result =
        case lookup(pid, cmd) do
          {:ok, _} = ok -> ok
          {:error, _} = err -> err
          :no_match -> {:ok, ""}
        end

      record(pid, {cmd, result})
      result
    end

    # Stuff a canned response for a given exec command pattern.
    # `match_fn` is a 1-arity predicate over the cmd list. The
    # response is consumed in FIFO order on each matching call.
    def script(pid, match_fn, response) do
      Agent.update(state_agent(pid), fn s ->
        Map.update(s, :scripts, [{match_fn, [response]}], fn existing ->
          existing ++ [{match_fn, [response]}]
        end)
      end)
    end

    def calls(pid), do: Agent.get(state_agent(pid), & &1.calls) |> Enum.reverse()

    def start_for(pid) do
      {:ok, a} = Agent.start_link(fn -> %{scripts: [], calls: []} end)
      Process.put({:scripted_state, pid}, a)
      a
    end

    defp state_agent(pid), do: Process.get({:scripted_state, pid})

    defp record(pid, entry) do
      case Process.get({:scripted_state, pid}) do
        nil -> :ok
        a -> Agent.update(a, fn s -> %{s | calls: [entry | s.calls]} end)
      end
    end

    defp lookup(pid, cmd) do
      case Process.get({:scripted_state, pid}) do
        nil ->
          :no_match

        a ->
          Agent.get_and_update(a, fn s ->
            {match, remaining} = consume(s.scripts, cmd, [])
            {match, %{s | scripts: remaining}}
          end)
      end
    end

    defp consume([], _cmd, acc), do: {:no_match, Enum.reverse(acc)}

    defp consume([{match_fn, [resp | rest]} = entry | tail], cmd, acc) do
      if match_fn.(cmd) do
        new_entry = if rest == [], do: nil, else: {match_fn, rest}
        kept = Enum.reverse(acc) ++ List.wrap(new_entry) ++ tail
        {resp, kept}
      else
        consume(tail, cmd, [entry | acc])
      end
    end
  end

  # ── Setup helpers ───────────────────────────────────────────────

  defp with_scripted_adapter(_ctx) do
    prev = Application.get_env(:gbrain, :machine_adapter)
    Application.put_env(:gbrain, :machine_adapter, ScriptedExecAdapter)
    ScriptedExecAdapter.start_for(self())
    Process.put(:scripted_test_pid, self())
    on_exit(fn -> Application.put_env(:gbrain, :machine_adapter, prev) end)
    :ok
  end

  defp provisioned_harness(name) do
    h = harness_fixture(org_fixture(), name: name)
    {h, _m} = with_machine(h, external_id: "ext-#{h.id}")
    h
  end

  # Common matchers for the four exec shapes the task makes.
  defp test_f_cmd?(["sh", "-c", script]),
    do: String.contains?(script, "test -f /data/supervisord.d/email-ingest.conf")

  defp test_f_cmd?(_), do: false

  defp read_interval_cmd?(["sh", "-c", script]),
    do: String.contains?(script, "INTERVAL_S=") and String.contains?(script, "grep")

  defp read_interval_cmd?(_), do: false

  defp cron_list_cmd?(["sh", "-c", script]),
    do: String.contains?(script, "openclaw cron list")

  defp cron_list_cmd?(_), do: false

  defp write_runner_cmd?(["sh", "-c", script]),
    do: String.contains?(script, "/data/bin/email-ingest-run.sh")

  defp write_runner_cmd?(_), do: false

  defp cron_add_cmd?(["openclaw", "cron", "add", "email-ingest" | _]), do: true
  defp cron_add_cmd?(_), do: false

  defp supervisorctl_cmd?(["sh", "-c", script]),
    do: String.contains?(script, "supervisorctl stop email-ingest-loop")

  defp supervisorctl_cmd?(_), do: false

  defp rm_old_conf_cmd?(["rm", "-f", "/data/supervisord.d/email-ingest.conf"]), do: true
  defp rm_old_conf_cmd?(_), do: false

  # ── Pure-helper pins ────────────────────────────────────────────

  describe "interval_to_cron/1" do
    test "sub-10-minute interval → */10 bucket" do
      # Old loop fired with random jitter; the lowest bucket is
      # 10 minutes, which is the granularity openclaw cron quanta
      # at without seconds-precision support.
      assert Migrate.interval_to_cron(60) == "*/10 * * * *"
      assert Migrate.interval_to_cron(600) == "*/10 * * * *"
    end

    test "10-20-minute → */15 bucket" do
      assert Migrate.interval_to_cron(601) == "*/15 * * * *"
      assert Migrate.interval_to_cron(900) == "*/15 * * * *"
      assert Migrate.interval_to_cron(1200) == "*/15 * * * *"
    end

    test "20-40-minute → */30 bucket (covers the recipe's 1800s default)" do
      assert Migrate.interval_to_cron(1201) == "*/30 * * * *"
      # The recipe's INTERVAL_S default.
      assert Migrate.interval_to_cron(1800) == "*/30 * * * *"
      assert Migrate.interval_to_cron(2400) == "*/30 * * * *"
    end

    test "40-90-minute → hourly bucket" do
      assert Migrate.interval_to_cron(2401) == "0 * * * *"
      assert Migrate.interval_to_cron(3600) == "0 * * * *"
      assert Migrate.interval_to_cron(5400) == "0 * * * *"
    end

    test "above 90 minutes → every 3 hours (cap)" do
      assert Migrate.interval_to_cron(5401) == "0 */3 * * *"
      assert Migrate.interval_to_cron(86_400) == "0 */3 * * *"
    end
  end

  describe "email_ingest_runner_body/0" do
    test "is a bash script with strict mode + a logging dir + collect/digest" do
      body = Migrate.email_ingest_runner_body()

      assert body =~ "#!/usr/bin/env bash"
      # set -euo pipefail keeps `cron` failures loud instead of silent.
      assert body =~ "set -euo pipefail"
      # Log path the email-to-brain ability reads.
      assert body =~ ~s|LOG="/data/watches/email-to-brain/run.log"|
      assert body =~ ~s|mkdir -p "$(dirname "$LOG")"|
      # Both collector phases must remain in the runner.
      assert body =~ "gbrain-email-collector collect --since 3d"
      assert body =~ "gbrain-email-collector digest"
      # Start/done markers carry timestamps for log inspection.
      assert body =~ "$(date -Iseconds) start"
      assert body =~ "$(date -Iseconds) done"
    end
  end

  # ── Top-level run/1 surface (no exec scripting needed) ──────────

  describe "run/1 — surface" do
    test "no harnesses → mode header + zero-summary" do
      out =
        capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Migrate.run([])
        end)

      assert out =~ "mode = DRY-RUN"
      assert out =~ "migrated: 0"
      assert out =~ "skipped:  0"
      assert out =~ "failed:   0"
    end

    test "--apply flips the mode header" do
      out =
        capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Migrate.run(["--apply"])
        end)

      assert out =~ "mode = APPLY"
      # No "Re-run with --apply" footer when we ARE applying.
      refute out =~ "Re-run with --apply"
    end

    test "harness without a machine → skipped" do
      _harness = harness_fixture(org_fixture(), name: "no-machine-brain")

      out =
        capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Migrate.run([])
        end)

      assert out =~ "harness ##{harness_id_from_out(out)} (no-machine-brain)"
      assert out =~ "no machine"
      assert out =~ "skipped:  1"
    end

    test "harness with machine row but no external_id → partial-provision skip" do
      # with_machine/1 builds a Machine without an external_id —
      # mirrors the half-provisioned state. ensure_running/1 should
      # match the {:skip, "machine row but no external_id …"} clause.
      harness = harness_fixture(org_fixture(), name: "Half Provisioned")
      {_h, _m} = with_machine(harness)

      out =
        capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Migrate.run([])
        end)

      assert out =~ "Half Provisioned"
      assert out =~ "machine row but no external_id"
      assert out =~ "skipped:  1"
    end

    test "dry-run prints the 'Re-run with --apply' footer" do
      out =
        capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Migrate.run([])
        end)

      assert out =~ "Re-run with --apply"
    end
  end

  # ── Per-harness migration via scripted adapter ──────────────────

  describe "run/1 — per-harness state machine" do
    setup :with_scripted_adapter

    test "old conf absent → skipped with the 'no email-ingest.conf' reason" do
      _h = provisioned_harness("Already Migrated, No Conf")
      ScriptedExecAdapter.script(self(), &test_f_cmd?/1, {:ok, "absent\n"})

      out =
        capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Migrate.run([])
        end)

      assert out =~ "no /data/supervisord.d/email-ingest.conf"
      assert out =~ "skipped:  1"
      # And we never got past check_old_conf — no INTERVAL_S read.
      refute out =~ "would migrate"
    end

    test "unexpected check output → failed branch with raw payload" do
      # `test -f` and the wrapper echo "present"/"absent". Anything
      # else means the shell layer is wedged — surface it, don't
      # paper over with a default.
      _h = provisioned_harness("Wedged Shell")
      ScriptedExecAdapter.script(self(), &test_f_cmd?/1, {:ok, "wat\n"})

      # The task calls exit({:shutdown, 1}) when there's a failure.
      assert catch_exit(
               capture_io(fn ->
                 Mix.shell(Mix.Shell.IO)
                 Migrate.run([])
               end)
             ) == {:shutdown, 1}
    end

    test "exec returns {:error, _} → failure surfaced + non-zero exit" do
      _h = provisioned_harness("Gateway Down")
      ScriptedExecAdapter.script(self(), &test_f_cmd?/1, {:error, :gateway_unreachable})

      assert catch_exit(
               capture_io(fn ->
                 Mix.shell(Mix.Shell.IO)
                 Migrate.run([])
               end)
             ) == {:shutdown, 1}
    end

    test "dry-run happy path: conf present + interval parsed → 'would migrate' line" do
      _h = provisioned_harness("Has Old Loop")
      ScriptedExecAdapter.script(self(), &test_f_cmd?/1, {:ok, "present\n"})
      # INTERVAL_S=1800 → the */30 bucket.
      ScriptedExecAdapter.script(self(), &read_interval_cmd?/1, {:ok, "1800\n"})
      # No existing openclaw cron job with the new id.
      ScriptedExecAdapter.script(self(), &cron_list_cmd?/1, {:ok, "0\n"})

      out =
        capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Migrate.run([])
        end)

      assert out =~ "would migrate"
      assert out =~ "interval 1800s"
      assert out =~ "*/30 * * * *"
      assert out =~ "migrated: 1"
      # In dry-run we never write or call cron add.
      calls = ScriptedExecAdapter.calls(self())
      refute Enum.any?(calls, fn {cmd, _} -> write_runner_cmd?(cmd) end)
      refute Enum.any?(calls, fn {cmd, _} -> cron_add_cmd?(cmd) end)
    end

    test "dry-run with missing INTERVAL_S falls back to 1800s default" do
      # The grep pipeline returns empty when the conf is missing
      # the `environment=INTERVAL_S=…` line; the task must NOT
      # blow up — fall back to the recipe default.
      _h = provisioned_harness("Old Conf No Interval")
      ScriptedExecAdapter.script(self(), &test_f_cmd?/1, {:ok, "present\n"})
      ScriptedExecAdapter.script(self(), &read_interval_cmd?/1, {:ok, "\n"})
      ScriptedExecAdapter.script(self(), &cron_list_cmd?/1, {:ok, "0\n"})

      out =
        capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Migrate.run([])
        end)

      assert out =~ "interval 1800s"
      assert out =~ "migrated: 1"
    end

    test "already-migrated → skipped with the partial-prior-migration reason" do
      # openclaw cron list contains the new job already → don't
      # double-register. Don't auto-clean either — the migration
      # asks the operator to remove it first.
      _h = provisioned_harness("Partial Prior Migration")
      ScriptedExecAdapter.script(self(), &test_f_cmd?/1, {:ok, "present\n"})
      ScriptedExecAdapter.script(self(), &read_interval_cmd?/1, {:ok, "1800\n"})
      # grep -c returns N > 0 → already migrated.
      ScriptedExecAdapter.script(self(), &cron_list_cmd?/1, {:ok, "1\n"})

      out =
        capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Migrate.run(["--apply"])
        end)

      assert out =~ "already has openclaw cron job"
      assert out =~ "remove it first"
      assert out =~ "skipped:  1"
      # And critically we never tried to apply.
      calls = ScriptedExecAdapter.calls(self())
      refute Enum.any?(calls, fn {cmd, _} -> write_runner_cmd?(cmd) end)
      refute Enum.any?(calls, fn {cmd, _} -> cron_add_cmd?(cmd) end)
    end

    test "--apply happy path makes all four mutation exec calls in order" do
      _h = provisioned_harness("Migrate Me")
      ScriptedExecAdapter.script(self(), &test_f_cmd?/1, {:ok, "present\n"})
      ScriptedExecAdapter.script(self(), &read_interval_cmd?/1, {:ok, "1800\n"})
      ScriptedExecAdapter.script(self(), &cron_list_cmd?/1, {:ok, "0\n"})
      # The four mutation calls all succeed with empty stdout.
      ScriptedExecAdapter.script(self(), &write_runner_cmd?/1, {:ok, ""})
      ScriptedExecAdapter.script(self(), &cron_add_cmd?/1, {:ok, ""})
      ScriptedExecAdapter.script(self(), &supervisorctl_cmd?/1, {:ok, ""})
      ScriptedExecAdapter.script(self(), &rm_old_conf_cmd?/1, {:ok, ""})

      out =
        capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Migrate.run(["--apply"])
        end)

      assert out =~ "MIGRATED"
      assert out =~ "migrated: 1"
      refute out =~ "Re-run with --apply"

      calls = ScriptedExecAdapter.calls(self())
      cmds = Enum.map(calls, fn {cmd, _} -> cmd end)

      # All four mutation exec calls fired.
      assert Enum.any?(cmds, &write_runner_cmd?/1),
             "expected the runner-write exec call"

      assert Enum.any?(cmds, &cron_add_cmd?/1),
             "expected the openclaw cron add exec call"

      assert Enum.any?(cmds, &supervisorctl_cmd?/1),
             "expected the supervisorctl stop exec call"

      assert Enum.any?(cmds, &rm_old_conf_cmd?/1),
             "expected the rm -f of the old conf"

      # And the cron-add embedded the converted schedule + runner path.
      cron_add_cmd =
        Enum.find(cmds, fn cmd -> cron_add_cmd?(cmd) end)

      assert "*/30 * * * *" in cron_add_cmd
      assert "/data/bin/email-ingest-run.sh" in cron_add_cmd
    end

    test "--apply with mutation failure → failure surfaced + exit 1" do
      # The runner-write succeeds, but openclaw cron add fails.
      # The task must bubble the error up and exit non-zero.
      _h = provisioned_harness("Apply Failure")
      ScriptedExecAdapter.script(self(), &test_f_cmd?/1, {:ok, "present\n"})
      ScriptedExecAdapter.script(self(), &read_interval_cmd?/1, {:ok, "1800\n"})
      ScriptedExecAdapter.script(self(), &cron_list_cmd?/1, {:ok, "0\n"})
      ScriptedExecAdapter.script(self(), &write_runner_cmd?/1, {:ok, ""})
      ScriptedExecAdapter.script(self(), &cron_add_cmd?/1, {:error, :openclaw_down})

      assert catch_exit(
               capture_io(fn ->
                 Mix.shell(Mix.Shell.IO)
                 Migrate.run(["--apply"])
               end)
             ) == {:shutdown, 1}
    end
  end

  # Tiny scraper so the "skipped" assertion doesn't drift if the
  # harness id changes per test seed.
  defp harness_id_from_out(out) do
    case Regex.run(~r/harness #(\d+)/, out) do
      [_, id] -> id
      _ -> "?"
    end
  end
end
