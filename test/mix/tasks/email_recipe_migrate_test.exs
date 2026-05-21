defmodule Mix.Tasks.Gbrain.EmailRecipe.MigrateTest do
  @moduledoc """
  Surface tests for the one-shot migration task that converts the
  old supervisord-based email-ingest loop to openclaw cron. The
  full per-harness migration calls into a running container and is
  covered manually + on staging; this file pins the top-level
  branches that don't need a live brain:

    - mode header (DRY-RUN vs APPLY)
    - summary (0/0/0) on an empty DB
    - skip reason when a harness has no machine
  """
  use GBrain.DataCase, async: false

  import ExUnit.CaptureIO
  import GBrain.TestHelpers

  alias Mix.Tasks.Gbrain.EmailRecipe.Migrate

  describe "run/1" do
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

    test "dry-run prints the 'Re-run with --apply' footer" do
      out =
        capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Migrate.run([])
        end)

      assert out =~ "Re-run with --apply"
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
