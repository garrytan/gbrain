defmodule GBrain.OpenClaw.EventTranslatorTest do
  use ExUnit.Case, async: true

  alias GBrain.AgentEvent
  alias GBrain.OpenClaw.EventTranslator

  describe "session.tool — common openclaw tool shapes" do
    test "fetch with a URL → 'Fetching <host>'" do
      frame = %{
        "event" => "session.tool",
        "payload" => %{
          "runId" => "r1",
          "tool" => "fetch",
          "args" => %{"url" => "https://taxcolp.ccctcc.us/lookup/?q=foo"}
        }
      }

      assert [%AgentEvent{} = e] = EventTranslator.translate(frame)
      assert e.kind == :tool_call
      assert e.verb == "Fetching taxcolp.ccctcc.us"
      assert e.run_id == "r1"
      assert e.meta["tool"] == "fetch"
    end

    test "read with a long path → 'Reading <last-two-segments>'" do
      frame = %{
        "event" => "session.tool",
        "payload" => %{
          "runId" => "r1",
          "tool" => "read",
          "args" => %{"path" => "/data/.openclaw/workspace/sf-board-meeting-april.html"}
        }
      }

      assert [%AgentEvent{verb: verb}] = EventTranslator.translate(frame)
      assert verb == "Reading workspace/sf-board-meeting-april.html"
    end

    test "search with a query → 'Searching: <query>'" do
      frame = %{
        "event" => "session.tool",
        "payload" => %{
          "runId" => "r1",
          "tool" => "search",
          "args" => %{"query" => "Contra Costa property tax delinquent 2026"}
        }
      }

      assert [%AgentEvent{verb: verb}] = EventTranslator.translate(frame)
      assert verb == "Searching: Contra Costa property tax delinquent 2026"
    end

    test "read with an empty path → falls back to the input, doesn't crash" do
      # Path.join([]) raises — the translator must handle this without
      # taking down the SessionSubscriber for one bad event.
      frame = %{
        "event" => "session.tool",
        "payload" => %{
          "runId" => "r1",
          "tool" => "read",
          "args" => %{"path" => ""}
        }
      }

      assert [%AgentEvent{verb: "Reading "}] = EventTranslator.translate(frame)
    end

    test "unknown tool → 'Using <tool-name>' fallback" do
      frame = %{
        "event" => "session.tool",
        "payload" => %{
          "runId" => "r1",
          "tool" => "some.future.tool",
          "args" => %{}
        }
      }

      assert [%AgentEvent{verb: "Using some.future.tool"}] = EventTranslator.translate(frame)
    end
  end

  describe "session.message — partial assistant text" do
    test "extracts text and trims to a one-line verb" do
      frame = %{
        "event" => "session.message",
        "payload" => %{
          "runId" => "r1",
          "text" => "  Let me think about \n   this carefully  "
        }
      }

      assert [%AgentEvent{kind: :thought, verb: "Let me think about this carefully"}] =
               EventTranslator.translate(frame)
    end
  end

  describe "fallback for unrecognized event kinds" do
    test "emits an :other event with verb 'Working…' so the trail still ticks" do
      frame = %{
        "event" => "session.something_new",
        "payload" => %{"runId" => "r1", "details" => "mystery"}
      }

      assert [%AgentEvent{kind: :other, verb: "Working…"} = e] = EventTranslator.translate(frame)
      assert e.meta["openclaw_event"] == "session.something_new"
    end

    test "frames without an event field translate to []" do
      assert EventTranslator.translate(%{"type" => "res", "id" => "abc"}) == []
    end
  end

  describe "run_id resolution" do
    test "prefers payload.runId over a passed-in fallback" do
      frame = %{
        "event" => "session.tool",
        "payload" => %{"runId" => "from-payload", "tool" => "fetch", "args" => %{}}
      }

      assert [%AgentEvent{run_id: "from-payload"}] =
               EventTranslator.translate(frame, "from-arg")
    end

    test "falls back to the passed-in run_id when payload has none" do
      frame = %{
        "event" => "session.tool",
        "payload" => %{"tool" => "fetch", "args" => %{}}
      }

      assert [%AgentEvent{run_id: "from-arg"}] = EventTranslator.translate(frame, "from-arg")
    end
  end
end
