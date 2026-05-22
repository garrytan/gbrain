defmodule GBrain.AccountsTest do
  use GBrain.DataCase, async: true

  alias GBrain.Accounts
  alias GBrain.Repo

  @profile %{
    sub: "google-sub-111",
    email: "brad@example.com",
    email_verified: true,
    name: "Brad Gessler",
    picture: "https://example.com/pic.jpg"
  }
  @tokens %{access_token: "access-xyz", refresh_token: "refresh-xyz", expires_in: 3600}

  describe "sign_in_with_oauth/3" do
    test "rejects an unverified email — never creates a user or identity" do
      unverified = %{@profile | email_verified: false}

      assert {:error, :email_not_verified} =
               Accounts.sign_in_with_oauth(:google, unverified, @tokens)

      assert Accounts.get_user_by_email(unverified.email) == nil
    end

    test "rejects a profile missing the email_verified key entirely" do
      missing = Map.delete(@profile, :email_verified)

      assert {:error, :email_not_verified} =
               Accounts.sign_in_with_oauth(:google, missing, @tokens)
    end

    test "creates a new user + identity on first OAuth" do
      assert {:ok, user} = Accounts.sign_in_with_oauth(:google, @profile, @tokens)
      assert user.email == "brad@example.com"
      assert user.name == "Brad Gessler"

      assert [identity] = Accounts.list_oauth_identities(user.id, :google)
      assert identity.sub == "google-sub-111"
      assert identity.email == "brad@example.com"
      assert identity.access_token == "access-xyz"
      assert identity.refresh_token == "refresh-xyz"
      assert identity.token_expires_at != nil
    end

    test "matches by (provider, sub) on repeat sign-in with same Google account" do
      {:ok, user1} = Accounts.sign_in_with_oauth(:google, @profile, @tokens)
      {:ok, user2} = Accounts.sign_in_with_oauth(:google, @profile, @tokens)
      assert user1.id == user2.id
      assert [_one] = Accounts.list_oauth_identities(user1.id, :google)
    end

    test "refreshes tokens on repeat sign-in (regression)" do
      {:ok, user} = Accounts.sign_in_with_oauth(:google, @profile, @tokens)
      new_tokens = %{access_token: "new-access", refresh_token: "new-refresh", expires_in: 7200}
      {:ok, user2} = Accounts.sign_in_with_oauth(:google, @profile, new_tokens)
      assert user.id == user2.id

      [identity] = Accounts.list_oauth_identities(user.id, :google)
      assert identity.access_token == "new-access"
      assert identity.refresh_token == "new-refresh"
    end

    test "updates display email when Google renames (same sub, new email)" do
      {:ok, user} = Accounts.sign_in_with_oauth(:google, @profile, @tokens)
      renamed = %{@profile | email: "jamie@example.com"}
      {:ok, user2} = Accounts.sign_in_with_oauth(:google, renamed, @tokens)
      assert user.id == user2.id

      [identity] = Accounts.list_oauth_identities(user.id, :google)
      assert identity.email == "jamie@example.com"
      assert identity.sub == "google-sub-111"
    end

    test "rotates the existing identity's sub when email matches but sub is new" do
      # Rare: Google deletes + recreates an account under the same
      # email and re-issues `sub`. Per docs/identity-model.md a user
      # has at most one identity per provider, so we update the
      # existing row's sub rather than attaching a second.
      {:ok, user1} = Accounts.sign_in_with_oauth(:google, @profile, @tokens)
      profile2 = %{@profile | sub: "google-sub-222"}
      {:ok, user2} = Accounts.sign_in_with_oauth(:google, profile2, @tokens)

      assert user1.id == user2.id
      assert [identity] = Accounts.list_oauth_identities(user1.id, :google)
      assert identity.sub == "google-sub-222"
    end

    # Regression: Sentry caught a Postgrex 22001 on production OAuth
    # because Google profile picture URLs routinely exceed varchar(255)
    # (sizing tokens + opaque cache keys). Names can too, less often.
    # Migration WidenUserNameAndPicture moves both columns to :text;
    # this guards the bound at the application boundary.
    test "accepts profile name + picture longer than 255 chars" do
      long_picture =
        "https://lh3.googleusercontent.com/a-/" <>
          String.duplicate("ABCDefghIJKLmnop", 18) <> "=s96-c-rg-br100"

      long_name = String.duplicate("Æ", 260)

      assert byte_size(long_picture) > 255
      assert byte_size(long_name) > 255

      profile = %{@profile | name: long_name, picture: long_picture}

      assert {:ok, user} = Accounts.sign_in_with_oauth(:google, profile, @tokens)
      assert user.name == long_name
      assert user.picture == long_picture
    end
  end

  describe "list_oauth_identities/2" do
    test "returns [] for a user with no identities" do
      user = Repo.insert!(%GBrain.Accounts.User{email: "empty@example.com"})
      assert Accounts.list_oauth_identities(user.id, :google) == []
    end

    test "returns the user's single identity for the provider" do
      {:ok, user} = Accounts.sign_in_with_oauth(:google, @profile, @tokens)

      assert [identity] = Accounts.list_oauth_identities(user.id, :google)
      assert identity.email == "brad@example.com"
    end
  end

  describe "remove_oauth_identity/2" do
    test "refuses to remove the last identity" do
      {:ok, user} = Accounts.sign_in_with_oauth(:google, @profile, @tokens)
      [identity] = Accounts.list_oauth_identities(user.id, :google)

      assert {:error, :last_identity} = Accounts.remove_oauth_identity(user.id, identity.id)
      assert length(Accounts.list_oauth_identities(user.id, :google)) == 1
    end
  end

  describe "connected_providers/1" do
    test "returns empty set for user with no identities" do
      user = Repo.insert!(%GBrain.Accounts.User{email: "nobody@example.com"})
      assert Accounts.connected_providers(user.id) == MapSet.new()
    end

    test "returns the user's connected provider as an atom" do
      {:ok, user} = Accounts.sign_in_with_oauth(:google, @profile, @tokens)

      providers = Accounts.connected_providers(user.id)
      assert MapSet.member?(providers, :google)
      assert MapSet.size(providers) == 1
    end
  end

  describe "setup sessions" do
    test "find_or_create_setup_session creates a new session" do
      {:ok, user} = Accounts.sign_in_with_oauth(:google, @profile, @tokens)
      {:ok, session} = Accounts.find_or_create_setup_session(user.id, "people-notes")

      assert session.ability_id == "people-notes"
      assert session.status == "in_progress"
      assert session.user_id == user.id
    end

    test "find_or_create_setup_session returns existing in-progress session" do
      {:ok, user} = Accounts.sign_in_with_oauth(:google, @profile, @tokens)
      {:ok, s1} = Accounts.find_or_create_setup_session(user.id, "people-notes")
      {:ok, s2} = Accounts.find_or_create_setup_session(user.id, "people-notes")
      assert s1.id == s2.id
    end

    test "get_active_setup_session returns the most recent in-progress session" do
      {:ok, user} = Accounts.sign_in_with_oauth(:google, @profile, @tokens)
      {:ok, _} = Accounts.find_or_create_setup_session(user.id, "people-notes")
      session = Accounts.get_active_setup_session(user.id)

      assert session.ability_id == "people-notes"
    end
  end

  describe "sign_in_with_verified_email/1" do
    test "new email → inserts a user with nil name" do
      assert {:ok, user} = Accounts.sign_in_with_verified_email("fresh@example.com")

      assert user.email == "fresh@example.com"
      assert is_nil(user.name)
    end

    test "normalizes the input email (trim + downcase)" do
      assert {:ok, user} = Accounts.sign_in_with_verified_email("  HI@Example.COM ")
      assert user.email == "hi@example.com"
    end

    test "existing user with the same email is returned, not duplicated" do
      {:ok, %{id: id} = original} =
        Accounts.sign_in_with_verified_email("repeat@example.com")

      # Same call again should hit the get-by-email branch.
      assert {:ok, %{id: ^id}} =
               Accounts.sign_in_with_verified_email("repeat@example.com")

      assert Accounts.get_user_by_email("repeat@example.com").id == original.id
      assert Repo.aggregate(GBrain.Accounts.User, :count) == 1
    end

    test "matches against existing OAuth-created user with the same email" do
      {:ok, %{id: oauth_id}} = Accounts.sign_in_with_oauth(:google, @profile, @tokens)

      # The OAuth flow set name; email sign-in should resolve to that
      # same user row, not create a parallel record.
      assert {:ok, %{id: ^oauth_id, name: "Brad Gessler"}} =
               Accounts.sign_in_with_verified_email(@profile.email)

      assert Repo.aggregate(GBrain.Accounts.User, :count) == 1
    end

    test "concurrent inserts for a brand-new email: exactly one wins, both return :ok with the same user" do
      # Two processes racing through the get-then-insert path. The
      # unique_constraint on users.email serializes the writes; the
      # loser's changeset error is rescued and re-fetched.
      parent = self()
      email = "race@example.com"

      task1 =
        Task.async(fn ->
          Ecto.Adapters.SQL.Sandbox.allow(Repo, parent, self())
          Accounts.sign_in_with_verified_email(email)
        end)

      task2 =
        Task.async(fn ->
          Ecto.Adapters.SQL.Sandbox.allow(Repo, parent, self())
          Accounts.sign_in_with_verified_email(email)
        end)

      results = [Task.await(task1), Task.await(task2)]

      assert Enum.all?(results, &match?({:ok, %GBrain.Accounts.User{}}, &1))

      ids =
        results
        |> Enum.map(fn {:ok, u} -> u.id end)
        |> Enum.uniq()

      # Both calls returned the same User — TOCTOU rescue refetched
      # the winner's row instead of leaving the loser with a stale
      # constraint error.
      assert length(ids) == 1
      assert Repo.aggregate(GBrain.Accounts.User, :count) == 1
    end
  end
end
