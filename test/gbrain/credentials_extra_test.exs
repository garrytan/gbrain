defmodule GBrain.CredentialsExtraTest do
  @moduledoc """
  Coverage for the smaller public surface of `GBrain.Credentials` that
  the existing encrypt/decrypt + load tests don't reach:

    - decode_key!/1, generate_key/0 (key primitives)
    - target_enc_path/1, target_key_path/1, mix_env_enc_path/1,
      mix_env_key_path/1 (path resolvers; both atom + binary)
    - fetch!/2 (nested-fetch happy + missing key)
    - parse_env_key/0 (legacy CREDENTIALS_KEY parsing — prefixed,
      bare, missing)
    - load_mix_env / load_target round-trips via the CREDENTIALS_DIR
      test seam, with a real encrypted file written to a tmp dir.
  """

  use ExUnit.Case, async: false
  alias GBrain.Credentials

  describe "decode_key!/1" do
    test "round-trips against generate_key/0" do
      b64 = Credentials.generate_key()
      raw = Credentials.decode_key!(b64)
      assert byte_size(raw) == 32
    end

    test "tolerates surrounding whitespace (file reads keep the trailing \\n)" do
      b64 = Credentials.generate_key()
      raw = Credentials.decode_key!("\n  " <> b64 <> "  \n")
      assert byte_size(raw) == 32
    end

    test "raises on the wrong byte length" do
      short = Base.encode64(:crypto.strong_rand_bytes(16))

      assert_raise RuntimeError, ~r/32 bytes/, fn ->
        Credentials.decode_key!(short)
      end
    end

    test "raises on non-base64 garbage" do
      assert_raise RuntimeError, ~r/32 bytes/, fn ->
        Credentials.decode_key!("not-base64-!!")
      end
    end
  end

  describe "path helpers" do
    setup do
      # `root/0` reads RELEASE_ROOT when present. Pin it so the
      # path-builder output is stable across machines.
      prior = System.get_env("RELEASE_ROOT")
      System.put_env("RELEASE_ROOT", "/srv/gbrain")

      on_exit(fn ->
        case prior do
          nil -> System.delete_env("RELEASE_ROOT")
          v -> System.put_env("RELEASE_ROOT", v)
        end
      end)
    end

    test "target_enc_path/1 nests under targets/<name>" do
      assert Credentials.target_enc_path("staging") ==
               "/srv/gbrain/targets/staging/credentials.yml.enc"
    end

    test "target_key_path/1 has the matching .key sibling" do
      assert Credentials.target_key_path("staging") ==
               "/srv/gbrain/targets/staging/credentials.key"
    end

    test "mix_env_enc_path/1 accepts both atom and binary" do
      # CREDENTIALS_DIR overrides root + config dir entirely; test the
      # bare RELEASE_ROOT-derived layout instead.
      System.delete_env("CREDENTIALS_DIR")

      assert Credentials.mix_env_enc_path(:dev) ==
               "/srv/gbrain/config/credentials/dev.yml.enc"

      assert Credentials.mix_env_enc_path("dev") ==
               "/srv/gbrain/config/credentials/dev.yml.enc"
    end

    test "mix_env_key_path/1 has the matching .key sibling" do
      System.delete_env("CREDENTIALS_DIR")

      assert Credentials.mix_env_key_path(:test) ==
               "/srv/gbrain/config/credentials/test.key"
    end

    test "CREDENTIALS_DIR env seam wins over RELEASE_ROOT/cwd" do
      System.put_env("CREDENTIALS_DIR", "/tmp/credstack")

      assert Credentials.mix_env_enc_path(:dev) == "/tmp/credstack/dev.yml.enc"
      assert Credentials.mix_env_key_path(:dev) == "/tmp/credstack/dev.key"

      System.delete_env("CREDENTIALS_DIR")
    end
  end

  describe "fetch!/2 — nested map drill-down" do
    test "returns the value at the path when present" do
      creds = %{"stripe" => %{"public_key" => "pk_test_123"}}
      assert Credentials.fetch!(creds, ["stripe", "public_key"]) == "pk_test_123"
    end

    test "raises with a path hint when the key is missing" do
      creds = %{"stripe" => %{}}

      err =
        assert_raise RuntimeError, ~r/stripe\.public_key/, fn ->
          Credentials.fetch!(creds, ["stripe", "public_key"])
        end

      assert err.message =~ "missing required key"
    end

    test "raises when the entire branch is absent" do
      assert_raise RuntimeError, ~r/foo\.bar/, fn ->
        Credentials.fetch!(%{}, ["foo", "bar"])
      end
    end
  end

  describe "parse_env_key/0 (legacy CREDENTIALS_KEY)" do
    setup do
      prior = System.get_env("CREDENTIALS_KEY")

      on_exit(fn ->
        if prior,
          do: System.put_env("CREDENTIALS_KEY", prior),
          else: System.delete_env("CREDENTIALS_KEY")
      end)

      :ok
    end

    test "missing env var → nil" do
      System.delete_env("CREDENTIALS_KEY")
      assert Credentials.parse_env_key() == nil
    end

    test "bare base64 → {nil, b64}" do
      System.put_env("CREDENTIALS_KEY", "bareb64")
      assert Credentials.parse_env_key() == {nil, "bareb64"}
    end

    test "prefixed `<name>:<b64>` → {name, b64}" do
      System.put_env("CREDENTIALS_KEY", "production:b64here")
      assert Credentials.parse_env_key() == {"production", "b64here"}
    end

    test "empty name (`:b64`) is currently a CaseClauseError (no fallthrough)" do
      # `String.split(":b64", ":", parts: 2)` gives `["", "b64"]`. The
      # `[name, b64] when name != ""` guard rejects it; `[bare]`
      # doesn't match arity-2; there's no other clause. Today this
      # crashes. Pin that as a known behavior so changing it is a
      # conscious update — the env var is opaque user input, so a
      # graceful fallback would be friendlier, but we don't ship a
      # behavior change in a coverage PR.
      System.put_env("CREDENTIALS_KEY", ":b64only")
      assert_raise CaseClauseError, fn -> Credentials.parse_env_key() end
    end
  end

  describe "load_mix_env/1 — full round-trip" do
    setup do
      tmp = Path.join(System.tmp_dir!(), "gbrain-cred-test-#{System.unique_integer([:positive])}")
      File.mkdir_p!(tmp)
      System.put_env("CREDENTIALS_DIR", tmp)

      on_exit(fn ->
        System.delete_env("CREDENTIALS_DIR")
        File.rm_rf!(tmp)
      end)

      %{tmp: tmp}
    end

    test "writes + reads back a real encrypted yaml file", %{tmp: tmp} do
      key_b64 = Credentials.generate_key()
      raw_key = Credentials.decode_key!(key_b64)

      yaml = """
      stripe:
        secret_key: "sk_test_round_trip"
        public_key: "pk_test_round_trip"
      """

      ciphertext = Credentials.encrypt(yaml, raw_key)
      File.write!(Path.join(tmp, "dev.yml.enc"), ciphertext)
      File.write!(Path.join(tmp, "dev.key"), key_b64)

      assert %{"stripe" => %{"secret_key" => "sk_test_round_trip"}} =
               Credentials.load_mix_env(:dev)
    end

    test "raises a helpful error when the file is missing", %{tmp: _tmp} do
      assert_raise RuntimeError, ~r/No encrypted credentials file/, fn ->
        Credentials.load_mix_env(:does_not_exist)
      end
    end
  end

  describe "load_target/1 — round-trip via RELEASE_ROOT + GBRAIN_TARGET_KEY" do
    setup do
      tmp =
        Path.join(System.tmp_dir!(), "gbrain-target-#{System.unique_integer([:positive])}")

      File.mkdir_p!(Path.join([tmp, "targets", "staging"]))

      prior_root = System.get_env("RELEASE_ROOT")
      prior_key = System.get_env("GBRAIN_TARGET_KEY")
      System.put_env("RELEASE_ROOT", tmp)

      on_exit(fn ->
        if prior_root,
          do: System.put_env("RELEASE_ROOT", prior_root),
          else: System.delete_env("RELEASE_ROOT")

        if prior_key,
          do: System.put_env("GBRAIN_TARGET_KEY", prior_key),
          else: System.delete_env("GBRAIN_TARGET_KEY")

        File.rm_rf!(tmp)
      end)

      %{tmp: tmp}
    end

    test "reads encrypted yaml from targets/<t>/credentials.yml.enc using the env key",
         %{tmp: tmp} do
      key_b64 = Credentials.generate_key()
      raw_key = Credentials.decode_key!(key_b64)

      yaml = "stripe:\n  api_key: \"sk_test_target\"\n"
      ciphertext = Credentials.encrypt(yaml, raw_key)
      File.write!(Path.join([tmp, "targets", "staging", "credentials.yml.enc"]), ciphertext)

      System.put_env("GBRAIN_TARGET_KEY", key_b64)

      assert %{"stripe" => %{"api_key" => "sk_test_target"}} =
               Credentials.load_target("staging")
    end

    test "falls back to the on-disk credentials.key when GBRAIN_TARGET_KEY isn't set",
         %{tmp: tmp} do
      System.delete_env("GBRAIN_TARGET_KEY")

      key_b64 = Credentials.generate_key()
      raw_key = Credentials.decode_key!(key_b64)

      yaml = "stripe:\n  api_key: \"sk_test_target_disk\"\n"
      ciphertext = Credentials.encrypt(yaml, raw_key)
      File.write!(Path.join([tmp, "targets", "staging", "credentials.yml.enc"]), ciphertext)
      File.write!(Path.join([tmp, "targets", "staging", "credentials.key"]), key_b64)

      assert %{"stripe" => %{"api_key" => "sk_test_target_disk"}} =
               Credentials.load_target("staging")
    end

    test "raises when the encrypted file is missing" do
      System.delete_env("GBRAIN_TARGET_KEY")

      assert_raise RuntimeError, ~r/No encrypted credentials file/, fn ->
        Credentials.load_target("nonesuch")
      end
    end
  end

  describe "load/1 + key_path/1 + enc_path/1 + dir/0 + fetch_key!/1 (back-compat shims)" do
    setup do
      tmp =
        Path.join(System.tmp_dir!(), "gbrain-cred-compat-#{System.unique_integer([:positive])}")

      File.mkdir_p!(tmp)
      System.put_env("CREDENTIALS_DIR", tmp)

      on_exit(fn ->
        System.delete_env("CREDENTIALS_DIR")
        File.rm_rf!(tmp)
      end)

      %{tmp: tmp}
    end

    test "the shims forward to the named-axis functions", %{tmp: tmp} do
      assert Credentials.dir() == tmp
      assert Credentials.enc_path(:dev) == Path.join(tmp, "dev.yml.enc")
      assert Credentials.key_path(:dev) == Path.join(tmp, "dev.key")

      key_b64 = Credentials.generate_key()
      File.write!(Credentials.key_path(:dev), key_b64)

      assert Credentials.fetch_key!(:dev) == Credentials.decode_key!(key_b64)
    end
  end
end
