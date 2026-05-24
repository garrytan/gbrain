defmodule GBrain.Harnesses.MessagesTest do
  @moduledoc """
  Read-path tests for `GBrain.Harnesses.Messages`. The lazy-load
  contract — `list/2` returns the newest N messages oldest-first,
  `list_before/3` walks older history page by page — is the surface
  the chat LiveView's `ChatThread` hook depends on. Breaking either
  shape is a chat-paint regression, hence the per-clause pins.
  """

  use GBrain.DataCase, async: true

  import GBrain.TestHelpers

  alias GBrain.Harnesses.{Chats, Message, Messages}
  alias GBrain.Repo

  setup do
    user = user_fixture()
    brain = harness_fixture(org_fixture(creator: user))
    [chat | _] = Chats.list(brain)
    {:ok, brain: brain, user: user, chat: chat}
  end

  defp insert_user_message!(brain, chat, user, content) do
    %{harness_id: brain.id, chat_id: chat.id, user_id: user.id, content: content}
    |> Message.user_changeset()
    |> Repo.insert!()
  end

  describe "list/2" do
    test "returns messages oldest-first", %{brain: brain, chat: chat, user: user} do
      for i <- 1..5 do
        insert_user_message!(brain, chat, user, "msg #{i}")
      end

      contents = chat |> Messages.list() |> Enum.map(& &1.content)
      assert contents == ["msg 1", "msg 2", "msg 3", "msg 4", "msg 5"]
    end

    test "caps at :limit, returning the most-recent N oldest-first", %{
      brain: brain,
      chat: chat,
      user: user
    } do
      for i <- 1..10 do
        insert_user_message!(brain, chat, user, "msg #{i}")
      end

      contents = chat |> Messages.list(limit: 3) |> Enum.map(& &1.content)
      assert contents == ["msg 8", "msg 9", "msg 10"]
    end

    test "empty chat returns an empty list", %{chat: chat} do
      assert Messages.list(chat) == []
    end
  end

  describe "list_before/3" do
    test "returns older messages oldest-first", %{brain: brain, chat: chat, user: user} do
      msgs = for i <- 1..6, do: insert_user_message!(brain, chat, user, "msg #{i}")
      sixth = Enum.at(msgs, 5)

      older = chat |> Messages.list_before(sixth.id, limit: 3) |> Enum.map(& &1.content)
      assert older == ["msg 3", "msg 4", "msg 5"]
    end

    test "returns fewer than :limit when the head of history is reached", %{
      brain: brain,
      chat: chat,
      user: user
    } do
      [_first, second | _] =
        for i <- 1..4, do: insert_user_message!(brain, chat, user, "msg #{i}")

      older = Messages.list_before(chat, second.id, limit: 50)
      assert Enum.map(older, & &1.content) == ["msg 1"]
    end

    test "returns an empty list when no older messages exist", %{
      brain: brain,
      chat: chat,
      user: user
    } do
      [first | _] = for i <- 1..3, do: insert_user_message!(brain, chat, user, "msg #{i}")

      assert Messages.list_before(chat, first.id, limit: 10) == []
    end

    test "scopes to the chat — other chats' messages are ignored", %{
      brain: brain,
      user: user,
      chat: chat
    } do
      {:ok, other_chat} = Chats.create(brain, %{name: "other"})

      insert_user_message!(brain, other_chat, user, "other-chat msg")
      a = insert_user_message!(brain, chat, user, "a")
      b = insert_user_message!(brain, chat, user, "b")

      older = Messages.list_before(chat, b.id, limit: 50)
      assert Enum.map(older, & &1.id) == [a.id]
    end

    test "preloads the user association so the renderer doesn't N+1", %{
      brain: brain,
      chat: chat,
      user: user
    } do
      m1 = insert_user_message!(brain, chat, user, "earlier")
      _m2 = insert_user_message!(brain, chat, user, "later")

      [older] = Messages.list_before(chat, m1.id + 1, limit: 1)
      assert %GBrain.Accounts.User{} = older.user
    end
  end
end
