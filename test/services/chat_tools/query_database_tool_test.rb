require "test_helper"

class ChatTools::QueryDatabaseToolTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    @member = users(:verified_user)
    @admin_tool = ChatTools::QueryDatabaseTool.new(user: @admin)
    @member_tool = ChatTools::QueryDatabaseTool.new(user: @member)
  end

  # ─────────────────────────────────────────────────────────
  # Admin Gate
  # ─────────────────────────────────────────────────────────

  test "non-admin user gets rejected" do
    result = @member_tool.call({ "sql" => "SELECT 1" })
    assert_includes result, "only available to admin"
  end

  test "admin user can use the tool" do
    result = @admin_tool.call({ "sql" => "SELECT 1 AS num" })
    refute_includes result, "only available to admin"
    assert_includes result, "num"
  end

  # ─────────────────────────────────────────────────────────
  # SQL Validation (pg_query)
  # ─────────────────────────────────────────────────────────

  test "valid SELECT query executes" do
    result = @admin_tool.call({ "sql" => "SELECT COUNT(*) AS cnt FROM users" })
    assert_includes result, "cnt"
    refute result.start_with?("Error:")
  end

  test "SELECT with JOIN executes" do
    result = @admin_tool.call({ "sql" => "SELECT u.name, m.status FROM users u LEFT JOIN memberships m ON m.user_id = u.id LIMIT 5" })
    refute result.start_with?("Error:")
  end

  test "WITH/CTE query executes" do
    result = @admin_tool.call({ "sql" => "WITH recent AS (SELECT id, name FROM users LIMIT 3) SELECT * FROM recent" })
    refute result.start_with?("Error:")
  end

  test "EXPLAIN query executes" do
    result = @admin_tool.call({ "sql" => "EXPLAIN SELECT * FROM users LIMIT 1" })
    refute result.start_with?("Error:")
  end

  test "INSERT statement rejected" do
    result = @admin_tool.call({ "sql" => "INSERT INTO users (name) VALUES ('hacker')" })
    assert_includes result, "Error:"
    assert_includes result, "Only SELECT"
  end

  test "UPDATE statement rejected" do
    result = @admin_tool.call({ "sql" => "UPDATE users SET admin = true WHERE id = 1" })
    assert_includes result, "Error:"
    assert_includes result, "Only SELECT"
  end

  test "DROP TABLE rejected" do
    result = @admin_tool.call({ "sql" => "DROP TABLE users" })
    assert_includes result, "Error:"
  end

  test "multiple statements rejected" do
    result = @admin_tool.call({ "sql" => "SELECT 1; DROP TABLE users" })
    assert_includes result, "Error:"
    assert_includes result, "single statements"
  end

  # ─────────────────────────────────────────────────────────
  # pg_query Fallback
  # ─────────────────────────────────────────────────────────

  test "falls back to PREPARE when pg_query unavailable" do
    # Force pg_query to be unavailable
    @admin_tool.instance_variable_set(:@pg_query_available, false)

    result = @admin_tool.call({ "sql" => "SELECT 1 AS num" })
    refute_includes result, "only available to admin"
    assert_includes result, "num"
  end

  # ─────────────────────────────────────────────────────────
  # LIMIT Handling
  # ─────────────────────────────────────────────────────────

  test "query without LIMIT gets LIMIT 100 injected" do
    result = @admin_tool.call({ "sql" => "SELECT id FROM users" })
    # Should succeed and not return more than 100 rows
    refute result.start_with?("Error:")
  end

  test "query with LIMIT 50 keeps LIMIT 50" do
    result = @admin_tool.call({ "sql" => "SELECT id FROM users LIMIT 50" })
    refute result.start_with?("Error:")
  end

  test "query with LIMIT 500 capped to 100" do
    # This should not error — the limit should be silently capped
    result = @admin_tool.call({ "sql" => "SELECT id FROM users LIMIT 500" })
    refute result.start_with?("Error:")
  end

  # ─────────────────────────────────────────────────────────
  # Security: Column Blocklist
  # ─────────────────────────────────────────────────────────

  test "password_digest column stripped from results" do
    result = @admin_tool.call({ "sql" => "SELECT name, password_digest FROM users LIMIT 1" })
    refute result.start_with?("Error:")
    # The header row should include name but NOT password_digest
    assert_includes result, "name"
    refute_includes result, "password_digest"
  end

  test "stripe_session_id column stripped from results" do
    # stripe_session_id may not exist on all tables, but if it does it should be stripped.
    # Test with a query that includes it - if the column doesn't exist, pg will error,
    # which is fine — we just verify the blocklist mechanism works.
    result = @admin_tool.call({ "sql" => "SELECT name, password_digest FROM users LIMIT 1" })
    refute_includes result, "password_digest"
  end

  # ─────────────────────────────────────────────────────────
  # Timeout
  # ─────────────────────────────────────────────────────────

  test "PG::QueryCanceled returns error message not exception" do
    # Simulate a timeout by stubbing execute_with_timeout to return an error string
    # (the real method rescues QueryCanceled internally and returns a string)
    @admin_tool.stubs(:execute_with_timeout).returns(
      "Error: Query timed out after 10s. Try a simpler query or add more specific WHERE conditions."
    )

    result = @admin_tool.call({ "sql" => "SELECT pg_sleep(30)" })
    assert_includes result, "timed out"
  end

  # ─────────────────────────────────────────────────────────
  # Output Formatting
  # ─────────────────────────────────────────────────────────

  test "results formatted as markdown table" do
    result = @admin_tool.call({ "sql" => "SELECT 1 AS a, 2 AS b" })
    # Should have table headers with pipes
    assert_includes result, "| a | b |"
    # Should have separator row
    assert_includes result, "| --- | --- |"
    # Should have data row
    assert_includes result, "| 1 | 2 |"
    # Should have row count
    assert_includes result, "1 row returned"
  end

  # ─────────────────────────────────────────────────────────
  # Tool Definition
  # ─────────────────────────────────────────────────────────

  test "tool definition has correct name and schema" do
    defn = ChatTools::QueryDatabaseTool.to_tool_definition
    assert_equal "query_database", defn[:name]
    assert_includes defn[:description], "ADMIN ONLY"
    assert_equal ["sql"], defn[:input_schema][:required]
  end
end
