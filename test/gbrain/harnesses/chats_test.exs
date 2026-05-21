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

    test "non-binary input → empty string (defensive)" do
      assert AutoTitler.derive_title(nil) == ""
      assert AutoTitler.derive_title(123) == ""
      assert AutoTitler.derive_title(%{}) == ""
    end

    test "single line with no terminator falls back to the line as-is" do
      # No ., !, or ? in the message — the regex misses, the
      # first-line fallback returns the whole thing (trimmed).
      assert AutoTitler.derive_title("  one two three four  ") == "One two three four"
    end

    test "multiline message takes only the first line" do
      assert AutoTitler.derive_title("First line about taxes\n\nlong followup paragraph") ==
               "First line about taxes"
    end

    test "Unicode letters survive truncation + capitalization" do
      # Make sure the byte-truncate doesn't slice a multi-byte char.
      out = AutoTitler.derive_title("über cool brain idea about chat naming")
      assert String.valid?(out)
      assert String.starts_with?(out, "Über")
    end
  end

  describe "list/1" do
    test "returns every chat in the harness" do
      harness = harness_fixture(org_fixture())
      {:ok, _b} = Chats.create(harness, %{name: "B"})
      {:ok, _c} = Chats.create(harness, %{name: "C"})

      names = harness |> Chats.list() |> Enum.map(& &1.name) |> Enum.sort()
      assert names == ["B", "C", "Main"]
    end

    test "scopes to one harness (no cross-harness leak)" do
      a = harness_fixture(org_fixture())
      b = harness_fixture(org_fixture())
      {:ok, _} = Chats.create(a, %{name: "A-only"})

      refute Enum.any?(Chats.list(b), &(&1.name == "A-only"))
    end
  end

  describe "get/2" do
    test "returns the chat scoped to its harness" do
      harness = harness_fixture(org_fixture())
      [chat] = Chats.list(harness)

      assert Chats.get(harness, chat.id).id == chat.id
      assert Chats.get(harness, Integer.to_string(chat.id)).id == chat.id
    end

    test "returns nil for non-integer ids" do
      harness = harness_fixture(org_fixture())
      assert is_nil(Chats.get(harness, "not-an-id"))
      assert is_nil(Chats.get(harness, nil))
    end

    test "returns nil when the chat belongs to a different harness (no cross-harness leak)" do
      a = harness_fixture(org_fixture())
      b = harness_fixture(org_fixture())
      [chat_a] = Chats.list(a)

      assert is_nil(Chats.get(b, chat_a.id))
    end
  end

  describe "default/1 fallback" do
    test "creates a 'Main' chat when the harness has none" do
      harness = harness_fixture(org_fixture())
      # Drop the auto-created Main so we hit the empty-list branch.
      [chat] = Chats.list(harness)
      {:ok, _} = Chats.delete(chat)

      assert Chats.list(harness) == []

      chat = Chats.default(harness)
      assert chat.name == "Main"
      assert chat.openclaw_session_id == "brain-#{harness.id}"
    end
  end

  describe "touch/1" do
    test "returns {:ok, chat} with a non-nil last_active_at" do
      # `last_active_at` is `:utc_datetime` (second resolution), so a
      # before/after compare is flaky if both fall in the same second.
      # The contract that matters is "the column is set after touch";
      # the side ordering is exercised in production via the
      # last_active_at index — too time-sensitive to test reliably.
      harness = harness_fixture(org_fixture())
      [chat] = Chats.list(harness)

      {:ok, touched} = Chats.touch(chat)

      assert %DateTime{} = touched.last_active_at
    end
  end

  describe "AutoTitler.title_async/2 + Chats.auto_title_async/2" do
    test "spawns a task and returns :ok synchronously (Task.Supervisor.start_child)" do
      # The task itself updates the chat row in a separate process,
      # which doesn't share this test's sandboxed DB connection under
      # `async: true`. We verify the call returns :ok (the contract
      # call sites depend on) and that no exception escapes; the
      # rename side effect is exercised by the staging smoke test.
      harness = harness_fixture(org_fixture())
      [chat] = Chats.list(harness)

      assert :ok =
               AutoTitler.title_async(chat, "Help me find the SF Planning meeting agenda")
    end

    test "empty derivation leaves the chat name unchanged (no rename triggered)" do
      harness = harness_fixture(org_fixture())
      [chat] = Chats.list(harness)
      original_name = chat.name

      :ok = AutoTitler.title_async(chat, "   ")

      # Give the task a moment to run; it should no-op.
      :timer.sleep(50)

      assert Chats.get(harness, chat.id).name == original_name
    end
  end
end
