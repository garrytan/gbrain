defmodule GBrain.OpenClaw.SessionSubscriberTest do
  use GBrain.DataCase, async: false

  import GBrain.TestHelpers

  alias GBrain.AgentEvent
  alias GBrain.Brains
  alias GBrain.OpenClaw.{Message, SessionSubscriber}

  describe "ensure/1 + terminate/1 (registry round-trip)" do
    test "starts a subscriber for a brain and finds it again on a second ensure" do
      brain = brain_fixture(org_fixture())

      assert {:ok, pid1} = SessionSubscriber.ensure(brain)
      assert is_pid(pid1)
      assert Process.alive?(pid1)

      assert {:ok, ^pid1} = SessionSubscriber.ensure(brain)

      assert :ok = SessionSubscriber.terminate(brain)
      # Give DynamicSupervisor a moment to tear it down.
      Process.sleep(20)
      refute Process.alive?(pid1)
    end

    test "terminate is a no-op for a brain that has no subscriber" do
      brain = brain_fixture(org_fixture())
      assert :ok = SessionSubscriber.terminate(brain)
    end
  end

  describe "event handling — what the subscriber does on a gateway frame" do
    test "translates a session.tool frame and records an :agent_event row" do
      brain = brain_fixture(org_fixture())
      :ok = Brains.subscribe(brain)
      {:ok, pid} = SessionSubscriber.ensure(brain)

      frame = %{
        "type" => "event",
        "event" => "session.tool",
        "payload" => %{
          "runId" => "run-123",
          "tool" => "fetch",
          "args" => %{"url" => "https://taxcolp.ccctcc.us/lookup/"}
        }
      }

      send(pid, {:gateway_event, frame})

      assert_receive {:brain_event, :message, %Message{role: :agent_event} = msg}, 500
      assert msg.run_id == "run-123"
      assert msg.content == "Fetching taxcolp.ccctcc.us"
      assert msg.meta["kind"] == "tool_call"
      assert msg.meta["tool"] == "fetch"

      :ok = SessionSubscriber.terminate(brain)
    end

    test "events from a new run override the carry-over from a previous run" do
      # Regression: state.run_id used to be sticky once set. A new run's
      # events would all be attributed to the FIRST run we ever saw.
      brain = brain_fixture(org_fixture())
      :ok = Brains.subscribe(brain)
      {:ok, pid} = SessionSubscriber.ensure(brain)

      send(pid, {:gateway_event, tool_frame("R1", "fetch", %{"url" => "https://a.example"})})
      assert_receive {:brain_event, :message, %Message{run_id: "R1"}}, 500

      # Mid-run event without a runId — should carry over from R1.
      send(pid, {:gateway_event, tool_frame(nil, "fetch", %{"url" => "https://b.example"})})
      assert_receive {:brain_event, :message, %Message{run_id: "R1"}}, 500

      # New run starts. Event MUST be attributed to R2, not R1.
      send(pid, {:gateway_event, tool_frame("R2", "fetch", %{"url" => "https://c.example"})})
      assert_receive {:brain_event, :message, %Message{run_id: "R2"}}, 500

      # Subsequent nil-runId event now carries over from R2, not R1.
      send(pid, {:gateway_event, tool_frame(nil, "fetch", %{"url" => "https://d.example"})})
      assert_receive {:brain_event, :message, %Message{run_id: "R2"}}, 500

      :ok = SessionSubscriber.terminate(brain)
    end

    test "an unknown event kind is recorded as :other so the activity feed still ticks" do
      brain = brain_fixture(org_fixture())
      :ok = Brains.subscribe(brain)
      {:ok, pid} = SessionSubscriber.ensure(brain)

      frame = %{
        "type" => "event",
        "event" => "session.something_new",
        "payload" => %{"runId" => "run-xyz", "details" => "anything"}
      }

      send(pid, {:gateway_event, frame})

      assert_receive {:brain_event, :message, %Message{role: :agent_event} = msg}, 500
      assert msg.meta["kind"] == "other"
      assert msg.content == "Working…"

      :ok = SessionSubscriber.terminate(brain)
    end
  end

  describe "lifecycle hook — Brains.broadcast_status starts/stops the subscriber" do
    setup do
      # The default test config swaps the lifecycle module to a no-op
      # (most tests don't want subscribers spawning under their
      # sandboxed Ecto checkout). This test specifically exercises the
      # real wire-up; flip back for the duration.
      previous = Application.get_env(:gbrain, :openclaw_lifecycle_module)
      Application.put_env(:gbrain, :openclaw_lifecycle_module, GBrain.OpenClaw)

      on_exit(fn ->
        if previous do
          Application.put_env(:gbrain, :openclaw_lifecycle_module, previous)
        else
          Application.delete_env(:gbrain, :openclaw_lifecycle_module)
        end
      end)

      :ok
    end

    test ":running starts a subscriber, :destroyed terminates it" do
      brain = brain_fixture(org_fixture())

      assert :ok = Brains.broadcast_status(brain, :running)
      assert [{pid, _}] = Registry.lookup(GBrain.OpenClaw.SubscriberRegistry, brain.id)
      assert Process.alive?(pid)

      assert :ok = Brains.broadcast_status(brain, :destroyed)
      Process.sleep(20)
      assert Registry.lookup(GBrain.OpenClaw.SubscriberRegistry, brain.id) == []
    end

    test "intermediate states (:provisioning, :pending) don't start a subscriber" do
      brain = brain_fixture(org_fixture())

      assert :ok = Brains.broadcast_status(brain, :provisioning)
      assert Registry.lookup(GBrain.OpenClaw.SubscriberRegistry, brain.id) == []

      assert :ok = Brains.broadcast_status(brain, :pending)
      assert Registry.lookup(GBrain.OpenClaw.SubscriberRegistry, brain.id) == []
    end
  end

  defp tool_frame(run_id, tool, args) do
    payload =
      %{"tool" => tool, "args" => args}
      |> then(fn p -> if run_id, do: Map.put(p, "runId", run_id), else: p end)

    %{"type" => "event", "event" => "session.tool", "payload" => payload}
  end

  describe "AgentEvent struct (sanity)" do
    test "the public new/1 builder fills in defaults" do
      e = AgentEvent.new(verb: "Reading X")
      assert e.kind == :other
      assert e.verb == "Reading X"
      assert e.meta == %{}
    end
  end
end
