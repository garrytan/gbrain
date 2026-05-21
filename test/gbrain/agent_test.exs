defmodule GBrain.AgentTest do
  @moduledoc """
  Pins the GBrain.Agent facade + the Fake adapter's scripting +
  resolution behaviour. Production OpenClaw adapter lands in a
  later commit; the contract this test pins is what that adapter
  has to implement.
  """

  use GBrain.DataCase, async: true

  import GBrain.TestHelpers

  alias GBrain.Agent
  alias GBrain.Agents.Fake

  setup do
    brain = harness_fixture(org_fixture())

    Phoenix.PubSub.subscribe(GBrain.PubSub, Agent.brain_topic(brain))

    on_exit(fn -> Fake.clear_script() end)

    %{brain: brain}
  end

  describe "start_turn/2 + Fake scripting" do
    test "emits scripted events tagged with the returned turn_ref", %{brain: brain} do
      Fake.set_script([
        {:turn_token, %{chunk: "Hi "}},
        {:turn_token, %{chunk: "there"}},
        {:turn_done, %{final_text: "Hi there"}}
      ])

      assert {:ok, ref} = Agent.start_turn(brain, sample_context())

      assert_receive {:turn_token, ^ref, %{chunk: "Hi "}}
      assert_receive {:turn_token, ^ref, %{chunk: "there"}}
      assert_receive {:turn_done, ^ref, %{final_text: "Hi there"}}
    end

    test "different turns get distinct refs", %{brain: brain} do
      Fake.set_script([{:turn_done, %{final_text: "ok"}}])
      {:ok, ref1} = Agent.start_turn(brain, sample_context())

      Fake.set_script([{:turn_done, %{final_text: "ok"}}])
      {:ok, ref2} = Agent.start_turn(brain, sample_context())

      refute ref1 == ref2
    end

    test "empty script returns ok-ref with no events", %{brain: brain} do
      assert {:ok, _ref} = Agent.start_turn(brain, sample_context())
      refute_receive _, 50
    end

    test "multiple set_script calls — last one wins", %{brain: brain} do
      Fake.set_script([{:turn_done, %{final_text: "first"}}])
      Fake.set_script([{:turn_done, %{final_text: "second"}}])

      assert {:ok, ref} = Agent.start_turn(brain, sample_context())
      assert_receive {:turn_done, ^ref, %{final_text: "second"}}
      refute_receive {:turn_done, _ref, %{final_text: "first"}}, 50
    end
  end

  describe "resolve_action/3" do
    test "broadcasts an :action_resolved event on the brain topic", %{brain: brain} do
      assert :ok = Agent.resolve_action(brain, "exec-abc", :approve)
      assert_receive {:action_resolved, "exec-abc", :approve}
    end

    test "passes the choice value verbatim (arbitrary terms)", %{brain: brain} do
      Agent.resolve_action(brain, "poll-1", %{vote: "Yes"})
      assert_receive {:action_resolved, "poll-1", %{vote: "Yes"}}
    end
  end

  describe "health/1 + cancel_turn/2" do
    test "Fake reports :healthy by default", %{brain: brain} do
      assert Agent.health(brain) == :healthy
    end

    test "cancel_turn/2 always returns :ok (best-effort)", %{brain: brain} do
      assert Agent.cancel_turn(brain, "any-ref") == :ok
    end
  end

  describe "brain_topic/1" do
    test "is per-brain", %{brain: brain} do
      assert Agent.brain_topic(brain) == "brain:#{brain.id}:agent"
    end
  end

  # ── Helpers ─────────────────────────────────────────────────────

  defp sample_context do
    %{
      system_prompt: "You are a helpful brain.",
      history: [],
      brain_name: "Test Brain",
      thread_id: "main"
    }
  end
end
