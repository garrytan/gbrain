defmodule GBrain.Orgs.AutoApproveInviteLinksTest do
  use GBrain.DataCase, async: true

  alias GBrain.Orgs
  alias GBrain.Orgs.{Membership, JoinRequest}
  alias GBrain.Repo
  import GBrain.TestHelpers

  describe "set_auto_approve_invite_links/3" do
    test "admin can flip the flag on" do
      org = org_fixture()
      admin = Repo.get!(GBrain.Accounts.User, org.payor_user_id)

      assert org.auto_approve_invite_links == false
      assert {:ok, updated} = Orgs.set_auto_approve_invite_links(org, admin, true)
      assert updated.auto_approve_invite_links == true
    end

    test "admin can flip it back off" do
      org = org_fixture()
      admin = Repo.get!(GBrain.Accounts.User, org.payor_user_id)
      {:ok, on} = Orgs.set_auto_approve_invite_links(org, admin, true)

      assert {:ok, off} = Orgs.set_auto_approve_invite_links(on, admin, false)
      assert off.auto_approve_invite_links == false
    end

    test "non-admin gets :unauthorized" do
      org = org_fixture()
      stranger = user_fixture()
      assert {:error, :unauthorized} = Orgs.set_auto_approve_invite_links(org, stranger, true)
    end
  end

  describe "join_via_invite/2 with the flag off (default)" do
    test "creates a pending request — no membership yet" do
      org = org_fixture()
      visitor = user_fixture()

      assert {:ok, :pending, %JoinRequest{status: :pending}} =
               Orgs.join_via_invite(org, visitor)

      refute Orgs.member?(org, visitor)
      assert [_one] = Orgs.list_pending_requests(org)
    end
  end

  describe "join_via_invite/2 with the flag on" do
    test "adds the visitor as a member directly — no JoinRequest" do
      org = org_fixture()
      admin = Repo.get!(GBrain.Accounts.User, org.payor_user_id)
      {:ok, org} = Orgs.set_auto_approve_invite_links(org, admin, true)
      visitor = user_fixture()

      assert {:ok, :approved, %Membership{role: :member}} =
               Orgs.join_via_invite(org, visitor)

      assert Orgs.member?(org, visitor)
      assert Orgs.list_pending_requests(org) == []
    end

    test "is idempotent — joining again just returns the existing membership" do
      org = org_fixture()
      admin = Repo.get!(GBrain.Accounts.User, org.payor_user_id)
      {:ok, org} = Orgs.set_auto_approve_invite_links(org, admin, true)
      visitor = user_fixture()

      {:ok, :approved, m1} = Orgs.join_via_invite(org, visitor)
      assert {:already_member, m2} = Orgs.join_via_invite(org, visitor)
      assert m1.id == m2.id
    end
  end
end
