defmodule GBrain.Credentials do
  @moduledoc """
  Encrypted config loader. AES-GCM ciphertext + a 32-byte master key.

  Two layouts coexist, because the **deploy target** ("which prod is
  this — staging-prod or production-prod?") is a different concept
  from `MIX_ENV` (`:dev` / `:test` / `:prod`):

  - **Targets** — `targets/<name>/credentials.{yml.enc,key}`. Used at
    runtime in a release: the `GBRAIN_TARGET` env var names the
    target (`staging`, `production`); the master key comes from the
    `GBRAIN_TARGET_KEY` env var (a Fly secret in production).
  - **Mix env** — `config/credentials/<env>.{yml.enc,key}`. Used when
    running `mix` locally: dev and test live here. Master key reads
    from disk (`<env>.key`, gitignored except for `test.key`).

  Targets and mix envs are not the same axis. A staging release is
  built with `MIX_ENV=:prod` and runs with `GBRAIN_TARGET=staging`.

  Returns a map with string keys.
  """

  @tag "CRED.V1"

  # ── Loading ───────────────────────────────────────────────────────

  @doc """
  Convenience for the mix-env layout: load `config/credentials/<env>.yml.enc`,
  reading the master key from `<env>.key` on disk (or the legacy
  `CREDENTIALS_KEY` env var). Used by `runtime.exs` for dev/test.
  """
  @spec load_mix_env(atom() | String.t()) :: map()
  def load_mix_env(env) when is_atom(env), do: load_mix_env(Atom.to_string(env))

  def load_mix_env(env) when is_binary(env) do
    path = mix_env_enc_path(env)

    unless File.exists?(path) do
      raise """
      No encrypted credentials file at #{path}.
      Generate one with: mix credentials.generate ENV=#{env}
      """
    end

    decrypt_yaml!(File.read!(path), mix_env_key_b64!(env))
  end

  @doc """
  Convenience for the target layout: load
  `targets/<target>/credentials.yml.enc`, reading the master key from
  `GBRAIN_TARGET_KEY` (release) or `targets/<target>/credentials.key`
  (local).
  """
  @spec load_target(String.t()) :: map()
  def load_target(target) when is_binary(target) do
    path = target_enc_path(target)

    unless File.exists?(path) do
      raise """
      No encrypted credentials file at #{path}.
      Generate one with: mix targets.generate #{target}
      """
    end

    decrypt_yaml!(File.read!(path), target_key_b64!(target))
  end

  defp decrypt_yaml!(ciphertext, key_b64) do
    key = decode_key!(key_b64)
    yaml = decrypt!(ciphertext, key)
    YamlElixir.read_from_string!(yaml) || %{}
  end

  # ── Path helpers ──────────────────────────────────────────────────

  @doc "Encrypted credentials file path for a deploy target."
  @spec target_enc_path(String.t()) :: Path.t()
  def target_enc_path(target) when is_binary(target),
    do: Path.join([root(), "targets", target, "credentials.yml.enc"])

  @doc "Master key file path for a deploy target (local convenience)."
  @spec target_key_path(String.t()) :: Path.t()
  def target_key_path(target) when is_binary(target),
    do: Path.join([root(), "targets", target, "credentials.key"])

  @doc "Encrypted credentials file path for a Mix env (dev/test)."
  @spec mix_env_enc_path(atom() | String.t()) :: Path.t()
  def mix_env_enc_path(env) when is_atom(env), do: mix_env_enc_path(Atom.to_string(env))

  def mix_env_enc_path(env) when is_binary(env),
    do: Path.join(mix_env_dir(), "#{env}.yml.enc")

  @doc "Master key file path for a Mix env (dev/test)."
  @spec mix_env_key_path(atom() | String.t()) :: Path.t()
  def mix_env_key_path(env) when is_atom(env), do: mix_env_key_path(Atom.to_string(env))

  def mix_env_key_path(env) when is_binary(env),
    do: Path.join(mix_env_dir(), "#{env}.key")

  # `CREDENTIALS_DIR` is a test seam — points at a tmp dir mimicking
  # `config/credentials/`. Outside tests we use cwd or RELEASE_ROOT.
  defp mix_env_dir do
    cond do
      dir = System.get_env("CREDENTIALS_DIR") -> dir
      true -> Path.join([root(), "config", "credentials"])
    end
  end

  defp root do
    System.get_env("RELEASE_ROOT") || File.cwd!()
  end

  # ── Key fetching ──────────────────────────────────────────────────

  defp target_key_b64!(target) do
    cond do
      b64 = System.get_env("GBRAIN_TARGET_KEY") -> b64
      File.exists?(target_key_path(target)) -> File.read!(target_key_path(target))
      true -> raise key_missing_message(:target, target)
    end
  end

  defp mix_env_key_b64!(env) do
    cond do
      # Legacy CREDENTIALS_KEY env var, prefixed (`name:b64`) or bare.
      str = System.get_env("CREDENTIALS_KEY") ->
        case String.split(str, ":", parts: 2) do
          [_name, b64] -> b64
          [bare] -> bare
        end

      File.exists?(mix_env_key_path(env)) ->
        File.read!(mix_env_key_path(env))

      true ->
        raise key_missing_message(:mix_env, env)
    end
  end

  defp key_missing_message(:target, target) do
    """
    No credentials key found for target=#{target}.
    Set GBRAIN_TARGET_KEY env var, or place key at #{target_key_path(target)}.
    Generate one with: mix targets.generate #{target}
    """
  end

  defp key_missing_message(:mix_env, env) do
    """
    No credentials key found for env=#{env}.
    Place key at #{mix_env_key_path(env)}.
    Generate one with: mix credentials.generate ENV=#{env}
    """
  end

  # ── Cipher primitives ─────────────────────────────────────────────

  @doc "Encrypt plaintext with the given 32-byte raw key."
  def encrypt(plaintext, key) when is_binary(plaintext) and is_binary(key) do
    {:ok, ciphertext} =
      Cloak.Ciphers.AES.GCM.encrypt(plaintext, tag: @tag, key: key)

    ciphertext
  end

  @doc "Decrypt ciphertext with the given 32-byte raw key. Raises on auth failure."
  def decrypt!(ciphertext, key) when is_binary(ciphertext) and is_binary(key) do
    case Cloak.Ciphers.AES.GCM.decrypt(ciphertext, tag: @tag, key: key) do
      {:ok, plaintext} when is_binary(plaintext) ->
        plaintext

      _ ->
        raise "credentials decrypt failed — wrong key or tampered file"
    end
  end

  @doc "Mint a fresh base64-encoded 32-byte key."
  def generate_key do
    32 |> :crypto.strong_rand_bytes() |> Base.encode64()
  end

  @doc "Decode a base64-encoded 32-byte key. Raises if malformed."
  def decode_key!(b64) when is_binary(b64) do
    case Base.decode64(String.trim(b64)) do
      {:ok, raw} when byte_size(raw) == 32 -> raw
      _ -> raise "credentials key must be base64-encoded 32 bytes"
    end
  end

  @doc "Fetch a required nested value. Raises a clear error if missing."
  def fetch!(creds, path) when is_list(path) do
    case get_in(creds, path) do
      nil -> raise "credentials missing required key: #{Enum.join(path, ".")}"
      value -> value
    end
  end

  # ── Env-var exports for OS-level consumers ────────────────────────

  # YAML key → OS env var. Secrets that are easier to consume via the
  # environment than Application config (e.g. things the provisioner
  # forwards to child processes) are populated here at boot.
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

  # ── Backwards-compat shims (used by existing mix tasks until they
  #    migrate to the per-axis API) ──────────────────────────────────

  @doc false
  def load(env), do: load_mix_env(env)

  @doc false
  def enc_path(env), do: mix_env_enc_path(env)

  @doc false
  def key_path(env), do: mix_env_key_path(env)

  @doc false
  def fetch_key!(env), do: decode_key!(mix_env_key_b64!(env))

  @doc false
  def dir, do: mix_env_dir()

  @doc false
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
end
