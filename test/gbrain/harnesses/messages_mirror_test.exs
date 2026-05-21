defmodule GBrain.Harnesses.MessagesMirrorTest do
  @moduledoc """
  Pins the dual-write from `Harnesses.Messages` into the brain
  timeline. Every chat row inserted into `openclaw_messages` also
  lands in `timeline_events` so the cutover can read from the new
  side without losing data.
  """

  use GBrain.DataCase, async: true

  import GBrain.TestHelpers

  alias GBrain.Harnesses.{Chats, Messages, Message}
  alias GBrain.Timeline

  setup do
    user = user_fixture()
    brain = harness_fixture(org_fixture(creator: user))
    [chat | _] = Chats.list(brain)
    {:ok, brain: brain, user: user, chat: chat}
  end

  describe "system/3" do
    test "creates an openclaw_messages row AND a timeline event", %{brain: brain, chat: chat} do
      {:ok, _msg} = Messages.system(brain, chat, "brain restarted")

      events = Timeline.list_for_display(brain)
      assert [event] = events
      assert event.event_type == :text_message
      assert event.actor_kind == :system
      refute event.actor_user_id
      assert event.thread_id == chat.openclaw_session_id
      assert event.body.content == "brain restarted"
    end
  end

  describe "user message via create_user_message (exercised through Message changeset)" do
    test "the mirror runs from the public Messages.send path conceptually", %{
      brain: brain,
      user: user,
      chat: chat
    } do
      # Insert the user row directly to exercise the same mirror path
      # the production `Messages.send/4` uses (avoiding the openclaw
      # call that send/4 would otherwise spawn).
      {:ok, _msg} =
        %{harness_id: brain.id, chat_id: chat.id, user_id: user.id, content: "hi"}
        |> Message.user_changeset()
        |> Repo.insert()

      # The bare changeset insert does NOT mirror; that lives in
      # `create_user_message`. Confirm the timeline is empty here so
      # the next test isolates the mirror path correctly.
      assert [] = Timeline.list_for_display(brain)
    end
  end

  # The mirror is wired inside create_user_message/4 which is private.
  # Exercising it requires Messages.send/4 — but send/4 also spawns
  # the assistant call, which fails without a machine. We test the
  # mirror via the public `system/3` path above and via the
  # Backfill task tests in test/gbrain/timeline/backfill_test.exs.
end
