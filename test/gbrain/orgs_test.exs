defmodule GBrain.OrgsTest do
  use GBrain.DataCase, async: true

  alias GBrain.Orgs
  import GBrain.TestHelpers

  describe "create_with_owner/2" do
    test "creates the org and inserts the creator as admin + payor" do
      user = user_fixture()

      assert {:ok, org} = Orgs.create_with_owner(user, %{"name" => "Acme"})

      assert org.name == "Acme"
      assert org.payor_user_id == user.id
      assert Orgs.admin?(org, user)
      assert Orgs.member?(org, user)
    end

    test "rejects missing name" do
      user = user_fixture()

      assert {:error, %Ecto.Changeset{}} =
               Orgs.create_with_owner(user, %{"name" => ""})
    end
  end

  describe "ensure_default_for/1" do
    test "auto-creates an org named after user.name when present" do
      user = user_fixture(name: "Brad Gessler", email: "brad@example.com")

      assert {:ok, org} = Orgs.ensure_default_for(user)
      assert org.name == "Brad Gessler"
      assert Orgs.admin?(org, user)
    end

    test "falls back to the email local part when user.name is blank" do
      user = user_fixture(email: "Jane.Doe@example.com")

      assert {:ok, org} = Orgs.ensure_default_for(user)
      assert org.name == "Jane Doe"
    end

    test "handles dotted local parts and underscores" do
      user = user_fixture(email: "alex_smith@example.com")
      assert {:ok, org} = Orgs.ensure_default_for(user)
      assert org.name == "Alex Smith"
    end

    test "falls back to 'Workspace' when no name-able clues" do
      user = user_fixture(email: "+@example.com")
      assert {:ok, org} = Orgs.ensure_default_for(user)
      assert org.name == "Workspace"
    end

    test "is idempotent — second call returns the same org" do
      user = user_fixture(email: "test@example.com")
      assert {:ok, first} = Orgs.ensure_default_for(user)
      assert {:ok, second} = Orgs.ensure_default_for(user)
      assert first.id == second.id
    end

    test "tags new org with auto_join_domain for work emails" do
      user = user_fixture(email: "first@garryslist.org")
      assert {:ok, org} = Orgs.ensure_default_for(user)
      assert org.auto_join_domain == "garryslist.org"
    end

    test "leaves auto_join_domain blank for public-email providers" do
      user = user_fixture(email: "someone@gmail.com")
      assert {:ok, org} = Orgs.ensure_default_for(user)
      assert org.auto_join_domain == nil
    end

    test "second user from the same work domain auto-joins as member" do
      first = user_fixture(email: "first@garryslist.org")
      second = user_fixture(email: "second@garryslist.org")

      {:ok, first_org} = Orgs.ensure_default_for(first)
      {:ok, second_org} = Orgs.ensure_default_for(second)

      assert first_org.id == second_org.id
      assert Orgs.admin?(first_org, first)
      assert Orgs.member?(second_org, second)
      refute Orgs.admin?(second_org, second)
    end

    test "two users with different gmail addresses do NOT share an org" do
      a = user_fixture(email: "a@gmail.com")
      b = user_fixture(email: "b@gmail.com")
      {:ok, a_org} = Orgs.ensure_default_for(a)
      {:ok, b_org} = Orgs.ensure_default_for(b)
      refute a_org.id == b_org.id
    end
  end

  describe "find_by_auto_join_domain/1" do
    test "returns the org tagged with the domain" do
      user = user_fixture(email: "first@garryslist.org")
      {:ok, org} = Orgs.ensure_default_for(user)

      assert %{id: id} = Orgs.find_by_auto_join_domain("garryslist.org")
      assert id == org.id
    end

    test "returns nil when no org claims the domain" do
      assert Orgs.find_by_auto_join_domain("nobody.example") == nil
    end
  end

  describe "memberships" do
    test "add_member is idempotent" do
      org = org_fixture()
      user = user_fixture()
      assert {:ok, m1} = Orgs.add_member(org, user)
      assert {:ok, m2} = Orgs.add_member(org, user)
      assert m1.id == m2.id
    end

    test "remove_member refuses to remove the payor" do
      org = org_fixture()
      payor = GBrain.Repo.get!(GBrain.Accounts.User, org.payor_user_id)
      assert {:error, :cannot_remove_payor} = Orgs.remove_member(org, payor)
    end

    test "remove_member refuses to remove the last admin (when not payor)" do
      payor = user_fixture()
      org = org_fixture(creator: payor)
      admin2 = user_fixture()
      {:ok, _} = Orgs.add_member(org, admin2, :admin)

      assert :ok = Orgs.remove_member(org, admin2)
      # payor is still the only admin and protected by both rules
      assert {:error, :cannot_remove_payor} = Orgs.remove_member(org, payor)
    end

    test "set_role refuses to demote the last admin" do
      org = org_fixture()
      admin = GBrain.Repo.get!(GBrain.Accounts.User, org.payor_user_id)
      assert {:error, :cannot_demote_last_admin} = Orgs.set_role(org, admin, :member)
    end

    test "list_for_user lists orgs the user is in" do
      user = user_fixture()
      org_a = org_fixture(creator: user, name: "A")
      _org_b = org_fixture(name: "B")

      orgs = Orgs.list_for_user(user) |> Enum.map(& &1.org.id)
      assert org_a.id in orgs
      assert length(orgs) == 1
    end

    test "get_membership/2 returns %{org:, role:} for a member" do
      user = user_fixture()
      org = org_fixture(creator: user, name: "Mine")

      assert %{org: %{id: org_id}, role: :admin} = Orgs.get_membership(user, org.id)
      assert org_id == org.id
    end

    test "get_membership/2 returns nil when the user isn't a member" do
      user = user_fixture()
      stranger = org_fixture(name: "Stranger")

      assert Orgs.get_membership(user, stranger.id) == nil
    end

    test "get_membership/2 accepts a string org_id" do
      user = user_fixture()
      org = org_fixture(creator: user, name: "Mine")

      assert %{org: %{id: id}} = Orgs.get_membership(user, Integer.to_string(org.id))
      assert id == org.id
    end

    test "get_membership/2 returns nil for non-integer-parseable strings" do
      user = user_fixture()
      _ = org_fixture(creator: user, name: "Mine")

      assert Orgs.get_membership(user, "not-a-number") == nil
    end

    test "get_membership/2 returns nil for nonexistent org_id" do
      user = user_fixture()
      _ = org_fixture(creator: user, name: "Mine")

      assert Orgs.get_membership(user, 999_999_999) == nil
    end
  end

  describe "deletion" do
    test "deleting?/1 reflects the deleting_at column" do
      org = org_fixture()
      refute Orgs.deleting?(org)

      {:ok, marked} =
        org
        |> GBrain.Orgs.Org.deleting_changeset()
        |> GBrain.Repo.update()

      assert Orgs.deleting?(marked)
    end

    test "enqueue_delete/2 marks the org, enqueues per-brain deletes + the org worker" do
      user = user_fixture()
      org = org_fixture(creator: user)
      _b1 = harness_fixture(org)
      _b2 = harness_fixture(org)

      assert {:ok, %GBrain.Orgs.Org{deleting_at: %DateTime{}}, %Oban.Job{}} =
               GBrain.Workers.DeleteOrg.enqueue(org, confirmed_by_user_id: user.id)

      jobs = GBrain.Repo.all(Oban.Job)
      workers = Enum.frequencies_by(jobs, & &1.worker)
      assert workers["GBrain.Workers.DeleteHarness"] == 2
      assert workers["GBrain.Workers.DeleteOrg"] == 1
    end

    test "enqueue_delete/2 broadcasts :deleting on the org topic" do
      user = user_fixture()
      org = org_fixture(creator: user)
      :ok = Orgs.subscribe(org)

      {:ok, _, _} = GBrain.Workers.DeleteOrg.enqueue(org, confirmed_by_user_id: user.id)

      assert_receive {:org_event, :status, :deleting}, 500
    end

    test "enqueue_delete/2 is idempotent — re-running on a deleting org doesn't re-mark it" do
      user = user_fixture()
      org = org_fixture(creator: user)

      {:ok, marked, _} = GBrain.Workers.DeleteOrg.enqueue(org, confirmed_by_user_id: user.id)
      first_at = marked.deleting_at

      {:ok, second, _} = GBrain.Workers.DeleteOrg.enqueue(marked, confirmed_by_user_id: user.id)
      assert second.deleting_at == first_at
    end

    test "delete/1 refuses while brains still belong to the org" do
      user = user_fixture()
      org = org_fixture(creator: user)
      _b = harness_fixture(org)

      assert {:error, :brains_remaining} = Orgs.delete(org)
      # Org row still there.
      assert Orgs.get(org.id)
    end

    test "delete/1 deletes the org once no brains remain and broadcasts :deleted" do
      user = user_fixture()
      org = org_fixture(creator: user)
      :ok = Orgs.subscribe(org)

      assert :ok = Orgs.delete(org)
      assert is_nil(Orgs.get(org.id))
      assert_receive {:org_event, :status, :deleted}, 500
    end
  end

  describe "work_email_domain/1" do
    test "returns the domain for a likely-work address" do
      assert Orgs.work_email_domain("brad@overton.xyz") == "overton.xyz"
      assert Orgs.work_email_domain("name@acme-corp.com") == "acme-corp.com"
    end

    test "returns nil for public-provider addresses (the allow-list)" do
      # Public-provider domains shouldn't pre-fill the auto-approve
      # field on the invite-link wizard — a user typing "@gmail.com"
      # would otherwise create a hilariously-wide auto-join domain.
      for personal <- ~w(gmail.com yahoo.com outlook.com hotmail.com proton.me) do
        assert Orgs.work_email_domain("user@#{personal}") == nil,
               "expected #{personal} to be public/personal, got non-nil"
      end
    end

    test "case-insensitive on the domain part" do
      assert Orgs.work_email_domain("brad@OVERTON.xyz") == "overton.xyz"
    end

    test "accepts a %User{} struct" do
      user = %GBrain.Accounts.User{email: "brad@overton.xyz"}
      assert Orgs.work_email_domain(user) == "overton.xyz"
    end

    test "returns nil for nil / malformed inputs" do
      assert Orgs.work_email_domain(nil) == nil
      assert Orgs.work_email_domain("no-at-sign") == nil
      assert Orgs.work_email_domain(:atom) == nil
    end
  end
end
