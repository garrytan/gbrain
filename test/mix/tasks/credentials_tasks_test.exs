defmodule Mix.Tasks.CredentialsTasksTest do
  use ExUnit.Case, async: false

  alias GStack.Credentials

  setup do
    dir = Path.join(System.tmp_dir!(), "creds-tasks-#{System.unique_integer([:positive])}")
    File.mkdir_p!(dir)
    System.put_env("CREDENTIALS_DIR", dir)

    on_exit(fn ->
      System.delete_env("CREDENTIALS_DIR")
      System.delete_env("CREDENTIALS_KEY")
      System.delete_env("EDITOR")
      File.rm_rf!(dir)
    end)

    %{dir: dir}
  end

  describe "credentials.generate" do
    test "creates key + empty enc file", %{dir: dir} do
      Mix.Tasks.Credentials.Generate.run(["ENV=stg"])
      assert File.exists?(Path.join(dir, "stg.key"))
      assert File.exists?(Path.join(dir, "stg.yml.enc"))
      # Round-trip: load returns a map (even though YAML has only comments).
      assert is_map(Credentials.load("stg"))
    end

    test "refuses to overwrite existing key", %{dir: dir} do
      File.write!(Path.join(dir, "stg.key"), "existing")

      assert_raise Mix.Error, ~r/Key already exists/, fn ->
        Mix.Tasks.Credentials.Generate.run(["ENV=stg"])
      end
    end

    test "refuses to overwrite existing enc file", %{dir: dir} do
      File.write!(Path.join(dir, "stg.yml.enc"), "existing")

      assert_raise Mix.Error, ~r/Encrypted file already exists/, fn ->
        Mix.Tasks.Credentials.Generate.run(["ENV=stg"])
      end
    end

    test "fails without ENV=" do
      assert_raise Mix.Error, ~r/Usage:/, fn ->
        Mix.Tasks.Credentials.Generate.run([])
      end
    end
  end

  describe "credentials.edit" do
    setup %{dir: dir} do
      Mix.Tasks.Credentials.Generate.run(["ENV=stg"])
      # Seed with known content so we can detect change-vs-no-change.
      key = Credentials.fetch_key!("stg")
      File.write!(Path.join(dir, "stg.yml.enc"), Credentials.encrypt("foo: bar\n", key))
      %{key: key}
    end

    test "editor no-op (hash match) leaves ciphertext unchanged", %{dir: dir} do
      original = File.read!(Path.join(dir, "stg.yml.enc"))
      # EDITOR=true is the /usr/bin/true command — exits 0, touches nothing.
      System.put_env("EDITOR", "true")
      Mix.Tasks.Credentials.Edit.run(["ENV=stg"])

      assert File.read!(Path.join(dir, "stg.yml.enc")) == original
    end

    test "editor failure (nonzero exit) leaves ciphertext unchanged", %{dir: dir} do
      original = File.read!(Path.join(dir, "stg.yml.enc"))
      # EDITOR=false exits 1.
      System.put_env("EDITOR", "false")
      Mix.Tasks.Credentials.Edit.run(["ENV=stg"])

      assert File.read!(Path.join(dir, "stg.yml.enc")) == original
    end

    test "editor that modifies file re-encrypts", %{dir: dir, key: key} do
      original = File.read!(Path.join(dir, "stg.yml.enc"))
      # Write a fake editor script that appends to whatever file it's given.
      editor_script = Path.join(dir, "fake-editor.sh")
      File.write!(editor_script, "#!/bin/sh\necho 'baz: qux' >> \"$1\"\n")
      File.chmod!(editor_script, 0o755)
      System.put_env("EDITOR", editor_script)

      Mix.Tasks.Credentials.Edit.run(["ENV=stg"])

      updated = File.read!(Path.join(dir, "stg.yml.enc"))
      assert updated != original
      plaintext = Credentials.decrypt!(updated, key)
      assert plaintext =~ "baz: qux"
      assert plaintext =~ "foo: bar"
    end

    test "cleans up tmp file even when editor fails", %{dir: _dir} do
      before_tmp = Path.wildcard("tmp/credentials-stg-*.yml")
      System.put_env("EDITOR", "false")
      Mix.Tasks.Credentials.Edit.run(["ENV=stg"])
      after_tmp = Path.wildcard("tmp/credentials-stg-*.yml")

      assert after_tmp == before_tmp
    end

    test "fails when enc file missing" do
      System.put_env("EDITOR", "true")

      assert_raise Mix.Error, ~r/No encrypted file/, fn ->
        Mix.Tasks.Credentials.Edit.run(["ENV=nonexistent"])
      end
    end

    test "nonexistent EDITOR raises a clear Mix error", %{dir: _dir} do
      System.put_env("EDITOR", "nonexistent-editor-xyz-#{System.unique_integer([:positive])}")

      assert_raise Mix.Error, ~r/EDITOR command not found/, fn ->
        Mix.Tasks.Credentials.Edit.run(["ENV=stg"])
      end
    end

    test "EDITOR with arguments tokenizes correctly", %{dir: dir, key: key} do
      # `sh -c 'echo baz: qux >> "$0"' <tmp_path>` uses the tmp_path as $0,
      # exercising the multi-arg EDITOR tokenization path.
      original = File.read!(Path.join(dir, "stg.yml.enc"))
      System.put_env("EDITOR", ~s|sh -c 'echo "baz: qux" >> "$0"'|)

      Mix.Tasks.Credentials.Edit.run(["ENV=stg"])

      updated = File.read!(Path.join(dir, "stg.yml.enc"))
      assert updated != original
      plaintext = Credentials.decrypt!(updated, key)
      assert plaintext =~ "baz: qux"
    end

    test "invalid YAML output refuses to save", %{dir: dir} do
      original = File.read!(Path.join(dir, "stg.yml.enc"))
      # Fake editor that writes syntactically broken YAML.
      editor_script = Path.join(dir, "bad-yaml-editor.sh")
      File.write!(editor_script, "#!/bin/sh\nprintf 'foo: [unclosed\\n' > \"$1\"\n")
      File.chmod!(editor_script, 0o755)
      System.put_env("EDITOR", editor_script)

      assert_raise Mix.Error, ~r/not valid YAML/, fn ->
        Mix.Tasks.Credentials.Edit.run(["ENV=stg"])
      end

      # Original ciphertext untouched.
      assert File.read!(Path.join(dir, "stg.yml.enc")) == original
    end
  end
end
