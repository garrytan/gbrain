defmodule GBrain.OpenClawTest do
  use GBrain.DataCase, async: false

  import GBrain.TestHelpers

  alias GBrain.Brains.Machine
  alias GBrain.OpenClaw
  alias GBrain.OpenClaw.Credential
  alias GBrain.OpenClaw.Message
  alias GBrain.Repo

  defp running_machine!(brain, attrs \\ []) do
    attrs =
      Keyword.merge(
        [
          adapter: :docker,
          status: :running,
          external_id: "gbrain-b#{brain.id}",
          endpoint_url: "ws://127.0.0.1:18789"
        ],
        attrs
      )

    %Machine{
      brain_id: brain.id,
      adapter: attrs[:adapter],
      status: attrs[:status],
      external_id: attrs[:external_id],
      endpoint_url: attrs[:endpoint_url]
    }
    |> Repo.insert!()
  end

  defp insert_credential!(brain) do
    %{brain_id: brain.id, auth_token: "tok-test-#{brain.id}"}
    |> Credential.create_changeset()
    |> Repo.insert!()
  end

  defp with_fake_ws(module) do
    prior = Application.get_env(:gbrain, :openclaw_ws_client_module)
    Application.put_env(:gbrain, :openclaw_ws_client_module, module)
    on_exit(fn -> Application.put_env(:gbrain, :openclaw_ws_client_module, prior) end)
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

      :ok = GBrain.Brains.subscribe(brain)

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
      :ok = GBrain.Brains.subscribe(brain)

      assert {:ok, %Message{role: :system, content: "Brain reset by Brad"}} =
               OpenClaw.system_message(brain, "Brain reset by Brad")

      assert_receive {:brain_event, :message, %Message{role: :system}}, 500
    end
  end

  describe "record_agent_event/2" do
    alias GBrain.AgentEvent

    test "inserts an :agent_event row, stores verb + kind + meta, broadcasts" do
      brain = brain_fixture(org_fixture())
      :ok = GBrain.Brains.subscribe(brain)

      event = %AgentEvent{
        run_id: "run-abc",
        kind: :tool_call,
        verb: "Reading taxcolp.ccctcc.us",
        meta: %{"tool" => "fetch", "url" => "https://taxcolp.ccctcc.us/lookup/"}
      }

      assert {:ok, %Message{} = msg} = OpenClaw.record_agent_event(brain, event)
      assert msg.role == :agent_event
      assert msg.content == "Reading taxcolp.ccctcc.us"
      assert msg.run_id == "run-abc"
      assert msg.meta["kind"] == "tool_call"
      assert msg.meta["tool"] == "fetch"

      assert_receive {:brain_event, :message, %Message{role: :agent_event}}, 500
    end

    test "Brains.record_agent_event/2 dispatches to OpenClaw for an :openclaw brain" do
      brain = brain_fixture(org_fixture())
      :ok = GBrain.Brains.subscribe(brain)

      event = %AgentEvent{kind: :status, verb: "Working…"}

      assert {:ok, %Message{role: :agent_event, content: "Working…"}} =
               GBrain.Brains.record_agent_event(brain, event)

      assert_receive {:brain_event, :message, %Message{role: :agent_event}}, 500
    end

    test "list_messages/2 returns :agent_event rows in order alongside other roles" do
      user = user_fixture()
      brain = brain_fixture(org_fixture(creator: user))
      _machine = running_machine!(brain)

      {:ok, _user_msg} = OpenClaw.send_message(brain, user, "ping")

      {:ok, _evt} =
        OpenClaw.record_agent_event(brain, %AgentEvent{
          run_id: "r1",
          kind: :tool_call,
          verb: "Searching"
        })

      {:ok, _sys} = OpenClaw.system_message(brain, "Brain didn't reply: timeout")

      msgs = GBrain.Brains.list_messages(brain)
      roles = Enum.map(msgs, & &1.role)
      assert :user in roles
      assert :agent_event in roles
      assert :system in roles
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

      :ok = GBrain.Brains.subscribe(brain)

      assert {:ok, %Message{role: :user, content: "Hello"}} =
               OpenClaw.send_message(brain, user, "Hello")

      assert_receive {:brain_event, :message, %Message{role: :user, content: "Hello"}}, 500
    end
  end

  describe "chat/3" do
    test "calls the agent method over WS and returns the assistant text" do
      brain = brain_fixture(org_fixture())
      _ = running_machine!(brain)
      _ = insert_credential!(brain)

      defmodule FakeWS.Echo do
        def call(url, token, method, params, opts) do
          send(:test_collector, {:ws_call, url, token, method, params, opts})

          {:ok,
           %{
             "runId" => "r-1",
             "status" => "ok",
             "summary" => "completed",
             "result" => %{
               "payloads" => [%{"text" => "  hello back  ", "mediaUrl" => nil}],
               "meta" => %{}
             }
           }}
        end
      end

      Process.register(self(), :test_collector)
      with_fake_ws(FakeWS.Echo)

      assert {:ok, "hello back"} = OpenClaw.chat(brain, "what's up?")

      assert_received {:ws_call, _url, "tok-test-" <> _, "agent", params, opts}
      assert params["message"] == "what's up?"
      assert params["sessionId"] == OpenClaw.session_id(brain)
      assert params["agentId"] == "main"
      assert is_binary(params["idempotencyKey"]) and byte_size(params["idempotencyKey"]) > 0
      assert opts[:expect_final] == true
    end

    test "surfaces gateway-side agent errors as {:error, {:agent_error, summary}}" do
      brain = brain_fixture(org_fixture())
      _ = running_machine!(brain)
      _ = insert_credential!(brain)

      defmodule FakeWS.AgentErr do
        def call(_url, _token, _method, _params, _opts) do
          {:ok, %{"runId" => "r", "status" => "error", "summary" => "model exploded"}}
        end
      end

      with_fake_ws(FakeWS.AgentErr)

      assert {:error, {:agent_error, "model exploded"}} = OpenClaw.chat(brain, "msg")
    end

    test "passes through transport-level errors verbatim" do
      brain = brain_fixture(org_fixture())
      _ = running_machine!(brain)
      _ = insert_credential!(brain)

      defmodule FakeWS.Down do
        def call(_url, _token, _method, _params, _opts), do: {:error, :final_response_timeout}
      end

      with_fake_ws(FakeWS.Down)

      assert {:error, :final_response_timeout} = OpenClaw.chat(brain, "msg")
    end
  end
end
