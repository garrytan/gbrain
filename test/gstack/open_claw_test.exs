defmodule GStack.OpenClawTest do
  use GStack.DataCase, async: false

  import GStack.TestHelpers

  alias GStack.Brains.Machine
  alias GStack.OpenClaw
  alias GStack.OpenClaw.Message
  alias GStack.Repo

  # Test adapter whose exec/2 reads a counter Agent and decides whether to fail
  # or succeed. Used by the retry test below.
  defmodule FlakyAdapter do
    def install(counter), do: Process.put(:flaky_counter, counter)

    def exec(_id, _cmd) do
      ctr = Process.get(:flaky_counter) || raise "counter not installed"
      n = Agent.get_and_update(ctr, &{&1 + 1, &1 + 1})
      if n == 1, do: {:error, :gateway_starting}, else: {:ok, "second-time-success\n"}
    end
  end

  defp running_machine!(brain, attrs \\ []) do
    attrs =
      Keyword.merge(
        [adapter: :docker, status: :running, external_id: "gbrain-b#{brain.id}"],
        attrs
      )

    %Machine{
      brain_id: brain.id,
      adapter: attrs[:adapter],
      status: attrs[:status],
      external_id: attrs[:external_id]
    }
    |> Repo.insert!()
  end

  describe "pending?/1 (refresh-resilient thinking indicator)" do
    test "is false before anything is sent" do
      brain = brain_fixture(org_fixture())
      refute OpenClaw.pending?(brain)
    end

    test "flips to true while the assistant task is in flight, then back to false" do
      user = user_fixture()
      brain = brain_fixture(org_fixture(creator: user))
      _ = running_machine!(brain)

      :ok = GStack.Brains.subscribe(brain)

      # Trigger the async assistant call. The Stub adapter has no agent
      # bound in this process, so the task will quickly fail and clear
      # the pending flag in its `after` block.
      assert {:ok, _msg} = OpenClaw.send_message(brain, user, "ping")

      # The mark_pending happens synchronously inside send_message before
      # the task is spawned, so this should observe the true state at
      # least briefly. Wait for the pending->false broadcast which fires
      # from the spawned task's `after` block.
      assert_receive {:brain_event, :pending, true}, 500
      assert_receive {:brain_event, :pending, false}, 1500

      refute OpenClaw.pending?(brain)
    end
  end

  describe "system_message/2" do
    test "inserts a :system message and broadcasts it on the brain topic" do
      brain = brain_fixture(org_fixture())
      :ok = GStack.Brains.subscribe(brain)

      assert {:ok, %Message{role: :system, content: "Brain reset by Brad"}} =
               OpenClaw.system_message(brain, "Brain reset by Brad")

      assert_receive {:brain_event, :message, %Message{role: :system}}, 500
    end
  end

  describe "send_message/3" do
    test "rejects empty content" do
      user = user_fixture()
      brain = brain_fixture(org_fixture(creator: user))
      _ = running_machine!(brain)

      assert {:error, :empty} = OpenClaw.send_message(brain, user, "   ")
      assert Repo.aggregate(Message, :count, :id) == 0
    end

    test "rejects when the brain has no machine" do
      user = user_fixture()
      brain = brain_fixture(org_fixture(creator: user))

      assert {:error, :no_machine} = OpenClaw.send_message(brain, user, "hi")
    end

    test "rejects when the machine has no external_id (pre-backfill)" do
      user = user_fixture()
      brain = brain_fixture(org_fixture(creator: user))
      _ = running_machine!(brain, external_id: nil)

      assert {:error, :no_machine} = OpenClaw.send_message(brain, user, "hi")
    end

    test "persists the user message and broadcasts it on the brain topic" do
      user = user_fixture(name: "Brad")
      brain = brain_fixture(org_fixture(creator: user))
      _ = running_machine!(brain)

      :ok = GStack.Brains.subscribe(brain)

      assert {:ok, %Message{role: :user, content: "Hello"}} =
               OpenClaw.send_message(brain, user, "Hello")

      assert_receive {:brain_event, :message, %Message{role: :user, content: "Hello"}}, 500
    end
  end

  describe "chat/3" do
    setup do
      {:ok, agent} = GStack.Infra.Adapters.Stub.start_link()
      {:ok, agent: agent}
    end

    test "execs the openclaw agent CLI inside the machine and returns the trimmed reply",
         %{agent: agent} do
      brain = brain_fixture(org_fixture())
      _ = running_machine!(brain)

      GStack.Infra.Adapters.Stub.with_agent(agent, fn ->
        # Stub.exec returns "" by default for unknown commands; smoke-test the path
        assert {:ok, ""} = OpenClaw.chat(brain, "what's up?")
      end)

      assert [{:exec, machine_id, argv}] =
               GStack.Infra.Adapters.Stub.calls(agent)

      assert machine_id == "gbrain-b#{brain.id}"
      assert "openclaw" in argv
      assert "agent" in argv
      assert "--session-id" in argv
      assert OpenClaw.session_id(brain) in argv
      assert "-m" in argv
      assert "what's up?" in argv
    end

    test "retries once on transient adapter errors" do
      brain = brain_fixture(org_fixture())
      _ = running_machine!(brain)

      {:ok, ctr} = Agent.start_link(fn -> 0 end)
      FlakyAdapter.install(ctr)

      sleeps = self()

      assert {:ok, "second-time-success"} =
               OpenClaw.chat(brain, "msg",
                 adapter: FlakyAdapter,
                 retry_backoff_ms: 0,
                 sleep: fn _ -> send(sleeps, :slept) end
               )

      assert_receive :slept
      assert Agent.get(ctr, & &1) == 2
    end
  end
end
