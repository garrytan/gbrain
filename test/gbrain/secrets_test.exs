defmodule GBrain.SecretsTest do
  # async: false — every test mutates System env, which is global.
  use ExUnit.Case, async: false

  alias GBrain.Secrets

  describe "scan/1" do
    test "detects an Anthropic key" do
      assert Secrets.scan(
               "Authorization: Bearer sk-ant-api03-abcdefghijklmnopqrstuvwxyz1234567890"
             ) ==
               [:anthropic]
    end

    test "detects an OpenAI project key" do
      assert Secrets.scan("OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz1234567890") ==
               [:openai_project]
    end

    test "detects a Fly macaroon" do
      token =
        "FlyV1 fm2_lJPETBnAcOlSqxQ7iVlqB5fM8xYTuQ4lqcMR12345678901234567890abcdefghij"

      assert Secrets.scan(token) == [:fly_macaroon]
    end

    test "detects a Stripe secret key (live)" do
      assert Secrets.scan("stripe.secret=sk_live_abcdefghijklmnopqrstuvwx") == [:stripe_secret]
    end

    test "detects a Stripe secret key (test)" do
      assert Secrets.scan("sk_test_abcdefghijklmnopqrstuvwx") == [:stripe_secret]
    end

    test "detects a Stripe restricted key" do
      assert Secrets.scan("rk_live_abcdefghijklmnopqrstuvwx") == [:stripe_restricted]
    end

    test "detects a Google OAuth client secret" do
      assert Secrets.scan("GOCSPX-abcdefghijklmnopqrst") == [:google_oauth_secret]
    end

    test "returns empty list for harmless strings" do
      assert Secrets.scan("hello world") == []
      assert Secrets.scan("") == []
      assert Secrets.scan("gbi_h_FozwROz-jL1NIKJrCqTimpFlVYR2RuwRW8") == []
    end

    test "does not match the per-tenant gbi_ token shapes (the safe ones)" do
      # The whole point of the inference proxy: per-tenant tokens look
      # like API keys to the SDK but are NOT real provider keys. If we
      # ever match these by accident, every legitimate provision would
      # trip the boot check.
      assert Secrets.scan("gbi_h_AbCdEfGhIjKlMnOpQrStUvWxYz12") == []
      assert Secrets.scan("gbi_m_AbCdEfGhIjKlMnOpQrStUvWxYz12") == []
    end

    test "scans iodata too" do
      assert Secrets.scan(["sk-ant-", "api03-abcdefghijklmnopqrstuvwxyz1234567890"]) ==
               [:anthropic]
    end
  end

  describe "redact/1" do
    test "replaces an Anthropic key with a labelled placeholder" do
      redacted =
        Secrets.redact("Authorization: Bearer sk-ant-api03-abcdefghijklmnopq1234567890")

      assert redacted == "Authorization: Bearer [REDACTED:anthropic]"
    end

    test "replaces multiple distinct kinds in one string" do
      input =
        "key1=sk-ant-api03-abcdefghijklmnopq1234567890 key2=sk-proj-abcdefghijklmnopq1234567890"

      redacted = Secrets.redact(input)
      assert redacted =~ "[REDACTED:anthropic]"
      assert redacted =~ "[REDACTED:openai_project]"
      refute redacted =~ "sk-ant-"
      refute redacted =~ "sk-proj-"
    end

    test "leaves harmless strings untouched" do
      assert Secrets.redact("hello world") == "hello world"

      assert Secrets.redact("gbi_h_FozwROz-jL1NIKJrCqTimpFlVYR2RuwRW8") ==
               "gbi_h_FozwROz-jL1NIKJrCqTimpFlVYR2RuwRW8"
    end

    test "is idempotent on already-redacted strings" do
      once = Secrets.redact("sk-ant-api03-abcdefghijklmnopq1234567890")
      twice = Secrets.redact(once)
      assert once == twice
    end

    test "scrubs a Fly macaroon" do
      token =
        "FlyV1 fm2_lJPETBnAcOlSqxQ7iVlqB5fM8xYTuQ4lqcMR12345678901234567890abcdefghij"

      assert Secrets.redact("token=" <> token) == "token=[REDACTED:fly_macaroon]"
    end

    test "accepts iodata" do
      assert Secrets.redact(["sk-ant-", "api03-abcdefghijklmnopq1234567890"]) ==
               "[REDACTED:anthropic]"
    end
  end

  describe "check_boot_env!/0" do
    # We can't actually mutate System.get_env() to inject a fake
    # ANTHROPIC_API_KEY mid-run (would race with other async tests),
    # so we sandbox via setup/on_exit. async: false on the whole
    # module makes this safe.
    setup do
      prev = System.get_env()

      on_exit(fn ->
        for {k, _} <- System.get_env() do
          unless Map.has_key?(prev, k), do: System.delete_env(k)
        end

        for {k, v} <- prev, do: System.put_env(k, v)
      end)

      :ok
    end

    test "passes when no high-stakes shape appears anywhere in env" do
      # Clean baseline. Any pre-existing high-stakes env in the test
      # process should already have raised at app start; if we get here
      # to assert :ok the env is clean.
      assert :ok = Secrets.check_boot_env!()
    end

    test "passes for FLY_ACCESS_TOKEN carrying a macaroon (legitimate boot slot)" do
      System.put_env(
        "FLY_ACCESS_TOKEN",
        "FlyV1 fm2_lJPETBnAcOlSqxQ7iVlqB5fM8xYTuQ4lqcMR12345678901234567890abcdefghij"
      )

      assert :ok = Secrets.check_boot_env!()
    end

    test "passes for ANTHROPIC_API_KEY carrying a real anthropic key (Fly-secret boot path)" do
      System.put_env("ANTHROPIC_API_KEY", "sk-ant-api03-abcdefghijklmnopqrstuvwxyz1234567890")
      assert :ok = Secrets.check_boot_env!()
    end

    test "passes for OPENAI_API_KEY carrying a real openai_project key" do
      System.put_env("OPENAI_API_KEY", "sk-proj-abcdefghijklmnopqrstuvwxyz1234567890")
      assert :ok = Secrets.check_boot_env!()
    end

    test "raises when an Anthropic key sits in a random env var" do
      System.put_env("SOME_RANDOM_VAR", "sk-ant-api03-abcdefghijklmnopqrstuvwxyz1234567890")

      assert_raise RuntimeError, ~r/SOME_RANDOM_VAR carries a anthropic key/, fn ->
        Secrets.check_boot_env!()
      end
    end

    test "raises when an OpenAI key sits in ANTHROPIC_API_KEY by mistake (crossed shape)" do
      # ANTHROPIC_API_KEY is a legitimate boot carrier for an
      # :anthropic-shaped value (Fly secrets path). But if the *wrong*
      # provider key shows up there, that's the kind of operator
      # mistake we want to catch loudly.
      System.put_env("ANTHROPIC_API_KEY", "sk-proj-abcdefghijklmnopqrstuvwxyz1234567890")

      assert_raise RuntimeError, ~r/openai_project/, fn ->
        Secrets.check_boot_env!()
      end
    end

    test "raises when FLY_ACCESS_TOKEN carries the wrong shape (something is very off)" do
      System.put_env("FLY_ACCESS_TOKEN", "sk-ant-api03-abcdefghijklmnopqrstuvwxyz1234567890")

      assert_raise RuntimeError, ~r/FLY_ACCESS_TOKEN carries a anthropic key/, fn ->
        Secrets.check_boot_env!()
      end
    end
  end

  describe "drop_boot_secrets/0" do
    setup do
      prev = System.get_env()

      on_exit(fn ->
        for {k, _} <- System.get_env() do
          unless Map.has_key?(prev, k), do: System.delete_env(k)
        end

        for {k, v} <- prev, do: System.put_env(k, v)
      end)

      :ok
    end

    test "clears every boot carrier from System env" do
      for var <- Secrets.boot_carriers(), do: System.put_env(var, "value")

      :ok = Secrets.drop_boot_secrets()

      for var <- Secrets.boot_carriers(),
          do: refute(System.get_env(var), "expected #{var} to be cleared")
    end

    test "is idempotent (no-op when nothing is set)" do
      for var <- Secrets.boot_carriers(), do: System.delete_env(var)
      assert :ok = Secrets.drop_boot_secrets()
    end
  end
end
