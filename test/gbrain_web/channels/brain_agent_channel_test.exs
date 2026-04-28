defmodule GBrainWeb.BrainAgentChannelTest do
  use GBrainWeb.ChannelCase, async: false

  import GBrain.TestHelpers

  alias GBrain.Brains.{AgentPresence, Machine}
  alias GBrain.OpenClaw.Credential
  alias GBrain.Repo
  alias GBrainWeb.BrainAgentSocket

  defp running_machine!(brain) do
    %Machine{brain_id: brain.id, adapter: :docker, status: :running}
    |> Repo.insert!()
  end

  defp insert_credential!(brain, token \\ "tok-#{System.unique_integer([:positive])}") do
    %{brain_id: brain.id, auth_token: token}
    |> Credential.create_changeset()
    |> Repo.insert!()

    token
  end

  defp connect_brain(brain, token) do
    connect(BrainAgentSocket, %{"token" => token, "brain_id" => brain.id})
  end

  describe "BrainAgentSocket.connect/3" do
    test "accepts a valid token + brain_id" do
      brain = brain_fixture(org_fixture())
      token = insert_credential!(brain)

      assert {:ok, socket} = connect_brain(brain, token)
      assert socket.assigns.brain_id == brain.id
    end

    test "rejects when the token doesn't match" do
      brain = brain_fixture(org_fixture())
      _ = insert_credential!(brain, "the-real-token")

      assert :error = connect_brain(brain, "wrong-token")
    end

    test "rejects when the brain has no credential row" do
      brain = brain_fixture(org_fixture())
      assert :error = connect_brain(brain, "anything")
    end

    test "rejects when token is missing" do
      assert :error = connect(BrainAgentSocket, %{"brain_id" => 1})
    end

    test "rejects when brain_id is missing" do
      assert :error = connect(BrainAgentSocket, %{"token" => "x"})
    end

    test "rejects empty token (defends against ''/'' bypass)" do
      brain = brain_fixture(org_fixture())
      _ = insert_credential!(brain, "real-token")
      assert :error = connect_brain(brain, "")
    end

    test "rejects non-positive brain_id" do
      assert :error = connect(BrainAgentSocket, %{"token" => "x", "brain_id" => 0})
      assert :error = connect(BrainAgentSocket, %{"token" => "x", "brain_id" => -1})
    end
  end

  describe "BrainAgentChannel.join/3" do
    setup do
      brain = brain_fixture(org_fixture())
      _machine = running_machine!(brain)
      token = insert_credential!(brain)
      {:ok, socket} = connect_brain(brain, token)
      {:ok, brain: brain, socket: socket, token: token}
    end

    test "joins the canonical agent topic", %{brain: brain, socket: socket} do
      assert {:ok, _, joined_socket} =
               subscribe_and_join(socket, AgentPresence.topic(brain.id), %{})

      assert joined_socket.assigns.brain_id == brain.id
    end

    test "rejects squatting another brain's topic with a valid socket",
         %{socket: socket} do
      # Socket is auth'd for brain.id, but we try to join a different topic.
      other_topic = AgentPresence.topic(socket.assigns.brain_id + 999)

      assert {:error, %{reason: "invalid_topic"}} =
               subscribe_and_join(socket, other_topic, %{})
    end

    test "rejects topics with the wrong shape", %{socket: socket} do
      assert {:error, %{reason: "invalid_topic"}} =
               subscribe_and_join(socket, "brains:#{socket.assigns.brain_id}", %{})

      assert {:error, %{reason: "invalid_topic"}} =
               subscribe_and_join(socket, "brains:#{socket.assigns.brain_id}:machine", %{})
    end
  end

  describe "presence tracking" do
    setup do
      brain = brain_fixture(org_fixture())
      machine = running_machine!(brain)
      token = insert_credential!(brain)
      {:ok, socket} = connect_brain(brain, token)
      {:ok, _, joined} = subscribe_and_join(socket, AgentPresence.topic(brain.id), %{})
      {:ok, brain: brain, machine: machine, socket: joined}
    end

    test "join writes :ok to the cached health columns", %{brain: brain} do
      # The :after_join handle_info runs as part of subscribe_and_join's flush.
      Process.sleep(50)

      machine = Repo.get_by(Machine, brain_id: brain.id)
      assert machine.last_agent_status == :ok
      assert machine.last_agent_at != nil
      assert machine.consecutive_failures == 0
    end

    test "join re-attaches the SessionSubscriber so it survives a mothership deploy" do
      # Regression: without the channel→ensure_attached hook, after a
      # deploy a steady-state running brain would never get its
      # SessionSubscriber back (no broadcast_status fires for it).
      previous = Application.get_env(:gbrain, :openclaw_lifecycle_module)
      Application.put_env(:gbrain, :openclaw_lifecycle_module, GBrain.OpenClaw)

      on_exit(fn ->
        if previous do
          Application.put_env(:gbrain, :openclaw_lifecycle_module, previous)
        else
          Application.delete_env(:gbrain, :openclaw_lifecycle_module)
        end
      end)

      brain = brain_fixture(org_fixture())
      _machine = running_machine!(brain)
      token = insert_credential!(brain)

      assert Registry.lookup(GBrain.OpenClaw.SubscriberRegistry, brain.id) == []

      {:ok, socket} = connect_brain(brain, token)
      {:ok, _, _joined} = subscribe_and_join(socket, AgentPresence.topic(brain.id), %{})

      # after_join → ensure_attached → SessionSubscriber.ensure
      Process.sleep(50)
      assert [{pid, _}] = Registry.lookup(GBrain.OpenClaw.SubscriberRegistry, brain.id)
      assert Process.alive?(pid)

      :ok = GBrain.OpenClaw.SessionSubscriber.terminate(brain)
    end

    test "update_meta computes latency and updates the row", %{brain: brain, socket: socket} do
      sent_at = System.system_time(:millisecond) - 50

      ref =
        push(socket, "update_meta", %{
          "seq" => 1,
          "client_sent_at_ms" => sent_at,
          "last_agent_tick_at" => "2026-04-27T22:51:14Z",
          "gateway_ok" => true
        })

      # Channel doesn't reply to update_meta; just give it a tick to land.
      :timer.sleep(50)
      refute_reply ref, _, _, 0

      machine = Repo.get_by(Machine, brain_id: brain.id)
      assert machine.last_agent_status == :ok
      assert is_integer(machine.last_agent_latency_ms)
      assert machine.last_agent_latency_ms >= 0
    end

    test "gateway_ok=false flips status to :degraded", %{brain: brain, socket: socket} do
      push(socket, "update_meta", %{
        "client_sent_at_ms" => System.system_time(:millisecond),
        "gateway_ok" => false
      })

      :timer.sleep(50)

      machine = Repo.get_by(Machine, brain_id: brain.id)
      assert machine.last_agent_status == :degraded
    end

    test "ignores junk fields in update_meta payload", %{brain: brain, socket: socket} do
      # Sending arbitrary keys must not panic the channel and must
      # not pollute the persisted state.
      push(socket, "update_meta", %{
        "client_sent_at_ms" => System.system_time(:millisecond),
        "gateway_ok" => true,
        "secret_password" => "hunter2",
        "<script>" => "x",
        "evil" => %{"nested" => true}
      })

      :timer.sleep(50)

      machine = Repo.get_by(Machine, brain_id: brain.id)
      assert machine.last_agent_status == :ok
      # Connection still alive — sending another well-formed message works.
      push(socket, "update_meta", %{"gateway_ok" => true})
    end

    test "unknown event types are dropped without crashing", %{socket: socket} do
      push(socket, "wat_is_this", %{"hello" => "world"})
      # Channel should still be alive; a follow-up valid push works.
      push(socket, "update_meta", %{"gateway_ok" => true})
      :timer.sleep(50)
    end
  end
end
