defmodule Mix.Tasks.Gbrain.Assume.Mint do
  @moduledoc """
  Mint a single-use `/dev/assume/:token/visit/*path` URL for a target,
  pointed at a specific user + path. Paste the URL into a browser;
  you'll be signed in as that user and redirected to the path.

  Staging affordance only — production builds set
  `:assume_routes_enabled` to false and the controller 404s.

  ## Usage

      mix gbrain.assume.mint TARGET=staging EMAIL=brad@overton.xyz URL=/workspace/harnesses/57/chats

  Optional:

      TTL=15m            # token lifetime (default 15m)

  ## Args

    * `TARGET` (required) — slug under `targets/<target>/`. Used to
      build the public host (audience baked into the URL).
    * `EMAIL` (required) — user to sign in as. Must already exist on
      that target; the task does NOT create users.
    * `URL` (required) — path to land on after sign-in. Leading slash
      optional; relative paths only (no scheme + host — the URL is
      built from the target's PHX_HOST).

  ## Security

  Tokens are signed with the target's runtime `secret_key_base`
  (which the mint task doesn't have access to from a dev laptop).
  This means **you have to run the mint task from inside the
  deployed release**, not locally. Typical invocation:

      ./gb staging fly ssh console -C \\
        "/app/bin/gbrain rpc 'GBrain.Accounts.AssumeToken.mint(USER_ID)'"

  See `GBrain.Accounts.AssumeToken` for the verification path.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Mint a single-use assume-identity URL"

  @impl Mix.Task
  def run(_args) do
    target = require_env!("TARGET")
    email = require_env!("EMAIL")
    relative_url = require_env!("URL") |> normalize_path()

    Mix.Task.run("app.start")

    user =
      case GBrain.Accounts.get_user_by_email(email) do
        nil -> Mix.raise("No user with email #{inspect(email)} on this target.")
        u -> u
      end

    token = GBrain.Accounts.AssumeToken.mint(user.id)

    host = read_phx_host!(target)
    url = "https://#{host}/dev/assume/#{token}/visit#{relative_url}"

    Mix.shell().info("# minted assume URL for #{user.email} (id #{user.id})")
    Mix.shell().info("# target=#{target} TTL=15m (single-use)")
    Mix.shell().info("")
    Mix.shell().info(url)
    Mix.shell().info("")
    Mix.shell().info("# Paste into a browser. URL stops working after one click.")
  end

  defp normalize_path("/" <> _ = path), do: path
  defp normalize_path(path), do: "/" <> path

  defp require_env!(name) do
    case System.get_env(name) do
      nil -> Mix.raise("Pass #{name}=… in the environment.")
      "" -> Mix.raise("Pass #{name}=… in the environment.")
      v -> v
    end
  end

  defp read_phx_host!(target) do
    fly_toml = Path.join(["targets", target, "fly.toml"])

    unless File.exists?(fly_toml) do
      Mix.raise("targets/#{target}/fly.toml not found.")
    end

    File.stream!(fly_toml)
    |> Enum.find_value(fn line ->
      case Regex.run(~r/^\s*PHX_HOST\s*=\s*"([^"]+)"/, line) do
        [_, host] -> String.trim(host)
        _ -> nil
      end
    end) ||
      Mix.raise("Could not find PHX_HOST in targets/#{target}/fly.toml")
  end
end
