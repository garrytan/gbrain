defmodule Mix.Tasks.Gbrain.Gate.Mint do
  @shortdoc "Mint a short-lived gate-bypass token for a target"

  @moduledoc """
  Mint a JWT that punches through a target's gate. The token is
  signed with the target's `gate_secret` (from its encrypted
  credentials) and bound to the target's public host. Operators +
  headless agents use this to get browser access to a closed
  target — typically staging — for the lifetime of the token.

  ## Usage

      mix gbrain.gate.mint TARGET=staging TTL=15m LABEL=cypress-tests

  Outputs the JWT to stdout. Two ways to present it — **never via URL
  query param** (those leak into browser history, server logs, and
  `Referer:` chains):

  - **Headless agents / scripts:** send `X-Gate-Token: <jwt>` header
    on every request. The gate verifies per-request, no cookie needed.
  - **Humans:** open `https://<host>/gate/punch` in a browser, paste
    the token, submit. The gate verifies once and sets a signed
    cookie scoped to the token's lifetime.

  ## Args

    * `TARGET` (required) — target slug under `targets/<target>/`
      (e.g. `staging`, `production`). The task reads `fly.toml` for
      `PHX_HOST` (= audience claim) and the encrypted credentials
      file for `gate_secret`.
    * `TTL` (required) — token lifetime. Accepts `15m`, `1h`, `300s`.
      The gate's max-TTL policy is the upper bound — a token claiming
      longer than the gate accepts gets rejected on presentation
      regardless of signature validity.
    * `LABEL` (required) — short operator note, e.g.
      `cypress-tests`. Lands in the gate's audit log when the token
      is used.

  ## Policy

  Token policy is the GATE's, not the token's claim. A token signed
  for 6h presented to a 30m gate is rejected — bounds blast radius
  when the gate secret leaks. See `GBrain.Gates.Token` for the
  verify ladder.
  """

  use Mix.Task

  use Boundary, top_level?: true, deps: [GBrain]

  @impl Mix.Task
  def run(_args) do
    target = require_env!("TARGET")
    ttl_seconds = parse_ttl!(require_env!("TTL"))
    label = require_env!("LABEL")

    Mix.Task.run("app.start")

    creds = GBrain.Credentials.load_target(target) || %{}

    secret =
      creds["gate_secret"] ||
        Mix.raise(
          "No `gate_secret` in targets/#{target}/credentials.yml.enc. " <>
            "Generate one with `:crypto.strong_rand_bytes(32) |> Base.encode64()` " <>
            "and add it via `mix targets.edit TARGET=#{target}`."
        )

    audience = read_phx_host!(target)

    case GBrain.Gates.Token.mint(
           audience: audience,
           ttl_seconds: ttl_seconds,
           label: label,
           secret: secret
         ) do
      {:ok, jwt} ->
        Mix.shell().info("# minted gate token for #{audience}")
        Mix.shell().info("# label=#{label} ttl=#{ttl_seconds}s")
        Mix.shell().info("")
        Mix.shell().info(jwt)
        Mix.shell().info("")
        Mix.shell().info("# Headless (every request):")
        Mix.shell().info("#   curl -H 'X-Gate-Token: <jwt>' https://#{audience}/")
        Mix.shell().info("")
        Mix.shell().info("# Browser (one-time punch, then cookie carries):")
        Mix.shell().info("#   open https://#{audience}/gate/punch")
        Mix.shell().info("#   paste the token, submit, you're in until exp")

      {:error, reason} ->
        Mix.raise("mint failed: #{inspect(reason)}")
    end
  end

  defp require_env!(key) do
    case System.get_env(key) do
      nil -> Mix.raise("Pass #{key}=… in the environment.")
      "" -> Mix.raise("Pass #{key}=… in the environment.")
      v -> v
    end
  end

  defp parse_ttl!(s) when is_binary(s) do
    case Regex.run(~r/^(\d+)\s*([smh])?$/i, String.trim(s)) do
      [_, n, ""] -> String.to_integer(n)
      [_, n] -> String.to_integer(n)
      [_, n, unit] -> String.to_integer(n) * unit_multiplier(unit)
      _ -> Mix.raise("Bad TTL #{inspect(s)} — use e.g. `15m`, `1h`, `300s`.")
    end
  end

  defp unit_multiplier("s"), do: 1
  defp unit_multiplier("S"), do: 1
  defp unit_multiplier("m"), do: 60
  defp unit_multiplier("M"), do: 60
  defp unit_multiplier("h"), do: 3600
  defp unit_multiplier("H"), do: 3600

  # Pull PHX_HOST out of the target's fly.toml — that's the public
  # host the deployed app answers on, which is the same host the
  # gate plug compares against `aud` on every verify.
  defp read_phx_host!(target) do
    fly_toml = Path.join(["targets", target, "fly.toml"])

    unless File.exists?(fly_toml) do
      Mix.raise("Missing #{fly_toml} — is TARGET=#{target} a valid target?")
    end

    fly_toml
    |> File.read!()
    |> String.split("\n")
    |> Enum.find_value(fn line ->
      case Regex.run(~r/^\s*PHX_HOST\s*=\s*"([^"]+)"\s*$/, line) do
        [_, host] -> host
        _ -> nil
      end
    end)
    |> case do
      nil -> Mix.raise("No PHX_HOST in #{fly_toml}.")
      host -> host
    end
  end
end
