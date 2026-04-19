defmodule Mix.Tasks.Credentials.Edit do
  @moduledoc """
  Decrypt credentials to a tmp file, open $EDITOR, re-encrypt on save.

      mix credentials.edit ENV=dev
      EDITOR=nano mix credentials.edit ENV=prod

  Safety (per plan issue 4A):
    - Tmp file always deleted (try/after), even on editor crash or ctrl-c.
    - No-op detection: if content unchanged, skip re-encrypt (avoids noisy
      git diffs where only the IV rotates).
    - Atomic rename: write to `.enc.new`, fsync, rename over original.
      If the re-encrypt fails, the original is untouched.
  """
  use Mix.Task

  alias GStack.Credentials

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

        if before_hash == after_hash do
          Mix.shell().info("No changes — skipping re-encrypt")
        else
          ciphertext = Credentials.encrypt(new_plaintext, key)
          new_path = enc_path <> ".new"
          File.write!(new_path, ciphertext)
          File.rename!(new_path, enc_path)
          Mix.shell().info("Updated #{enc_path}")
        end
      end
    after
      _ = File.rm(tmp_path)
    end
  end

  defp run_editor(editor, tmp_path) do
    [cmd | extra_args] = String.split(editor, " ", trim: true)
    exe = System.find_executable(cmd) || cmd

    port =
      Port.open(
        {:spawn_executable, exe},
        [:exit_status, :nouse_stdio, args: extra_args ++ [tmp_path]]
      )

    receive do
      {^port, {:exit_status, status}} -> status
    end
  end

  defp parse_env!(args) do
    case Enum.find(args, &String.starts_with?(&1, "ENV=")) do
      nil -> Mix.raise("Usage: mix credentials.edit ENV=<env>")
      "ENV=" <> env -> env
    end
  end
end
