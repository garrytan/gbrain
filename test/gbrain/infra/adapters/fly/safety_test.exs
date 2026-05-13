defmodule GBrain.Infra.Adapters.Fly.SafetyTest do
  use ExUnit.Case, async: false

  alias GBrain.Infra.Adapters.Fly.Safety

  setup do
    previous = Application.get_env(:gbrain, :target)
    on_exit(fn -> Application.put_env(:gbrain, :target, previous) end)
    :ok
  end

  describe "app_name!/0" do
    test "constructs gbrain-machines-<target> from config" do
      Application.put_env(:gbrain, :target, "staging")
      assert Safety.app_name!() == "gbrain-machines-staging"

      Application.put_env(:gbrain, :target, "production")
      assert Safety.app_name!() == "gbrain-machines-production"
    end

    test "raises when :target is not configured" do
      Application.delete_env(:gbrain, :target)

      assert_raise RuntimeError, ~r/:target is not configured/, fn ->
        Safety.app_name!()
      end
    end

    test "raises on invalid target value" do
      Application.put_env(:gbrain, :target, "preprod")

      assert_raise RuntimeError, ~r/invalid target/, fn ->
        Safety.app_name!()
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

  describe "assert_safe!/1 — allowlist + blocklist + target match" do
    test "accepts the well-formed shared app for the current target" do
      Application.put_env(:gbrain, :target, "staging")
      assert Safety.assert_safe!("gbrain-machines-staging") == "gbrain-machines-staging"

      Application.put_env(:gbrain, :target, "production")
      assert Safety.assert_safe!("gbrain-machines-production") == "gbrain-machines-production"
    end

    test "REFUSES a peer target's app — staging mothership cannot touch production" do
      Application.put_env(:gbrain, :target, "staging")

      assert_raise RuntimeError,
                   ~r/embeds target.*production.*configured for target.*staging/s,
                   fn ->
                     Safety.assert_safe!("gbrain-machines-production")
                   end
    end

    test "REFUSES a peer target's app — production mothership cannot touch staging" do
      Application.put_env(:gbrain, :target, "production")

      assert_raise RuntimeError,
                   ~r/embeds target.*staging.*configured for target.*production/s,
                   fn ->
                     Safety.assert_safe!("gbrain-machines-staging")
                   end
    end

    test "rejects control-plane apps even if otherwise plausible" do
      Application.put_env(:gbrain, :target, "staging")

      for name <-
            ~w(gbrain gbrain-staging gbrain-production gbrain-staging-runtime gbrain-production-runtime) do
        assert_raise RuntimeError, ~r/control-plane app/, fn -> Safety.assert_safe!(name) end
      end
    end

    test "rejects any name that doesn't match either app pattern" do
      Application.put_env(:gbrain, :target, "staging")

      for name <- [
            "gbrain-machines-preprod",
            "gbrain-machines-",
            "gbrain-machines",
            "gbrain-machines-staging-42",
            "gbrain-tenant-staging-",
            "gbrain-tenant-staging-abc",
            "gbrain-tenant-preprod-1",
            "fly-builder-something",
            ""
          ] do
        assert_raise RuntimeError, ~r/shared-app pattern/, fn ->
          Safety.assert_safe!(name)
        end
      end
    end

    test "accepts legacy per-tenant app names for the current target" do
      Application.put_env(:gbrain, :target, "staging")
      assert Safety.assert_safe!("gbrain-tenant-staging-5") == "gbrain-tenant-staging-5"
      assert Safety.assert_safe!("gbrain-tenant-staging-42") == "gbrain-tenant-staging-42"

      Application.put_env(:gbrain, :target, "production")
      assert Safety.assert_safe!("gbrain-tenant-production-1") == "gbrain-tenant-production-1"
    end

    test "REFUSES a peer target's legacy app — cross-target rule applies to legacy form too" do
      Application.put_env(:gbrain, :target, "staging")

      assert_raise RuntimeError,
                   ~r/embeds target.*production.*configured for target.*staging/s,
                   fn ->
                     Safety.assert_safe!("gbrain-tenant-production-7")
                   end
    end

    test "rejects non-binary inputs" do
      Application.put_env(:gbrain, :target, "staging")
      assert_raise RuntimeError, ~r/must be a binary/, fn -> Safety.assert_safe!(nil) end
      assert_raise RuntimeError, ~r/must be a binary/, fn -> Safety.assert_safe!(42) end
      assert_raise RuntimeError, ~r/must be a binary/, fn -> Safety.assert_safe!(:atom) end
    end
  end

  describe "assert_belongs_to_machine!/2 — pre-flight verification" do
    setup do
      Application.put_env(:gbrain, :target, "staging")
      :ok
    end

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

  describe "is_shared_app?/1" do
    test "true only for the shared app belonging to the running target" do
      Application.put_env(:gbrain, :target, "staging")
      assert Safety.is_shared_app?("gbrain-machines-staging")
      refute Safety.is_shared_app?("gbrain-machines-production")

      Application.put_env(:gbrain, :target, "production")
      assert Safety.is_shared_app?("gbrain-machines-production")
      refute Safety.is_shared_app?("gbrain-machines-staging")
    end

    test "false for control-plane apps" do
      Application.put_env(:gbrain, :target, "staging")
      refute Safety.is_shared_app?("gbrain-staging")
      refute Safety.is_shared_app?("gbrain-staging-runtime")
      refute Safety.is_shared_app?("gbrain-production-runtime")
    end

    test "false for malformed names and non-binary input" do
      Application.put_env(:gbrain, :target, "staging")
      refute Safety.is_shared_app?("not-a-tenant")
      refute Safety.is_shared_app?(nil)
      refute Safety.is_shared_app?(42)
    end
  end
end
