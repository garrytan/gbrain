defmodule GBrain.Harnesses.OpenClawTest do
  use GBrain.DataCase, async: false

  import GBrain.TestHelpers

  alias GBrain.Harnesses.{Chats, Harness, Messages}
  alias GBrain.Machines.Machine
  alias GBrain.Harnesses.OpenClaw
  alias GBrain.Harnesses.OpenClaw.Credential
  alias GBrain.Harnesses.Message
  alias GBrain.Repo
  alias GBrain.Timeline.Event, as: TimelineEvent

  defp chat_for(harness), do: Chats.default(harness)

  defp running_machine!(harness, attrs \\ []) do
    {:ok, machine} =
      %{
        adapter: Keyword.get(attrs, :adapter, :docker),
        status: Keyword.get(attrs, :status, :running)
      }
      |> Machine.create_changeset()
      |> Repo.insert()

    machine =
      case Keyword.fetch(attrs, :external_id) do
        {:ok, nil} ->
          machine

        {:ok, ext} when is_binary(ext) ->
          {:ok, m} = machine |> Machine.external_id_changeset(ext) |> Repo.update()
          m

        :error ->
          {:ok, m} =
            machine
            |> Machine.external_id_changeset("gbrain-machine-#{machine.id}")
            |> Repo.update()

          m
      end

    machine =
      case Keyword.get(attrs, :endpoint_url, "ws://127.0.0.1:18789") do
        nil ->
          machine

        url ->
          {:ok, m} = machine |> Machine.endpoint_url_changeset(url) |> Repo.update()
          m
      end

    {:ok, harness} =
      harness
      |> Harness.attach_machine_changeset(machine.id)
      |> Repo.update()

    {harness, machine}
  end

  defp insert_credential!(harness) do
    %{harness_id: harness.id, auth_token: "tok-test-#{harness.id}"}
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
      harness = harness_fixture(org_fixture())
      refute Messages.pending?(harness)
    end

    test "flips to true while the assistant task is in flight, then back to false" do
      user = user_fixture()
      harness = harness_fixture(org_fixture(creator: user))
      {harness, _machine} = running_machine!(harness)

      :ok = GBrain.Harnesses.subscribe(harness)

      # Trigger the async assistant call. The Stub adapter has no agent
      # bound in this process, so the task will quickly fail and clear
      # the pending flag in its `after` block.
      assert {:ok, %TimelineEvent{}} = Messages.send(harness, chat_for(harness), user, "ping")

      # The mark_pending happens synchronously inside send_message before
      # the task is spawned, so this should observe the true state at
      # least briefly. Wait for the pending->false broadcast which fires
      # from the spawned task's `after` block.
      assert_receive {:harness_event, :pending, true}, 500
      assert_receive {:harness_event, :pending, false}, 1500

      refute Messages.pending?(harness)
    end
  end

  describe "system_message/2" do
    test "writes a :system timeline event and broadcasts it on the brain topic" do
      harness = harness_fixture(org_fixture())
      :ok = GBrain.Harnesses.subscribe(harness)

      assert {:ok, %TimelineEvent{event_type: :text_message, actor_kind: :system} = event} =
               Messages.system(harness, chat_for(harness), "Brain reset by Brad")

      assert event.body.content == "Brain reset by Brad"
      assert Repo.aggregate(Message, :count, :id) == 0

      assert_receive {:harness_event, :timeline_event, %TimelineEvent{actor_kind: :system}},
                     500

      refute_received {:harness_event, :message, _}
    end
  end

  describe "send_message/3" do
    test "rejects empty content" do
      user = user_fixture()
      harness = harness_fixture(org_fixture(creator: user))
      {harness, _machine} = running_machine!(harness)

      assert {:error, :empty} = Messages.send(harness, chat_for(harness), user, "   ")
      assert Repo.aggregate(Message, :count, :id) == 0
    end

    test "rejects when the brain has no machine" do
      user = user_fixture()
      harness = harness_fixture(org_fixture(creator: user))

      assert {:error, :no_machine} = Messages.send(harness, chat_for(harness), user, "hi")
    end

    test "rejects when the machine has no external_id (pre-backfill)" do
      user = user_fixture()
      harness = harness_fixture(org_fixture(creator: user))
      {harness, _machine} = running_machine!(harness, external_id: nil)

      assert {:error, :no_machine} = Messages.send(harness, chat_for(harness), user, "hi")
    end

    test "persists the user message and broadcasts it on the brain topic" do
      user = user_fixture(name: "Brad")
      harness = harness_fixture(org_fixture(creator: user))
      {harness, _machine} = running_machine!(harness)

      :ok = GBrain.Harnesses.subscribe(harness)

      assert {:ok, %TimelineEvent{actor_kind: :user} = event} =
               Messages.send(harness, chat_for(harness), user, "Hello")

      assert event.body.content == "Hello"
      assert event.actor_user_id == user.id
      assert Repo.aggregate(Message, :count, :id) == 0

      assert_receive {:harness_event, :timeline_event, %TimelineEvent{actor_kind: :user}},
                     500

      refute_received {:harness_event, :message, _}
    end
  end

  describe "chat/3" do
    test "calls the agent method over WS and returns the assistant text" do
      harness = harness_fixture(org_fixture())
      {harness, _machine} = running_machine!(harness)
      _ = insert_credential!(harness)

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

      assert {:ok, "hello back"} = OpenClaw.chat(harness, "what's up?")

      assert_received {:ws_call, _url, "tok-test-" <> _, "agent", params, opts}
      assert params["message"] == "what's up?"
      assert params["sessionId"] == "brain-#{harness.id}"
      assert params["agentId"] == "main"
      assert is_binary(params["idempotencyKey"]) and byte_size(params["idempotencyKey"]) > 0
      assert opts[:expect_final] == true
    end

    test "surfaces gateway-side agent errors as {:error, {:agent_error, summary}}" do
      harness = harness_fixture(org_fixture())
      {harness, _machine} = running_machine!(harness)
      _ = insert_credential!(harness)

      defmodule FakeWS.AgentErr do
        def call(_url, _token, _method, _params, _opts) do
          {:ok, %{"runId" => "r", "status" => "error", "summary" => "model exploded"}}
        end
      end

      with_fake_ws(FakeWS.AgentErr)

      assert {:error, {:agent_error, "model exploded"}} = OpenClaw.chat(harness, "msg")
    end

    test "passes through transport-level errors verbatim" do
      harness = harness_fixture(org_fixture())
      {harness, _machine} = running_machine!(harness)
      _ = insert_credential!(harness)

      defmodule FakeWS.Down do
        def call(_url, _token, _method, _params, _opts), do: {:error, :final_response_timeout}
      end

      with_fake_ws(FakeWS.Down)

      assert {:error, :final_response_timeout} = OpenClaw.chat(harness, "msg")
    end
  end

  describe "Harnesses.list_skills/1 (skills RPC preflight)" do
    # Skills shares the chat preflight: pair first, then RPC. Without
    # ensure_paired the gateway answers "pairing required" the moment
    # it loses session state (restart, redeploy) — which is exactly
    # when the user opens /skills expecting to see the inventory.

    test "ensures pairing before issuing skills.status" do
      harness = harness_fixture(org_fixture())
      {harness, _machine} = running_machine!(harness)
      _ = insert_credential!(harness)

      defmodule FakeWS.SkillsOK do
        def call(url, token, method, params), do: call(url, token, method, params, [])

        def call(_url, _token, "skills.status", _params, _opts) do
          send(:test_collector, :skills_called)
          {:ok, %{"skills" => []}}
        end
      end

      Process.register(self(), :test_collector)
      with_fake_ws(FakeWS.SkillsOK)

      {result, calls} =
        GBrain.Harnesses.OpenClaw.Pairing.Stub.with_recording(fn ->
          GBrain.Harnesses.list_skills(harness)
        end)

      assert {:ok, %{"skills" => []}} = result
      assert [{:ensure_paired, harness_id, _opts}] = calls
      assert harness_id == harness.id
      assert_received :skills_called
    end

    test "surfaces a pairing failure without issuing skills.status" do
      harness = harness_fixture(org_fixture())
      {harness, _machine} = running_machine!(harness)
      _ = insert_credential!(harness)

      defmodule FakeWS.SkillsForbidden do
        def call(url, token, method, params), do: call(url, token, method, params, [])

        def call(_url, _token, "skills.status", _params, _opts) do
          send(:test_collector, :skills_called)
          {:ok, %{"skills" => []}}
        end
      end

      defmodule PairingErr do
        def ensure_paired(_brain, _opts), do: {:error, :pairing_timeout}
      end

      Process.register(self(), :test_collector)
      with_fake_ws(FakeWS.SkillsForbidden)

      prior = Application.get_env(:gbrain, :openclaw_pairing_module)
      Application.put_env(:gbrain, :openclaw_pairing_module, PairingErr)
      on_exit(fn -> Application.put_env(:gbrain, :openclaw_pairing_module, prior) end)

      assert {:error, :pairing_timeout} = GBrain.Harnesses.list_skills(harness)
      refute_received :skills_called
    end
  end

  describe "humanize_chat_error/1" do
    # Every error reason that can reach the UI must map to plain prose.
    # Implementation atoms (`:gateway_readiness_timeout`,
    # `:pairing_timeout`, …) leaking into chat history is what kicked
    # off this whole pass. A bug here is a CLAUDE.md "polish is the
    # product" violation — keep this test set alongside the function.

    test "strings pass through unchanged" do
      assert Messages.humanize_error("Anthropic rate limit exceeded") ==
               "Anthropic rate limit exceeded"
    end

    test "raw upstream auth wire shape gets rewritten to operator-facing prose" do
      # The exact shape openclaw bubbles up when the inference proxy's
      # stored Anthropic key is stale/revoked. Pin this — a regression
      # that puts "HTTP 401 authentication_error: invalid x-api-key" in
      # front of a customer is a "polish is the product" violation.
      humanized =
        Messages.humanize_error("HTTP 401 authentication_error: invalid x-api-key")

      refute humanized =~ "HTTP 401"
      refute humanized =~ "authentication_error"
      refute humanized =~ "x-api-key"
      assert humanized =~ ~r/rotate|operator|credentials/i
    end

    test "no_provider_key wire reason gets rewritten" do
      humanized = Messages.humanize_error("no_provider_key")
      refute humanized =~ "no_provider_key"
      assert humanized =~ ~r/configured|operator/i
    end

    test "raw HTTP 429 wire shape gets rewritten" do
      humanized = Messages.humanize_error("HTTP 429 too many requests")
      refute humanized =~ "HTTP 429"
      assert humanized =~ ~r/rate.?limit/i
    end

    test "customer-key credit-balance-too-low error points the user at billing" do
      # Anthropic surfaces an exhausted prepaid balance as
      # `invalid_request_error` with the literal phrase below. Without
      # this clause the user sees "couldn't reach this brain" — which
      # is the wrong diagnosis (the brain is fine, their provider
      # account is broke).
      humanized =
        Messages.humanize_error(
          ~s({"message":"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.","type":"invalid_request_error"})
        )

      refute humanized =~ "couldn't reach"
      assert humanized =~ ~r/credit|top.up|billing|console/i
    end

    test "known atoms render as plain prose without leaking the atom" do
      for reason <- [
            :gateway_readiness_timeout,
            :pairing_timeout,
            :no_machine,
            :no_endpoint_url,
            :no_credential,
            :empty_reply,
            :empty
          ] do
        text = Messages.humanize_error(reason)
        assert is_binary(text)
        # No raw atom in the output.
        refute text =~ ":#{reason}"
        # Must end with a sentence terminator — no trailing fragments.
        assert String.match?(text, ~r/[\.!?]$/)
      end
    end

    test "agent_error tuples surface the upstream summary verbatim" do
      assert Messages.humanize_error({:agent_error, "Tool call failed: read_file"}) ==
               "Tool call failed: read_file"
    end

    test "rpc / approve / unexpected tuples render generic prose, never the inner reason" do
      reason_a = Messages.humanize_error({:rpc_error, %{code: 503}})
      reason_b = Messages.humanize_error({:approve_failed, :stale_request_id})
      reason_c = Messages.humanize_error({:unexpected_agent_payload, %{}})

      for text <- [reason_a, reason_b, reason_c] do
        assert is_binary(text)
        refute text =~ "rpc_error"
        refute text =~ "approve_failed"
        refute text =~ "unexpected_agent_payload"
      end
    end

    test "unknown shapes get a generic message and log a warning so we add a clause" do
      log =
        ExUnit.CaptureLog.capture_log(fn ->
          assert Messages.humanize_error(:never_seen_before_xyz) ==
                   "Something went wrong reaching this brain. Try again in a moment."
        end)

      assert log =~ "unmapped chat error"
      assert log =~ "humanize_error/1 clause"
    end
  end
end
