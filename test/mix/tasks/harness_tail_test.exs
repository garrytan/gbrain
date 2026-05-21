defmodule Mix.Tasks.Gbrain.Harness.TailTest do
  use GBrain.DataCase, async: false

  alias Mix.Tasks.Gbrain.Harness.Tail

  setup do
    prior = System.get_env("HARNESS")

    on_exit(fn ->
      if prior, do: System.put_env("HARNESS", prior), else: System.delete_env("HARNESS")
    end)

    :ok
  end

  describe "run/1 — Mix.raise paths" do
    test "missing HARNESS env → Mix.raise" do
      System.delete_env("HARNESS")
      assert_raise Mix.Error, ~r/HARNESS/, fn -> Tail.run([]) end
    end

    test "unknown harness id → Mix.raise" do
      System.put_env("HARNESS", "999999")
      assert_raise Mix.Error, ~r/No harness with id/, fn -> Tail.run([]) end
    end
  end
end
