defmodule GBrain.Agents.OpenClawTest do
  @moduledoc """
  Pins the production adapter's behaviour conformance. The skeleton
  returns `{:error, :not_implemented}` on start_turn / resolve_action
  by design — the LiveView rewire commit fleshes it in.
  """

  use ExUnit.Case, async: true

  alias GBrain.Agents.OpenClaw

  test "declares @behaviour GBrain.Agent" do
    behaviours =
      OpenClaw.module_info(:attributes)
      |> Keyword.get_values(:behaviour)
      |> List.flatten()

    assert GBrain.Agent in behaviours
  end

  describe "skeleton callbacks" do
    test "start_turn returns {:error, :not_implemented}" do
      assert {:error, :not_implemented} = OpenClaw.start_turn(%{}, %{})
    end

    test "cancel_turn returns :ok (best-effort, no-op)" do
      assert :ok = OpenClaw.cancel_turn(%{}, "any-ref")
    end

    test "resolve_action returns {:error, :not_implemented}" do
      assert {:error, :not_implemented} = OpenClaw.resolve_action(%{}, "exec-x", :approve)
    end

    test "health returns :starting (skeleton: present but not ready)" do
      assert :starting = OpenClaw.health(%{})
    end
  end
end
