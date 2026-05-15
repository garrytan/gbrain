defmodule GBrain.Harnesses.ChatsTest do
  use GBrain.DataCase, async: true

  import GBrain.TestHelpers

  alias GBrain.Harnesses.Chats
  alias GBrain.Harnesses.Chat
  alias GBrain.Harnesses.Chats.AutoTitler

  describe "fixture backfill" do
    test "harness_fixture creates a Main chat" do
      harness = harness_fixture(org_fixture())

      assert [%Chat{name: "Main", openclaw_session_id: sid}] = Chats.list(harness)
      assert sid == "brain-#{harness.id}"
    end
  end

  describe "create/2" do
    test "mints a new session_id when none is passed" do
      harness = harness_fixture(org_fixture())

      {:ok, chat} = Chats.create(harness, %{name: "SF zoning"})

      assert chat.name == "SF zoning"
      assert is_binary(chat.openclaw_session_id)
      assert chat.openclaw_session_id =~ ~r/^harness-#{harness.id}-/
      assert chat.harness_id == harness.id
    end

    test "accepts an explicit session_id" do
      harness = harness_fixture(org_fixture())

      {:ok, chat} = Chats.create(harness, %{openclaw_session_id: "custom-sid"})

      assert chat.openclaw_session_id == "custom-sid"
    end
  end

  describe "default/1" do
    test "returns the most-recent chat" do
      harness = harness_fixture(org_fixture())
      [main] = Chats.list(harness)

      # Create a second chat then touch it so it floats above Main.
      {:ok, second} = Chats.create(harness, %{name: "Newer"})
      {:ok, _} = Chats.touch(second)

      assert Chats.default(harness).id == second.id
      refute Chats.default(harness).id == main.id
    end
  end

  describe "rename/2" do
    test "trims and updates the name" do
      harness = harness_fixture(org_fixture())
      [chat] = Chats.list(harness)

      {:ok, chat} = Chats.rename(chat, "  D5 evictions  ")
      assert chat.name == "D5 evictions"
    end

    test "blank string becomes nil" do
      harness = harness_fixture(org_fixture())
      [chat] = Chats.list(harness)

      {:ok, chat} = Chats.rename(chat, "")
      refute chat.name
    end
  end

  describe "delete/1" do
    test "drops the row" do
      harness = harness_fixture(org_fixture())
      {:ok, chat} = Chats.create(harness, %{name: "doomed"})

      {:ok, _} = Chats.delete(chat)

      assert is_nil(Chats.get(harness, chat.id))
    end
  end

  describe "AutoTitler.derive_title/1" do
    test "takes the first sentence" do
      assert AutoTitler.derive_title("Can you find the latest SJC budget?") =~
               ~r/^Can you find the/
    end

    test "caps at a small number of words" do
      title = AutoTitler.derive_title("one two three four five six seven eight nine ten")
      assert length(String.split(title)) <= 7
    end

    test "returns empty for empty input" do
      assert AutoTitler.derive_title("") == ""
      assert AutoTitler.derive_title("   ") == ""
    end

    test "capitalizes the first character" do
      assert AutoTitler.derive_title("hello there friend") == "Hello there friend"
    end
  end
end
