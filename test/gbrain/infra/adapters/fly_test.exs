defmodule GBrain.Infra.Adapters.FlyTest do
  use ExUnit.Case, async: true

  alias GBrain.Infra.Adapters.Fly

  describe "parse_fly_size!/1" do
    test "splits Fly's shorthand into cpu_kind + cpus" do
      assert Fly.parse_fly_size!("shared-cpu-2x") == %{"cpu_kind" => "shared", "cpus" => 2}
      assert Fly.parse_fly_size!("shared-cpu-1x") == %{"cpu_kind" => "shared", "cpus" => 1}

      assert Fly.parse_fly_size!("performance-cpu-4x") == %{
               "cpu_kind" => "performance",
               "cpus" => 4
             }
    end

    test "raises with a useful message for malformed sizes" do
      assert_raise RuntimeError, ~r/invalid plan.fly.size/, fn ->
        Fly.parse_fly_size!("dedicated-cpu-2x")
      end

      assert_raise RuntimeError, ~r/invalid plan.fly.size/, fn ->
        Fly.parse_fly_size!("shared-cpu")
      end

      assert_raise RuntimeError, ~r/invalid plan.fly.size/, fn ->
        Fly.parse_fly_size!("")
      end
    end
  end
end
