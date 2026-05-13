defmodule GBrain.Infra.Adapters.Fly.SafetyTest do
  use ExUnit.Case, async: true

  alias GBrain.Infra.Adapters.Fly.Safety

  describe "app_name!/1" do
    test "constructs gbrain-app-<machine_id>" do
      assert Safety.app_name!(1) == "gbrain-app-1"
      assert Safety.app_name!(42) == "gbrain-app-42"
      assert Safety.app_name!(1_000_000) == "gbrain-app-1000000"
    end

    test "raises on a non-positive machine id" do
      assert_raise FunctionClauseError, fn -> Safety.app_name!(0) end
      assert_raise FunctionClauseError, fn -> Safety.app_name!(-1) end
      assert_raise FunctionClauseError, fn -> Safety.app_name!(nil) end
    end
  end

  describe "machine_id_from_app!/1" do
    test "extracts the trailing integer from a well-formed app name" do
      assert Safety.machine_id_from_app!("gbrain-app-1") == 1
      assert Safety.machine_id_from_app!("gbrain-app-42") == 42
    end

    test "raises on a malformed app name" do
      for name <- ["gbrain-machine-1", "gbrain-app-", "gbrain-app-abc", ""] do
        assert_raise RuntimeError, ~r/does not embed a machine_id/, fn ->
          Safety.machine_id_from_app!(name)
        end
      end
    end
  end

  describe "machine_name!/1" do
    test "constructs gbrain-machine-<id>" do
      assert Safety.machine_name!(42) == "gbrain-machine-42"
      assert Safety.machine_name!(1) == "gbrain-machine-1"
    end

    test "raises on a non-positive machine id" do
      assert_raise FunctionClauseError, fn -> Safety.machine_name!(0) end
      assert_raise FunctionClauseError, fn -> Safety.machine_name!(-1) end
      assert_raise FunctionClauseError, fn -> Safety.machine_name!(nil) end
    end
  end

  describe "assert_safe!/1 — allowlist + blocklist" do
    test "accepts a well-formed gbrain-app-<id>" do
      assert Safety.assert_safe!("gbrain-app-1") == "gbrain-app-1"
      assert Safety.assert_safe!("gbrain-app-12345") == "gbrain-app-12345"
    end

    test "rejects control-plane apps even if otherwise plausible" do
      for name <-
            ~w(gbrain gbrain-staging gbrain-production gbrain-staging-runtime gbrain-production-runtime) do
        assert_raise RuntimeError, ~r/control-plane app/, fn -> Safety.assert_safe!(name) end
      end
    end

    test "rejects any name that doesn't match the per-tenant-app pattern" do
      for name <- [
            "gbrain-app-",
            "gbrain-app-abc",
            "gbrain-app",
            "gbrain-app-1-extra",
            "gbrain-machines-staging",
            "gbrain-tenant-staging-5",
            "gbrain-machine-1",
            "fly-builder-something",
            ""
          ] do
        assert_raise RuntimeError, ~r/per-tenant-app pattern/, fn ->
          Safety.assert_safe!(name)
        end
      end
    end

    test "rejects non-binary inputs" do
      assert_raise RuntimeError, ~r/must be a binary/, fn -> Safety.assert_safe!(nil) end
      assert_raise RuntimeError, ~r/must be a binary/, fn -> Safety.assert_safe!(42) end
      assert_raise RuntimeError, ~r/must be a binary/, fn -> Safety.assert_safe!(:atom) end
    end
  end

  describe "assert_belongs_to_machine!/2 — pre-flight verification" do
    test "passes when the resource's name matches the machine's expected name" do
      machine_id = 42
      resource = %{"name" => "gbrain-machine-42"}
      assert Safety.assert_belongs_to_machine!(resource, machine_id) == :ok
    end

    test "FAILS CLOSED when the GET response carries no string name" do
      machine_id = 42

      for resource <- [%{}, %{"name" => nil}, %{"name" => :atom}] do
        assert_raise RuntimeError, ~r/string `name`/, fn ->
          Safety.assert_belongs_to_machine!(resource, machine_id)
        end
      end
    end

    test "raises when the resource is a DIFFERENT machine" do
      machine_id = 42
      resource = %{"name" => "gbrain-machine-99"}

      assert_raise RuntimeError, ~r/expected.*gbrain-machine-42/, fn ->
        Safety.assert_belongs_to_machine!(resource, machine_id)
      end
    end

    test "raises when the resource carries a name that doesn't match our pattern" do
      machine_id = 42
      resource = %{"name" => "gbrain-staging"}

      assert_raise RuntimeError, ~r/expected.*gbrain-machine-42/, fn ->
        Safety.assert_belongs_to_machine!(resource, machine_id)
      end
    end
  end
end
