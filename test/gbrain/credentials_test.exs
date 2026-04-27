defmodule GBrain.CredentialsTest do
  # async: false — export_env/1 tests mutate the ANTHROPIC_API_KEY OS env var,
  # which provision_job_test also manipulates. Running in parallel races.
  use ExUnit.Case, async: false

  alias GBrain.Credentials

  setup do
    dir = Path.join(System.tmp_dir!(), "creds-test-#{System.unique_integer([:positive])}")
    File.mkdir_p!(dir)
    System.put_env("CREDENTIALS_DIR", dir)

    on_exit(fn ->
      System.delete_env("CREDENTIALS_DIR")
      System.delete_env("CREDENTIALS_KEY")
      File.rm_rf!(dir)
    end)

    %{dir: dir}
  end

  describe "encrypt/2 + decrypt!/2" do
    test "round-trips plaintext" do
      key_b64 = Credentials.generate_key()
      key = Credentials.decode_key!(key_b64)
      ciphertext = Credentials.encrypt("hello: world", key)
      assert Credentials.decrypt!(ciphertext, key) == "hello: world"
    end

    test "fails with wrong key" do
      key_a = Credentials.decode_key!(Credentials.generate_key())
      key_b = Credentials.decode_key!(Credentials.generate_key())
      ciphertext = Credentials.encrypt("secret", key_a)

      assert_raise RuntimeError, ~r/decrypt failed/, fn ->
        Credentials.decrypt!(ciphertext, key_b)
      end
    end

    test "fails on tampered ciphertext" do
      key = Credentials.decode_key!(Credentials.generate_key())
      ciphertext = Credentials.encrypt("secret", key)
      # Flip the last byte — GCM auth tag must reject.
      tampered = :binary.part(ciphertext, 0, byte_size(ciphertext) - 1) <> <<0>>

      assert_raise RuntimeError, ~r/decrypt failed/, fn ->
        Credentials.decrypt!(tampered, key)
      end
    end
  end

  describe "load/1" do
    test "reads YAML via key file", %{dir: dir} do
      key_b64 = Credentials.generate_key()
      File.write!(Path.join(dir, "dev.key"), key_b64)

      key = Credentials.decode_key!(key_b64)
      yaml = "stripe:\n  secret_key: sk_test_abc\n"
      File.write!(Path.join(dir, "dev.yml.enc"), Credentials.encrypt(yaml, key))

      assert Credentials.load("dev") == %{"stripe" => %{"secret_key" => "sk_test_abc"}}
    end

    test "reads YAML via CREDENTIALS_KEY env var (prod boot path)", %{dir: dir} do
      key_b64 = Credentials.generate_key()
      key = Credentials.decode_key!(key_b64)
      yaml = "foo: bar\n"
      File.write!(Path.join(dir, "prod.yml.enc"), Credentials.encrypt(yaml, key))

      # No .key file on disk — prod never has one.
      System.put_env("CREDENTIALS_KEY", key_b64)

      assert Credentials.load("prod") == %{"foo" => "bar"}
    end

    test "raises clear error when enc file is missing" do
      assert_raise RuntimeError, ~r/No encrypted credentials file/, fn ->
        Credentials.load("staging")
      end
    end

    test "raises clear error when enc file exists but no key available", %{dir: dir} do
      File.write!(Path.join(dir, "staging.yml.enc"), "doesnt matter")

      assert_raise RuntimeError, ~r/No credentials key found/, fn ->
        Credentials.load("staging")
      end
    end
  end

  describe "export_env/1" do
    setup do
      previous = System.get_env("ANTHROPIC_API_KEY")
      System.delete_env("ANTHROPIC_API_KEY")

      on_exit(fn ->
        if previous,
          do: System.put_env("ANTHROPIC_API_KEY", previous),
          else: System.delete_env("ANTHROPIC_API_KEY")
      end)

      :ok
    end

    test "sets ANTHROPIC_API_KEY from creds" do
      refute System.get_env("ANTHROPIC_API_KEY")

      exported = Credentials.export_env(%{"anthropic_api_key" => "sk-ant-abc123"})

      assert "ANTHROPIC_API_KEY" in exported
      assert System.get_env("ANTHROPIC_API_KEY") == "sk-ant-abc123"
    end

    test "overwrites an existing value (the rotation path)" do
      System.put_env("ANTHROPIC_API_KEY", "sk-ant-old")

      Credentials.export_env(%{"anthropic_api_key" => "sk-ant-new"})

      assert System.get_env("ANTHROPIC_API_KEY") == "sk-ant-new"
    end

    test "skips missing keys, leaves env untouched" do
      Credentials.export_env(%{})
      refute System.get_env("ANTHROPIC_API_KEY")
    end

    test "skips empty-string values" do
      Credentials.export_env(%{"anthropic_api_key" => ""})
      refute System.get_env("ANTHROPIC_API_KEY")
    end

    test "skips nil values" do
      Credentials.export_env(%{"anthropic_api_key" => nil})
      refute System.get_env("ANTHROPIC_API_KEY")
    end
  end
end
