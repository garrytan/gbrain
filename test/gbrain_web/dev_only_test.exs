defmodule GBrainWeb.DevOnlyTest do
  # async: false — flips the global :dev_routes app env.
  use ExUnit.Case, async: false

  alias GBrainWeb.DevOnly

  describe "ensure!/0" do
    test "passes when :dev_routes is true (the dev case)" do
      with_dev_routes(true, fn ->
        assert :ok = DevOnly.ensure!()
      end)
    end

    test "raises a recognizable, loud exception when :dev_routes is false (a prod-leak)" do
      with_dev_routes(false, fn ->
        err =
          assert_raise DevOnly.ProductionLeakError, fn ->
            DevOnly.ensure!()
          end

        # The exception class name is what prod log searches grep on —
        # lock both the type and a few load-bearing message tokens.
        assert err.message =~ "PRODUCTION LEAK"
        assert err.message =~ "dev-only"
        assert err.message =~ ":dev_routes is FALSE"
        assert err.message =~ "P0"
      end)
    end

    test "raises when :dev_routes is unset (the missing-key case is not a 'prod is fine' fallback)" do
      original = Application.get_env(:gbrain, :dev_routes)
      Application.delete_env(:gbrain, :dev_routes)

      try do
        assert_raise DevOnly.ProductionLeakError, fn ->
          DevOnly.ensure!()
        end
      after
        if original != nil, do: Application.put_env(:gbrain, :dev_routes, original)
      end
    end

    test "treats truthy-but-not-true (1, \"true\", etc.) as a prod-leak (only literal true opens the gate)" do
      # Defensive: someone reading config from an env var might end up
      # with the string "true" or the integer 1 in :dev_routes by
      # accident. We refuse anything that isn't the literal boolean,
      # so a typo'd config doesn't accidentally enable dev surfaces.
      for misconfig <- ["true", 1, "1", :true_atom_lookalike, "yes"] do
        with_dev_routes(misconfig, fn ->
          assert_raise DevOnly.ProductionLeakError, fn ->
            DevOnly.ensure!()
          end
        end)
      end
    end
  end

  describe "dev_routes?/0" do
    test "true only when :dev_routes is the literal boolean true" do
      with_dev_routes(true, fn -> assert DevOnly.dev_routes?() end)
      with_dev_routes(false, fn -> refute DevOnly.dev_routes?() end)
      with_dev_routes("true", fn -> refute DevOnly.dev_routes?() end)
    end
  end

  defp with_dev_routes(value, fun) do
    original = Application.get_env(:gbrain, :dev_routes)
    Application.put_env(:gbrain, :dev_routes, value)

    try do
      fun.()
    after
      if original == nil do
        Application.delete_env(:gbrain, :dev_routes)
      else
        Application.put_env(:gbrain, :dev_routes, original)
      end
    end
  end
end
