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

  describe "assert_writable!/2" do
    test "staging is always writable" do
      with_env("GBRAIN_ALLOW_WRITE", nil, fn ->
        assert :ok = CLI.assert_writable!("staging", op: "test")
      end)
    end

    test "production refuses by default and the message names the op + target" do
      with_env("GBRAIN_ALLOW_WRITE", nil, fn ->
        err =
          assert_raise Mix.Error, fn ->
            CLI.assert_writable!("production", op: "mix targets.deploy")
          end

        assert err.message =~ "production"
        assert err.message =~ "mix targets.deploy"
        assert err.message =~ "--allow-write"
        assert err.message =~ "GBRAIN_ALLOW_WRITE"
      end)
    end

    test "any non-staging target refuses by default (forward-compat for canary/eu-prod/etc)" do
      with_env("GBRAIN_ALLOW_WRITE", nil, fn ->
        err =
          assert_raise Mix.Error, fn ->
            CLI.assert_writable!("canary", op: "test")
          end

        assert err.message =~ "canary"
      end)
    end

    test "non-staging allowed when --allow-write opt passed" do
      with_env("GBRAIN_ALLOW_WRITE", nil, fn ->
        assert :ok = CLI.assert_writable!("production", op: "test", allow_write: true)
      end)
    end

    test "non-staging allowed when GBRAIN_ALLOW_WRITE=1" do
      with_env("GBRAIN_ALLOW_WRITE", "1", fn ->
        assert :ok = CLI.assert_writable!("production", op: "test")
      end)
    end

    test "GBRAIN_ALLOW_WRITE accepts true / yes too (forgiving casing)" do
      with_env("GBRAIN_ALLOW_WRITE", "true", fn ->
        assert :ok = CLI.assert_writable!("production", op: "test")
      end)

      with_env("GBRAIN_ALLOW_WRITE", "yes", fn ->
        assert :ok = CLI.assert_writable!("production", op: "test")
      end)
    end

    test "GBRAIN_ALLOW_WRITE=0 / arbitrary value still refuses (only the allowlisted strings open the gate)" do
      with_env("GBRAIN_ALLOW_WRITE", "0", fn ->
        assert_raise Mix.Error, fn ->
          CLI.assert_writable!("production", op: "test")
        end
      end)

      with_env("GBRAIN_ALLOW_WRITE", "lol", fn ->
        assert_raise Mix.Error, fn ->
          CLI.assert_writable!("production", op: "test")
        end
      end)
    end
  end

  describe "ensure_fly_tunnel!/0" do
    # Locks in: the per-process flag means we don't shell out to
    # `flyctl wireguard websockets enable` more than once per process,
    # even if dozens of tunneled commands fire in a row.

    test "marks the tunnel as enabled in the process dict" do
      Process.delete(:gbrain_fly_tunnel_enabled)

      try do
        CLI.ensure_fly_tunnel!()
        assert Process.get(:gbrain_fly_tunnel_enabled) == true
      after
        Process.delete(:gbrain_fly_tunnel_enabled)
      end
    end

    test "is a no-op once the flag is set (idempotent within a process)" do
      Process.put(:gbrain_fly_tunnel_enabled, true)

      try do
        # If this shelled out we'd hit a non-zero exit on hosts
        # without flyctl auth — the test verifies the early-return
        # by simply not raising.
        assert :ok = CLI.ensure_fly_tunnel!()
      after
        Process.delete(:gbrain_fly_tunnel_enabled)
      end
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
