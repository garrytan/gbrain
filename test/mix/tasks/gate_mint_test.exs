defmodule Mix.Tasks.Gbrain.Gate.MintTest do
  # Tests only the env-validation + TTL-parsing branches that fire
  # before the credentials/fly.toml lookups. The full happy path
  # requires a real targets/<t>/credentials.yml.enc with a
  # `gate_secret`; covered manually + at deploy time.
  use ExUnit.Case, async: false

  alias Mix.Tasks.Gbrain.Gate.Mint

  setup do
    prior = %{
      target: System.get_env("TARGET"),
      ttl: System.get_env("TTL"),
      label: System.get_env("LABEL")
    }

    on_exit(fn ->
      for {k, v} <- [{"TARGET", prior.target}, {"TTL", prior.ttl}, {"LABEL", prior.label}] do
        if v, do: System.put_env(k, v), else: System.delete_env(k)
      end
    end)

    :ok
  end

  describe "run/1" do
    test "missing TARGET → Mix.raise" do
      System.delete_env("TARGET")
      assert_raise Mix.Error, ~r/TARGET=/, fn -> Mint.run([]) end
    end

    test "missing TTL → Mix.raise (after TARGET resolved)" do
      System.put_env("TARGET", "staging")
      System.delete_env("TTL")
      assert_raise Mix.Error, ~r/TTL=/, fn -> Mint.run([]) end
    end

    test "missing LABEL → Mix.raise" do
      System.put_env("TARGET", "staging")
      System.put_env("TTL", "15m")
      System.delete_env("LABEL")
      assert_raise Mix.Error, ~r/LABEL=/, fn -> Mint.run([]) end
    end

    test "bad TTL shape → Mix.raise with format hint" do
      System.put_env("TARGET", "staging")
      System.put_env("TTL", "fifteen")
      System.put_env("LABEL", "test")

      assert_raise Mix.Error, ~r/Bad TTL.*15m.*1h.*300s/, fn -> Mint.run([]) end
    end
  end
end
