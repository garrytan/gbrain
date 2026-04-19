defmodule GStack.TenantsTest do
  use GStack.DataCase, async: true

  alias GStack.Tenants
  import GStack.TestHelpers

  describe "create/1" do
    test "creates a pending tenant" do
      assert {:ok, tenant} = Tenants.create(%{slug: "alice", plan_id: "starter", region: "local"})
      assert tenant.status == :pending
      assert tenant.slug == "alice"
    end

    test "rejects invalid slugs" do
      assert {:error, cs} = Tenants.create(%{slug: "ALICE"})
      assert %{slug: _} = errors_on(cs)
    end

    test "enforces unique slug" do
      {:ok, _} = Tenants.create(%{slug: "dup"})
      assert {:error, cs} = Tenants.create(%{slug: "dup"})
      assert %{slug: _} = errors_on(cs)
    end
  end

  describe "state transitions" do
    test "pending → provisioning → ready_for_onboarding → running" do
      tenant = tenant_fixture()
      assert tenant.status == :pending

      {:ok, tenant} = Tenants.start_provisioning(tenant)
      assert tenant.status == :provisioning

      {:ok, tenant} =
        Tenants.complete_provisioning(tenant, %{
          machine_id: "m1",
          volume_id: "v1",
          host: "localhost",
          port: 18_100,
          gbrain_ref: "ref"
        })

      assert tenant.status == :ready_for_onboarding
      assert tenant.machine_id == "m1"

      {:ok, tenant} = Tenants.mark_running(tenant)
      assert tenant.status == :running
      assert tenant.last_active_at
    end

    test "cannot skip provisioning" do
      tenant = tenant_fixture()
      assert {:error, cs} = Tenants.mark_running(tenant)
      assert %{status: ["cannot transition from pending to running"]} = errors_on(cs)
    end

    test "archived is terminal" do
      tenant = tenant_fixture(%{status: :ready_for_onboarding})
      {:ok, tenant} = Tenants.archive(tenant)
      assert {:error, cs} = Tenants.mark_running(tenant)
      assert %{status: _} = errors_on(cs)
    end

    test "suspend sets suspended_at" do
      tenant = tenant_fixture(%{status: :ready_for_onboarding})
      {:ok, tenant} = Tenants.suspend(tenant)
      assert tenant.status == :suspended
      assert tenant.suspended_at
    end
  end

  describe "record_health/1" do
    test "bumps last_healthy_at without changing status" do
      tenant = tenant_fixture(%{status: :running})
      {:ok, t} = Tenants.record_health(tenant)
      assert t.status == :running
      assert t.last_healthy_at
    end
  end

  describe "channel connections" do
    test "set_channel_connected marks the channel connected with timestamp" do
      tenant = tenant_fixture(%{status: :ready_for_onboarding})

      {:ok, t} = Tenants.set_channel_connected(tenant, :gmail)
      assert %{"gmail" => entry} = t.connected_channels
      assert entry["connected"] == true
      assert is_binary(entry["connected_at"])
    end

    test "set_channel_connected merges additional settings" do
      tenant = tenant_fixture(%{status: :ready_for_onboarding})
      {:ok, t} = Tenants.set_channel_connected(tenant, :gmail, %{"scope" => "readonly"})

      assert t.connected_channels["gmail"]["scope"] == "readonly"
      assert t.connected_channels["gmail"]["connected"] == true
    end

    test "set_channel_disconnected removes the entry" do
      tenant = tenant_fixture(%{status: :ready_for_onboarding})
      {:ok, t} = Tenants.set_channel_connected(tenant, :gmail)
      assert Map.has_key?(t.connected_channels, "gmail")

      {:ok, t} = Tenants.set_channel_disconnected(t, :gmail)
      refute Map.has_key?(t.connected_channels, "gmail")
    end
  end

  describe "create_from_checkout/1" do
    test "creates a pending tenant with generated slug" do
      {:ok, user} =
        GStack.Accounts.sign_in_with_oauth(
          :google,
          %{sub: "sub-test-1", email: "test@example.com", name: "Test", picture: nil},
          %{access_token: "tok", refresh_token: "ref", expires_in: 3600}
        )

      assert {:ok, tenant} =
               Tenants.create_from_checkout(%{
                 user_id: user.id,
                 ability: "people_notes",
                 plan_id: "starter",
                 stripe_subscription_id: "sub_123",
                 stripe_customer_id: "cus_456"
               })

      assert tenant.status == :pending
      assert tenant.user_id == user.id
      assert tenant.ability == "people_notes"
      assert tenant.plan_id == "starter"
      assert tenant.stripe_subscription_id == "sub_123"
      assert tenant.stripe_customer_id == "cus_456"
      assert String.starts_with?(tenant.slug, "brain-people-notes-")

      # Google OAuth channels should be synced automatically
      assert tenant.connected_channels["gmail"]["connected"] == true
      assert tenant.connected_channels["calendar"]["connected"] == true
    end

    test "enforces unique stripe_subscription_id" do
      {:ok, user} =
        GStack.Accounts.sign_in_with_oauth(
          :google,
          %{sub: "sub-dup-1", email: "dup@example.com", name: "Dup", picture: nil},
          %{access_token: "tok", refresh_token: "ref", expires_in: 3600}
        )

      attrs = %{
        user_id: user.id,
        ability: "ask_anything",
        plan_id: "starter",
        stripe_subscription_id: "sub_dup",
        stripe_customer_id: "cus_dup"
      }

      assert {:ok, _} = Tenants.create_from_checkout(attrs)
      assert {:error, cs} = Tenants.create_from_checkout(attrs)
      assert %{stripe_subscription_id: _} = errors_on(cs)
    end
  end

  describe "get_by_stripe_subscription/1" do
    test "finds tenant by subscription id" do
      {:ok, t} = Tenants.create(%{slug: "stripe-find", stripe_subscription_id: "sub_abc"})
      assert Tenants.get_by_stripe_subscription("sub_abc").id == t.id
      assert Tenants.get_by_stripe_subscription("sub_nope") == nil
    end
  end

  describe "list/0 and get_by_slug/1" do
    test "list returns newest first" do
      _a = tenant_fixture(%{slug: "aa"})
      _b = tenant_fixture(%{slug: "bb"})
      slugs = Tenants.list() |> Enum.map(& &1.slug)
      assert hd(slugs) == "bb"
    end

    test "get_by_slug finds the tenant" do
      t = tenant_fixture(%{slug: "findme"})
      assert Tenants.get_by_slug("findme").id == t.id
    end
  end
end
