defmodule GBrain.Targets.CLITest do
  # async: false — touches GBRAIN_TARGET env var.
  use ExUnit.Case, async: false

  alias GBrain.Targets.CLI

  describe "resolve_target!/1" do
    test "returns the positional arg when given" do
      assert CLI.resolve_target!(["production"]) == "production"
    end

    test "first positional arg wins over GBRAIN_TARGET env" do
      with_env("GBRAIN_TARGET", "production", fn ->
        assert CLI.resolve_target!(["staging"]) == "staging"
      end)
    end

    test "falls back to GBRAIN_TARGET env when no positional arg" do
      with_env("GBRAIN_TARGET", "production", fn ->
        assert CLI.resolve_target!([]) == "production"
      end)
    end

    test "falls back to 'staging' when no arg and no env (operator default)" do
      with_env("GBRAIN_TARGET", nil, fn ->
        # Defaulting is for ergonomics: forgetting an arg should give
        # you staging, not an error. Production has to be explicit.
        assert CLI.resolve_target!([]) == "staging"
      end)
    end

    test "treats empty string env var as unset (defaults to staging)" do
      with_env("GBRAIN_TARGET", "", fn ->
        assert CLI.resolve_target!([]) == "staging"
      end)
    end
  end

  defp with_env(key, value, fun) do
    original = System.get_env(key)

    if value do
      System.put_env(key, value)
    else
      System.delete_env(key)
    end

    try do
      fun.()
    after
      if original, do: System.put_env(key, original), else: System.delete_env(key)
    end
  end
end
