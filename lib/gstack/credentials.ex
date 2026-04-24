defmodule GStack.Credentials do
  @moduledoc """
  Encrypted config loader. One master key per credentials file unlocks
  `config/credentials/<name>.yml.enc`. Uses Cloak's AES-GCM cipher.

  Two ways to identify *which* credentials to load + how to decrypt them:

  1. **`CREDENTIALS_KEY` env var, prefixed**: `"staging:<base64key>"` — the
     prefix names the file (`staging.yml.enc`), the suffix is the master
     key. One env var carries both pieces; they ship as a unit, can't
     mismatch.

  2. **`CREDENTIALS_KEY` env var, bare**: `"<base64key>"` — no name
     prefix. Caller picks the file (typically from `Mix.env()`).

  3. **No env var, disk fallback**: read `<name>.key` from disk. Used in
     local dev where setting an env var per `mix` invocation is annoying.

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
      case parse_env_key() do
        {_name, b64} -> b64
        nil -> read_key_file(env)
      end

    b64 ||
      raise """
      No credentials key found for env=#{env}.
      Set CREDENTIALS_KEY env var (optionally prefixed: "#{env}:<base64key>"),
      or place key at #{key_path(env)}.
      Generate one with: mix credentials.generate ENV=#{env}
      """

    decode_key!(b64)
  end

  @doc """
  Parse `CREDENTIALS_KEY` env var. Two value formats supported:

    * `"<name>:<base64key>"` — explicit. Returns `{name, b64key}`.
    * `"<base64key>"` — bare. Returns `{nil, b64key}`. Caller picks
      which file to load.

  Returns `nil` if the env var is unset.
  """
  @spec parse_env_key() :: {String.t() | nil, String.t()} | nil
  def parse_env_key do
    case System.get_env("CREDENTIALS_KEY") do
      nil ->
        nil

      str ->
        case String.split(str, ":", parts: 2) do
          [name, b64] when name != "" -> {name, b64}
          [bare] -> {nil, bare}
        end
    end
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
