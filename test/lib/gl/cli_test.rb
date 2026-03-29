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
end
