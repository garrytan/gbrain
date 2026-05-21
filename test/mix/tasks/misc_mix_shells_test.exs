defmodule Mix.Tasks.MiscMixShellsTest do
  @moduledoc """
  Mix.raise paths for a handful of thin Mix task wrappers at 0% —
  one batched file because each is a single early-bail to pin:

    - gbrain.runtime.cleanup (docker missing)
    - gbrain.runtime.publish (no --tag, bad switch, no docker)
    - gbrain.runtime.verify (bad switch, no docker)
    - gbrain.runtime.fly_setup (bad switch, no flyctl)
    - gbrain.runtime.upgrade (missing HARNESS, unknown harness)
    - gbrain.openclaw.probe (missing HARNESS, unknown harness)
    - gbrain.target.gates (missing target dir warning)
    - gbrain.target.ssh (bogus target, no fly.toml)

  All Mix-task surface tests — the real bodies live in
  `GBrain.RuntimeImages.*` etc. and have their own coverage.
  """
  use GBrain.DataCase, async: false

  import ExUnit.CaptureIO

  setup do
    prior_harness = System.get_env("HARNESS")
    prior_target = System.get_env("GBRAIN_TARGET")

    on_exit(fn ->
      if prior_harness do
        System.put_env("HARNESS", prior_harness)
      else
        System.delete_env("HARNESS")
      end

      if prior_target do
        System.put_env("GBRAIN_TARGET", prior_target)
      else
        System.delete_env("GBRAIN_TARGET")
      end
    end)

    :ok
  end

  defp without_executable(name, fun) do
    prior = System.get_env("PATH")
    empty = Path.join(System.tmp_dir!(), "no-#{name}-#{System.unique_integer([:positive])}")
    File.mkdir_p!(empty)
    System.put_env("PATH", empty)

    try do
      fun.()
    after
      if prior, do: System.put_env("PATH", prior), else: System.delete_env("PATH")
      File.rm_rf!(empty)
    end
  end

  describe "Mix.Tasks.Gbrain.Runtime.Cleanup" do
    test "docker missing on PATH → prints skip" do
      out =
        without_executable("docker", fn ->
          capture_io(fn ->
            Mix.shell(Mix.Shell.IO)
            Mix.Tasks.Gbrain.Runtime.Cleanup.run([])
          end)
        end)

      assert out =~ "docker not on PATH"
    end
  end

  describe "Mix.Tasks.Gbrain.Runtime.Publish" do
    test "unknown switch → Mix.raise" do
      assert_raise Mix.Error, ~r/Unknown options/, fn ->
        Mix.Tasks.Gbrain.Runtime.Publish.run(["--bogus"])
      end
    end

    test "no --tag → Mix.raise" do
      assert_raise Mix.Error, ~r/at least one --tag/, fn ->
        Mix.Tasks.Gbrain.Runtime.Publish.run([])
      end
    end

    test "docker missing → Mix.raise" do
      without_executable("docker", fn ->
        assert_raise Mix.Error, ~r/docker is not on PATH/, fn ->
          Mix.Tasks.Gbrain.Runtime.Publish.run(["--tag", "abc"])
        end
      end)
    end
  end

  describe "Mix.Tasks.Gbrain.Runtime.Verify" do
    test "unknown switch → Mix.raise" do
      assert_raise Mix.Error, ~r/Unknown options/, fn ->
        Mix.Tasks.Gbrain.Runtime.Verify.run(["--bogus"])
      end
    end

    test "docker missing → Mix.raise" do
      without_executable("docker", fn ->
        assert_raise Mix.Error, ~r/docker is not on PATH/, fn ->
          Mix.Tasks.Gbrain.Runtime.Verify.run([])
        end
      end)
    end
  end

  describe "Mix.Tasks.Gbrain.Runtime.FlySetup" do
    test "unknown switch → Mix.raise" do
      assert_raise Mix.Error, ~r/Unknown options/, fn ->
        Mix.Tasks.Gbrain.Runtime.FlySetup.run(["--bogus"])
      end
    end

    test "flyctl missing → Mix.raise" do
      without_executable("fly", fn ->
        assert_raise Mix.Error, ~r/flyctl is not on PATH/, fn ->
          Mix.Tasks.Gbrain.Runtime.FlySetup.run([])
        end
      end)
    end
  end

  describe "Mix.Tasks.Gbrain.Runtime.Upgrade" do
    test "missing HARNESS → Mix.raise" do
      System.delete_env("HARNESS")

      assert_raise Mix.Error, ~r/HARNESS/, fn ->
        Mix.Tasks.Gbrain.Runtime.Upgrade.run([])
      end
    end

    test "unknown HARNESS id → Mix.raise" do
      System.put_env("HARNESS", "999999")

      assert_raise Mix.Error, ~r/No harness with id/, fn ->
        Mix.Tasks.Gbrain.Runtime.Upgrade.run([])
      end
    end
  end

  describe "Mix.Tasks.Gbrain.Openclaw.Probe" do
    test "missing HARNESS → Mix.raise" do
      System.delete_env("HARNESS")

      assert_raise Mix.Error, ~r/HARNESS/, fn ->
        Mix.Tasks.Gbrain.Openclaw.Probe.run([])
      end
    end

    test "unknown HARNESS id → Mix.raise" do
      System.put_env("HARNESS", "999999")

      assert_raise Mix.Error, ~r/No harness with id/, fn ->
        Mix.Tasks.Gbrain.Openclaw.Probe.run([])
      end
    end
  end

  describe "Mix.Tasks.Gbrain.Target.Gates" do
    test "missing target dir → prints warning + empty gates" do
      bogus = "no-such-target-#{System.unique_integer([:positive])}"

      out =
        capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Mix.Tasks.Gbrain.Target.Gates.run([bogus])
        end)

      assert out =~ "no targets/#{bogus}/"
      assert out =~ "target: #{bogus}"
    end
  end

  describe "Mix.Tasks.Gbrain.Target.Ssh" do
    test "missing fly.toml for target → Mix.raise" do
      bogus = "no-such-target-#{System.unique_integer([:positive])}"

      assert_raise Mix.Error, ~r/Missing targets\/.*\/fly\.toml/, fn ->
        Mix.Tasks.Gbrain.Target.Ssh.run([bogus])
      end
    end
  end
end
