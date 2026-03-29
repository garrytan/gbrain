require "test_helper"

class ChatTools::LogReaderToolTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    @tool = ChatTools::LogReaderTool.new(user: @admin)
  end

  test "rejects non-admin users" do
    member = users(:regular_user)
    tool = ChatTools::LogReaderTool.new(user: member)
    result = tool.call({ "log_file" => "development" })
    assert_includes result, "only available to admin"
  end

  test "rejects path traversal attempts" do
    result = @tool.call({ "log_file" => "../../etc/passwd" })
    assert_includes result, "Access denied"
  end

  test "rejects absolute path outside log dir" do
    result = @tool.call({ "log_file" => "/etc/passwd" })
    assert_includes result, "Access denied"
  end

  test "accepts named log files" do
    # Create a temp log file
    log_path = Rails.root.join("log", "test_reader.log")
    File.write(log_path, "line1\nline2\nline3\n")

    result = @tool.call({ "log_file" => "test_reader.log" })
    assert_includes result, "line1"
    assert_includes result, "line3"
  ensure
    FileUtils.rm_f(log_path)
  end

  test "filters lines by pattern" do
    log_path = Rails.root.join("log", "test_filter.log")
    File.write(log_path, "INFO: hello\nERROR: boom\nINFO: world\n")

    result = @tool.call({ "log_file" => "test_filter.log", "pattern" => "ERROR" })
    assert_includes result, "boom"
    refute_includes result, "hello"
  ensure
    FileUtils.rm_f(log_path)
  end

  test "returns friendly message for missing file" do
    result = @tool.call({ "log_file" => "nonexistent.log" })
    assert_includes result, "not found"
  end

  test "limits lines returned" do
    log_path = Rails.root.join("log", "test_lines.log")
    File.write(log_path, (1..100).map { |i| "line #{i}" }.join("\n"))

    result = @tool.call({ "log_file" => "test_lines.log", "lines" => 5 })
    assert_includes result, "line 100"
    assert_includes result, "line 96"
  ensure
    FileUtils.rm_f(log_path)
  end
end
