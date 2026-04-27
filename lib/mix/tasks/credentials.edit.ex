defmodule Mix.Tasks.Credentials.Edit do
  @moduledoc """
  Decrypt credentials to a tmp file, open $EDITOR, re-encrypt on save.

      mix credentials.edit ENV=dev
      EDITOR=nano mix credentials.edit ENV=prod

  Safety:
    - Tmp file always deleted (try/after), even on editor crash or ctrl-c.
    - Edited content is parsed as YAML before re-encrypting; invalid YAML
      aborts the save so you never end up with an un-bootable file.
    - No-op detection: if content unchanged, skip re-encrypt (avoids noisy
      git diffs where only the IV rotates).
    - Atomic rename: write to a unique `.enc.new.<random>` staging file,
      fsync it, then rename over the original. If the re-encrypt fails,
      the original is untouched. The unique suffix avoids concurrent-edit
      collisions on the staging path.
  """
  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  alias GBrain.Credentials

  @shortdoc "Edit encrypted credentials for an env"

  @impl Mix.Task
  def run(args) do
    env = parse_env!(args)
    enc_path = Credentials.enc_path(env)

    unless File.exists?(enc_path) do
      Mix.raise("""
      No encrypted file at #{enc_path}.
      Generate one with: mix credentials.generate ENV=#{env}
      """)
    end

    key = Credentials.fetch_key!(env)
    plaintext = Credentials.decrypt!(File.read!(enc_path), key)

    File.mkdir_p!("tmp")

    tmp_path =
      Path.join("tmp", "credentials-#{env}-#{System.unique_integer([:positive])}.yml")

    try do
      File.write!(tmp_path, plaintext)
      File.chmod!(tmp_path, 0o600)
      before_hash = :crypto.hash(:sha256, plaintext)

      editor = System.get_env("EDITOR") || "vi"
      Mix.shell().info("Opening #{tmp_path} in #{editor}...")

      # Spawn the editor via Port with :nouse_stdio so fd 0/1/2 are inherited
      # from BEAM (the user's terminal), giving nano/vim a real TTY. The
      # usual System.cmd / Mix.shell().cmd paths go through ports that pipe
      # stdio, detaching the child from the TTY — which breaks raw-mode input.
      status = run_editor(editor, tmp_path)

      if status != 0 do
        Mix.shell().error("Editor exited with status #{status} — discarding changes")
      else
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
            # Unique staging suffix so two concurrent edits can't clobber each
            # other's .new file mid-rename.
            new_path =
              enc_path <> ".new." <> Integer.to_string(System.unique_integer([:positive]))

            write_and_sync!(new_path, ciphertext)
            File.rename!(new_path, enc_path)
            Mix.shell().info("Updated #{enc_path}")
        end
      end
    after
      _ = File.rm(tmp_path)
    end
  end

  defp run_editor(editor, tmp_path) do
    # OptionParser.split handles shell-style quoting, so EDITOR values like
    # `"/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code" --wait`
    # tokenize correctly.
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
      # 1h ceiling so a stuck editor doesn't hang the Mix task forever.
      # Ctrl-C is still the primary escape hatch.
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

  defp parse_env!(args) do
    case Enum.find(args, &String.starts_with?(&1, "ENV=")) do
      nil -> Mix.raise("Usage: mix credentials.edit ENV=<env>")
      "ENV=" <> env -> env
    end
  end
end
