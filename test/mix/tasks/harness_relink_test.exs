defmodule Mix.Tasks.Gbrain.Harness.RelinkTest do
  use GBrain.DataCase, async: false

  import GBrain.TestHelpers

  alias Mix.Tasks.Gbrain.Harness.Relink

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
      assert_raise Mix.Error, ~r/HARNESS=/, fn -> Relink.run([]) end
    end

    test "non-integer HARNESS → Mix.raise" do
      System.put_env("HARNESS", "abc")
      assert_raise Mix.Error, ~r/HARNESS must be an integer/, fn -> Relink.run([]) end
    end

    test "unknown harness id → Mix.raise" do
      System.put_env("HARNESS", "999999")
      assert_raise Mix.Error, ~r/No harness with id/, fn -> Relink.run([]) end
    end

    test "harness without a machine → :no_machine raise" do
      harness = harness_fixture(org_fixture())
      System.put_env("HARNESS", Integer.to_string(harness.id))

      # No machine → Harnesses.relink/1 returns {:error, :no_machine}.
      assert_raise Mix.Error, ~r/relink failed.*no_machine/, fn ->
        Relink.run([])
      end
    end

    test "docker harness → :not_supported_in_dev raise" do
      harness = harness_fixture(org_fixture())

      {harness, _m} =
        with_machine(harness, %{adapter: :docker, status: :running, external_id: "mach-x"})

      System.put_env("HARNESS", Integer.to_string(harness.id))

      assert_raise Mix.Error, ~r/not_supported_in_dev/, fn -> Relink.run([]) end
    end
  end
end
