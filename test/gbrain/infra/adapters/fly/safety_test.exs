defmodule GBrain.Infra.Adapters.Fly.SafetyTest do
  use ExUnit.Case, async: false

  alias GBrain.Infra.Adapters.Fly.Safety

  setup do
    previous = Application.get_env(:gbrain, :target)
    on_exit(fn -> Application.put_env(:gbrain, :target, previous) end)
    :ok
  end

  describe "tenant_app_name!/1" do
    test "constructs gbrain-tenant-<target>-<id> from config + brain" do
      Application.put_env(:gbrain, :target, "staging")
      assert Safety.tenant_app_name!(42) == "gbrain-tenant-staging-42"

      Application.put_env(:gbrain, :target, "production")
      assert Safety.tenant_app_name!(7) == "gbrain-tenant-production-7"
    end

    test "raises when :target is not configured" do
      Application.delete_env(:gbrain, :target)

      assert_raise RuntimeError, ~r/:target is not configured/, fn ->
        Safety.tenant_app_name!(42)
      end
    end

    test "raises on invalid target value" do
      Application.put_env(:gbrain, :target, "preprod")

      assert_raise RuntimeError, ~r/invalid target/, fn ->
        Safety.tenant_app_name!(42)
      end
    end

    test "raises on a non-positive brain id" do
      Application.put_env(:gbrain, :target, "staging")
      assert_raise FunctionClauseError, fn -> Safety.tenant_app_name!(0) end
      assert_raise FunctionClauseError, fn -> Safety.tenant_app_name!(-1) end
      assert_raise FunctionClauseError, fn -> Safety.tenant_app_name!(nil) end
    end
  end

  describe "assert_safe!/1 — allowlist + blocklist" do
    test "accepts well-formed tenant app names" do
      assert Safety.assert_safe!("gbrain-tenant-staging-42") == "gbrain-tenant-staging-42"
      assert Safety.assert_safe!("gbrain-tenant-production-1") == "gbrain-tenant-production-1"
    end

    test "rejects control-plane apps even if otherwise plausible" do
      for name <- ~w(gbrain gbrain-staging gbrain-production gbrain-staging-runtime) do
        assert_raise RuntimeError, ~r/control-plane app/, fn -> Safety.assert_safe!(name) end
      end
    end

    test "rejects any name that doesn't match the tenant pattern" do
      for name <- [
            "gbrain-tenant-preprod-42",
            "gbrain-tenant-staging-",
            "gbrain-tenant-staging",
            "gbrain-tenant-staging-abc",
            "gbrain-staging-tenant-42",
            "fly-builder-something",
            ""
          ] do
        assert_raise RuntimeError, ~r/tenant pattern/, fn ->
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

  describe "assert_belongs_to_brain!/2 — pre-flight verification" do
    setup do
      Application.put_env(:gbrain, :target, "staging")
      :ok
    end

    test "passes when the resource's app_name matches the brain's expected app" do
      brain = 42
      resource = %{"app_name" => "gbrain-tenant-staging-42"}
      assert Safety.assert_belongs_to_brain!(resource, brain) == :ok
    end

    test "passes when the resource's name (app-level GET) matches" do
      brain = 42
      resource = %{"name" => "gbrain-tenant-staging-42"}
      assert Safety.assert_belongs_to_brain!(resource, brain) == :ok
    end

    test "raises when the resource is in a DIFFERENT brain's app" do
      brain = 42
      resource = %{"app_name" => "gbrain-tenant-staging-99"}

      assert_raise RuntimeError, ~r/expected.*staging-42/, fn ->
        Safety.assert_belongs_to_brain!(resource, brain)
      end
    end

    test "raises when the resource is in the control plane (paranoia)" do
      brain = 42
      resource = %{"app_name" => "gbrain-staging"}

      assert_raise RuntimeError, ~r/expected.*staging-42/, fn ->
        Safety.assert_belongs_to_brain!(resource, brain)
      end
    end

    test "raises across targets — staging brain can't act on production app" do
      brain = 42
      resource = %{"app_name" => "gbrain-tenant-production-42"}

      assert_raise RuntimeError, ~r/expected.*staging-42/, fn ->
        Safety.assert_belongs_to_brain!(resource, brain)
      end
    end
  end

  describe "is_tenant_app?/1 — used by janitors" do
    test "true for well-formed tenant apps" do
      assert Safety.is_tenant_app?("gbrain-tenant-staging-42")
      assert Safety.is_tenant_app?("gbrain-tenant-production-1")
    end

    test "false for control-plane apps" do
      refute Safety.is_tenant_app?("gbrain-staging")
      refute Safety.is_tenant_app?("gbrain-staging-runtime")
    end

    test "false for malformed names" do
      refute Safety.is_tenant_app?("not-a-tenant")
      refute Safety.is_tenant_app?(nil)
      refute Safety.is_tenant_app?(42)
    end
  end
end
