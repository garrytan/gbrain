defmodule GStack.Credentials do
  @moduledoc """
  Encrypted config loader. One master key per environment unlocks
  `config/credentials/<env>.yml.enc`. Uses Cloak's AES-GCM cipher.

  Key lookup order:
    1. `CREDENTIALS_KEY` env var (base64-encoded 32 bytes) — prod
    2. `config/credentials/<env>.key` file — dev/test/staging

  Returns a map with string keys.
  """

  @tag "CRED.V1"

  def load(env) when is_atom(env), do: load(Atom.to_string(env))

  def load(env) when is_binary(env) do
    path = enc_path(env)

    unless File.exists?(path) do
      raise """
      No encrypted credentials file at #{path}.
      Generate one with: mix credentials.generate ENV=#{env}
      """
    end

    key = fetch_key!(env)
    yaml = decrypt!(File.read!(path), key)
    YamlElixir.read_from_string!(yaml) || %{}
  end

  @doc """
  Fetch a required nested value. Raises a clear error if missing.
  Usage: `Credentials.fetch!(creds, ["stripe", "secret_key"])`
  """
  def fetch!(creds, path) when is_list(path) do
    case get_in(creds, path) do
      nil -> raise "credentials missing required key: #{Enum.join(path, ".")}"
      value -> value
    end
  end

  # YAML key → OS env var. Secrets that are easier to consume via the environment
  # than Application config (e.g. things the provisioner forwards to child
  # processes) are populated here at boot.
  @env_exports [{"anthropic_api_key", "ANTHROPIC_API_KEY"}]

  @doc """
  Export credential values as OS env vars for code that reads via
  `System.get_env/1`. Overwrites any existing value.
  """
  def export_env(creds) when is_map(creds) do
    for {yaml_key, env_var} <- @env_exports,
        value = creds[yaml_key],
        is_binary(value) and value != "" do
      System.put_env(env_var, value)
      env_var
    end
  end

  def encrypt(plaintext, key) when is_binary(plaintext) and is_binary(key) do
    {:ok, ciphertext} =
      Cloak.Ciphers.AES.GCM.encrypt(plaintext, tag: @tag, key: key)

    ciphertext
  end

  def decrypt!(ciphertext, key) when is_binary(ciphertext) and is_binary(key) do
    # Cloak's AES.GCM returns {:ok, :error} when the GCM auth tag fails
    # (wrong key or tampered ciphertext). A successful decrypt returns
    # {:ok, plaintext_binary}.
    case Cloak.Ciphers.AES.GCM.decrypt(ciphertext, tag: @tag, key: key) do
      {:ok, plaintext} when is_binary(plaintext) ->
        plaintext

      _ ->
        raise "credentials decrypt failed — wrong CREDENTIALS_KEY or tampered file"
    end
  end

  def generate_key do
    32 |> :crypto.strong_rand_bytes() |> Base.encode64()
  end

  def decode_key!(b64) when is_binary(b64) do
    case Base.decode64(String.trim(b64)) do
      {:ok, raw} when byte_size(raw) == 32 -> raw
      _ -> raise "CREDENTIALS_KEY must be base64-encoded 32 bytes"
    end
  end

  def fetch_key!(env) do
    b64 =
      System.get_env("CREDENTIALS_KEY") ||
        read_key_file(env) ||
        raise """
        No credentials key found for env=#{env}.
        Set CREDENTIALS_KEY env var, or place key at #{key_path(env)}.
        Generate one with: mix credentials.generate ENV=#{env}
        """

    decode_key!(b64)
  end

  def enc_path(env), do: Path.join(dir(), "#{env}.yml.enc")
  def key_path(env), do: Path.join(dir(), "#{env}.key")

  # `CREDENTIALS_DIR` is a test seam so we can point at a tmp dir per test.
  # In a release, mix's `copy_credentials` step ships `config/credentials/*.yml.enc`
  # under `$RELEASE_ROOT/config/credentials`, so we prefer that when available.
  # Outside a release we fall back to `config/credentials` relative to cwd,
  # which is correct for `mix` invocations (cwd == project root).
  @doc false
  def dir do
    cond do
      dir = System.get_env("CREDENTIALS_DIR") -> dir
      root = System.get_env("RELEASE_ROOT") -> Path.join([root, "config", "credentials"])
      true -> Path.join(["config", "credentials"])
    end
  end

  defp read_key_file(env) do
    path = key_path(env)
    if File.exists?(path), do: File.read!(path), else: nil
  end
end
