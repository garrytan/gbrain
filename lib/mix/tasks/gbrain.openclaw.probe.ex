defmodule Mix.Tasks.Gbrain.Openclaw.Probe do
  @moduledoc """
  Probe a brain's openclaw gateway over the Phase 2 control channel.
  Connects via WS to the brain's `endpoint_url`, completes the v3
  handshake authenticated with the brain's stored `auth_token`, calls
  `health`, and prints the response.

  Smallest end-to-end check that:

    * The runtime container's gateway accepts non-loopback connects
      on the lan interface
    * Token auth is wired correctly (mothership token == brain config
      token)
    * The Elixir WS client can complete the v3 handshake (challenge
      → connect with signed device identity → hello-ok)
    * The brain returns sane data for an `operator.read` method

  Failure modes (with rough fixes):

    * `connection_refused` — container/gateway not running. Check
      `docker ps` and `docker logs gbrain-bN`.
    * `:ws_upgrade_failed, 401` — token mismatch. Re-provision via
      `mix gbrain.runtime.upgrade HARNESS=N` so the brain's
      openclaw.json picks up the same token mothership has stored.
    * `:rpc_error, %{"code" => "PAIRING_REQUIRED", ...}` — first
      connect from this device wasn't auto-approved on a non-loopback
      bind. Pre-pairing at provision time (milestone 3) is the fix;
      see `docs/plans/harness-control-channel.md`.

      mix gbrain.openclaw.probe HARNESS=3
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Probe a brain's openclaw gateway over WS"

  @impl Mix.Task
  def run(_args) do
    Mix.Task.run("app.start")
    harness_id = parse_harness_id()

    harness = GBrain.Harnesses.get(harness_id) || Mix.raise("No harness with id #{harness_id}")

    machine =
      GBrain.Harnesses.current_machine(harness) ||
        Mix.raise("Brain ##{harness_id} has no machine row")

    cred =
      GBrain.AgentControl.credentials_for(harness) ||
        Mix.raise(
          "Brain ##{harness_id} has no #{harness.agent}_credentials row. " <>
            "Re-provision via `mix gbrain.runtime.upgrade HARNESS=#{harness_id}`."
        )

    endpoint_url =
      machine.endpoint_url ||
        Mix.raise(
          "Brain ##{harness_id} has no endpoint_url on its machine row. " <>
            "Re-provision via `mix gbrain.runtime.upgrade HARNESS=#{harness_id}`."
        )

    Mix.shell().info(
      IO.ANSI.bright() <>
        "Probing brain ##{harness.id} (#{harness.name}) at #{endpoint_url}…" <>
        IO.ANSI.reset()
    )

    case OpenclawGateway.call(endpoint_url, cred.auth_token, "health", %{}) do
      {:ok, payload} ->
        Mix.shell().info(IO.ANSI.green() <> "  ✓ handshake + health OK" <> IO.ANSI.reset())
        Mix.shell().info("Response payload:")
        Mix.shell().info(Jason.encode!(payload, pretty: true))

      {:error, reason} ->
        Mix.raise("Probe failed: #{inspect(reason, pretty: true, limit: :infinity)}")
    end
  end

  defp parse_harness_id do
    case System.get_env("HARNESS") do
      nil ->
        Mix.raise("Pass HARNESS=<id>")

      str ->
        case Integer.parse(str) do
          {n, ""} -> n
          _ -> Mix.raise("BRAIN must be an integer (got #{inspect(str)})")
        end
    end
  end
end
