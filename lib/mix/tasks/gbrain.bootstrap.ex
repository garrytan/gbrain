defmodule Mix.Tasks.Gbrain.Bootstrap do
  @moduledoc """
  Fetch an environment's credentials master key from 1Password (via the
  `op` CLI) and drop it on disk where the app expects it. Replaces the
  "ask a teammate for `dev.key` over Slack" handoff that blocks new-dev
  onboarding.

      mix gbrain.bootstrap dev          # writes config/credentials/dev.key
      mix gbrain.bootstrap staging      # writes targets/staging/credentials.key
      mix gbrain.bootstrap production    # writes targets/production/credentials.key
      mix gbrain.bootstrap dev --force  # overwrite an existing key file

  ## How it resolves the secret (deliberately not by name)

  Each env maps to a 1Password item by its **stable UUID** — never by
  title — so renaming the item in 1Password can't break this. The items
  live in the `gbrain` vault on the `overtonxyz.1password.com` account
  (Brad's "Overton vault"). Each item is self-describing: a `master_key`
  field (the base64 key) and a `master_key_path` field (where it goes),
  so this task reads the destination from the item rather than hardcoding
  it.

  Access is gated by 1Password vault membership — the same shape as Fly
  org membership for `./gb`. Get added to the Overton `gbrain` vault, run
  `op signin`, then this Just Works.

  `test` is intentionally absent: `config/credentials/test.{key,yml.enc}`
  ship in the repo with fake values, so there's nothing to fetch.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Fetch an env's credentials key from 1Password (op) onto disk"

  @op_account "overtonxyz.1password.com"
  @op_vault "gbrain"

  # env => stable 1Password item UUID (non-secret; safe to commit).
  # UUIDs, not titles, so item renames don't break the fetch.
  @op_items %{
    "dev" => "qa3zhcrs4zo4zdeiszlxft5lee",
    "staging" => "czja3y5ewj5c3gubr5te3nglbi",
    "production" => "7gjzax7xkpvoq7oplrha275jxi"
  }

  @impl Mix.Task
  def run(args) do
    {opts, positional, _} = OptionParser.parse(args, switches: [force: :boolean])
    env = List.first(positional)

    cond do
      env == nil ->
        Mix.raise(
          "Usage: mix gbrain.bootstrap <#{Enum.join(Map.keys(@op_items), "|")}> [--force]"
        )

      not Map.has_key?(@op_items, env) ->
        Mix.raise(
          "Unknown env #{inspect(env)}. Known: #{Enum.join(Map.keys(@op_items), ", ")}. " <>
            "(test creds ship in the repo — nothing to fetch.)"
        )

      System.find_executable("op") == nil ->
        Mix.raise("""
        1Password CLI (op) not found on PATH.
          brew install 1password-cli
        then re-run. (It's in the Brewfile, so `brew bundle` covers it too.)
        """)

      true ->
        fetch(env, Keyword.get(opts, :force, false))
    end
  end

  defp fetch(env, force?) do
    item = Map.fetch!(@op_items, env)
    dest = op_read!(env, item, "master_key_path")

    if File.exists?(dest) and not force? do
      Mix.shell().info(
        IO.ANSI.yellow() <>
          "[bootstrap] #{dest} already exists — leaving it. Pass --force to overwrite." <>
          IO.ANSI.reset()
      )
    else
      key = op_read!(env, item, "master_key")
      File.mkdir_p!(Path.dirname(dest))
      File.write!(dest, key)
      File.chmod!(dest, 0o600)
      Mix.shell().info("[bootstrap] wrote #{dest}")
      verify!(env, dest)
    end
  end

  # Read one field of the env's item, by UUID, from the pinned account.
  # `op read` reveals concealed fields, so no --reveal needed.
  defp op_read!(env, item, field) do
    ref = "op://#{@op_vault}/#{item}/#{field}"

    case System.cmd("op", ["read", ref, "--account", @op_account], stderr_to_stdout: true) do
      {out, 0} ->
        String.trim(out)

      {out, _code} ->
        Mix.raise(diagnose(env, out))
    end
  end

  # Turn op's stderr into an actionable hint instead of a raw dump.
  defp diagnose(env, out) do
    cond do
      out =~ ~r/not signed in|no account found|authoriz|session/i ->
        "1Password session not active. Run:  op signin --account #{@op_account}\nthen `mix gbrain.bootstrap #{env}`."

      out =~ ~r/isn't an item|not found|no item|doesn't have|access/i ->
        "Can't read the #{env} item in the Overton `#{@op_vault}` vault — likely missing access. " <>
          "Ask an admin to add you to that vault.\n(op said: #{String.trim(out)})"

      true ->
        "op read failed for #{env}: #{String.trim(out)}"
    end
  end

  # Prove the fetched key actually decrypts the committed .enc, so a bad
  # key surfaces here, not at `mix setup` boot.
  defp verify!(env, dest) do
    creds =
      case env do
        "dev" -> GBrain.Credentials.load_mix_env("dev")
        target -> GBrain.Credentials.load_target(target)
      end

    if is_map(creds) do
      Mix.shell().info(
        IO.ANSI.green() <>
          "[bootstrap] verified — #{dest} decrypts #{env} credentials." <> IO.ANSI.reset()
      )
    else
      Mix.raise("[bootstrap] wrote #{dest} but #{env} credentials didn't decrypt to a map.")
    end
  rescue
    e ->
      Mix.raise(
        "[bootstrap] wrote #{dest} but it does not decrypt #{env} credentials " <>
          "(wrong key?). #{Exception.message(e)}"
      )
  end
end
