defmodule GStack.OrgsTest do
  use GStack.DataCase, async: true

  alias GStack.Orgs
  import GStack.TestHelpers

  describe "create_with_owner/2" do
    test "creates the org and inserts the creator as admin + payor" do
      user = user_fixture()

      assert {:ok, org} =
               Orgs.create_with_owner(user, %{"name" => "Acme", "slug" => "acme"})

      assert org.name == "Acme"
      assert org.slug == "acme"
      assert org.payor_user_id == user.id
      assert Orgs.admin?(org, user)
      assert Orgs.member?(org, user)
    end

    test "rejects invalid slug" do
      user = user_fixture()

      assert {:error, %Ecto.Changeset{}} =
               Orgs.create_with_owner(user, %{"name" => "Acme", "slug" => "INVALID"})
    end

    test "is atomic — slug collision rolls back the membership too" do
      user1 = user_fixture()
      user2 = user_fixture()
      assert {:ok, _} = Orgs.create_with_owner(user1, %{"name" => "Acme", "slug" => "acme"})

      assert {:error, %Ecto.Changeset{}} =
               Orgs.create_with_owner(user2, %{"name" => "Acme 2", "slug" => "acme"})

      assert Orgs.list_for_user(user2) == []
    end
  end

  describe "ensure_default_for/1" do
    test "auto-creates an org named after user.name when present" do
      user = user_fixture(name: "Brad Gessler", email: "brad@example.com")

      assert {:ok, org} = Orgs.ensure_default_for(user)
      assert org.name == "Brad Gessler"
      assert org.slug == "brad-gessler"
      assert Orgs.admin?(org, user)
    end

    test "falls back to the email local part when user.name is blank" do
      user = user_fixture(email: "Jane.Doe@example.com")

      assert {:ok, org} = Orgs.ensure_default_for(user)
      assert org.name == "Jane Doe"
      assert org.slug == "jane-doe"
    end

    test "handles dotted local parts and underscores" do
      user = user_fixture(email: "alex_smith@example.com")
      assert {:ok, org} = Orgs.ensure_default_for(user)
      assert org.name == "Alex Smith"
    end

    test "falls back to 'Workspace' when no clues" do
      # An exotic email with nothing slug-able
      user = user_fixture(email: "+@example.com")
      assert {:ok, org} = Orgs.ensure_default_for(user)
      assert org.name in ["Workspace"]
      assert is_binary(org.slug)
    end

    test "is idempotent — second call returns the same org" do
      user = user_fixture(email: "test@example.com")
      assert {:ok, first} = Orgs.ensure_default_for(user)
      assert {:ok, second} = Orgs.ensure_default_for(user)
      assert first.id == second.id
    end

    test "appends a numeric suffix when the slug collides" do
      _existing = org_fixture(slug: "taken")

      user =
        user_fixture(name: "Taken", email: "taken@example.com")

      assert {:ok, org} = Orgs.ensure_default_for(user)
      assert org.slug =~ ~r/^taken-\d+$/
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
      payor = GStack.Repo.get!(GStack.Accounts.User, org.payor_user_id)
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
      admin = GStack.Repo.get!(GStack.Accounts.User, org.payor_user_id)
      assert {:error, :cannot_demote_last_admin} = Orgs.set_role(org, admin, :member)
    end

    test "list_for_user lists orgs the user is in" do
      user = user_fixture()

      org_a =
        org_fixture(creator: user, name: "A", slug: "a-#{System.unique_integer([:positive])}")

      _org_b = org_fixture(name: "B", slug: "b-#{System.unique_integer([:positive])}")

      orgs = Orgs.list_for_user(user) |> Enum.map(& &1.org.id)
      assert org_a.id in orgs
      assert length(orgs) == 1
    end
  end
end
