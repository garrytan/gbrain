defmodule GBrain.Harnesses.MessagesTest do
  @moduledoc """
  Pins the #173 cutover: `Messages` writes ONLY into `timeline_events`
  (the brain timeline, delegated-types schema) — the legacy
  `openclaw_messages` table is no longer touched, and the harness
  PubSub topic emits only `:timeline_event` broadcasts.

  The `Message` schema + `openclaw_messages` table stay for old data
  + the backfill source (see `test/gbrain/timeline/backfill_test.exs`)
  until the follow-up irreversible drop migration; nothing here
  reaches into them.
  """

  use GBrain.DataCase, async: true

  import GBrain.TestHelpers

  alias GBrain.Harnesses.{Chats, Events, Message, Messages}
  alias GBrain.Repo
  alias GBrain.Timeline
  alias GBrain.Timeline.Event, as: TimelineEvent

  setup do
    user = user_fixture()
    brain = harness_fixture(org_fixture(creator: user))
    [chat | _] = Chats.list(brain)
    {:ok, brain: brain, user: user, chat: chat}
  end

  describe "system/3" do
    test "writes only a timeline_events row, no openclaw_messages row", %{
      brain: brain,
      chat: chat
    } do
      assert {:ok, %TimelineEvent{} = event} =
               Messages.system(brain, chat, "brain restarted")

      assert event.event_type == :text_message
      assert event.actor_kind == :system
      refute event.actor_user_id
      assert event.thread_id == chat.openclaw_session_id
      assert event.body.content == "brain restarted"

      # The cutover invariant: legacy table is untouched.
      assert Repo.aggregate(Message, :count, :id) == 0

      # The brain's timeline reflects the single event.
      [reloaded] = Timeline.list_for_display(brain, thread: chat.openclaw_session_id)
      assert reloaded.id == event.id
    end

    test "broadcasts a :timeline_event on the harness topic, never :message", %{
      brain: brain,
      chat: chat
    } do
      :ok = Events.subscribe(brain)

      {:ok, event} = Messages.system(brain, chat, "hello")

      assert_receive {:harness_event, :timeline_event, %TimelineEvent{id: id}}, 500
      assert id == event.id
      refute_received {:harness_event, :message, _}
    end
  end

  describe "send/5 (validation + machine gating)" do
    test "rejects empty content without writing either table", %{
      brain: brain,
      user: user,
      chat: chat
    } do
      assert {:error, :empty} = Messages.send(brain, chat, user, "   ")
      assert Repo.aggregate(Message, :count, :id) == 0
      assert Timeline.list_for_display(brain) == []
    end

    test "rejects when the brain has no machine", %{brain: brain, user: user, chat: chat} do
      assert {:error, :no_machine} = Messages.send(brain, chat, user, "hi")
      assert Repo.aggregate(Message, :count, :id) == 0
      assert Timeline.list_for_display(brain) == []
    end
  end
end
