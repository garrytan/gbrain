defmodule GBrain.OpenClaw.Pairing do
  @moduledoc """
  In-band pairing for the mothership ↔ openclaw gateway WS channel.

  Openclaw's protocol requires every operator-role connect to declare
  a device identity (Ed25519 public key + signed challenge nonce).
  First connect from a new device.id is held in a pending queue and
  needs operator approval. The mothership has a stable identity (one
  keypair across all brains, persisted to disk), so each brain pairs
  with the mothership exactly once at provision time.

  This module is what makes that one-time approval automatic: after
  the runtime container boots, mothership tries to connect; if the
  brain says `PAIRING_REQUIRED`, mothership runs
  `device.pair.approve <requestId>` *inside the container* via
  `MachineAdapter.exec` (using the same shared-secret token that
  authorizes the gateway in the first place — it grants admin
  authority by construction). Then it retries the connection. Done.

  By the time `Harnesses.provision/1` returns, the brain is reachable
  from mothership-side code with no further setup steps.
  """

  require Logger

  alias GBrain.Harnesses
  alias GBrain.Harnesses.{Harness, Machine}
  alias GBrain.OpenClaw.Credential

  @default_timeout_ms 90_000
  @poll_interval_ms 2_000
  @approve_settle_ms 500
  @readiness_poll_interval_ms 1_500

  @doc """
  Loop until the brain accepts a paired WS connection from this
  mothership, or the timeout expires.

  Idempotent: a brain that's already paired (probe call returns OK on
  first try) takes a single round-trip and returns immediately. A
  fresh brain takes an approve + reconnect, typically <2s after the
  gateway is up.

  Returns `:ok` once a `health` call succeeds, or `{:error, reason}`.

  ## Test injection

  `opts` accepts `:ws_caller`, `:approver`, and `:sleep` overrides for
  unit-testing the loop branches without a real gateway. The defaults
  call into `OpenclawGateway`, `MachineAdapter`, and `Process.sleep/1`.
  """
  @spec ensure_paired(Harness.t(), keyword()) :: :ok | {:error, term()}
  def ensure_paired(%Harness{} = harness, opts \\ []) do
    timeout_ms = Keyword.get(opts, :timeout_ms, @default_timeout_ms)
    deadline = monotonic_ms() + timeout_ms

    ws_caller = Keyword.get(opts, :ws_caller, &default_ws_call/2)
    approver = Keyword.get(opts, :approver, &default_approve/4)
    readiness = Keyword.get(opts, :readiness, &default_readiness/2)
    sleep = Keyword.get(opts, :sleep, &Process.sleep/1)

    with {:ok, %Machine{} = machine} <- fetch_machine(harness),
         {:ok, endpoint_url} <- fetch_endpoint_url(machine),
         {:ok, %Credential{auth_token: token}} <- fetch_credential(harness),
         :ok <- wait_for_gateway_ready(harness, machine, deadline, readiness, sleep) do
      loop(harness, machine, endpoint_url, token, deadline,
        ws_caller: ws_caller,
        approver: approver,
        sleep: sleep
      )
    end
  end

  # ── readiness gate ────────────────────────────────────────────────
  #
  # The openclaw gateway has an awkward warmup window: it logs "ready"
  # ~7s after container start, but its WS connect.challenge handler
  # isn't actually wired up until plugins finish registering — which
  # can be another 20-30s after the "ready" event. WS connects during
  # that window time out server-side on the handshake (we've seen
  # `[ws] handshake timeout` in the gateway log) which burns our
  # client-side budget fast (each failed handshake costs ~10s).
  #
  # Solve cheaply with a docker-exec-based health probe: the
  # in-container CLI talks to the local gateway via loopback + the
  # same auth.token that's in the config. When `openclaw gateway
  # health` returns OK, the WS surface is ready too. Polls cost
  # ~100-300ms each — way less than a failed WS handshake.

  defp wait_for_gateway_ready(harness, machine, deadline, readiness, sleep) do
    cond do
      # Fast path: a fresh presence heartbeat (last_agent_at within
      # 2x the 30s heartbeat interval AND status :ok) is strictly
      # stronger evidence than the exec-based health probe. Presence
      # requires the WS handshake AND the channel join AND a healthy
      # gateway_ok flag — exactly what the readiness probe was checking
      # for, but already in our DB. Skipping the probe shaves ~3.5s
      # off every chat call (Fly Machines exec opens a fresh SSH
      # session per call, which itself costs that much).
      agent_presence_fresh?(machine) ->
        :ok

      monotonic_ms() > deadline ->
        {:error, :gateway_readiness_timeout}

      readiness.(harness, machine) == :ok ->
        Harnesses.log(harness, "[pair] gateway ready")
        :ok

      true ->
        sleep.(@readiness_poll_interval_ms)
        wait_for_gateway_ready(harness, machine, deadline, readiness, sleep)
    end
  end

  # 60s window = 2x the heartbeat interval, so we accept one missed
  # tick before falling back to the exec probe. last_agent_status
  # must be :ok — :degraded means the brain reported gateway_ok=false,
  # which is exactly the case where we DO want to re-probe.
  defp agent_presence_fresh?(%Machine{
         last_agent_at: %DateTime{} = at,
         last_agent_status: :ok
       }) do
    DateTime.diff(DateTime.utc_now(), at, :millisecond) < 60_000
  end

  defp agent_presence_fresh?(_), do: false

  # `Harnesses.exec/2` is the single entry point this layer uses to talk
  # to a brain's container. Pairing is a gateway-protocol concern; it
  # has no business knowing whether the underlying compute is Fly,
  # Docker, or a stub. The compute adapter is hidden behind the
  # `Brains` context — see the boundary rule on `GBrain.OpenClaw`.
  defp default_readiness(%Harness{} = harness, %Machine{external_id: external_id})
       when is_binary(external_id) do
    case Harnesses.exec(harness, ["openclaw", "gateway", "health"]) do
      {:ok, output} ->
        if String.contains?(String.downcase(output), "ok"), do: :ok, else: :not_ready

      {:error, _} ->
        :not_ready
    end
  end

  defp default_readiness(_, _), do: :not_ready

  # ── loop ──────────────────────────────────────────────────────────

  defp loop(%Harness{} = harness, %Machine{} = machine, url, token, deadline, deps) do
    cond do
      monotonic_ms() > deadline ->
        {:error, :pairing_timeout}

      true ->
        case deps[:ws_caller].(url, token) do
          {:ok, _payload} ->
            Harnesses.log(harness, "[pair] mothership paired with brain")
            :ok

          {:error,
           {:rpc_error, %{"code" => "NOT_PAIRED", "details" => %{"requestId" => request_id}}}}
          when is_binary(request_id) ->
            Harnesses.log(harness, "[pair] approving pairing request #{request_id}")

            case deps[:approver].(harness, machine, token, request_id) do
              :ok ->
                # Small settle so the gateway commits the approval before
                # we reconnect. Without this we sometimes still see
                # NOT_PAIRED on the immediate next connect.
                deps[:sleep].(@approve_settle_ms)
                loop(harness, machine, url, token, deadline, deps)

              {:error, reason} ->
                Harnesses.log(harness, "[pair] approve failed: #{inspect(reason)}")
                {:error, {:approve_failed, reason}}
            end

          {:error, {:rpc_error, _} = err} ->
            # A schema/scope error that won't resolve by retrying.
            Harnesses.log(harness, "[pair] RPC error: #{inspect(err)}")
            {:error, err}

          {:error, _transient} ->
            # Connection refused / timeout / gun errors during gateway
            # warmup. Sleep + retry until deadline.
            deps[:sleep].(@poll_interval_ms)
            loop(harness, machine, url, token, deadline, deps)
        end
    end
  end

  # ── default deps ──────────────────────────────────────────────────

  # The mothership pairs with `operator.read + operator.write` from the
  # start. Read-only methods (`skills.status`, `health`) use whatever
  # scopes the caller passes; write methods (`agent`, …) need
  # `operator.write`. Pairing once for both means every freshly
  # provisioned brain accepts every method we'd want to call on it
  # without a scope-upgrade round trip later.
  @paired_scopes ["operator.read", "operator.write"]

  defp default_ws_call(url, token),
    do: OpenclawGateway.call(url, token, "health", %{}, scopes: @paired_scopes)

  defp default_approve(
         %Harness{} = harness,
         %Machine{external_id: external_id},
         token,
         request_id
       )
       when is_binary(external_id) and is_binary(token) do
    cmd = [
      "openclaw",
      "gateway",
      "call",
      "--token",
      token,
      "--json",
      "--params",
      Jason.encode!(%{requestId: request_id}),
      "device.pair.approve"
    ]

    case Harnesses.exec(harness, cmd) do
      {:ok, _output} -> :ok
      {:error, _} = err -> err
    end
  end

  # ── lookups ──────────────────────────────────────────────────────

  defp fetch_machine(%Harness{} = harness) do
    case Harnesses.current_machine(harness) do
      %Machine{} = machine -> {:ok, machine}
      nil -> {:error, :no_machine}
    end
  end

  defp fetch_endpoint_url(%Machine{endpoint_url: url}) when is_binary(url) and url != "",
    do: {:ok, url}

  defp fetch_endpoint_url(%Machine{}), do: {:error, :no_endpoint_url}

  defp fetch_credential(%Harness{id: harness_id}) do
    case GBrain.Repo.get_by(Credential, harness_id: harness_id) do
      %Credential{} = cred -> {:ok, cred}
      nil -> {:error, :no_credential}
    end
  end

  defp monotonic_ms, do: System.monotonic_time(:millisecond)
end
