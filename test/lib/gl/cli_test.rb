require "test_helper"
require_relative "../../../lib/gl/cli"

class Gl::CliTest < ActiveSupport::TestCase
  # --- Shortcut mapping ---

  test "SHORTCUTS maps sql to query_database" do
    assert_equal "query_database", Gl::Cli::SHORTCUTS["sql"][:tool]
    assert_equal "sql", Gl::Cli::SHORTCUTS["sql"][:key]
  end

  test "SHORTCUTS maps user to lookup_user" do
    assert_equal "lookup_user", Gl::Cli::SHORTCUTS["user"][:tool]
  end

  test "SHORTCUTS maps fact-check to fact_check_article" do
    assert_equal "fact_check_article", Gl::Cli::SHORTCUTS["fact-check"][:tool]
  end

  test "SHORTCUTS maps all expected commands" do
    expected = %w[sql user schema stats search fact-check]
    expected.each do |cmd|
      assert Gl::Cli::SHORTCUTS.key?(cmd), "Missing shortcut: #{cmd}"
    end
  end

  # --- Flag parsing ---

  test "extracts --allow-writes flag from argv" do
    cli = Gl::Cli.new(["--allow-writes", "help"])
    assert cli.instance_variable_get(:@allow_writes)
  end

  test "extracts --json flag from argv" do
    cli = Gl::Cli.new(["--json", "help"])
    assert cli.instance_variable_get(:@json_output)
  end

  test "extracts --tools-json flag from argv" do
    cli = Gl::Cli.new(["--tools-json"])
    assert cli.instance_variable_get(:@tools_json)
  end

  # --- Input parsing ---

  test "parse_input handles valid JSON" do
    cli = Gl::Cli.new([])
    result = cli.send(:parse_input, '{"sql": "SELECT 1"}')
    assert_equal({ "sql" => "SELECT 1" }, result)
  end

  test "parse_input returns empty hash for blank input" do
    cli = Gl::Cli.new([])
    assert_equal({}, cli.send(:parse_input, ""))
    assert_equal({}, cli.send(:parse_input, nil))
  end

  test "parse_input exits on invalid JSON" do
    cli = Gl::Cli.new([])
    assert_raises(SystemExit) { cli.send(:parse_input, "not json") }
  end

  # --- HTTP mode / target ---

  test "stores http_mode and target" do
    cli = Gl::Cli.new([], http_mode: true, target: "staging")
    assert cli.instance_variable_get(:@http_mode)
    assert_equal "staging", cli.instance_variable_get(:@target)
  end

  test "defaults target to prod" do
    cli = Gl::Cli.new([])
    assert_equal "prod", cli.instance_variable_get(:@target)
  end

  # --- resolve_api_key ---

  test "resolve_api_key reads from per-environment key file" do
    Dir.mktmpdir("gl_test") do |tmpdir|
      creds = File.join(tmpdir, "credentials")
      Dir.mkdir(creds)
      File.write(File.join(creds, "prod.key"), "key-from-file\n")

      with_stubbed_creds_dir(creds) do
        cli = Gl::Cli.new([], http_mode: true, target: "prod")
        assert_equal "key-from-file", cli.send(:resolve_api_key)
      end
    end
  end

  test "resolve_api_key prefers GL_API_KEY env var" do
    Dir.mktmpdir("gl_test") do |tmpdir|
      creds = File.join(tmpdir, "credentials")
      Dir.mkdir(creds)
      File.write(File.join(creds, "prod.key"), "key-from-file\n")

      with_stubbed_creds_dir(creds) do
        ENV["GL_API_KEY"] = "key-from-env"
        cli = Gl::Cli.new([], http_mode: true, target: "prod")
        assert_equal "key-from-env", cli.send(:resolve_api_key)
      end
    end
  ensure
    ENV.delete("GL_API_KEY")
  end

  test "resolve_api_key reads correct target file" do
    Dir.mktmpdir("gl_test") do |tmpdir|
      creds = File.join(tmpdir, "credentials")
      Dir.mkdir(creds)
      File.write(File.join(creds, "dev.key"), "dev-key\n")
      File.write(File.join(creds, "staging.key"), "staging-key\n")

      with_stubbed_creds_dir(creds) do
        assert_equal "dev-key", Gl::Cli.new([], http_mode: true, target: "dev").send(:resolve_api_key)
        assert_equal "staging-key", Gl::Cli.new([], http_mode: true, target: "staging").send(:resolve_api_key)
      end
    end
  end

  test "resolve_api_key exits when no key found" do
    Dir.mktmpdir("gl_test") do |tmpdir|
      creds = File.join(tmpdir, "credentials")
      Dir.mkdir(creds)

      with_stubbed_creds_dir(creds) do
        cli = Gl::Cli.new([], http_mode: true, target: "prod")
        assert_raises(SystemExit) { cli.send(:resolve_api_key) }
      end
    end
  end

  # --- logout ---

  test "logout removes key file" do
    Dir.mktmpdir("gl_test") do |tmpdir|
      creds = File.join(tmpdir, "credentials")
      Dir.mkdir(creds)
      key_path = File.join(creds, "dev.key")
      File.write(key_path, "some-key\n")

      with_stubbed_creds_dir(creds) do
        cli = Gl::Cli.new(["logout", "dev"])
        out, _err = capture_io { cli.run }
        assert_includes out, "Logged out of dev"
        refute File.exist?(key_path)
      end
    end
  end

  test "logout reports when not logged in" do
    Dir.mktmpdir("gl_test") do |tmpdir|
      creds = File.join(tmpdir, "credentials")
      Dir.mkdir(creds)

      with_stubbed_creds_dir(creds) do
        cli = Gl::Cli.new(["logout", "staging"])
        out, _err = capture_io { cli.run }
        assert_includes out, "Not logged into staging"
      end
    end
  end

  test "logout exits for missing target" do
    cli = Gl::Cli.new(["logout"])
    assert_raises(SystemExit) { cli.run }
  end

  test "logout exits for invalid target" do
    cli = Gl::Cli.new(["logout", "bogus"])
    assert_raises(SystemExit) { cli.run }
  end

  # --- env ---

  test "env shows current environment defaulting to prod" do
    Dir.mktmpdir("gl_test") do |tmpdir|
      config = File.join(tmpdir, "config.yaml")
      with_stubbed_config(config) do
        cli = Gl::Cli.new(["env"])
        out, _err = capture_io { cli.run }
        assert_includes out, "Current environment: prod"
      end
    end
  end

  test "env switches and persists" do
    Dir.mktmpdir("gl_test") do |tmpdir|
      config = File.join(tmpdir, "config.yaml")
      with_stubbed_config(config) do
        cli = Gl::Cli.new(["env", "dev"])
        out, _err = capture_io { cli.run }
        assert_includes out, "Switched to dev"

        cli2 = Gl::Cli.new(["env"])
        out2, _err = capture_io { cli2.run }
        assert_includes out2, "Current environment: dev"
      end
    end
  end

  test "env creates parent directory on fresh install" do
    Dir.mktmpdir("gl_test") do |tmpdir|
      config = File.join(tmpdir, "nonexistent_subdir", "config.yaml")
      with_stubbed_config(config) do
        cli = Gl::Cli.new(["env", "dev"])
        out, _err = capture_io { cli.run }
        assert_includes out, "Switched to dev"
        assert File.exist?(config), "Config file should be created even when parent dir didn't exist"
        assert_includes File.read(config), "gl_env: dev"
      end
    end
  end

  test "env rejects invalid environment" do
    cli = Gl::Cli.new(["env", "bogus"])
    assert_raises(SystemExit) { cli.run }
  end

  test "env round-trips all environments" do
    Dir.mktmpdir("gl_test") do |tmpdir|
      config = File.join(tmpdir, "config.yaml")
      with_stubbed_config(config) do
        %w[dev staging prod].each do |env|
          capture_io { Gl::Cli.new(["env", env]).run }
          out, _err = capture_io { Gl::Cli.new(["env"]).run }
          assert_includes out, "Current environment: #{env}"
        end
      end
    end
  end

  test "env preserves other config keys" do
    Dir.mktmpdir("gl_test") do |tmpdir|
      config = File.join(tmpdir, "config.yaml")
      File.write(config, "telemetry: anonymous\ngl_env: prod\n")
      with_stubbed_config(config) do
        capture_io { Gl::Cli.new(["env", "staging"]).run }
        content = File.read(config)
        assert_includes content, "telemetry: anonymous"
        assert_includes content, "gl_env: staging"
      end
    end
  end

  # --- write_tool? (duck typing) ---

  test "write_tool? true for ToolStub with write?" do
    stub_class = Struct.new(:name, :description, :write?)
    tool = stub_class.new("ingest_url", "Ingest", true)
    cli = Gl::Cli.new([])
    assert cli.send(:write_tool?, tool)
  end

  test "write_tool? false for ToolStub without write" do
    stub_class = Struct.new(:name, :description, :write?)
    tool = stub_class.new("admin_stats", "Stats", false)
    cli = Gl::Cli.new([])
    refute cli.send(:write_tool?, tool)
  end

  private

  def with_stubbed_creds_dir(dir)
    old = Gl::Cli::CREDENTIALS_DIR
    Gl::Cli.send(:remove_const, :CREDENTIALS_DIR)
    Gl::Cli.const_set(:CREDENTIALS_DIR, dir)
    yield
  ensure
    Gl::Cli.send(:remove_const, :CREDENTIALS_DIR)
    Gl::Cli.const_set(:CREDENTIALS_DIR, old)
  end

  def with_stubbed_config(path)
    old = Gl::Cli::GSTACK_CONFIG
    Gl::Cli.send(:remove_const, :GSTACK_CONFIG)
    Gl::Cli.const_set(:GSTACK_CONFIG, path)
    yield
  ensure
    Gl::Cli.send(:remove_const, :GSTACK_CONFIG)
    Gl::Cli.const_set(:GSTACK_CONFIG, old)
  end
end
