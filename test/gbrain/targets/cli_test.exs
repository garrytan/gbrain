defmodule GBrain.Targets.CLITest do
  # async: false — touches GBRAIN_TARGET env var.
  use ExUnit.Case, async: false

  alias GBrain.Targets.CLI

  describe "resolve_target!/1" do
    test "returns the positional arg when given" do
      assert CLI.resolve_target!(["production"]) == "production"
    end

    test "first positional arg wins over GBRAIN_TARGET env" do
      with_env("GBRAIN_TARGET", "production", fn ->
        assert CLI.resolve_target!(["staging"]) == "staging"
      end)
    end

    test "falls back to GBRAIN_TARGET env when no positional arg" do
      with_env("GBRAIN_TARGET", "production", fn ->
        assert CLI.resolve_target!([]) == "production"
      end)
    end

    test "falls back to 'staging' when no arg and no env (operator default)" do
      with_env("GBRAIN_TARGET", nil, fn ->
        # Defaulting is for ergonomics: forgetting an arg should give
        # you staging, not an error. Production has to be explicit.
        assert CLI.resolve_target!([]) == "staging"
      end)
    end

    test "treats empty string env var as unset (defaults to staging)" do
      with_env("GBRAIN_TARGET", "", fn ->
        assert CLI.resolve_target!([]) == "staging"
      end)
    end
  end

  describe "ensure_fly_tunnel!/0" do
    # Locks in: the per-process flag means we don't shell out to
    # `flyctl wireguard websockets enable` more than once per process,
    # even if dozens of tunneled commands fire in a row.

    test "marks the tunnel as enabled in the process dict" do
      Process.delete(:gbrain_fly_tunnel_enabled)

      try do
        CLI.ensure_fly_tunnel!()
        assert Process.get(:gbrain_fly_tunnel_enabled) == true
      after
        Process.delete(:gbrain_fly_tunnel_enabled)
      end
    end

    test "is a no-op once the flag is set (idempotent within a process)" do
      Process.put(:gbrain_fly_tunnel_enabled, true)

      try do
        # If this shelled out we'd hit a non-zero exit on hosts
        # without flyctl auth — the test verifies the early-return
        # by simply not raising.
        assert :ok = CLI.ensure_fly_tunnel!()
      after
        Process.delete(:gbrain_fly_tunnel_enabled)
      end
    end
  end

  describe "shared_app_name!/1" do
    test "staging + production map to the canonical shared-tenant app names" do
      assert CLI.shared_app_name!("staging") == "gbrain-machines-staging"
      assert CLI.shared_app_name!("production") == "gbrain-machines-production"
    end

    test "any other target raises (avoid accidental cross-target writes)" do
      # Naming a non-canonical target shouldn't silently coin a new
      # Fly app name. Mistyped target = halt, not "create
      # gbrain-machines-stagging".
      assert_raise Mix.Error, ~r/staging.*production/, fn ->
        CLI.shared_app_name!("stagging")
      end

      assert_raise Mix.Error, ~r/staging.*production/, fn ->
        CLI.shared_app_name!("")
      end
    end
  end

  describe "machine_name!/1" do
    test "positive integer → gbrain-machine-<id>" do
      assert CLI.machine_name!(1) == "gbrain-machine-1"
      assert CLI.machine_name!(42) == "gbrain-machine-42"
      assert CLI.machine_name!(9_999) == "gbrain-machine-9999"
    end

    test "zero / negative / non-integer raises (catches caller bugs early)" do
      assert_raise Mix.Error, ~r/positive integer/, fn -> CLI.machine_name!(0) end
      assert_raise Mix.Error, ~r/positive integer/, fn -> CLI.machine_name!(-1) end
      assert_raise Mix.Error, ~r/positive integer/, fn -> CLI.machine_name!("42") end
      assert_raise Mix.Error, ~r/positive integer/, fn -> CLI.machine_name!(nil) end
    end
  end

  describe "flyctl_path!/0" do
    setup do
      # The test config sets :flyctl_path to /usr/bin/true so the suite
      # doesn't shell out to a real flyctl. Save and clear it for these
      # tests so we can exercise the PATH-resolution fallback.
      prior = Application.get_env(:gbrain, :flyctl_path)
      Application.delete_env(:gbrain, :flyctl_path)

      on_exit(fn ->
        if prior, do: Application.put_env(:gbrain, :flyctl_path, prior)
      end)

      :ok
    end

    test "returns the :flyctl_path app-env override when set" do
      Application.put_env(:gbrain, :flyctl_path, "/explicit/override")
      assert CLI.flyctl_path!() == "/explicit/override"
    end

    test "falls back to PATH lookup when :flyctl_path is unset" do
      Application.delete_env(:gbrain, :flyctl_path)

      case System.find_executable("flyctl") || System.find_executable("fly") do
        nil ->
          assert_raise Mix.Error, ~r/flyctl is not on PATH/, fn -> CLI.flyctl_path!() end

        path ->
          assert CLI.flyctl_path!() == path
      end
    end
  end

  describe "mothership_app_name!/1" do
    setup do
      tmp_dir = Path.join(System.tmp_dir!(), "gbrain-cli-#{System.unique_integer([:positive])}")
      original = File.cwd!()
      File.mkdir_p!(Path.join([tmp_dir, "targets", "fakeprod"]))
      File.cd!(tmp_dir)

      on_exit(fn ->
        File.cd!(original)
        File.rm_rf!(tmp_dir)
      end)

      %{tmp_dir: tmp_dir}
    end

    test "reads the `app = \"…\"` line from targets/<t>/fly.toml" do
      File.write!("targets/fakeprod/fly.toml", """
      # comment above
      app = "gbrain-fakeprod"

      [build]
        image = "gbrain:latest"
      """)

      assert CLI.mothership_app_name!("fakeprod") == "gbrain-fakeprod"
    end

    test "raises a clear error if the file is missing" do
      assert_raise Mix.Error, ~r/Missing targets.*fly\.toml/, fn ->
        CLI.mothership_app_name!("nowhere")
      end
    end

    test "raises if fly.toml exists but has no `app = \"…\"` line" do
      File.write!("targets/fakeprod/fly.toml", """
      # missing app = line
      [build]
        image = "gbrain:latest"
      """)

      assert_raise Mix.Error, ~r/Could not find an `app = .*` line/s, fn ->
        CLI.mothership_app_name!("fakeprod")
      end
    end
  end

  describe "ensure_fly_token!/0" do
    setup do
      # ensure_fly_token! reads several env vars and the current
      # target — clean them between tests.
      prior = %{
        token: System.get_env("FLY_ACCESS_TOKEN"),
        api_token: System.get_env("FLY_API_TOKEN"),
        ns_staging: System.get_env("STAGING_FLY_ACCESS_TOKEN"),
        target: Process.get(:gbrain_current_target)
      }

      System.delete_env("FLY_ACCESS_TOKEN")
      System.delete_env("FLY_API_TOKEN")
      System.delete_env("STAGING_FLY_ACCESS_TOKEN")
      Process.delete(:gbrain_current_target)

      on_exit(fn ->
        for {k, v} <- [
              {"FLY_ACCESS_TOKEN", prior.token},
              {"FLY_API_TOKEN", prior.api_token},
              {"STAGING_FLY_ACCESS_TOKEN", prior.ns_staging}
            ] do
          if v, do: System.put_env(k, v), else: System.delete_env(k)
        end

        if prior.target, do: Process.put(:gbrain_current_target, prior.target)
      end)

      :ok
    end

    test "namespaced token for the current target wins over an inherited FLY_ACCESS_TOKEN" do
      # Scenario: the operator earlier ran `./gb production` (which
      # set FLY_ACCESS_TOKEN to a prod token), and now runs a staging
      # task in the same shell. The staging-namespaced token must
      # take over so we don't cross-target.
      System.put_env("FLY_ACCESS_TOKEN", "inherited-prod-token")
      System.put_env("STAGING_FLY_ACCESS_TOKEN", "staging-token")
      Process.put(:gbrain_current_target, "staging")

      assert :ok = CLI.ensure_fly_token!()
      assert System.get_env("FLY_ACCESS_TOKEN") == "staging-token"
    end

    test "falls back to FLY_ACCESS_TOKEN when no namespaced token" do
      System.put_env("FLY_ACCESS_TOKEN", "plain-token")
      assert :ok = CLI.ensure_fly_token!()
      assert System.get_env("FLY_ACCESS_TOKEN") == "plain-token"
    end

    test "falls back to FLY_API_TOKEN (CI alias) when only it is set" do
      System.put_env("FLY_API_TOKEN", "ci-token")
      assert :ok = CLI.ensure_fly_token!()
      assert System.get_env("FLY_ACCESS_TOKEN") == "ci-token"
    end

    test "raises a target-aware hint when nothing is set" do
      Process.put(:gbrain_current_target, "staging")

      assert_raise Mix.Error, ~r/STAGING_FLY_ACCESS_TOKEN/, fn ->
        CLI.ensure_fly_token!()
      end
    end

    test "raises a generic hint when target is also missing" do
      assert_raise Mix.Error, ~r/Set FLY_ACCESS_TOKEN/, fn ->
        CLI.ensure_fly_token!()
      end
    end
  end

  describe "generate/1" do
    setup do
      tmp_dir = Path.join(System.tmp_dir!(), "gbrain-gen-#{System.unique_integer([:positive])}")
      File.mkdir_p!(tmp_dir)
      original = File.cwd!()
      File.cd!(tmp_dir)

      on_exit(fn ->
        File.cd!(original)
        File.rm_rf!(tmp_dir)
      end)

      %{tmp_dir: tmp_dir}
    end

    test "creates the target directory + key + encrypted credentials file" do
      assert :ok = CLI.generate("canary")

      assert File.exists?(Path.join("targets", "canary"))
      assert File.exists?(Path.join(["targets", "canary", "credentials.key"]))
      assert File.exists?(Path.join(["targets", "canary", "credentials.yml.enc"]))

      # The key should decode cleanly to 32 raw bytes — a generated
      # key that can't decrypt is worse than no key.
      key_b64 = File.read!(Path.join(["targets", "canary", "credentials.key"]))
      raw = GBrain.Credentials.decode_key!(key_b64)
      assert byte_size(raw) == 32

      # And the encrypted file should round-trip with that key.
      ciphertext = File.read!(Path.join(["targets", "canary", "credentials.yml.enc"]))
      plaintext = GBrain.Credentials.decrypt!(ciphertext, raw)
      assert plaintext =~ "canary credentials"
    end

    test "chmods the key file to 0600 (don't ship world-readable keys)" do
      :ok = CLI.generate("canary")
      key_path = Path.join(["targets", "canary", "credentials.key"])
      {:ok, %{mode: mode}} = File.stat(key_path)
      # Mode includes file-type bits; just check the perm bits.
      assert Bitwise.band(mode, 0o777) == 0o600
    end

    test "refuses to overwrite when credentials.yml.enc already exists" do
      File.mkdir_p!("targets/extant")
      File.write!("targets/extant/credentials.yml.enc", "existing")

      assert_raise Mix.Error, ~r/Refusing to overwrite/, fn ->
        CLI.generate("extant")
      end

      # The pre-existing file is untouched.
      assert File.read!("targets/extant/credentials.yml.enc") == "existing"
    end

    test "refuses to overwrite when only the key file exists" do
      File.mkdir_p!("targets/halfdone")
      File.write!("targets/halfdone/credentials.key", "leftover-key")

      assert_raise Mix.Error, ~r/Refusing to overwrite/, fn ->
        CLI.generate("halfdone")
      end
    end
  end

  describe "info/1" do
    setup do
      tmp_dir = Path.join(System.tmp_dir!(), "gbrain-info-#{System.unique_integer([:positive])}")
      File.mkdir_p!(tmp_dir)
      original = File.cwd!()
      File.cd!(tmp_dir)

      on_exit(fn ->
        File.cd!(original)
        File.rm_rf!(tmp_dir)
      end)

      :ok
    end

    test "captures `✓` for present files and `✗` for missing ones" do
      File.mkdir_p!("targets/ghost")
      File.write!("targets/ghost/credentials.yml.enc", "")
      # Deliberately omit credentials.key + fly.toml to exercise both ticks.

      output =
        ExUnit.CaptureIO.capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          :ok = CLI.info("ghost")
        end)

      assert output =~ "credentials.yml.enc"
      assert output =~ "credentials.key"
      assert output =~ "fly.toml"
      # Has one ✓ (enc) and at least one ✗ (key + fly.toml missing).
      assert String.contains?(output, "✓")
      assert String.contains?(output, "✗")
    end
  end

  describe "list/0" do
    setup do
      tmp_dir = Path.join(System.tmp_dir!(), "gbrain-list-#{System.unique_integer([:positive])}")
      File.mkdir_p!(tmp_dir)
      original = File.cwd!()
      File.cd!(tmp_dir)

      on_exit(fn ->
        File.cd!(original)
        File.rm_rf!(tmp_dir)
      end)

      :ok
    end

    test "prints 'No targets/ directory yet.' when none exists" do
      output =
        ExUnit.CaptureIO.capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          :ok = CLI.list()
        end)

      assert output =~ "No targets/ directory yet."
    end

    test "lists each target dir, sorted, with file presence ticks" do
      File.mkdir_p!("targets/staging")
      File.mkdir_p!("targets/production")
      File.write!("targets/staging/credentials.yml.enc", "")

      output =
        ExUnit.CaptureIO.capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          :ok = CLI.list()
        end)

      assert output =~ "production"
      assert output =~ "staging"
      # production comes before staging alphabetically.
      assert :binary.match(output, "production") < :binary.match(output, "staging")
    end
  end

  describe "fly_secrets/1 — early bail paths" do
    setup do
      tmp_dir = Path.join(System.tmp_dir!(), "gbrain-fs-#{System.unique_integer([:positive])}")
      File.mkdir_p!(tmp_dir)
      original = File.cwd!()
      File.cd!(tmp_dir)

      on_exit(fn ->
        File.cd!(original)
        File.rm_rf!(tmp_dir)
      end)

      :ok
    end

    test "raises with a copy hint when secrets.env doesn't exist" do
      File.mkdir_p!("targets/nope")

      assert_raise Mix.Error, ~r/No targets.*secrets\.env/, fn ->
        CLI.fly_secrets("nope")
      end
    end

    test "raises when fly.toml is missing (even if secrets.env exists)" do
      File.mkdir_p!("targets/half")
      File.write!("targets/half/secrets.env", "FOO=bar\n")

      assert_raise Mix.Error, ~r/Missing targets.*fly\.toml/, fn ->
        CLI.fly_secrets("half")
      end
    end

    test "raises when secrets.env still has REPLACE_ME placeholders" do
      File.mkdir_p!("targets/wip")
      File.write!("targets/wip/secrets.env", "FOO=REPLACE_ME_AT_DEPLOY\n")
      File.write!("targets/wip/fly.toml", ~s|app = "gbrain-wip"\n|)
      File.write!("targets/wip/credentials.key", GBrain.Credentials.generate_key())

      assert_raise Mix.Error, ~r/REPLACE_ME/, fn ->
        CLI.fly_secrets("wip")
      end
    end

    test "raises when neither GBRAIN_TARGET_KEY env var nor a key file is present" do
      File.mkdir_p!("targets/keyless")
      File.write!("targets/keyless/secrets.env", "FOO=bar\n")
      File.write!("targets/keyless/fly.toml", ~s|app = "gbrain-keyless"\n|)

      # Clean any inherited env var so the file-or-env fallback fails.
      prior = System.get_env("GBRAIN_TARGET_KEY")
      System.delete_env("GBRAIN_TARGET_KEY")

      try do
        assert_raise Mix.Error, ~r/No master key for target=keyless/, fn ->
          CLI.fly_secrets("keyless")
        end
      after
        if prior, do: System.put_env("GBRAIN_TARGET_KEY", prior)
      end
    end
  end

  describe "edit/1 — file-state early bails" do
    setup do
      tmp_dir = Path.join(System.tmp_dir!(), "gbrain-ed-#{System.unique_integer([:positive])}")
      File.mkdir_p!(tmp_dir)
      original = File.cwd!()
      File.cd!(tmp_dir)

      on_exit(fn ->
        File.cd!(original)
        File.rm_rf!(tmp_dir)
      end)

      :ok
    end

    test "raises when the encrypted file doesn't exist (points at `targets.generate`)" do
      assert_raise Mix.Error, ~r/No encrypted file.*mix targets\.generate/s, fn ->
        CLI.edit("ghost")
      end
    end
  end

  describe "edit/1 — editor flow" do
    # These pin every branch in the decrypt → spawn-EDITOR → re-encrypt
    # path: no-op, editor-failure, valid edit, invalid YAML, missing
    # EDITOR binary. The "missing enc" early bail is covered above.
    setup do
      tmp_dir =
        Path.join(System.tmp_dir!(), "gbrain-ed-flow-#{System.unique_integer([:positive])}")

      File.mkdir_p!(tmp_dir)
      original = File.cwd!()
      File.cd!(tmp_dir)

      saved_editor = System.get_env("EDITOR")
      saved_key = System.get_env("GBRAIN_TARGET_KEY")
      # Clear an inherited GBRAIN_TARGET_KEY so read_target_key!/1
      # falls through to the on-disk key we plant in seed/0.
      System.delete_env("GBRAIN_TARGET_KEY")

      on_exit(fn ->
        File.cd!(original)
        File.rm_rf!(tmp_dir)

        if saved_editor,
          do: System.put_env("EDITOR", saved_editor),
          else: System.delete_env("EDITOR")

        if saved_key,
          do: System.put_env("GBRAIN_TARGET_KEY", saved_key),
          else: System.delete_env("GBRAIN_TARGET_KEY")
      end)

      %{tmp_dir: tmp_dir, key: seed_encrypted_target!("stg", "foo: bar\n")}
    end

    test "no-op edit (hash match) leaves the ciphertext unchanged" do
      original = File.read!(GBrain.Credentials.target_enc_path("stg"))
      System.put_env("EDITOR", "true")

      # The shell-info output isn't load-bearing — silence it so the
      # ExUnit log stays clean.
      ExUnit.CaptureIO.capture_io(fn -> CLI.edit("stg") end)

      assert File.read!(GBrain.Credentials.target_enc_path("stg")) == original
    end

    test "editor that exits non-zero discards changes (ciphertext unchanged)" do
      original = File.read!(GBrain.Credentials.target_enc_path("stg"))
      # `false` is /usr/bin/false — exits 1.
      System.put_env("EDITOR", "false")

      ExUnit.CaptureIO.capture_io(fn -> CLI.edit("stg") end)

      assert File.read!(GBrain.Credentials.target_enc_path("stg")) == original
    end

    test "editor that modifies the tmp file re-encrypts the new content", %{
      tmp_dir: tmp_dir,
      key: key
    } do
      original = File.read!(GBrain.Credentials.target_enc_path("stg"))

      editor = Path.join(tmp_dir, "fake-editor.sh")
      File.write!(editor, "#!/bin/sh\necho 'baz: qux' >> \"$1\"\n")
      File.chmod!(editor, 0o755)
      System.put_env("EDITOR", editor)

      ExUnit.CaptureIO.capture_io(fn -> CLI.edit("stg") end)

      updated = File.read!(GBrain.Credentials.target_enc_path("stg"))
      assert updated != original

      plaintext = GBrain.Credentials.decrypt!(updated, key)
      assert plaintext =~ "foo: bar"
      assert plaintext =~ "baz: qux"
    end

    test "invalid YAML output refuses to save (and original ciphertext is preserved)", %{
      tmp_dir: tmp_dir
    } do
      original = File.read!(GBrain.Credentials.target_enc_path("stg"))

      editor = Path.join(tmp_dir, "bad-yaml-editor.sh")
      File.write!(editor, "#!/bin/sh\nprintf 'foo: [unclosed\\n' > \"$1\"\n")
      File.chmod!(editor, 0o755)
      System.put_env("EDITOR", editor)

      assert_raise Mix.Error, ~r/not valid YAML/, fn ->
        ExUnit.CaptureIO.capture_io(fn -> CLI.edit("stg") end)
      end

      # The original ciphertext is untouched — write_and_sync! never ran.
      assert File.read!(GBrain.Credentials.target_enc_path("stg")) == original
    end

    test "raises a clear error when EDITOR points at a nonexistent binary" do
      missing = "nonexistent-editor-#{System.unique_integer([:positive])}"
      System.put_env("EDITOR", missing)

      assert_raise Mix.Error, ~r/EDITOR command not found/, fn ->
        ExUnit.CaptureIO.capture_io(fn -> CLI.edit("stg") end)
      end
    end

    test "GBRAIN_TARGET_KEY in env is preferred over the on-disk key" do
      # Delete the on-disk key so we know any successful decrypt came
      # from the env var — this pins the first branch in
      # `read_target_key!/1` (env wins over file).
      key_b64 = File.read!(GBrain.Credentials.target_key_path("stg")) |> String.trim()
      File.rm!(GBrain.Credentials.target_key_path("stg"))
      System.put_env("GBRAIN_TARGET_KEY", key_b64)
      System.put_env("EDITOR", "true")

      original = File.read!(GBrain.Credentials.target_enc_path("stg"))

      ExUnit.CaptureIO.capture_io(fn -> CLI.edit("stg") end)

      assert File.read!(GBrain.Credentials.target_enc_path("stg")) == original
    end

    test "raises 'No master key' when neither env var nor key file is present" do
      # Pins the third branch of `read_target_key!/1`. The setup
      # already cleared GBRAIN_TARGET_KEY; deleting the file leaves
      # no path to a key.
      File.rm!(GBrain.Credentials.target_key_path("stg"))
      System.put_env("EDITOR", "true")

      assert_raise Mix.Error, ~r/No master key for target=stg/, fn ->
        ExUnit.CaptureIO.capture_io(fn -> CLI.edit("stg") end)
      end
    end
  end

  describe "ensure_fly_token!/0 — .envrc fallback" do
    # The namespaced + bare-token paths are pinned earlier from the
    # process env. These tests exercise the `.envrc` reader branch
    # (last fallback before the raise) and the line-tolerance
    # behaviour copied from `config/runtime.exs`.
    setup do
      tmp_dir = Path.join(System.tmp_dir!(), "gbrain-envrc-#{System.unique_integer([:positive])}")
      File.mkdir_p!(tmp_dir)
      original = File.cwd!()
      File.cd!(tmp_dir)

      saved = %{
        access: System.get_env("FLY_ACCESS_TOKEN"),
        api: System.get_env("FLY_API_TOKEN"),
        ns_staging: System.get_env("STAGING_FLY_ACCESS_TOKEN"),
        target: Process.get(:gbrain_current_target)
      }

      System.delete_env("FLY_ACCESS_TOKEN")
      System.delete_env("FLY_API_TOKEN")
      System.delete_env("STAGING_FLY_ACCESS_TOKEN")
      Process.delete(:gbrain_current_target)

      on_exit(fn ->
        File.cd!(original)
        File.rm_rf!(tmp_dir)

        for {k, v} <- [
              {"FLY_ACCESS_TOKEN", saved.access},
              {"FLY_API_TOKEN", saved.api},
              {"STAGING_FLY_ACCESS_TOKEN", saved.ns_staging}
            ] do
          if v, do: System.put_env(k, v), else: System.delete_env(k)
        end

        if saved.target, do: Process.put(:gbrain_current_target, saved.target)
      end)

      :ok
    end

    test "reads the namespaced token out of .envrc when not in the live env" do
      Process.put(:gbrain_current_target, "staging")

      File.write!(".envrc", """
      # Direnv-style file with a namespaced token.
      export STAGING_FLY_ACCESS_TOKEN="envrc-staging-token"
      """)

      assert :ok = CLI.ensure_fly_token!()
      assert System.get_env("FLY_ACCESS_TOKEN") == "envrc-staging-token"
    end

    test "reads bare FLY_ACCESS_TOKEN out of .envrc as a back-compat fallback" do
      File.write!(".envrc", "FLY_ACCESS_TOKEN=envrc-bare-token\n")

      assert :ok = CLI.ensure_fly_token!()
      assert System.get_env("FLY_ACCESS_TOKEN") == "envrc-bare-token"
    end

    test "reads FLY_API_TOKEN out of .envrc when no FLY_ACCESS_TOKEN is set" do
      File.write!(".envrc", "FLY_API_TOKEN=envrc-api-token\n")

      assert :ok = CLI.ensure_fly_token!()
      assert System.get_env("FLY_ACCESS_TOKEN") == "envrc-api-token"
    end

    test "skips comment lines, blank lines, and direnv helpers like `PATH_add`" do
      # Mirrors the tolerance documented on `read_dotenv_var/1` — if we
      # tripped on `PATH_add .` here we'd never reach the export line.
      File.write!(".envrc", """

      # A comment.
      PATH_add .
      export FLY_ACCESS_TOKEN='quoted-token'
      """)

      assert :ok = CLI.ensure_fly_token!()
      assert System.get_env("FLY_ACCESS_TOKEN") == "quoted-token"
    end

    test "returns no token (and raises the missing-token error) when .envrc has no match" do
      File.write!(".envrc", """
      # No matching key — just unrelated direnv config.
      PATH_add .
      export SOME_OTHER_VAR=irrelevant
      """)

      assert_raise Mix.Error, ~r/No Fly token in the env/, fn ->
        CLI.ensure_fly_token!()
      end
    end
  end

  # Plant a `targets/<target>/` layout with a real key + encrypted
  # content so `edit/1` has something to decrypt. Returns the raw
  # (decoded) key so the test can decrypt the post-edit ciphertext.
  defp seed_encrypted_target!(target, plaintext) do
    File.mkdir_p!(Path.join("targets", target))
    key_b64 = GBrain.Credentials.generate_key()
    File.write!(GBrain.Credentials.target_key_path(target), key_b64)
    key = GBrain.Credentials.decode_key!(key_b64)

    File.write!(
      GBrain.Credentials.target_enc_path(target),
      GBrain.Credentials.encrypt(plaintext, key)
    )

    key
  end

  defp with_env(key, value, fun) do
    original = System.get_env(key)

    if value do
      System.put_env(key, value)
    else
      System.delete_env(key)
    end

    try do
      fun.()
    after
      if original, do: System.put_env(key, original), else: System.delete_env(key)
    end
  end
end
