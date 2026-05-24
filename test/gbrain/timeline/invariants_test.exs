defmodule GBrain.Timeline.InvariantsTest do
  @moduledoc """
  Pins the recipe in `docs/harness-control.md`. Adding a new event
  type that skips any step in the checklist trips one of these.

  These tests are intentionally generic — they walk
  `Event.event_types/0` and assert that each pipeline step has a
  matching implementation. Add a new event_type and any forgotten
  step (body dispatcher, renderer, boundary export) becomes a red CI.
  """

  use GBrain.DataCase, async: true

  import Phoenix.LiveViewTest

  alias GBrain.Timeline
  alias GBrain.Timeline.Event
  alias GBrainWeb.Workspace.TimelineComponents

  setup_all do
    # We don't write to the DB here — every assertion is structural.
    :ok
  end

  describe "Event.event_types/0 ↔ Timeline.body_module/1" do
    test "every event_type has a body_module clause" do
      for type <- Event.event_types() do
        body_module = Timeline.body_module(type)
        assert is_atom(body_module), "no body_module clause for #{inspect(type)}"

        assert function_exported?(body_module, :__schema__, 1),
               "#{inspect(body_module)} doesn't look like an Ecto schema"
      end
    end
  end

  describe "Event.event_types/0 ↔ TimelineComponents.timeline_event/1" do
    test "every event_type renders without raising FunctionClauseError" do
      harness = %GBrain.Harnesses.Harness{id: 0, name: "Inv Test"}

      for type <- Event.event_types() do
        event = synthetic_event(type, harness)

        rendered =
          try do
            render_component(&TimelineComponents.timeline_event/1, %{
              event: event,
              harness: harness
            })
          rescue
            e -> Exception.format(:error, e, __STACKTRACE__)
          end

        refute rendered =~ "FunctionClauseError",
               "no TimelineComponents.timeline_event/1 clause for #{inspect(type)}"
      end
    end
  end

  describe "Event.event_types/0 ↔ boundary exports" do
    # Boundary's compile-time check enforces that every cross-boundary
    # reference is to an exported module — `mix compile
    # --warnings-as-errors` (gates CI) catches a missing export. We
    # belt-and-suspenders here by reading the manifest of expected
    # exports from `lib/gbrain.ex` source and asserting each body
    # module is in there.
    test "every body module is listed in lib/gbrain.ex exports" do
      source = File.read!("lib/gbrain.ex")

      for type <- Event.event_types() do
        body_module = Timeline.body_module(type)

        # Module is referenced like `Timeline.TextMessage,` — match
        # the short form Phoenix conventions use inside `use Boundary`.
        short_name =
          body_module
          |> Module.split()
          |> Enum.drop(1)
          |> Enum.join(".")

        assert source =~ short_name <> ",",
               "#{inspect(body_module)} (for #{inspect(type)}) " <>
                 "is not listed in lib/gbrain.ex exports"
      end
    end
  end

  # ── Helpers ─────────────────────────────────────────────────────

  defp synthetic_event(type, harness) do
    %Event{
      id: 1,
      harness_id: harness.id,
      actor_kind: synthetic_actor_kind(type),
      event_type: type,
      thread_id: "test",
      body_id: 1,
      occurred_at: DateTime.utc_now(),
      inserted_at: DateTime.utc_now(),
      updated_at: DateTime.utc_now(),
      body: synthetic_body(type)
    }
  end

  defp synthetic_actor_kind(:text_message), do: :agent
  defp synthetic_actor_kind(_), do: :system

  defp synthetic_body(:text_message),
    do: %GBrain.Timeline.TextMessage{
      content: "hi",
      completed_at: DateTime.utc_now()
    }

  defp synthetic_body(:approval),
    do: %GBrain.Timeline.Approval{
      action_id: "appr_inv",
      prompt: "approve?",
      state: :pending,
      expires_at: DateTime.add(DateTime.utc_now(), 1800, :second)
    }

  defp synthetic_body(:credit_alert),
    do: %GBrain.Timeline.CreditAlert{level: :nudge, state: :open}

  defp synthetic_body(:agent_lifecycle),
    do: %GBrain.Timeline.AgentLifecycle{kind: :provisioned}

  defp synthetic_body(:change_set),
    do: %GBrain.Timeline.ChangeSet{change_set_id: "1", summary: "test"}
end
