defmodule Mix.Tasks.TargetsShellsTest do
  @moduledoc """
  Each `Mix.Tasks.Targets.*` task is a one-line shell that calls
  `GBrain.Targets.CLI.<verb>(target)`. The CLI body is covered by
  its own tests — this file pins the Mix-task surface itself
  (`def run/1` + the `resolve_target!` glue) so we notice if the
  dispatch wiring breaks.
  """
  use ExUnit.Case, async: false

  import ExUnit.CaptureIO

  setup do
    prior = System.get_env("GBRAIN_TARGET")
    System.put_env("GBRAIN_TARGET", "nonexistent-target-#{System.unique_integer([:positive])}")

    on_exit(fn ->
      if prior,
        do: System.put_env("GBRAIN_TARGET", prior),
        else: System.delete_env("GBRAIN_TARGET")
    end)

    :ok
  end

  describe "Mix.Tasks.Targets.List" do
    test "run/1 enumerates targets/ (or reports the empty case)" do
      # The repo has a `targets/` dir on disk in dev — but even
      # without it, list/0 prints "No targets/ directory yet."
      out =
        capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Mix.Tasks.Targets.List.run([])
        end)

      # One of two acceptable shapes:
      assert out =~ "targets" or out =~ "fly.toml" or out =~ "No targets/"
    end
  end

  describe "Mix.Tasks.Targets.Info" do
    test "run/1 prints the per-file presence block" do
      out =
        capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Mix.Tasks.Targets.Info.run([])
        end)

      assert out =~ "credentials.yml.enc:"
      assert out =~ "fly.toml:"
    end
  end

  describe "Mix.Tasks.Targets.Edit" do
    test "run/1 → Mix.raise on missing encrypted file" do
      assert_raise Mix.Error, ~r/No encrypted file/, fn ->
        Mix.Tasks.Targets.Edit.run([])
      end
    end
  end

  describe "Mix.Tasks.Targets.Generate" do
    test "run/1 → refuses to overwrite when key/enc already exist" do
      # The real `targets/staging/` and `targets/production/` already
      # have credentials in the repo — pointing generate at one of
      # them hits the early-bail branch without writing anything.
      System.put_env("GBRAIN_TARGET", "staging")

      assert_raise Mix.Error, ~r/Refusing to overwrite/, fn ->
        Mix.Tasks.Targets.Generate.run([])
      end
    end
  end

  describe "Mix.Tasks.Targets.FlySecrets" do
    test "run/1 → Mix.raise on missing secrets.env" do
      assert_raise Mix.Error, ~r/No targets\/.*\/secrets\.env/, fn ->
        Mix.Tasks.Targets.FlySecrets.run([])
      end
    end
  end
end
