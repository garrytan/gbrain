defmodule Mix.Tasks.Credentials.Generate do
  @moduledoc """
  Generate a new master key + empty encrypted credentials file for an env.

      mix credentials.generate ENV=dev

  Writes `config/credentials/<env>.key` (gitignored) and
  `config/credentials/<env>.yml.enc` (committed).

  Fails if either file already exists — use `credentials.edit` to modify
  existing credentials or `credentials.rotate` (TODO) to change the key.
  """
  use Mix.Task
  use Boundary, top_level?: true, deps: [GStack]

  alias GStack.Credentials

  @shortdoc "Generate credentials key + empty encrypted file"

  @impl Mix.Task
  def run(args) do
    env = parse_env!(args)
    key_path = Credentials.key_path(env)
    enc_path = Credentials.enc_path(env)

    if File.exists?(key_path) do
      Mix.raise("Key already exists at #{key_path}. Refusing to overwrite.")
    end

    if File.exists?(enc_path) do
      Mix.raise("Encrypted file already exists at #{enc_path}. Refusing to overwrite.")
    end

    File.mkdir_p!(Credentials.dir())

    key_b64 = Credentials.generate_key()
    File.write!(key_path, key_b64)
    File.chmod!(key_path, 0o600)

    empty_yaml = """
    # #{env} credentials — edit with: mix credentials.edit ENV=#{env}
    """

    key_raw = Credentials.decode_key!(key_b64)
    ciphertext = Credentials.encrypt(empty_yaml, key_raw)
    File.write!(enc_path, ciphertext)

    Mix.shell().info("Generated #{key_path} (gitignored)")
    Mix.shell().info("Generated #{enc_path} (commit this)")
    Mix.shell().info("")
    Mix.shell().info("Edit with: mix credentials.edit ENV=#{env}")
  end

  defp parse_env!(args) do
    case Enum.find(args, &String.starts_with?(&1, "ENV=")) do
      nil -> Mix.raise("Usage: mix credentials.generate ENV=<env>")
      "ENV=" <> env -> env
    end
  end
end
