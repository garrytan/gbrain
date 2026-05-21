defmodule Mix.Tasks.Gbrain.Harness.SshTest do
  # Doesn't actually shell out to flyctl — we exercise the parse +
  # Mix.raise branches that fire before the flyctl call.
  use ExUnit.Case, async: false

  alias Mix.Tasks.Gbrain.Harness.Ssh

  setup do
    prior = System.get_env("HARNESS")

    on_exit(fn ->
      if prior, do: System.put_env("HARNESS", prior), else: System.delete_env("HARNESS")
    end)

    :ok
  end

  describe "run/1" do
    test "missing HARNESS env → Mix.raise" do
      System.delete_env("HARNESS")
      assert_raise Mix.Error, ~r/HARNESS=/, fn -> Ssh.run([]) end
    end

    test "non-positive HARNESS → Mix.raise" do
      System.put_env("HARNESS", "0")
      assert_raise Mix.Error, ~r/positive integer/, fn -> Ssh.run([]) end
    end

    test "non-integer HARNESS → Mix.raise" do
      System.put_env("HARNESS", "abc")
      assert_raise Mix.Error, ~r/positive integer/, fn -> Ssh.run([]) end
    end

    test "non-staging/production target → Mix.raise from shared_app_name!/1" do
      System.put_env("HARNESS", "1")
      assert_raise Mix.Error, ~r/staging.*production/, fn -> Ssh.run(["whatever"]) end
    end
  end
end
