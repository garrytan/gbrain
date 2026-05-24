defmodule GBrain.TimelineTest do
  @moduledoc """
  Pins the brain-timeline context's contract: every create_<type>/2
  inserts a typed body row and a shell row that points at it; reads
  preload the body onto the virtual field; and the turn-context path
  only ever surfaces text-message events from user + agent actors.
  """

  use GBrain.DataCase, async: true

  import GBrain.TestHelpers

  alias GBrain.Timeline
  alias GBrain.Timeline.{AgentLifecycle, Approval, ChangeSet, CreditAlert, Event, TextMessage}

  setup do
    user = user_fixture()
    brain = harness_fixture(org_fixture(creator: user))
    {:ok, user: user, brain: brain}
  end

  # ── create_text_message/2 ───────────────────────────────────────

  describe "create_text_message/2" do
    test ":user event requires actor_user_id", %{user: user, brain: brain} do
      assert {:ok, event} =
               Timeline.create_text_message(brain, %{
                 actor_kind: :user,
                 actor_user_id: user.id,
                 content: "hi",
                 thread_id: "main"
               })

      assert event.event_type == :text_message
      assert event.actor_kind == :user
      assert event.actor_user_id == user.id
      assert event.thread_id == "main"
      assert %TextMessage{} = event.body
      assert event.body.content == "hi"
      assert event.body.completed_at
    end

    test ":agent event defaults to completed (final state) and has no actor_user", %{brain: brain} do
      assert {:ok, event} =
               Timeline.create_text_message(brain, %{
                 actor_kind: :agent,
                 content: "hello back"
               })

      assert event.actor_kind == :agent
      refute event.actor_user_id
      assert event.body.completed_at
    end

    test ":agent streaming row can be created with completed_at: nil", %{
      brain: brain
    } do
      # Path the agent facade takes when a turn first emits a token —
      # row exists immediately, completed_at stays nil while content
      # accumulates, then gets stamped on :turn_done.
      assert {:ok, event} =
               Timeline.create_text_message(brain, %{
                 actor_kind: :agent,
                 content: "x",
                 completed_at: nil
               })

      refute event.body.completed_at
    end

    test "allows :user actor without user_id (ghost-attribution after FK nilify)", %{brain: brain} do
      # Renderer falls back to "Someone" — see harness_chat_live_test.exs
      # "user message whose user_id was nilified renders as 'Someone'".
      assert {:ok, event} =
               Timeline.create_text_message(brain, %{
                 actor_kind: :user,
                 content: "ghost"
               })

      assert event.actor_kind == :user
      refute event.actor_user_id
    end

    test "rejects :agent actor with a user_id", %{user: user, brain: brain} do
      assert {:error, changeset} =
               Timeline.create_text_message(brain, %{
                 actor_kind: :agent,
                 actor_user_id: user.id,
                 content: "hi"
               })

      assert {"must be nil when actor_kind is :agent", _} = changeset.errors[:actor_user_id]
    end

    test "rejects :system actor with a user_id", %{user: user, brain: brain} do
      assert {:error, changeset} =
               Timeline.create_credit_alert(brain, %{
                 level: :nudge,
                 actor_user_id: user.id
               })

      assert {"must be nil when actor_kind is :system", _} = changeset.errors[:actor_user_id]
    end
  end

  # ── create_approval/2 ───────────────────────────────────────────

  describe "create_approval/2" do
    test "creates a pending approval with system actor", %{brain: brain} do
      expires_at = DateTime.add(DateTime.utc_now(), 1800, :second)

      assert {:ok, event} =
               Timeline.create_approval(brain, %{
                 action_id: "exec-abc",
                 prompt: "Run `rm -rf /tmp/scratch`?",
                 expires_at: expires_at,
                 thread_id: "main"
               })

      assert event.event_type == :approval
      assert event.actor_kind == :system
      refute event.actor_user_id
      assert %Approval{} = event.body
      assert event.body.action_id == "exec-abc"
      assert event.body.state == :pending
    end

    test "action_id is unique", %{brain: brain} do
      expires_at = DateTime.add(DateTime.utc_now(), 1800, :second)

      assert {:ok, _} =
               Timeline.create_approval(brain, %{
                 action_id: "exec-dup",
                 prompt: "first",
                 expires_at: expires_at
               })

      assert {:error, changeset} =
               Timeline.create_approval(brain, %{
                 action_id: "exec-dup",
                 prompt: "second",
                 expires_at: expires_at
               })

      assert changeset.errors[:action_id]
    end
  end

  # ── create_change_set/2 ─────────────────────────────────────────

  describe "create_change_set/2" do
    test "creates a change_set event with system actor + body", %{brain: brain} do
      assert {:ok, event} =
               Timeline.create_change_set(brain, %{
                 change_set_id: "42",
                 summary: "Add Blueprint S.F.",
                 thread_id: "main"
               })

      assert event.event_type == :change_set
      assert event.actor_kind == :system
      refute event.actor_user_id
      assert %ChangeSet{} = event.body
      assert event.body.change_set_id == "42"
      assert event.body.summary == "Add Blueprint S.F."
    end

    test "change_set_id is unique — a second card for the same GL change set fails", %{
      brain: brain
    } do
      assert {:ok, _} = Timeline.create_change_set(brain, %{change_set_id: "99"})

      assert {:error, changeset} = Timeline.create_change_set(brain, %{change_set_id: "99"})
      assert changeset.errors[:change_set_id]
    end

    test "list_for_display preloads the ChangeSet body", %{brain: brain} do
      {:ok, _} = Timeline.create_change_set(brain, %{change_set_id: "7", thread_id: "main"})

      [event] =
        Timeline.list_for_display(brain, thread: "main")
        |> Enum.filter(&(&1.event_type == :change_set))

      assert %ChangeSet{change_set_id: "7"} = event.body
    end
  end

  # ── create_credit_alert/2 + create_agent_lifecycle/2 ───────────

  describe "create_credit_alert/2" do
    test "creates an :open alert with a level", %{brain: brain} do
      assert {:ok, event} =
               Timeline.create_credit_alert(brain, %{
                 level: :nudge,
                 credit_balance_at_event: 1200
               })

      assert event.event_type == :credit_alert
      assert event.actor_kind == :system
      assert %CreditAlert{} = event.body
      assert event.body.level == :nudge
      assert event.body.state == :open
      assert event.body.credit_balance_at_event == 1200
    end
  end

  describe "create_agent_lifecycle/2" do
    test "creates a kind-only lifecycle row", %{brain: brain} do
      assert {:ok, event} =
               Timeline.create_agent_lifecycle(brain, %{kind: :upgraded, to_version: "v0.4.2"})

      assert event.event_type == :agent_lifecycle
      assert event.actor_kind == :system
      assert %AgentLifecycle{} = event.body
      assert event.body.kind == :upgraded
      assert event.body.to_version == "v0.4.2"
    end
  end

  # ── list_for_display/2 ──────────────────────────────────────────

  describe "list_for_display/2" do
    test "returns events chronologically asc with bodies preloaded", %{user: user, brain: brain} do
      {:ok, msg1} =
        Timeline.create_text_message(brain, %{
          actor_kind: :user,
          actor_user_id: user.id,
          content: "hi"
        })

      {:ok, msg2} =
        Timeline.create_text_message(brain, %{actor_kind: :agent, content: "back at ya"})

      events = Timeline.list_for_display(brain)

      assert length(events) == 2
      assert Enum.map(events, & &1.id) == [msg1.id, msg2.id]
      assert Enum.at(events, 0).body.content == "hi"
      assert Enum.at(events, 1).body.content == "back at ya"
    end

    test ":thread option filters to one thread", %{brain: brain} do
      {:ok, _a} =
        Timeline.create_text_message(brain, %{
          actor_kind: :agent,
          content: "in a",
          thread_id: "a"
        })

      {:ok, _b} =
        Timeline.create_text_message(brain, %{
          actor_kind: :agent,
          content: "in b",
          thread_id: "b"
        })

      assert [event] = Timeline.list_for_display(brain, thread: "a")
      assert event.body.content == "in a"
    end

    test "preloads bodies of mixed event types in one query per type", %{
      user: user,
      brain: brain
    } do
      {:ok, _msg} =
        Timeline.create_text_message(brain, %{
          actor_kind: :user,
          actor_user_id: user.id,
          content: "ask"
        })

      {:ok, _approval} =
        Timeline.create_approval(brain, %{
          action_id: "ex-mixed",
          prompt: "do?",
          expires_at: DateTime.add(DateTime.utc_now(), 1800, :second)
        })

      {:ok, _alert} = Timeline.create_credit_alert(brain, %{level: :nudge})
      {:ok, _life} = Timeline.create_agent_lifecycle(brain, %{kind: :provisioned})

      events = Timeline.list_for_display(brain)
      assert length(events) == 4

      bodies_by_type = Map.new(events, fn e -> {e.event_type, e.body} end)
      assert %TextMessage{} = bodies_by_type[:text_message]
      assert %Approval{} = bodies_by_type[:approval]
      assert %CreditAlert{} = bodies_by_type[:credit_alert]
      assert %AgentLifecycle{} = bodies_by_type[:agent_lifecycle]
    end

    test ":limit returns the most-recent N events, oldest-first", %{user: user, brain: brain} do
      events =
        for i <- 1..5 do
          {:ok, ev} =
            Timeline.create_text_message(brain, %{
              actor_kind: :user,
              actor_user_id: user.id,
              content: "msg #{i}"
            })

          ev
        end

      page = Timeline.list_for_display(brain, limit: 3)

      assert Enum.map(page, & &1.id) == events |> Enum.take(-3) |> Enum.map(& &1.id)
      assert Enum.map(page, & &1.body.content) == ["msg 3", "msg 4", "msg 5"]
    end

    test ":before_id pages through older events", %{user: user, brain: brain} do
      events =
        for i <- 1..5 do
          {:ok, ev} =
            Timeline.create_text_message(brain, %{
              actor_kind: :user,
              actor_user_id: user.id,
              content: "msg #{i}"
            })

          ev
        end

      [_e1, _e2, e3, _e4, _e5] = events

      older = Timeline.list_for_display(brain, limit: 10, before_id: e3.id)

      assert Enum.map(older, & &1.body.content) == ["msg 1", "msg 2"]
    end

    test ":before_id returns [] at the head of history", %{user: user, brain: brain} do
      {:ok, oldest} =
        Timeline.create_text_message(brain, %{
          actor_kind: :user,
          actor_user_id: user.id,
          content: "only"
        })

      assert [] = Timeline.list_for_display(brain, before_id: oldest.id)
    end
  end

  # ── context_for_turn/2 ──────────────────────────────────────────

  describe "context_for_turn/2" do
    test "includes only :text_message events with :user / :agent actor", %{
      user: user,
      brain: brain
    } do
      {:ok, msg} =
        Timeline.create_text_message(brain, %{
          actor_kind: :user,
          actor_user_id: user.id,
          content: "ask"
        })

      {:ok, _approval} =
        Timeline.create_approval(brain, %{
          action_id: "ex-ctx",
          prompt: "do?",
          expires_at: DateTime.add(DateTime.utc_now(), 1800, :second)
        })

      {:ok, _alert} = Timeline.create_credit_alert(brain, %{level: :nudge})
      {:ok, _life} = Timeline.create_agent_lifecycle(brain, %{kind: :provisioned})

      events = Timeline.context_for_turn(brain)
      assert [event] = events
      assert event.id == msg.id
      assert event.event_type == :text_message
    end

    test ":window caps result count", %{user: user, brain: brain} do
      for n <- 1..5 do
        {:ok, _} =
          Timeline.create_text_message(brain, %{
            actor_kind: :user,
            actor_user_id: user.id,
            content: "msg #{n}"
          })
      end

      assert length(Timeline.context_for_turn(brain, window: 3)) == 3
    end
  end

  # ── Soft-delete + parent linkage ───────────────────────────────

  describe "soft delete + threading" do
    test "list_for_display/2 excludes rows with deleted_at set", %{user: user, brain: brain} do
      {:ok, kept} =
        Timeline.create_text_message(brain, %{
          actor_kind: :user,
          actor_user_id: user.id,
          content: "keep"
        })

      {:ok, gone} =
        Timeline.create_text_message(brain, %{
          actor_kind: :user,
          actor_user_id: user.id,
          content: "delete me"
        })

      Repo.update_all(
        from(e in Event, where: e.id == ^gone.id),
        set: [deleted_at: DateTime.utc_now()]
      )

      assert [event] = Timeline.list_for_display(brain)
      assert event.id == kept.id
    end

    test "context_for_turn/2 also excludes deleted rows", %{user: user, brain: brain} do
      {:ok, kept} =
        Timeline.create_text_message(brain, %{
          actor_kind: :user,
          actor_user_id: user.id,
          content: "keep"
        })

      {:ok, gone} =
        Timeline.create_text_message(brain, %{
          actor_kind: :user,
          actor_user_id: user.id,
          content: "gone"
        })

      Repo.update_all(
        from(e in Event, where: e.id == ^gone.id),
        set: [deleted_at: DateTime.utc_now()]
      )

      assert [event] = Timeline.context_for_turn(brain)
      assert event.id == kept.id
    end

    test "parent_event_id round-trips", %{user: user, brain: brain} do
      {:ok, parent} =
        Timeline.create_text_message(brain, %{
          actor_kind: :user,
          actor_user_id: user.id,
          content: "ask"
        })

      {:ok, child} =
        Timeline.create_text_message(brain, %{
          actor_kind: :agent,
          content: "answer",
          parent_event_id: parent.id
        })

      assert child.parent_event_id == parent.id
    end
  end

  # ── Empty-brain edge cases ─────────────────────────────────────

  describe "empty brain" do
    test "list_for_display/2 returns [] when nothing happened", %{brain: brain} do
      assert [] = Timeline.list_for_display(brain)
    end

    test "context_for_turn/2 returns [] when nothing happened", %{brain: brain} do
      assert [] = Timeline.context_for_turn(brain)
    end
  end

  # ── Persistence sanity ──────────────────────────────────────────

  test "shell + body insert atomically", %{user: user, brain: brain} do
    {:ok, event} =
      Timeline.create_text_message(brain, %{
        actor_kind: :user,
        actor_user_id: user.id,
        content: "atomic"
      })

    # Both rows reachable from the DB independently.
    assert %Event{} = Repo.get!(Event, event.id)
    assert %TextMessage{content: "atomic"} = Repo.get!(TextMessage, event.body_id)
  end
end
