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
  (Brad's "Overton vault"). We read exactly one field, `master_key` (the
  base64 key), in a single `op` call — so unlocking prompts you for Touch
  ID once, not once per field. The on-disk destination comes from
  `GBrain.Credentials` for that env, not from 1Password.

  Access is gated by 1Password vault membership — the same shape as Fly
  org membership for `./gb`. Get added to the Overton `gbrain` vault, run
  `op signin`, then this Just Works. If `op` itself isn't installed, the
  task prints how to install it *and* how to place the key by hand.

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
    force? = Keyword.get(opts, :force, false)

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

      # Key's already on disk — done, and without needing an `op` session.
      # This is what lets `mix setup` re-run freely (and a dev who got the
      # key another way skip 1Password). Must come BEFORE the op check so
      # we never demand op when nothing's actually needed.
      File.exists?(local_key_path(env)) and not force? ->
        Mix.shell().info(
          "[bootstrap] #{local_key_path(env)} already present — nothing to do. (--force to refetch.)"
        )

      System.find_executable("op") == nil ->
        Mix.raise(op_unavailable_message(env))

      true ->
        fetch(env)
    end
  end

  # Canonical on-disk path of an env's master key — what the app reads at
  # boot. `dev` uses the mix-env credentials layout; targets use the
  # per-target layout. (Same dev-vs-target split as verify!/2.)
  defp local_key_path("dev"), do: GBrain.Credentials.mix_env_key_path("dev")
  defp local_key_path(target), do: GBrain.Credentials.target_key_path(target)

  # Shown when `op` isn't installed: the easy path (install it) and the
  # manual path (place the key by hand), so a missing CLI never dead-ends
  # onboarding. Public for tests.
  @doc false
  def op_unavailable_message(env) do
    dest = local_key_path(env)

    """
    1Password CLI (op) isn't installed, so I can't fetch the #{env} key.

    Easiest — install it and re-run:
      brew bundle              # installs op (it's in the Brewfile)
      op signin
      mix gbrain.bootstrap #{env}

    Or place the key by hand (no op): open 1Password on the #{@op_account}
    account, vault "#{@op_vault}", copy the #{env} item's `master_key`
    field, and save it to:
      #{dest}
    then run: chmod 600 #{dest}
    """
  end

  # op is present and the key is missing or being force-refetched (run/1
  # already handled the already-present case). We know the destination
  # locally, so the ONLY op call is for the key itself — one biometric
  # prompt, not two.
  defp fetch(env) do
    item = Map.fetch!(@op_items, env)
    dest = local_key_path(env)
    key = op_read!(env, item, "master_key")
    File.mkdir_p!(Path.dirname(dest))
    File.write!(dest, key)
    File.chmod!(dest, 0o600)
    Mix.shell().info("[bootstrap] wrote #{dest}")
    verify!(env, dest)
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
