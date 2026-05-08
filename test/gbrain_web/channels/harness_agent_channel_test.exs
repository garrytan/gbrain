defmodule GBrainWeb.HarnessAgentChannelTest do
  use GBrainWeb.ChannelCase, async: false

  import GBrain.TestHelpers

  alias GBrain.Harnesses.{AgentPresence, Machine}
  alias GBrain.OpenClaw.Credential
  alias GBrain.Repo
  alias GBrainWeb.HarnessAgentSocket

  defp running_machine!(harness) do
    %Machine{harness_id: harness.id, adapter: :docker, status: :running}
    |> Repo.insert!()
  end

  defp insert_credential!(harness, token \\ "tok-#{System.unique_integer([:positive])}") do
    %{harness_id: harness.id, auth_token: token}
    |> Credential.create_changeset()
    |> Repo.insert!()

    token
  end

  defp connect_harness(harness, token) do
    connect(HarnessAgentSocket, %{"token" => token, "harness_id" => harness.id})
  end

  describe "HarnessAgentSocket.connect/3" do
    test "accepts a valid token + harness_id" do
      harness = harness_fixture(org_fixture())
      token = insert_credential!(harness)

      assert {:ok, socket} = connect_harness(harness, token)
      assert socket.assigns.harness_id == harness.id
    end

    test "rejects when the token doesn't match" do
      harness = harness_fixture(org_fixture())
      _ = insert_credential!(harness, "the-real-token")

      assert :error = connect_harness(harness, "wrong-token")
    end

    test "rejects when the brain has no credential row" do
      harness = harness_fixture(org_fixture())
      assert :error = connect_harness(harness, "anything")
    end

    test "rejects when token is missing" do
      assert :error = connect(HarnessAgentSocket, %{"harness_id" => 1})
    end

    test "rejects when harness_id is missing" do
      assert :error = connect(HarnessAgentSocket, %{"token" => "x"})
    end

    test "rejects empty token (defends against ''/'' bypass)" do
      harness = harness_fixture(org_fixture())
      _ = insert_credential!(harness, "real-token")
      assert :error = connect_harness(harness, "")
    end

    test "rejects non-positive harness_id" do
      assert :error = connect(HarnessAgentSocket, %{"token" => "x", "harness_id" => 0})
      assert :error = connect(HarnessAgentSocket, %{"token" => "x", "harness_id" => -1})
    end
  end

  describe "HarnessAgentChannel.join/3" do
    setup do
      harness = harness_fixture(org_fixture())
      _machine = running_machine!(harness)
      token = insert_credential!(harness)
      {:ok, socket} = connect_harness(harness, token)
      {:ok, harness: harness, socket: socket, token: token}
    end

    test "joins the canonical agent topic", %{harness: harness, socket: socket} do
      assert {:ok, _, joined_socket} =
               subscribe_and_join(socket, AgentPresence.topic(harness.id), %{})

      assert joined_socket.assigns.harness_id == harness.id
    end

    test "rejects squatting another brain's topic with a valid socket",
         %{socket: socket} do
      # Socket is auth'd for harness.id, but we try to join a different topic.
      other_topic = AgentPresence.topic(socket.assigns.harness_id + 999)

      assert {:error, %{reason: "invalid_topic"}} =
               subscribe_and_join(socket, other_topic, %{})
    end

    test "rejects topics with the wrong shape", %{socket: socket} do
      assert {:error, %{reason: "invalid_topic"}} =
               subscribe_and_join(socket, "harnesses:#{socket.assigns.harness_id}", %{})

      assert {:error, %{reason: "invalid_topic"}} =
               subscribe_and_join(socket, "harnesses:#{socket.assigns.harness_id}:machine", %{})
    end
  end

  describe "presence tracking" do
    setup do
      harness = harness_fixture(org_fixture())
      machine = running_machine!(harness)
      token = insert_credential!(harness)
      {:ok, socket} = connect_harness(harness, token)
      {:ok, _, joined} = subscribe_and_join(socket, AgentPresence.topic(harness.id), %{})
      {:ok, harness: harness, machine: machine, socket: joined}
    end

    test "join writes :ok to the cached health columns", %{harness: harness} do
      # The :after_join handle_info runs as part of subscribe_and_join's flush.
      Process.sleep(50)

      machine = Repo.get_by(Machine, harness_id: harness.id)
      assert machine.last_agent_status == :ok
      assert machine.last_agent_at != nil
      assert machine.consecutive_failures == 0
    end

    test "join leaves a healthy :running row at :running (no spurious transition)",
         %{harness: harness} do
      Process.sleep(50)
      machine = Repo.get_by(Machine, harness_id: harness.id)
      assert machine.status == :running
    end

    test "update_meta computes latency and updates the row", %{harness: harness, socket: socket} do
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

      machine = Repo.get_by(Machine, harness_id: harness.id)
      assert machine.last_agent_status == :ok
      assert is_integer(machine.last_agent_latency_ms)
      assert machine.last_agent_latency_ms >= 0
    end

    test "gateway_ok=false flips status to :degraded", %{harness: harness, socket: socket} do
      push(socket, "update_meta", %{
        "client_sent_at_ms" => System.system_time(:millisecond),
        "gateway_ok" => false
      })

      :timer.sleep(50)

      machine = Repo.get_by(Machine, harness_id: harness.id)
      assert machine.last_agent_status == :degraded
    end

    test "ignores junk fields in update_meta payload", %{harness: harness, socket: socket} do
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

      machine = Repo.get_by(Machine, harness_id: harness.id)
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

  describe "presence tracking — auto-recover from :degraded" do
    test "join flips a :degraded machine row back to :running" do
      harness = harness_fixture(org_fixture())

      _machine =
        %Machine{harness_id: harness.id, adapter: :docker, status: :degraded}
        |> Repo.insert!()

      token = insert_credential!(harness)
      {:ok, socket} = connect_harness(harness, token)

      # Pre-join the machine is :degraded — the chat UI bouncer would
      # hide the composer here. The fix is that successful presence
      # rejoin is proof the brain is alive, so the lifecycle row should
      # auto-advance.
      assert Repo.get_by(Machine, harness_id: harness.id).status == :degraded

      {:ok, _, _joined} = subscribe_and_join(socket, AgentPresence.topic(harness.id), %{})
      Process.sleep(50)

      assert Repo.get_by(Machine, harness_id: harness.id).status == :running
    end

    test "a healthy heartbeat (gateway_ok=true) flips :degraded → :running",
         %{} = _ctx do
      # Reproduces the staging scenario: recover_runtime's post-flow
      # marked the row :degraded after the brain itself came back up
      # cleanly. The agent stays connected and keeps heartbeating;
      # after_join only fires once and is already past, so heartbeats
      # need to self-heal too.
      harness = harness_fixture(org_fixture())

      # Start :running so the join doesn't do the recovery for us —
      # we want to test the heartbeat path specifically.
      _machine =
        %Machine{harness_id: harness.id, adapter: :docker, status: :running}
        |> Repo.insert!()

      token = insert_credential!(harness)
      {:ok, socket} = connect_harness(harness, token)
      {:ok, _, joined} = subscribe_and_join(socket, AgentPresence.topic(harness.id), %{})

      # Simulate the recover-runtime cosmetic regression: something
      # else flips the row to :degraded WHILE the brain stays
      # connected. (Production source: `do_recreate`'s ensure_paired
      # retry timing out post-success.)
      {:ok, _} =
        GBrain.Harnesses.Lifecycle.mark_degraded(harness,
          source: :brains,
          reason: "simulated post-recovery cosmetic"
        )

      assert Repo.get_by(Machine, harness_id: harness.id).status == :degraded

      push(joined, "update_meta", %{
        "client_sent_at_ms" => System.system_time(:millisecond),
        "gateway_ok" => true
      })

      Process.sleep(100)

      assert Repo.get_by(Machine, harness_id: harness.id).status == :running
    end

    test "an unhealthy heartbeat (gateway_ok=false) does NOT lift :degraded" do
      harness = harness_fixture(org_fixture())

      _machine =
        %Machine{harness_id: harness.id, adapter: :docker, status: :degraded}
        |> Repo.insert!()

      token = insert_credential!(harness)
      {:ok, socket} = connect_harness(harness, token)

      # Skip the after_join auto-recover by sending the meta push
      # via a separate join (the topic is the same; we'll just push
      # immediately after join). after_join WILL fire and recover
      # first — so for this test we explicitly re-mark :degraded then
      # push gateway_ok=false.
      {:ok, _, joined} = subscribe_and_join(socket, AgentPresence.topic(harness.id), %{})
      Process.sleep(50)
      assert Repo.get_by(Machine, harness_id: harness.id).status == :running

      {:ok, _} =
        GBrain.Harnesses.Lifecycle.mark_degraded(harness,
          source: :brains,
          reason: "test: simulated brain-side trouble"
        )

      push(joined, "update_meta", %{
        "client_sent_at_ms" => System.system_time(:millisecond),
        "gateway_ok" => false
      })

      Process.sleep(100)

      # A heartbeat that says "I'm not OK" must not auto-recover. The
      # row stays :degraded until the brain reports healthy.
      assert Repo.get_by(Machine, harness_id: harness.id).status == :degraded
    end
  end
end
