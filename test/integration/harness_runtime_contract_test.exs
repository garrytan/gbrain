defmodule GBrain.BrainRuntimeContractTest do
  use ExUnit.Case, async: false

  @moduledoc """
  The full contract surface the mothership relies on from a running
  brain. Each `describe` block isolates one contract — when it
  fails, you know exactly what the mothership lost (auth, chat,
  subscriptions, …) without other tests' noise.

  ## What's covered

    * **Auth** — gateway rejects WS connect with bad/empty token.
    * **HTTP /health** — 200 with no auth (used by netcheck).
    * **operator.read methods** — `health`, `skills.status` round-trip
      cleanly with a paired connection.
    * **operator.write methods** — `agent` (chat) round-trips when
      `ANTHROPIC_API_KEY` is set; skipped otherwise (a missing key
      isn't a brain-side regression).
    * **Subscriptions** — `sessions.messages.subscribe` accepts the
      `key` field shape we use in `SessionSubscriber`.

  See the canonical pairing test in
  `openclaw_pairing_integration_test.exs` for the
  fresh-device-approval flow — kept separate because it boots a
  pristine container per test to exercise the PAIRING_REQUIRED
  branch.

  ## Cost model

  Booting an openclaw container is slow (~30s+ before the gateway
  accepts WS), so all tests in this file share **one** container
  via `setup_all`. Each contract is read-only or session-scoped
  — they don't mutate state another test cares about. If a future
  test does, give it its own session id (the `key` field) or a
  per-test container.

  ## DB-free on purpose

  This file does NOT use `GBrain.DataCase`. The contract surface is
  the gateway WS + HTTP — `OpenclawGateway.call/5` and `Req.get/2`
  reach the container directly. Skipping the DB sandbox lets us
  share one container across the whole `setup_all`/test cycle
  without fighting per-test connection isolation.

  ## Running

      mix test --include integration test/integration/brain_runtime_contract_test.exs

  Skips with a clear message if `gbrain-runtime:dev` isn't built
  — `mix gbrain.runtime.build` first.
  """

  @moduletag :integration

  alias GBrain.Infra.Adapters.Docker
  alias GBrain.Harnesses.OpenClaw.Credential

  @pair_timeout_ms 120_000
  @readiness_poll_ms 1_500

  setup_all do
    case System.cmd("docker", ["images", "-q", "gbrain-runtime:dev"], stderr_to_stdout: true) do
      {"", 0} ->
        ExUnit.configure(exclude: [:integration])

        IO.puts(
          "\n[integration] skipping: gbrain-runtime:dev image not found. " <>
            "Run `mix gbrain.runtime.build` first.\n"
        )

        :ok

      {_id, 0} ->
        boot_shared_container()
    end
  end

  # ── Auth ─────────────────────────────────────────────────────────

  describe "WS auth" do
    test "rejects connect with wrong token", ctx do
      assert {:error, _reason} =
               OpenclawGateway.call(ctx.endpoint_url, "not-the-token", "health", %{})
    end

    test "rejects connect with empty token", ctx do
      assert {:error, _reason} =
               OpenclawGateway.call(ctx.endpoint_url, "", "health", %{})
    end
  end

  # ── HTTP probe ──────────────────────────────────────────────────

  describe "HTTP /health" do
    test "responds 200 with no auth", ctx do
      url = "http://#{ctx.host}:#{ctx.port}/health"

      assert {:ok, %Req.Response{status: 200}} =
               Req.get(url, receive_timeout: 5_000, retry: false)
    end
  end

  # ── operator.read methods ───────────────────────────────────────

  describe "operator.read methods" do
    test "health round-trips", ctx do
      assert {:ok, payload} =
               OpenclawGateway.call(ctx.endpoint_url, ctx.auth_token, "health", %{},
                 scopes: ["operator.read"]
               )

      assert is_map(payload)
    end

    test "skills.status returns a map of skills", ctx do
      assert {:ok, payload} =
               OpenclawGateway.call(ctx.endpoint_url, ctx.auth_token, "skills.status", %{},
                 scopes: ["operator.read"]
               )

      assert is_map(payload)
      assert map_size(payload) > 0
    end
  end

  # ── operator.write methods (chat) ───────────────────────────────

  describe "agent (chat)" do
    @tag :live_llm
    test "round-trips a reply when ANTHROPIC_API_KEY is set", ctx do
      anthropic_key = System.get_env("ANTHROPIC_API_KEY")

      if is_nil(anthropic_key) or anthropic_key == "" do
        IO.puts("\n[live_llm] ANTHROPIC_API_KEY not set — skipping chat round-trip")
      else
        # Push the API key into the running container so the agent
        # method can actually reach Anthropic. The entrypoint writes
        # the same file at boot when the env var is present; we do
        # it after the fact because env-vars don't reach a running
        # container.
        :ok = inject_anthropic_key!(ctx.container, anthropic_key)

        params = %{
          "message" => "Reply with the single word PONG and nothing else.",
          "idempotencyKey" => Base.encode16(:crypto.strong_rand_bytes(16), case: :lower),
          "agentId" => "main",
          "sessionId" => "contract-#{System.unique_integer([:positive])}",
          "thinking" => "off",
          "timeout" => 60
        }

        assert {:ok, payload} =
                 OpenclawGateway.call(ctx.endpoint_url, ctx.auth_token, "agent", params,
                   scopes: ["operator.read", "operator.write"],
                   expect_final: true,
                   final_timeout_ms: 90_000
                 )

        assert %{"status" => "ok", "result" => %{"payloads" => payloads}} = payload
        text = payloads |> Enum.map_join("\n", &Map.get(&1, "text", "")) |> String.trim()
        assert text =~ ~r/PONG/i
      end
    end
  end

  # ── Subscriptions ───────────────────────────────────────────────

  describe "sessions.messages.subscribe" do
    test "accepts subscribe with the `key` field shape", ctx do
      key = "contract-test-#{System.unique_integer([:positive])}"

      assert {:ok, sub_pid} =
               OpenclawGateway.subscribe(
                 ctx.endpoint_url,
                 ctx.auth_token,
                 "sessions.messages.subscribe",
                 %{"key" => key},
                 self(),
                 scopes: ["operator.read"]
               )

      assert is_pid(sub_pid)
      assert Process.alive?(sub_pid)

      OpenclawGateway.unsubscribe(sub_pid)
    end

    # The end-to-end pipeline the mothership cares about: subscriber
    # is up → agent runs → frames land in the listener mailbox.
    # Skipped without an Anthropic key because no chat = no events.
    @tag :live_llm
    test "subscriber receives event frames when an agent run fires", ctx do
      anthropic_key = System.get_env("ANTHROPIC_API_KEY")

      if is_nil(anthropic_key) or anthropic_key == "" do
        IO.puts("\n[live_llm] ANTHROPIC_API_KEY not set — skipping event delivery test")
      else
        :ok = inject_anthropic_key!(ctx.container, anthropic_key)

        session_key = "contract-events-#{System.unique_integer([:positive])}"

        {:ok, sub_pid} =
          OpenclawGateway.subscribe(
            ctx.endpoint_url,
            ctx.auth_token,
            "sessions.messages.subscribe",
            %{"key" => session_key},
            self(),
            scopes: ["operator.read"]
          )

        try do
          # Fire chat in a separate Task so we can wait on subscriber
          # frames here in the test process.
          chat_params = %{
            "message" => "Reply with PONG.",
            "idempotencyKey" => Base.encode16(:crypto.strong_rand_bytes(16), case: :lower),
            "agentId" => "main",
            "sessionId" => session_key,
            "thinking" => "off",
            "timeout" => 60
          }

          chat_task =
            Task.async(fn ->
              OpenclawGateway.call(ctx.endpoint_url, ctx.auth_token, "agent", chat_params,
                scopes: ["operator.read", "operator.write"],
                expect_final: true,
                final_timeout_ms: 90_000
              )
            end)

          # Wait for at least one event frame to arrive on this pid.
          # 90s covers a slow cold-start agent run.
          assert_receive {:gateway_event, %{} = _frame}, 90_000

          assert {:ok, _} = Task.await(chat_task, 95_000)
        after
          OpenclawGateway.unsubscribe(sub_pid)
        end
      end
    end
  end

  # ── helpers ─────────────────────────────────────────────────────

  defp boot_shared_container do
    name = "contracttest#{System.unique_integer([:positive])}"
    auth_token = Credential.generate_token()

    {:ok, %{id: _vol_id}} = Docker.create_volume(name)

    {:ok, %{id: _external_id, endpoint: %{host: host, port: port}}} =
      Docker.create_machine(name,
        env: [
          {"BRAIN_ID", "0"},
          {"GATEWAY_AUTH_TOKEN", auth_token}
        ]
      )

    container = Docker.machine_name(name)
    volume = Docker.volume_name(name)

    on_exit(fn ->
      System.cmd("docker", ["rm", "-f", container], stderr_to_stdout: true)
      System.cmd("docker", ["volume", "rm", "-f", volume], stderr_to_stdout: true)
    end)

    endpoint_url = "ws://#{host}:#{port}"

    :ok = wait_for_gateway_ready(container, @pair_timeout_ms)
    :ok = pair_with_gateway(container, endpoint_url, auth_token, @pair_timeout_ms)

    {:ok,
     container: container,
     auth_token: auth_token,
     endpoint_url: endpoint_url,
     host: host,
     port: port}
  end

  # Poll `openclaw gateway health` inside the container until it
  # reports OK or the deadline expires. Cheap (~100ms per probe) vs
  # WS-handshake polling (~10s per failed handshake).
  defp wait_for_gateway_ready(container, timeout_ms) do
    deadline = System.monotonic_time(:millisecond) + timeout_ms
    do_wait_ready(container, deadline)
  end

  defp do_wait_ready(container, deadline) do
    cond do
      System.monotonic_time(:millisecond) > deadline ->
        {:error, :gateway_readiness_timeout}

      gateway_health_ok?(container) ->
        :ok

      true ->
        Process.sleep(@readiness_poll_ms)
        do_wait_ready(container, deadline)
    end
  end

  defp gateway_health_ok?(container) do
    # `--user tenant` so the readiness probe runs as the same uid
    # as the supervised workload (issue #263 — tenant is the v2
    # successor to the legacy gbrain user). Otherwise docker exec
    # defaults to root and openclaw initializes
    # /data/tenant/.openclaw/identity as root, racing the entrypoint's
    # runuser block and locking out subsequent tenant writes.
    case System.cmd(
           "docker",
           [
             "exec",
             "--user",
             "tenant",
             "--env",
             "HOME=/data/tenant",
             container,
             "openclaw",
             "gateway",
             "health"
           ],
           stderr_to_stdout: true
         ) do
      {output, 0} -> String.contains?(String.downcase(output), "ok")
      _ -> false
    end
  end

  # Pair this test's mothership-side device identity with the
  # container's gateway. Same shape as `Pairing.ensure_paired/2`
  # but without the Brains/Repo lookups — we have endpoint + token
  # directly.
  defp pair_with_gateway(container, endpoint_url, auth_token, timeout_ms) do
    deadline = System.monotonic_time(:millisecond) + timeout_ms
    do_pair_loop(container, endpoint_url, auth_token, deadline)
  end

  defp do_pair_loop(container, endpoint_url, auth_token, deadline) do
    if System.monotonic_time(:millisecond) > deadline do
      {:error, :pairing_timeout}
    else
      case OpenclawGateway.call(endpoint_url, auth_token, "health", %{},
             scopes: ["operator.read", "operator.write"]
           ) do
        {:ok, _} ->
          :ok

        {:error,
         {:rpc_error, %{"code" => "NOT_PAIRED", "details" => %{"requestId" => request_id}}}}
        when is_binary(request_id) ->
          :ok = approve_in_container(container, auth_token, request_id)
          # Settle so the gateway commits the approval.
          # Real-container pairing — the sleep IS the right tool here.
          # credo:disable-for-next-line GBrainCredo.NoLongSleepsInTests
          Process.sleep(500)
          do_pair_loop(container, endpoint_url, auth_token, deadline)

        {:error, _} ->
          # Backoff between pairing retries against a live container.
          # credo:disable-for-next-line GBrainCredo.NoLongSleepsInTests
          Process.sleep(2_000)
          do_pair_loop(container, endpoint_url, auth_token, deadline)
      end
    end
  end

  defp approve_in_container(container, _token, request_id) do
    {_, 0} =
      System.cmd(
        "docker",
        [
          "exec",
          "--user",
          "tenant",
          "--env",
          "HOME=/data/tenant",
          container,
          "openclaw",
          "devices",
          "approve",
          request_id
        ],
        stderr_to_stdout: true
      )

    :ok
  end

  defp inject_anthropic_key!(container, key) do
    profiles =
      Jason.encode!(%{
        version: 1,
        profiles: %{"anthropic:default" => %{type: "api_key", provider: "anthropic", key: key}}
      })

    script =
      "mkdir -p $HOME/.openclaw/agents/main/agent && " <>
        "cat > $HOME/.openclaw/agents/main/agent/auth-profiles.json <<'JSON'\n#{profiles}\nJSON"

    {_, 0} =
      System.cmd(
        "docker",
        [
          "exec",
          "--user",
          "tenant",
          "--env",
          "HOME=/data/tenant",
          container,
          "bash",
          "-lc",
          script
        ],
        stderr_to_stdout: true
      )

    :ok
  end
end
