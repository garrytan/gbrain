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

  @doc "Resolve a target name from positional args or the GBRAIN_TARGET env var."
  @spec resolve_target!([String.t()]) :: String.t()
  def resolve_target!(args) do
    case args do
      [target | _] when is_binary(target) and target != "" ->
        target

      _ ->
        case System.get_env("GBRAIN_TARGET") do
          target when is_binary(target) and target != "" ->
            target

          _ ->
            Mix.raise("""
            No target specified.
              mix targets.<verb> <name>          (positional)
              GBRAIN_TARGET=<name> mix targets.<verb>   (env var)
            """)
        end
    end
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
