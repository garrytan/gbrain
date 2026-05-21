defmodule Mix.Tasks.Gbrain.Runtime.BuildTest do
  @moduledoc """
  `mix gbrain.runtime.build` is the dev/setup entry point for
  building the per-agent runtime images. Pins the two early-exit
  branches — docker missing on PATH, unknown runtime id — without
  invoking an actual `docker build` (heavy + flaky in CI).
  """
  use ExUnit.Case, async: false

  import ExUnit.CaptureIO

  alias Mix.Tasks.Gbrain.Runtime.Build

  describe "run/1" do
    test "docker missing on PATH → prints skip message + returns" do
      # Pin PATH to a temp dir with no docker binary inside. The
      # process-level env restore (System.put_env to the original)
      # happens in the on_exit below.
      prior_path = System.get_env("PATH")
      empty_dir = Path.join(System.tmp_dir!(), "no-docker-#{System.unique_integer([:positive])}")
      File.mkdir_p!(empty_dir)
      System.put_env("PATH", empty_dir)

      on_exit(fn ->
        if prior_path, do: System.put_env("PATH", prior_path), else: System.delete_env("PATH")
        File.rm_rf!(empty_dir)
      end)

      out =
        capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          assert :ok == (Build.run([]) || :ok)
        end)

      assert out =~ "docker is not on PATH"
    end

    test "unknown runtime id → raises (when docker is on PATH)" do
      # Skip if the host happens to not have docker — the previous
      # test's PATH override is restored by on_exit, but other tests
      # may not have it.
      if System.find_executable("docker") do
        assert_raise RuntimeError, ~r/Unknown runtime/, fn ->
          capture_io(fn -> Build.run(["nonexistent-runtime-id"]) end)
        end
      else
        :ok
      end
    end
  end
end
