defmodule GBrain.WaitlistTest do
  use GBrain.DataCase, async: true

  alias GBrain.Waitlist
  alias GBrain.Waitlist.Entry

  defp user_fixture(email \\ nil) do
    email = email || "user-#{System.unique_integer([:positive])}@example.com"
    GBrain.Accounts.find_or_create_user_by_email!(email)
  end

  describe "create_entry/2" do
    test "inserts a :pending entry tied to the user" do
      user = user_fixture()
      assert {:ok, %Entry{} = entry} = Waitlist.create_entry(user, source: :post_signin)
      assert entry.user_id == user.id
      assert entry.status == :pending
      assert entry.source == :post_signin
    end

    test "is idempotent — second call returns the existing entry" do
      user = user_fixture()
      assert {:ok, first} = Waitlist.create_entry(user, source: :post_signin)
      assert {:ok, again} = Waitlist.create_entry(user, source: :post_signin)
      assert again.id == first.id
    end

    test "preserves the existing status on idempotent re-create" do
      user = user_fixture()
      {:ok, entry} = Waitlist.create_entry(user, source: :post_signin)
      {:ok, _} = Waitlist.approve(entry, by: user_fixture())

      assert {:ok, existing} = Waitlist.create_entry(user, source: :post_signin)
      assert existing.status == :approved
    end

    test "requires a source" do
      user = user_fixture()

      assert_raise KeyError, fn ->
        Waitlist.create_entry(user, [])
      end
    end
  end

  describe "approve/2" do
    test "moves :pending to :approved with timestamp + approver" do
      user = user_fixture()
      admin = user_fixture()
      {:ok, entry} = Waitlist.create_entry(user, source: :post_signin)

      assert {:ok, approved} = Waitlist.approve(entry, by: admin)
      assert approved.status == :approved
      assert approved.approved_by_id == admin.id
      assert %DateTime{} = approved.approved_at
    end

    test "is safe to call on an already-approved entry" do
      user = user_fixture()
      admin = user_fixture()
      {:ok, entry} = Waitlist.create_entry(user, source: :post_signin)
      {:ok, first} = Waitlist.approve(entry, by: admin)
      {:ok, second} = Waitlist.approve(first, by: admin)
      assert second.status == :approved
    end
  end

  describe "approved?/1" do
    test "true when the user has an :approved entry" do
      user = user_fixture()
      admin = user_fixture()
      {:ok, entry} = Waitlist.create_entry(user, source: :post_signin)
      {:ok, _} = Waitlist.approve(entry, by: admin)

      assert Waitlist.approved?(user)
    end

    test "false when the user has only a :pending entry" do
      user = user_fixture()
      {:ok, _} = Waitlist.create_entry(user, source: :post_signin)
      refute Waitlist.approved?(user)
    end

    test "false when the user has no entry at all" do
      user = user_fixture()
      refute Waitlist.approved?(user)
    end

    test "false for nil (anon)" do
      refute Waitlist.approved?(nil)
    end
  end

  describe "get_entry/1" do
    test "returns the entry for a user with one" do
      user = user_fixture()
      {:ok, _} = Waitlist.create_entry(user, source: :post_signin)
      assert %Entry{user_id: uid} = Waitlist.get_entry(user)
      assert uid == user.id
    end

    test "returns nil for a user without one" do
      user = user_fixture()
      assert Waitlist.get_entry(user) == nil
    end
  end

  describe "auto_approve_match?/1" do
    setup do
      prior = Application.get_env(:gbrain, :waitlist_auto_approve)

      on_exit(fn ->
        if prior == nil,
          do: Application.delete_env(:gbrain, :waitlist_auto_approve),
          else: Application.put_env(:gbrain, :waitlist_auto_approve, prior)
      end)

      :ok
    end

    test "false when no patterns configured" do
      Application.put_env(:gbrain, :waitlist_auto_approve, [])
      refute Waitlist.auto_approve_match?("anyone@anywhere.com")
    end

    test "false for nil email" do
      Application.put_env(:gbrain, :waitlist_auto_approve, ["*@example.com"])
      refute Waitlist.auto_approve_match?(nil)
    end

    test "matches *@domain pattern" do
      Application.put_env(:gbrain, :waitlist_auto_approve, ["*@overton.xyz"])
      assert Waitlist.auto_approve_match?("brad@overton.xyz")
      assert Waitlist.auto_approve_match?("anyone@overton.xyz")
      refute Waitlist.auto_approve_match?("brad@overton.com")
    end

    test "matches exact email" do
      Application.put_env(:gbrain, :waitlist_auto_approve, ["foo@hotmail.co.uk"])
      assert Waitlist.auto_approve_match?("foo@hotmail.co.uk")
      refute Waitlist.auto_approve_match?("bar@hotmail.co.uk")
      refute Waitlist.auto_approve_match?("foo@gmail.com")
    end

    test "comparison is case-insensitive" do
      Application.put_env(:gbrain, :waitlist_auto_approve, ["*@Overton.XYZ", "Foo@Bar.Com"])
      assert Waitlist.auto_approve_match?("Brad@OVERTON.xyz")
      assert Waitlist.auto_approve_match?("foo@bar.com")
    end

    test "multiple patterns — any match wins" do
      Application.put_env(:gbrain, :waitlist_auto_approve, [
        "*@overton.xyz",
        "*@garryslist.org",
        "vip@gmail.com"
      ])

      assert Waitlist.auto_approve_match?("brad@overton.xyz")
      assert Waitlist.auto_approve_match?("garry@garryslist.org")
      assert Waitlist.auto_approve_match?("vip@gmail.com")
      refute Waitlist.auto_approve_match?("nobody@somewhere.com")
    end
  end

  describe "ensure_entry/1" do
    setup do
      prior = Application.get_env(:gbrain, :waitlist_auto_approve)
      Application.put_env(:gbrain, :waitlist_auto_approve, ["*@auto-approve.test"])

      on_exit(fn ->
        if prior == nil,
          do: Application.delete_env(:gbrain, :waitlist_auto_approve),
          else: Application.put_env(:gbrain, :waitlist_auto_approve, prior)
      end)

      :ok
    end

    test "creates a :pending entry for a non-matching email" do
      user = user_fixture("nobody@somewhere.com")
      assert {:ok, %Entry{status: :pending}} = Waitlist.ensure_entry(user)
    end

    test "creates and auto-approves an entry for a matching email" do
      user = user_fixture("brad@auto-approve.test")
      assert {:ok, %Entry{status: :approved, approved_by_id: nil}} = Waitlist.ensure_entry(user)
    end

    test "approves an existing :pending entry on subsequent call if pattern now matches" do
      user = user_fixture("brad@auto-approve.test")
      # Simulate: user signed in before the pattern was added
      Application.put_env(:gbrain, :waitlist_auto_approve, [])
      {:ok, %Entry{status: :pending}} = Waitlist.ensure_entry(user)

      # Pattern added later
      Application.put_env(:gbrain, :waitlist_auto_approve, ["*@auto-approve.test"])
      assert {:ok, %Entry{status: :approved}} = Waitlist.ensure_entry(user)
    end

    test "is idempotent for already-approved entries" do
      user = user_fixture("brad@auto-approve.test")
      {:ok, %Entry{id: id, status: :approved}} = Waitlist.ensure_entry(user)
      {:ok, %Entry{id: ^id, status: :approved}} = Waitlist.ensure_entry(user)
    end
  end

  describe "approve_invitee/2" do
    test "creates and approves an entry when no entry exists" do
      user = user_fixture("invitee-1@example.com")
      inviter = user_fixture("admin-1@example.com")

      assert {:ok, %Entry{status: :approved, approved_by_id: approver_id, source: :post_signin}} =
               Waitlist.approve_invitee(user, by: inviter)

      assert approver_id == inviter.id
    end

    test "approves an existing :pending entry" do
      user = user_fixture("pending-1@example.com")
      {:ok, %Entry{id: id, status: :pending}} = Waitlist.create_entry(user, source: :post_signin)

      inviter = user_fixture("admin-2@example.com")

      assert {:ok, %Entry{id: ^id, status: :approved}} =
               Waitlist.approve_invitee(user, by: inviter)
    end

    test "no-op for an already-approved entry" do
      user = user_fixture("done@example.com")
      inviter = user_fixture("admin-3@example.com")
      {:ok, _} = Waitlist.approve_invitee(user, by: inviter)
      {:ok, second} = Waitlist.approve_invitee(user, by: inviter)
      assert second.status == :approved
    end

    test "accepts by_id: integer instead of by: %User{}" do
      user = user_fixture("inv2@example.com")
      inviter = user_fixture("admin-4@example.com")
      assert {:ok, %Entry{approved_by_id: id}} = Waitlist.approve_invitee(user, by_id: inviter.id)
      assert id == inviter.id
    end
  end

  describe "mark_notified/1" do
    test "stamps notified_at" do
      user = user_fixture("notify@example.com")
      {:ok, entry} = Waitlist.create_entry(user, source: :post_signin)
      assert is_nil(entry.notified_at)

      assert {:ok, %Entry{notified_at: %DateTime{}}} = Waitlist.mark_notified(entry)
    end
  end

  describe "list_by_status/1" do
    test "returns entries matching the requested status, oldest first" do
      u1 = user_fixture("a@list-by-status.test")
      u2 = user_fixture("b@list-by-status.test")
      {:ok, e1} = Waitlist.create_entry(u1, source: :post_signin)
      {:ok, e2} = Waitlist.create_entry(u2, source: :post_signin)

      # Backdate e1 so the oldest-first ordering is unambiguous without sleeping.
      one_minute_ago =
        DateTime.utc_now() |> DateTime.add(-60, :second) |> DateTime.truncate(:second)

      Repo.update_all(from(e in Entry, where: e.id == ^e1.id), set: [inserted_at: one_minute_ago])

      pending = Waitlist.list_by_status(:pending) |> Enum.filter(&(&1.id in [e1.id, e2.id]))
      ids = Enum.map(pending, & &1.id)
      # Oldest first: e1 then e2.
      assert ids == [e1.id, e2.id]
    end

    test "rejects unknown statuses (function clause guard)" do
      assert_raise FunctionClauseError, fn -> Waitlist.list_by_status(:totally_new) end
    end
  end
end
