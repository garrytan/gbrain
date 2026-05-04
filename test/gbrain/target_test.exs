defmodule GBrain.TargetTest do
  use ExUnit.Case, async: false

  alias GBrain.Target

  setup do
    # Snapshot Application env so each test sees a clean slate.
    prior_target = Application.get_env(:gbrain, :target)
    prior_gates = Application.get_env(:gbrain, :gates)

    on_exit(fn ->
      restore(:target, prior_target)
      restore(:gates, prior_gates)
    end)

    :ok
  end

  defp restore(key, nil), do: Application.delete_env(:gbrain, key)
  defp restore(key, value), do: Application.put_env(:gbrain, key, value)

  describe "current/0" do
    test "returns the configured target as an atom" do
      Application.put_env(:gbrain, :target, "staging")
      assert Target.current() == :staging
    end

    test "returns :dev when no target is configured" do
      Application.delete_env(:gbrain, :target)
      assert Target.current() == :dev
    end

    test "accepts an atom in config" do
      Application.put_env(:gbrain, :target, :production)
      assert Target.current() == :production
    end
  end

  describe "gates/0" do
    test "returns the configured gates list" do
      Application.put_env(:gbrain, :gates, [:waitlist])
      assert Target.gates() == [:waitlist]
    end

    test "returns [] when nothing is configured" do
      Application.delete_env(:gbrain, :gates)
      assert Target.gates() == []
    end

    test "preserves order" do
      Application.put_env(:gbrain, :gates, [:wireguard_only, :waitlist])
      assert Target.gates() == [:wireguard_only, :waitlist]
    end
  end

  describe "gate?/1" do
    test "true when the gate is in the active list" do
      Application.put_env(:gbrain, :gates, [:waitlist])
      assert Target.gate?(:waitlist)
    end

    test "false when the gate is not in the active list" do
      Application.put_env(:gbrain, :gates, [:waitlist])
      refute Target.gate?(:wireguard_only)
    end

    test "false when no gates are active" do
      Application.delete_env(:gbrain, :gates)
      refute Target.gate?(:waitlist)
    end
  end
end
