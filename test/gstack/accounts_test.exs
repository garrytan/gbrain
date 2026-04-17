defmodule GStack.AccountsTest do
  use GStack.DataCase, async: true

  alias GStack.Accounts

  @google_profile %{email: "brad@example.com", name: "Brad Gessler", picture: "https://example.com/pic.jpg"}
  @tokens %{access_token: "access-xyz", refresh_token: "refresh-xyz", expires_in: 3600}

  describe "find_or_create_from_oauth/3" do
    test "creates a new user on first OAuth" do
      assert {:ok, user} = Accounts.find_or_create_from_oauth(:google, @google_profile, @tokens)
      assert user.email == "brad@example.com"
      assert user.name == "Brad Gessler"
    end

    test "returns the existing user on repeat OAuth with same email" do
      {:ok, user1} = Accounts.find_or_create_from_oauth(:google, @google_profile, @tokens)
      {:ok, user2} = Accounts.find_or_create_from_oauth(:google, @google_profile, @tokens)
      assert user1.id == user2.id
    end

    test "stores encrypted OAuth identity with tokens" do
      {:ok, user} = Accounts.find_or_create_from_oauth(:google, @google_profile, @tokens)
      identity = Accounts.get_oauth_identity(user.id, :google)

      assert identity.provider == "google"
      assert identity.uid == "brad@example.com"
      assert identity.access_token == "access-xyz"
      assert identity.refresh_token == "refresh-xyz"
      assert identity.token_expires_at != nil
    end

    test "updates tokens on re-auth" do
      {:ok, user} = Accounts.find_or_create_from_oauth(:google, @google_profile, @tokens)
      new_tokens = %{access_token: "new-access", refresh_token: "new-refresh", expires_in: 7200}
      {:ok, _} = Accounts.find_or_create_from_oauth(:google, @google_profile, new_tokens)

      identity = Accounts.get_oauth_identity(user.id, :google)
      assert identity.access_token == "new-access"
      assert identity.refresh_token == "new-refresh"
    end
  end

  describe "connected_providers/1" do
    test "returns empty set for user with no identities" do
      {:ok, user} = Accounts.find_or_create_from_oauth(:google, @google_profile, @tokens)

      # Delete the identity to simulate a user with none
      Accounts.get_oauth_identity(user.id, :google)
      |> GStack.Repo.delete!()

      assert Accounts.connected_providers(user.id) == MapSet.new()
    end

    test "returns provider atoms for connected identities" do
      {:ok, user} = Accounts.find_or_create_from_oauth(:google, @google_profile, @tokens)
      providers = Accounts.connected_providers(user.id)

      assert MapSet.member?(providers, :google)
    end
  end

  describe "setup sessions" do
    test "find_or_create_setup_session creates a new session" do
      {:ok, user} = Accounts.find_or_create_from_oauth(:google, @google_profile, @tokens)
      {:ok, session} = Accounts.find_or_create_setup_session(user.id, "people_notes")

      assert session.ability_id == "people_notes"
      assert session.status == "in_progress"
      assert session.user_id == user.id
    end

    test "find_or_create_setup_session returns existing in-progress session" do
      {:ok, user} = Accounts.find_or_create_from_oauth(:google, @google_profile, @tokens)
      {:ok, s1} = Accounts.find_or_create_setup_session(user.id, "people_notes")
      {:ok, s2} = Accounts.find_or_create_setup_session(user.id, "people_notes")
      assert s1.id == s2.id
    end

    test "get_active_setup_session returns the most recent in-progress session" do
      {:ok, user} = Accounts.find_or_create_from_oauth(:google, @google_profile, @tokens)
      {:ok, _} = Accounts.find_or_create_setup_session(user.id, "people_notes")
      session = Accounts.get_active_setup_session(user.id)

      assert session.ability_id == "people_notes"
    end
  end
end
