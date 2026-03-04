require "test_helper"
require "csv"

class ChatTools::ExportCsvToolTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    @member = users(:verified_user)
    @admin_tool = ChatTools::ExportCsvTool.new(user: @admin)
    @member_tool = ChatTools::ExportCsvTool.new(user: @member)

    # Stub S3 client for all tests
    @s3_mock = mock("s3_client")
    @presigner_mock = mock("presigner")
    @presigner_mock.stubs(:presigned_url).returns("https://s3.example.com/signed-url")
    @admin_tool.stubs(:s3_client).returns(@s3_mock)
    Aws::S3::Presigner.stubs(:new).returns(@presigner_mock)
  end

  # ─────────────────────────────────────────────────────────
  # Admin Gate
  # ─────────────────────────────────────────────────────────

  test "non-admin user gets rejected" do
    result = @member_tool.call({ "sql" => "SELECT 1" })
    assert_includes result, "only available to admin"
  end

  # ─────────────────────────────────────────────────────────
  # Valid Export
  # ─────────────────────────────────────────────────────────

  test "admin can export CSV with download link" do
    @s3_mock.expects(:put_object).once.with do |args|
      args[:bucket].present? &&
        args[:key].include?("chat-exports/") &&
        args[:content_type] == "text/csv" &&
        args[:body].include?("num") # CSV header
    end
    @presigner_mock.expects(:presigned_url)
      .with(:get_object, has_entries(expires_in: 3600))
      .returns("https://s3.example.com/signed-url")

    result = @admin_tool.call({ "sql" => "SELECT 1 AS num", "filename" => "test_export" })
    assert_includes result, "Download CSV"
    assert_includes result, "1 row"
    assert_includes result, "expires in 1 hour"
  end

  # ─────────────────────────────────────────────────────────
  # Blank Input
  # ─────────────────────────────────────────────────────────

  test "blank SQL returns error message" do
    result = @admin_tool.call({ "sql" => "   " })
    assert_equal "Please provide a SQL query.", result
  end

  # ─────────────────────────────────────────────────────────
  # Multi-Row Export
  # ─────────────────────────────────────────────────────────

  test "multi-row export produces correct CSV" do
    csv_body = nil
    @s3_mock.expects(:put_object).once.with do |args|
      csv_body = args[:body]
      true
    end

    result = @admin_tool.call({ "sql" => "SELECT id, name FROM users LIMIT 3" })
    assert_includes result, "Download CSV"

    parsed = CSV.parse(csv_body)
    assert_equal %w[id name], parsed.first
    assert parsed.length >= 3, "Expected header + at least 2 data rows, got #{parsed.length}"
  end

  # ─────────────────────────────────────────────────────────
  # SQL Validation (inherited from QueryDatabaseTool)
  # ─────────────────────────────────────────────────────────

  test "INSERT rejected" do
    result = @admin_tool.call({ "sql" => "INSERT INTO users (name) VALUES ('hacker')" })
    assert_includes result, "Error:"
    assert_includes result, "Only SELECT"
  end

  test "UPDATE rejected" do
    result = @admin_tool.call({ "sql" => "UPDATE users SET admin = true" })
    assert_includes result, "Error:"
    assert_includes result, "Only SELECT"
  end

  test "DELETE rejected" do
    result = @admin_tool.call({ "sql" => "DELETE FROM users WHERE id = 1" })
    assert_includes result, "Error:"
  end

  # ─────────────────────────────────────────────────────────
  # Security: Blocked Columns
  # ─────────────────────────────────────────────────────────

  test "password_digest stripped from CSV output" do
    csv_body = nil
    @s3_mock.expects(:put_object).once.with do |args|
      csv_body = args[:body]
      true
    end

    @admin_tool.call({ "sql" => "SELECT name, password_digest FROM users LIMIT 1" })
    parsed = CSV.parse(csv_body)
    headers = parsed.first
    refute_includes headers, "password_digest"
    assert_includes headers, "name"
  end

  # ─────────────────────────────────────────────────────────
  # Empty Results
  # ─────────────────────────────────────────────────────────

  test "empty results returns message without S3 upload" do
    @s3_mock.expects(:put_object).never

    result = @admin_tool.call({ "sql" => "SELECT id FROM users WHERE id = -999" })
    assert_includes result, "0 rows"
    assert_includes result, "Nothing to export"
  end

  # ─────────────────────────────────────────────────────────
  # Filename Sanitization
  # ─────────────────────────────────────────────────────────

  test "filename is sanitized against path traversal" do
    s3_key = nil
    @s3_mock.expects(:put_object).once.with do |args|
      s3_key = args[:key]
      true
    end

    @admin_tool.call({ "sql" => "SELECT 1 AS a", "filename" => "../../etc/passwd" })
    # The filename portion should not contain directory traversal characters
    filename_part = s3_key.split("/").last
    refute_match %r{\.\.}, filename_part
    refute_match %r{/}, filename_part
  end

  test "filename with spaces and special chars is sanitized" do
    s3_key = nil
    @s3_mock.expects(:put_object).once.with do |args|
      s3_key = args[:key]
      true
    end

    @admin_tool.call({ "sql" => "SELECT 1 AS a", "filename" => "launch event (RSVPs)" })
    filename_part = s3_key.split("/").last
    refute_includes filename_part, " "
    refute_includes filename_part, "("
    assert_includes filename_part, "launch_event"
  end

  # ─────────────────────────────────────────────────────────
  # Row Limit
  # ─────────────────────────────────────────────────────────

  test "LIMIT is capped at 10000" do
    @s3_mock.stubs(:put_object)
    capped_sql = nil
    @admin_tool.stubs(:execute_with_timeout).with { |sql| capped_sql = sql; true }
      .returns(ActiveRecord::Result.new(["id"], [[1]]))

    result = @admin_tool.call({ "sql" => "SELECT id FROM users LIMIT 50000" })
    refute result.start_with?("Error:")
    assert_match(/LIMIT 10000/i, capped_sql)
  end

  # ─────────────────────────────────────────────────────────
  # S3 Upload Failure
  # ─────────────────────────────────────────────────────────

  test "S3 upload failure returns clear error" do
    @s3_mock.expects(:put_object).raises(Aws::S3::Errors::ServiceError.new(nil, "Access Denied"))

    result = @admin_tool.call({ "sql" => "SELECT 1 AS a" })
    assert_includes result, "Error exporting CSV"
  end

  # ─────────────────────────────────────────────────────────
  # Tool Definition
  # ─────────────────────────────────────────────────────────

  test "tool definition has correct name and schema" do
    defn = ChatTools::ExportCsvTool.to_tool_definition
    assert_equal "export_csv", defn[:name]
    assert_includes defn[:description], "ADMIN ONLY"
    assert_equal ["sql"], defn[:input_schema][:required]
  end

  test "constants differ from parent" do
    assert_equal 10_000, ChatTools::ExportCsvTool::MAX_ROWS
    assert_equal 100, ChatTools::QueryDatabaseTool::MAX_ROWS
    assert_equal "30s", ChatTools::ExportCsvTool::QUERY_TIMEOUT
    assert_equal "10s", ChatTools::QueryDatabaseTool::QUERY_TIMEOUT
  end
end
