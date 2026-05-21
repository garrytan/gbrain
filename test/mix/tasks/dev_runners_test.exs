defmodule Mix.Tasks.DevRunnersTest do
  @moduledoc """
  Mix.raise paths for the dev-runner Mix tasks (gbrain.server,
  gbrain.console). Both spawn an IEx subprocess and block until it
  exits; only the iex-missing-on-PATH bail is testable in process.
  """
  use ExUnit.Case, async: false

  defp without_iex(fun) do
    prior = System.get_env("PATH")
    empty = Path.join(System.tmp_dir!(), "no-iex-#{System.unique_integer([:positive])}")
    File.mkdir_p!(empty)
    System.put_env("PATH", empty)

    try do
      fun.()
    after
      if prior, do: System.put_env("PATH", prior), else: System.delete_env("PATH")
      File.rm_rf!(empty)
    end
  end

  describe "Mix.Tasks.Gbrain.Console" do
    test "iex missing on PATH → Mix.raise" do
      without_iex(fn ->
        assert_raise Mix.Error, ~r/iex.*not on PATH/, fn ->
          Mix.Tasks.Gbrain.Console.run([])
        end
      end)
    end
  end

  describe "Mix.Tasks.Gbrain.Server" do
    test "iex missing on PATH → Mix.raise" do
      without_iex(fn ->
        assert_raise Mix.Error, ~r/iex.*not on PATH/, fn ->
          Mix.Tasks.Gbrain.Server.run([])
        end
      end)
    end
  end
end
