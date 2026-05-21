defmodule GBrain.Targets.CLI do
  @moduledoc """
  Shared logic for the `mix targets.*` task family. Knows how to list,
  edit, generate, and inspect deploy targets — i.e. folders under
  `targets/<name>/` that hold a `credentials.yml.enc`, a master
  `credentials.key` (gitignored), and a `fly.toml`.

  Each `Mix.Tasks.Targets.<verb>` task module is a one-liner that
  parses positional args and calls into here.

  Lives under `GBrain.Targets.*` rather than `Mix.Tasks.Targets.*` so
  the per-task wrappers (each a top-level Boundary module) can reach
  it through the GBrain boundary instead of cross-talking.
  """

  alias GBrain.Credentials

  # Default for Mix-task invocations only. We default to staging
  # because that's where 95% of operator activity happens; forgetting
  # an arg should give you staging, not an error. Production has to
  # be explicit (GBRAIN_TARGET=production or positional).
  #
  # This default only applies to `mix targets.*` tasks that route
  # through here. The running app (config/runtime.exs) does NOT
  # default — leaving GBRAIN_TARGET unset there falls into the
  # mix-env credentials layout, which is what local dev needs.
  @default_target "staging"

  @doc """
  Resolve a target name from positional args, the `GBRAIN_TARGET`
  env var, or the default (`staging`).

  Side effect: stashes the resolved target in the process dictionary
  under `:gbrain_current_target` so `ensure_fly_token!/0` (called
  later by `flyctl!/2`) can look up the per-target namespaced
  `<UPPER_TARGET>_FLY_ACCESS_TOKEN` from `.envrc` without us having
  to thread `target` through every call site.
  """
  @spec resolve_target!([String.t()]) :: String.t()
  def resolve_target!(args) do
    target =
      case args do
        [target | _] when is_binary(target) and target != "" ->
          target

        _ ->
          case System.get_env("GBRAIN_TARGET") do
            target when is_binary(target) and target != "" ->
              target

            _ ->
              Mix.shell().info(
                IO.ANSI.faint() <>
                  "[targets] no target given — defaulting to #{@default_target}" <>
                  IO.ANSI.reset()
              )

              @default_target
          end
      end

    Process.put(:gbrain_current_target, target)
    target
  end

  # ── list ──────────────────────────────────────────────────────────

  @doc "List every target folder discovered under `targets/`."
  def list do
    case File.ls("targets") do
      {:ok, entries} ->
        entries
        |> Enum.filter(&File.dir?(Path.join("targets", &1)))
        |> Enum.sort()
        |> Enum.each(fn name ->
          enc_present = File.exists?(Credentials.target_enc_path(name))
          key_present = File.exists?(Credentials.target_key_path(name))
          fly_present = File.exists?(Path.join(["targets", name, "fly.toml"]))

          Mix.shell().info("""
          #{name}
            credentials.yml.enc: #{tick(enc_present)}
            credentials.key:     #{tick(key_present)}#{if not key_present, do: " (set GBRAIN_TARGET_KEY in deploys)", else: ""}
            fly.toml:            #{tick(fly_present)}
          """)
        end)

      {:error, _} ->
        Mix.shell().info("No targets/ directory yet.")
    end

    :ok
  end

  # ── info ──────────────────────────────────────────────────────────

  def info(target) do
    Mix.shell().info("""
    target: #{target}
      credentials.yml.enc: #{Credentials.target_enc_path(target)} #{tick(File.exists?(Credentials.target_enc_path(target)))}
      credentials.key:     #{Credentials.target_key_path(target)} #{tick(File.exists?(Credentials.target_key_path(target)))}
      fly.toml:            targets/#{target}/fly.toml #{tick(File.exists?(Path.join(["targets", target, "fly.toml"])))}
    """)

    :ok
  end

  # ── generate ──────────────────────────────────────────────────────

  def generate(target) do
    target_dir = Path.join("targets", target)
    enc_path = Credentials.target_enc_path(target)
    key_path = Credentials.target_key_path(target)

    if File.exists?(enc_path) or File.exists?(key_path) do
      Mix.raise("""
      Refusing to overwrite — target already has credentials:
        #{enc_path}#{if File.exists?(enc_path), do: " (exists)", else: ""}
        #{key_path}#{if File.exists?(key_path), do: " (exists)", else: ""}
      """)
    end

    File.mkdir_p!(target_dir)

    key_b64 = Credentials.generate_key()
    File.write!(key_path, key_b64)
    File.chmod!(key_path, 0o600)

    empty_yaml = "# #{target} credentials — populated via `mix targets.edit #{target}`\n"
    key_raw = Credentials.decode_key!(key_b64)
    ciphertext = Credentials.encrypt(empty_yaml, key_raw)
    File.write!(enc_path, ciphertext)

    Mix.shell().info("""
    Generated:
      #{key_path} (gitignored — share with the team out of band)
      #{enc_path} (committed; edit with `mix targets.edit #{target}`)
    """)

    :ok
  end

  # ── edit ──────────────────────────────────────────────────────────

  @doc """
  Decrypt a target's credentials to a tmp file, open in $EDITOR,
  re-encrypt on save. Atomic rename, YAML validation, no-op detection.
  """
  def edit(target) do
    enc_path = Credentials.target_enc_path(target)

    unless File.exists?(enc_path) do
      Mix.raise("""
      No encrypted file at #{enc_path}.
      Generate one with: mix targets.generate #{target}
      """)
    end

    key = read_target_key!(target)
    plaintext = Credentials.decrypt!(File.read!(enc_path), key)

    File.mkdir_p!("tmp")

    tmp_path =
      Path.join("tmp", "credentials-#{target}-#{System.unique_integer([:positive])}.yml")

    try do
      File.write!(tmp_path, plaintext)
      File.chmod!(tmp_path, 0o600)
      before_hash = :crypto.hash(:sha256, plaintext)

      editor = System.get_env("EDITOR") || "vi"
      Mix.shell().info("Opening #{tmp_path} in #{editor}...")
      status = run_editor(editor, tmp_path)

      cond do
        status != 0 ->
          Mix.shell().error("Editor exited with status #{status} — discarding changes")

        true ->
          new_plaintext = File.read!(tmp_path)
          after_hash = :crypto.hash(:sha256, new_plaintext)

          cond do
            before_hash == after_hash ->
              Mix.shell().info("No changes — skipping re-encrypt")

            not valid_yaml?(new_plaintext) ->
              Mix.raise("""
              Edited content is not valid YAML — refusing to save.
              Your changes are still in #{tmp_path} (will be cleaned up on exit).
              """)

            true ->
              ciphertext = Credentials.encrypt(new_plaintext, key)

              new_path =
                enc_path <>
                  ".new." <> Integer.to_string(System.unique_integer([:positive]))

              write_and_sync!(new_path, ciphertext)
              File.rename!(new_path, enc_path)
              Mix.shell().info("Updated #{enc_path}")
          end
      end
    after
      _ = File.rm(tmp_path)
    end

    :ok
  end

  # ── fly_secrets ───────────────────────────────────────────────────

  @doc """
  Push every Fly platform secret for a target in one shot via
  `fly secrets import`.

  Reads:
    * `targets/<target>/secrets.env` — KEY=VALUE lines (gitignored;
      copy from `secrets.env.example`)
    * `targets/<target>/credentials.key` — master key, exported as
      `GBRAIN_TARGET_KEY`
    * `targets/<target>/fly.toml` — to learn the Fly app name

  Auto-prepends `GBRAIN_TARGET=<target>` and `GBRAIN_TARGET_KEY=<key>`
  so `secrets.env` only needs to carry the things the human/1Password
  fills in.

  Idempotent — Fly upserts each key. Existing secrets not in the file
  are left alone (use `fly secrets unset` to remove individual ones).
  """
  def fly_secrets(target) do
    secrets_path = Path.join(["targets", target, "secrets.env"])
    fly_toml_path = Path.join(["targets", target, "fly.toml"])

    unless File.exists?(secrets_path) do
      Mix.raise("""
      No #{secrets_path}.
      Copy the template:
        cp targets/#{target}/secrets.env.example targets/#{target}/secrets.env
      Then fill in the placeholders before re-running.
      """)
    end

    unless File.exists?(fly_toml_path) do
      Mix.raise("Missing #{fly_toml_path} — can't determine Fly app name.")
    end

    key_b64 = read_target_key_b64!(target)
    app_name = read_fly_app_name!(fly_toml_path)
    secrets_body = File.read!(secrets_path)

    assert_no_placeholders!(secrets_body, secrets_path)

    body =
      [
        "GBRAIN_TARGET=#{target}",
        "GBRAIN_TARGET_KEY=#{key_b64}",
        secrets_body
      ]
      |> Enum.join("\n")

    Mix.shell().info("""
    Importing Fly secrets for app=#{app_name} (target=#{target})...
    """)

    ensure_fly_token!()

    # `fly secrets import` reads KEY=VALUE pairs from stdin and exits.
    # Erlang ports have no clean "close stdin while keeping port open"
    # primitive, so write the body to a tmp file and shell-redirect.
    # The body is already on disk in secrets.env; the tmp file isn't a
    # secrecy regression. Always cleaned up in `after`.
    fly_path = flyctl_path!()

    tmp_path =
      Path.join(
        System.tmp_dir!(),
        "gbrain-fly-secrets-#{:erlang.unique_integer([:positive])}.env"
      )

    try do
      File.write!(tmp_path, body)
      File.chmod!(tmp_path, 0o600)

      status =
        Mix.shell().cmd(~s|#{fly_path} secrets import --app #{app_name} < #{tmp_path}|)

      if status != 0 do
        Mix.raise("`fly secrets import` exited with status #{status}.")
      end
    after
      File.rm(tmp_path)
    end

    Mix.shell().info("""
    Done. Mothership will pick up the new values on next deploy or
    `fly machines restart --app #{app_name}`.
    """)

    :ok
  end

  defp read_target_key_b64!(target) do
    cond do
      b64 = System.get_env("GBRAIN_TARGET_KEY") ->
        b64

      File.exists?(Credentials.target_key_path(target)) ->
        File.read!(Credentials.target_key_path(target)) |> String.trim()

      true ->
        Mix.raise("""
        No master key for target=#{target}.
        Place it at #{Credentials.target_key_path(target)}, or pass
        GBRAIN_TARGET_KEY=<base64key> in the env.
        """)
    end
  end

  @doc """
  Read the `app = "..."` line from a target's fly.toml.
  """
  @spec mothership_app_name!(String.t()) :: String.t()
  def mothership_app_name!(target) do
    fly_toml_path = Path.join(["targets", target, "fly.toml"])

    unless File.exists?(fly_toml_path) do
      Mix.raise("Missing #{fly_toml_path} — is target=#{target} set up?")
    end

    read_fly_app_name!(fly_toml_path)
  end

  @doc """
  Shared tenant Fly app name for a target. Mirrors the format
  `Adapters.Fly.Safety.app_name!/0` enforces, but built without
  booting the app — these task wrappers don't need a live config.
  """
  @spec shared_app_name!(String.t()) :: String.t()
  def shared_app_name!(target) when target in ~w(staging production) do
    "gbrain-machines-#{target}"
  end

  def shared_app_name!(target) do
    Mix.raise(
      "shared_app_name!: target must be \"staging\" or \"production\" (got #{inspect(target)})"
    )
  end

  @doc """
  Fly machine name for a unified `machines.id`. Same shape as
  `Adapters.Fly.Safety.machine_name!/1` enforces.
  """
  @spec machine_name!(pos_integer()) :: String.t()
  def machine_name!(machine_id) when is_integer(machine_id) and machine_id > 0 do
    "gbrain-machine-#{machine_id}"
  end

  def machine_name!(other) do
    Mix.raise("machine_name!: machine_id must be a positive integer (got #{inspect(other)})")
  end

  @doc """
  Locate the `flyctl` (or `fly`) binary, or raise.
  """
  @spec flyctl_path!() :: String.t()
  def flyctl_path! do
    Application.get_env(:gbrain, :flyctl_path) ||
      System.find_executable("flyctl") ||
      System.find_executable("fly") ||
      Mix.raise("""
      flyctl is not on PATH. Install it from https://fly.io/docs/flyctl/install/
      and re-run.
      """)
  end

  @doc """
  Make sure `FLY_ACCESS_TOKEN` is set in the process env (flyctl
  reads it).

  Lookup order:
    1. `FLY_ACCESS_TOKEN` already in env — use it.
    2. `<UPPER_TARGET>_FLY_ACCESS_TOKEN` in env or in `.envrc`, where
       `<UPPER_TARGET>` is the target stashed by `resolve_target!/1`.
       Primary path — `mix gbrain.harness.ssh TARGET=production` reads
       `PRODUCTION_FLY_ACCESS_TOKEN`.
    3. `FLY_API_TOKEN` in env — backwards compat / CI.
    4. `FLY_ACCESS_TOKEN` / `FLY_API_TOKEN` in `.envrc` — backwards compat.
    5. Raise with a setup hint.

  Tasks invoked through `./gb <target> ...` already have
  `FLY_ACCESS_TOKEN` set by the dispatcher (path 1). Tasks invoked
  directly (`mix gbrain.harness.ssh TARGET=staging ...`) hit path 2
  because `resolve_target!/1` stashed the target.
  """
  @spec ensure_fly_token!() :: :ok
  def ensure_fly_token! do
    target = Process.get(:gbrain_current_target)

    cond do
      # Target-specific token wins. An inherited FLY_ACCESS_TOKEN from
      # the parent shell could be from a different target (e.g. ran
      # `./gb staging` earlier in the same shell) — don't let it leak
      # cross-target and clobber what the operator just asked for.
      token = lookup_namespaced_token(target) ->
        System.put_env("FLY_ACCESS_TOKEN", token)
        :ok

      System.get_env("FLY_ACCESS_TOKEN") not in [nil, ""] ->
        :ok

      token = System.get_env("FLY_API_TOKEN") ->
        System.put_env("FLY_ACCESS_TOKEN", token)
        :ok

      token = read_dotenv_var("FLY_ACCESS_TOKEN") || read_dotenv_var("FLY_API_TOKEN") ->
        System.put_env("FLY_ACCESS_TOKEN", token)
        :ok

      true ->
        hint =
          if target do
            "Set #{String.upcase(target)}_FLY_ACCESS_TOKEN in `.envrc` " <>
              "(or run `./gb setup #{target}`)."
          else
            "Set FLY_ACCESS_TOKEN (or run `./gb setup <target>`)."
          end

        Mix.raise("No Fly token in the env. " <> hint)
    end
  end

  defp lookup_namespaced_token(nil), do: nil

  defp lookup_namespaced_token(target) do
    var = "#{String.upcase(target)}_FLY_ACCESS_TOKEN"

    case System.get_env(var) do
      val when val not in [nil, ""] -> val
      _ -> read_dotenv_var(var)
    end
  end

  @doc """
  Stream a `flyctl` invocation to the terminal. Returns the exit
  status (raises on non-zero by default).

  Pass `tunnel: true` for commands that ride flyctl's WireGuard agent
  (anything that talks over the private 6PN — `ssh`, `proxy`, `redis`
  consoles, …). On first invocation per machine the tunnel is cold;
  this preflight enables WS-fallback on the agent so the call works
  without a manual `flyctl wireguard websockets enable`.
  """
  @spec flyctl!([String.t()], keyword()) :: :ok
  def flyctl!(args, opts \\ []) when is_list(args) do
    ensure_fly_token!()
    if Keyword.get(opts, :tunnel, false), do: ensure_fly_tunnel!()
    fly = flyctl_path!()

    cmd = Enum.join([shell_escape(fly) | Enum.map(args, &shell_escape/1)], " ")
    status = Mix.shell().cmd(cmd)

    cond do
      status == 0 ->
        :ok

      Keyword.get(opts, :raise?, true) ->
        Mix.raise("`flyctl #{Enum.join(args, " ")}` exited with status #{status}.")

      true ->
        :ok
    end
  end

  @doc """
  Make sure flyctl's WireGuard agent will accept WebSocket tunnels.

  Why we need this: flyctl `ssh console`, `proxy`, etc. dial 6PN
  through a local agent that speaks WireGuard; on networks where raw
  UDP is blocked (many corp/cafe wifis) the agent silently fails
  with "tunnel unavailable" until you enable the WS fallback. Once
  enabled it sticks across reboots, so this is idempotent — but
  agents and fresh machines hit the cold-start version every time.

  Idempotent. Errors are swallowed: if `flyctl wireguard websockets
  enable` itself fails (e.g. flyctl isn't logged in), the next
  flyctl call surfaces the real reason.
  """
  @spec ensure_fly_tunnel!() :: :ok
  def ensure_fly_tunnel! do
    if Process.get(:gbrain_fly_tunnel_enabled, false) do
      :ok
    else
      fly = flyctl_path!()
      _ = System.cmd(fly, ["wireguard", "websockets", "enable"], stderr_to_stdout: true)
      Process.put(:gbrain_fly_tunnel_enabled, true)
      :ok
    end
  end

  defp read_fly_app_name!(fly_toml_path) do
    fly_toml_path
    |> File.read!()
    |> String.split("\n")
    |> Enum.find_value(fn line ->
      case Regex.run(~r/^\s*app\s*=\s*"([^"]+)"\s*$/, line) do
        [_, name] -> name
        _ -> nil
      end
    end) ||
      Mix.raise("""
      Could not find an `app = "..."` line in #{fly_toml_path}.
      """)
  end

  # Lookup a single var in `.envrc` at the repo root without mutating
  # the surrounding env. Mirrors the loader in `config/runtime.exs`.
  # Tolerates direnv-style `export KEY=VALUE` lines and direnv helpers
  # like `PATH_add .` that the runtime.exs loader also skips.
  defp read_dotenv_var(key) do
    if File.exists?(".envrc") do
      ".envrc"
      |> File.stream!()
      |> Enum.find_value(fn line ->
        line = line |> String.trim() |> String.replace_prefix("export ", "")

        case line do
          "" ->
            nil

          "#" <> _ ->
            nil

          _ ->
            case String.split(line, "=", parts: 2) do
              [k, v] ->
                if String.trim(k) == key do
                  v |> String.trim() |> String.trim("\"") |> String.trim("'")
                end

              _ ->
                nil
            end
        end
      end)
    end
  end

  defp shell_escape(arg) do
    if String.match?(arg, ~r/^[A-Za-z0-9_\-.\/=:@]+$/) do
      arg
    else
      "'" <> String.replace(arg, "'", "'\\''") <> "'"
    end
  end

  defp assert_no_placeholders!(body, path) do
    if String.contains?(body, "REPLACE_ME") do
      Mix.raise("""
      #{path} still contains REPLACE_ME placeholders.
      Fill in real values (from 1Password / `mix phx.gen.secret` /
      `fly mpg attach`) before importing.
      """)
    end
  end

  # ── helpers ───────────────────────────────────────────────────────

  defp read_target_key!(target) do
    cond do
      b64 = System.get_env("GBRAIN_TARGET_KEY") ->
        Credentials.decode_key!(b64)

      File.exists?(Credentials.target_key_path(target)) ->
        Credentials.decode_key!(File.read!(Credentials.target_key_path(target)))

      true ->
        Mix.raise("""
        No master key for target=#{target}.
        Place the key at #{Credentials.target_key_path(target)},
        or pass GBRAIN_TARGET_KEY=<base64key> in the env.
        """)
    end
  end

  defp run_editor(editor, tmp_path) do
    [cmd | extra_args] = OptionParser.split(editor)

    exe =
      System.find_executable(cmd) ||
        Mix.raise("""
        EDITOR command not found on PATH: #{inspect(cmd)}
        Set EDITOR to an absolute path or an executable on your PATH.
        """)

    port =
      Port.open(
        {:spawn_executable, exe},
        [:exit_status, :nouse_stdio, args: extra_args ++ [tmp_path]]
      )

    receive do
      {^port, {:exit_status, status}} -> status
    after
      60 * 60 * 1000 ->
        Port.close(port)
        Mix.raise("Editor did not exit within 1 hour — aborting.")
    end
  end

  defp valid_yaml?(content) do
    case YamlElixir.read_from_string(content) do
      {:ok, _} -> true
      _ -> false
    end
  end

  defp write_and_sync!(path, content) do
    {:ok, fd} = :file.open(path, [:write, :binary, :raw])

    try do
      :ok = :file.write(fd, content)
      :ok = :file.sync(fd)
    after
      :file.close(fd)
    end
  end

  defp tick(true), do: "✓"
  defp tick(false), do: "✗"
end
