defmodule GBrain.Timeline.BackfillTest do
  @moduledoc """
  Pins the one-time `openclaw_messages` → `timeline_events` backfill:
  source row attribution preserved, idempotent on re-run, dry-run
  reports without writing.
  """

  use GBrain.DataCase, async: true

  import GBrain.TestHelpers

  alias GBrain.Harnesses.{Chats, Message}
  alias GBrain.Repo
  alias GBrain.Timeline
  alias GBrain.Timeline.{Backfill, Event, TextMessage}

  setup do
    user = user_fixture()
    brain = harness_fixture(org_fixture(creator: user))
    # The harness fixture seeds a "Main" chat; reuse it.
    [chat | _] = Chats.list(brain)
    {:ok, brain: brain, user: user, chat: chat}
  end

  # Insert raw openclaw_messages rows for the backfill to find.
  # `Harnesses.send_message/4` would try to round-trip through a
  # machine (none in fixtures), so we hit the changesets directly.
  defp insert_user_msg(brain, chat, user, content) do
    {:ok, msg} =
      %{harness_id: brain.id, chat_id: chat.id, user_id: user.id, content: content}
      |> Message.user_changeset()
      |> Repo.insert()

    msg
  end

  defp insert_assistant_msg(brain, chat, content) do
    {:ok, msg} =
      %{harness_id: brain.id, chat_id: chat.id, content: content}
      |> Message.assistant_changeset()
      |> Repo.insert()

    msg
  end

  defp insert_system_msg(brain, chat, content) do
    {:ok, msg} =
      %{harness_id: brain.id, chat_id: chat.id, content: content}
      |> Message.system_changeset()
      |> Repo.insert()

    msg
  end

  describe "run/1" do
    test "migrates :user message → :user actor + :text_message event", %{
      brain: brain,
      user: user,
      chat: chat
    } do
      insert_user_msg(brain, chat, user, "first user message")

      result = Backfill.run([])
      assert result.migrated >= 1

      events = Timeline.list_for_display(brain)
      assert [event] = Enum.filter(events, &(&1.event_type == :text_message))
      assert event.actor_kind == :user
      assert event.actor_user_id == user.id
      assert event.thread_id == chat.openclaw_session_id
      assert event.body.content == "first user message"
    end

    test "migrates :assistant message → :agent actor with no user_id", %{
      brain: brain,
      chat: chat
    } do
      insert_assistant_msg(brain, chat, "an answer")

      Backfill.run([])

      events = Timeline.list_for_display(brain)
      [event] = events
      assert event.actor_kind == :agent
      refute event.actor_user_id
      assert event.body.content == "an answer"
    end

    test "migrates :system message → :system actor", %{brain: brain, chat: chat} do
      insert_system_msg(brain, chat, "system note")

      Backfill.run([])

      events = Timeline.list_for_display(brain)
      [event] = events
      assert event.actor_kind == :system
      refute event.actor_user_id
      assert event.body.content == "system note"
    end

    test "is idempotent — re-running skips already-migrated rows", %{
      brain: brain,
      user: user,
      chat: chat
    } do
      insert_user_msg(brain, chat, user, "once")

      first = Backfill.run([])
      assert first.migrated == 1
      assert first.skipped == 0

      second = Backfill.run([])
      assert second.migrated == 0
      assert second.skipped == 1

      # And we still only have one timeline event.
      assert length(Timeline.list_for_display(brain)) == 1
    end

    test "dry_run reports but does not write", %{brain: brain, user: user, chat: chat} do
      insert_user_msg(brain, chat, user, "dryrun")

      result = Backfill.run(dry_run: true)
      assert result.migrated == 1

      # Nothing landed in the timeline tables.
      assert [] = Timeline.list_for_display(brain)
      assert Repo.aggregate(TextMessage, :count) == 0
      assert Repo.aggregate(Event, :count) == 0
    end

    test "harness_id scope limits the migration to one brain", %{user: user} do
      brain_a = harness_fixture(org_fixture(creator: user))
      brain_b = harness_fixture(org_fixture(creator: user))
      [chat_a | _] = Chats.list(brain_a)
      [chat_b | _] = Chats.list(brain_b)

      insert_user_msg(brain_a, chat_a, user, "a")
      insert_user_msg(brain_b, chat_b, user, "b")

      result = Backfill.run(harness_id: brain_a.id)
      assert result.migrated == 1

      assert length(Timeline.list_for_display(brain_a)) == 1
      assert [] = Timeline.list_for_display(brain_b)
    end

    test "preserves occurred_at from the source row", %{brain: brain, user: user, chat: chat} do
      msg = insert_user_msg(brain, chat, user, "timestamped")

      Backfill.run([])

      [event] = Timeline.list_for_display(brain)
      assert DateTime.compare(event.occurred_at, msg.inserted_at) == :eq
    end
  end
end
