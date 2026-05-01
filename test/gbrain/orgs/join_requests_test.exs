defmodule GBrain.Orgs.JoinRequestsTest do
  use GBrain.DataCase, async: true

  alias GBrain.Orgs
  alias GBrain.Orgs.JoinRequest
  import GBrain.TestHelpers

  describe "create_invite_link/3" do
    test "creates a link with a sharable token and 30-day expiry" do
      org = org_fixture()
      admin = GBrain.Repo.get!(GBrain.Accounts.User, org.payor_user_id)

      assert {:ok, link} = Orgs.create_invite_link(org, admin)
      assert is_binary(link.token)
      assert byte_size(link.token) >= 20
      assert link.org_id == org.id
      assert link.created_by_user_id == admin.id

      diff = DateTime.diff(link.expires_at, DateTime.utc_now(), :second)
      # ~30 days, allow drift for test scheduling
      assert_in_delta diff, 30 * 24 * 3600, 60
    end

    test "each call creates a distinct link — old ones stay for audit" do
      org = org_fixture()
      admin = GBrain.Repo.get!(GBrain.Accounts.User, org.payor_user_id)
      {:ok, first} = Orgs.create_invite_link(org, admin)
      {:ok, second} = Orgs.create_invite_link(org, admin)

      refute first.token == second.token
      assert length(Orgs.list_invite_links(org)) == 2
    end

    test "accepts an optional label" do
      org = org_fixture()
      admin = GBrain.Repo.get!(GBrain.Accounts.User, org.payor_user_id)
      assert {:ok, link} = Orgs.create_invite_link(org, admin, %{"label" => "Garry's team"})
      assert link.label == "Garry's team"
    end

    test "rejects a non-admin actor" do
      org = org_fixture()
      stranger = user_fixture()
      assert {:error, :unauthorized} = Orgs.create_invite_link(org, stranger)
    end

    test "rejects an admin from a *different* org (cross-org)" do
      org_a = org_fixture()
      payor_b = user_fixture()
      _org_b = org_fixture(creator: payor_b)
      assert {:error, :unauthorized} = Orgs.create_invite_link(org_a, payor_b)
    end
  end

  describe "disable_invite_link/2" do
    test "marks the link disabled with audit info" do
      org = org_fixture()
      admin = GBrain.Repo.get!(GBrain.Accounts.User, org.payor_user_id)
      {:ok, link} = Orgs.create_invite_link(org, admin)

      assert {:ok, disabled} = Orgs.disable_invite_link(link, admin)
      assert %DateTime{} = disabled.disabled_at
      assert disabled.disabled_by_user_id == admin.id
      refute GBrain.Orgs.InviteLink.active?(disabled)
    end

    test "rejects a non-admin actor" do
      org = org_fixture()
      admin = GBrain.Repo.get!(GBrain.Accounts.User, org.payor_user_id)
      {:ok, link} = Orgs.create_invite_link(org, admin)
      stranger = user_fixture()

      assert {:error, :unauthorized} = Orgs.disable_invite_link(link, stranger)
      assert is_nil(Orgs.get_invite_link(link.id).disabled_at)
    end
  end

  describe "enable_invite_link/2" do
    test "re-enables a previously-disabled link without minting a new token" do
      org = org_fixture()
      admin = GBrain.Repo.get!(GBrain.Accounts.User, org.payor_user_id)
      {:ok, link} = Orgs.create_invite_link(org, admin)
      {:ok, disabled} = Orgs.disable_invite_link(link, admin)

      assert {:ok, re_enabled} = Orgs.enable_invite_link(disabled, admin)
      assert is_nil(re_enabled.disabled_at)
      assert re_enabled.token == link.token
      assert GBrain.Orgs.InviteLink.active?(re_enabled)
    end

    test "leaves the audit trail of the most-recent disabler in place" do
      org = org_fixture()
      admin = GBrain.Repo.get!(GBrain.Accounts.User, org.payor_user_id)
      {:ok, link} = Orgs.create_invite_link(org, admin)
      {:ok, disabled} = Orgs.disable_invite_link(link, admin)

      assert {:ok, re_enabled} = Orgs.enable_invite_link(disabled, admin)
      assert re_enabled.disabled_by_user_id == admin.id
    end

    test "is a no-op error on a link that's already active" do
      org = org_fixture()
      admin = GBrain.Repo.get!(GBrain.Accounts.User, org.payor_user_id)
      {:ok, link} = Orgs.create_invite_link(org, admin)

      assert {:error, :not_disabled} = Orgs.enable_invite_link(link, admin)
    end

    test "rejects a non-admin actor" do
      org = org_fixture()
      admin = GBrain.Repo.get!(GBrain.Accounts.User, org.payor_user_id)
      {:ok, link} = Orgs.create_invite_link(org, admin)
      {:ok, disabled} = Orgs.disable_invite_link(link, admin)
      stranger = user_fixture()

      assert {:error, :unauthorized} = Orgs.enable_invite_link(disabled, stranger)
      assert Orgs.get_invite_link(link.id).disabled_at
    end

    test "re-enabled link's token finds the org again" do
      org = org_fixture()
      admin = GBrain.Repo.get!(GBrain.Accounts.User, org.payor_user_id)
      {:ok, link} = Orgs.create_invite_link(org, admin)
      {:ok, disabled} = Orgs.disable_invite_link(link, admin)
      assert Orgs.find_by_invite_token(link.token) == nil

      {:ok, _} = Orgs.enable_invite_link(disabled, admin)

      assert %GBrain.Orgs.InviteLink{org: %GBrain.Orgs.Org{id: id}} =
               Orgs.find_by_invite_token(link.token)

      assert id == org.id
    end
  end

  describe "find_by_invite_token/1" do
    test "returns the link (with org preloaded) for a fresh token" do
      org = org_fixture()
      admin = GBrain.Repo.get!(GBrain.Accounts.User, org.payor_user_id)
      {:ok, link} = Orgs.create_invite_link(org, admin)

      assert %GBrain.Orgs.InviteLink{token: t, org: %GBrain.Orgs.Org{id: id}} =
               Orgs.find_by_invite_token(link.token)

      assert t == link.token
      assert id == org.id
    end

    test "returns nil for an unknown token" do
      assert Orgs.find_by_invite_token("nope") == nil
    end

    test "returns nil for an expired link" do
      org = org_fixture()
      admin = GBrain.Repo.get!(GBrain.Accounts.User, org.payor_user_id)
      {:ok, link} = Orgs.create_invite_link(org, admin)

      past = DateTime.utc_now() |> DateTime.add(-3600, :second)

      link
      |> Ecto.Changeset.change(expires_at: past)
      |> GBrain.Repo.update!()

      assert Orgs.find_by_invite_token(link.token) == nil
    end

    test "returns nil for a disabled link" do
      org = org_fixture()
      admin = GBrain.Repo.get!(GBrain.Accounts.User, org.payor_user_id)
      {:ok, link} = Orgs.create_invite_link(org, admin)
      {:ok, _} = Orgs.disable_invite_link(link, admin)

      assert Orgs.find_by_invite_token(link.token) == nil
    end
  end

  describe "set_invite_link_auto_approve_domain/3" do
    test "stores a normalized domain (trimmed + lowercased)" do
      org = org_fixture()
      admin = GBrain.Repo.get!(GBrain.Accounts.User, org.payor_user_id)
      {:ok, link} = Orgs.create_invite_link(org, admin)

      assert {:ok, updated} =
               Orgs.set_invite_link_auto_approve_domain(link, admin, "  ACME.COM ")

      assert updated.auto_approve_domain == "acme.com"
    end

    test "empty string clears the domain" do
      org = org_fixture()
      admin = GBrain.Repo.get!(GBrain.Accounts.User, org.payor_user_id)

      {:ok, link} =
        Orgs.create_invite_link(org, admin, %{"auto_approve_domain" => "acme.com"})

      assert link.auto_approve_domain == "acme.com"

      assert {:ok, cleared} = Orgs.set_invite_link_auto_approve_domain(link, admin, "")
      assert is_nil(cleared.auto_approve_domain)
    end

    test "rejects garbage that doesn't look like a domain" do
      org = org_fixture()
      admin = GBrain.Repo.get!(GBrain.Accounts.User, org.payor_user_id)
      {:ok, link} = Orgs.create_invite_link(org, admin)

      assert {:error, %Ecto.Changeset{} = cs} =
               Orgs.set_invite_link_auto_approve_domain(link, admin, "not a domain")

      assert {"must look like a domain — e.g. acme.com", _} =
               cs.errors[:auto_approve_domain]
    end

    test "non-admins are refused" do
      org = org_fixture()
      stranger = user_fixture()

      {:ok, link} =
        Orgs.create_invite_link(
          org,
          GBrain.Repo.get!(GBrain.Accounts.User, org.payor_user_id)
        )

      assert {:error, :unauthorized} =
               Orgs.set_invite_link_auto_approve_domain(link, stranger, "acme.com")
    end
  end

  describe "request_join/2" do
    test "creates a pending request with 30-day expiry" do
      org = org_fixture()
      user = user_fixture()

      assert {:ok, request} = Orgs.request_join(org, user)
      assert request.status == :pending
      assert request.org_id == org.id
      assert request.user_id == user.id

      diff = DateTime.diff(request.expires_at, DateTime.utc_now(), :second)
      assert_in_delta diff, 30 * 24 * 3600, 60
    end

    test "is idempotent — second call returns the same row" do
      org = org_fixture()
      user = user_fixture()
      {:ok, first} = Orgs.request_join(org, user)
      {:ok, second} = Orgs.request_join(org, user)
      assert first.id == second.id
    end

    test "renews expires_at when the existing pending request is past TTL" do
      org = org_fixture()
      user = user_fixture()
      {:ok, request} = Orgs.request_join(org, user)

      past = DateTime.utc_now() |> DateTime.add(-3600, :second)

      request
      |> Ecto.Changeset.change(expires_at: past)
      |> GBrain.Repo.update!()

      assert {:ok, renewed} = Orgs.request_join(org, user)
      assert renewed.id == request.id
      assert DateTime.compare(renewed.expires_at, DateTime.utc_now()) == :gt
    end

    test "returns {:already_member, ...} when the user is already in the org" do
      org = org_fixture()
      user = user_fixture()
      {:ok, _} = Orgs.add_member(org, user, :member)

      assert {:already_member, _membership} = Orgs.request_join(org, user)
    end
  end

  describe "list_pending_requests/1" do
    test "lists pending requests for an org with user preloaded" do
      org = org_fixture()
      a = user_fixture(email: "a@example.com")
      b = user_fixture(email: "b@example.com")

      {:ok, _} = Orgs.request_join(org, a)
      {:ok, _} = Orgs.request_join(org, b)

      requests = Orgs.list_pending_requests(org)
      assert length(requests) == 2
      assert Enum.all?(requests, fn r -> Ecto.assoc_loaded?(r.user) end)
    end

    test "excludes expired pending rows" do
      org = org_fixture()
      a = user_fixture(email: "fresh@example.com")
      b = user_fixture(email: "stale@example.com")

      {:ok, _} = Orgs.request_join(org, a)
      {:ok, stale} = Orgs.request_join(org, b)

      past = DateTime.utc_now() |> DateTime.add(-3600, :second)
      stale |> Ecto.Changeset.change(expires_at: past) |> GBrain.Repo.update!()

      requests = Orgs.list_pending_requests(org)
      assert length(requests) == 1
      assert hd(requests).user_id == a.id
    end

    test "excludes approved/denied rows" do
      org = org_fixture()
      admin = GBrain.Repo.get!(GBrain.Accounts.User, org.payor_user_id)
      requester = user_fixture()

      {:ok, request} = Orgs.request_join(org, requester)
      {:ok, _} = Orgs.approve_join_request(request, admin)

      assert Orgs.list_pending_requests(org) == []
    end
  end

  describe "approve_join_request/2" do
    test "creates the membership and marks the request approved with audit info" do
      org = org_fixture()
      admin = GBrain.Repo.get!(GBrain.Accounts.User, org.payor_user_id)
      requester = user_fixture()

      {:ok, request} = Orgs.request_join(org, requester)

      assert {:ok, %JoinRequest{} = decided} = Orgs.approve_join_request(request, admin)
      assert decided.status == :approved
      assert decided.decided_by_user_id == admin.id
      assert %DateTime{} = decided.decided_at
      assert Orgs.member?(org, requester)
    end

    test "is a no-op on a request that's already decided" do
      org = org_fixture()
      admin = GBrain.Repo.get!(GBrain.Accounts.User, org.payor_user_id)
      requester = user_fixture()

      {:ok, request} = Orgs.request_join(org, requester)
      {:ok, decided} = Orgs.approve_join_request(request, admin)

      assert {:error, :not_pending} = Orgs.approve_join_request(decided, admin)
    end

    test "rejects a non-admin actor — even if they're a member of the org" do
      org = org_fixture()
      member = user_fixture()
      {:ok, _} = Orgs.add_member(org, member, :member)
      requester = user_fixture()
      {:ok, request} = Orgs.request_join(org, requester)

      assert {:error, :unauthorized} = Orgs.approve_join_request(request, member)
      refute Orgs.member?(org, requester)

      # Audit unchanged: still pending, no decided_by recorded.
      reloaded = Orgs.get_join_request(request.id)
      assert reloaded.status == :pending
      assert reloaded.decided_by_user_id == nil
    end

    test "rejects an admin from a different org" do
      org_a = org_fixture()
      payor_b = user_fixture()
      _org_b = org_fixture(creator: payor_b)
      requester = user_fixture()
      {:ok, request} = Orgs.request_join(org_a, requester)

      assert {:error, :unauthorized} = Orgs.approve_join_request(request, payor_b)
      refute Orgs.member?(org_a, requester)
    end

    test "rejects a stranger (no membership at all)" do
      org = org_fixture()
      stranger = user_fixture()
      requester = user_fixture()
      {:ok, request} = Orgs.request_join(org, requester)

      assert {:error, :unauthorized} = Orgs.approve_join_request(request, stranger)
    end
  end

  describe "deny_join_request/2" do
    test "marks the request denied without creating a membership" do
      org = org_fixture()
      admin = GBrain.Repo.get!(GBrain.Accounts.User, org.payor_user_id)
      requester = user_fixture()

      {:ok, request} = Orgs.request_join(org, requester)
      assert {:ok, decided} = Orgs.deny_join_request(request, admin)
      assert decided.status == :denied
      assert decided.decided_by_user_id == admin.id
      refute Orgs.member?(org, requester)
    end

    test "lets a denied user request again — old row stays as audit, new pending row created" do
      org = org_fixture()
      admin = GBrain.Repo.get!(GBrain.Accounts.User, org.payor_user_id)
      requester = user_fixture()

      {:ok, request} = Orgs.request_join(org, requester)
      {:ok, _denied} = Orgs.deny_join_request(request, admin)

      assert {:ok, fresh} = Orgs.request_join(org, requester)
      assert fresh.id != request.id
      assert fresh.status == :pending
    end

    test "rejects a non-admin actor" do
      org = org_fixture()
      member = user_fixture()
      {:ok, _} = Orgs.add_member(org, member, :member)
      requester = user_fixture()
      {:ok, request} = Orgs.request_join(org, requester)

      assert {:error, :unauthorized} = Orgs.deny_join_request(request, member)

      reloaded = Orgs.get_join_request(request.id)
      assert reloaded.status == :pending
    end

    test "rejects an admin from a different org" do
      org_a = org_fixture()
      payor_b = user_fixture()
      _org_b = org_fixture(creator: payor_b)
      requester = user_fixture()
      {:ok, request} = Orgs.request_join(org_a, requester)

      assert {:error, :unauthorized} = Orgs.deny_join_request(request, payor_b)
    end
  end
end
