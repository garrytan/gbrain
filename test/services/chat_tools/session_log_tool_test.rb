require "test_helper"

class ChatTools::SessionLogToolTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    @tool = ChatTools::SessionLogTool.new(user: @admin)
  end

  test "returns message when no session id provided" do
    result = @tool.call({})
    assert_includes result, "No session ID"
  end

  test "returns message for missing session file" do
    result = @tool.call({ "session_id" => "nonexistent-session" })
    assert_includes result, "No session log found"
  end

  test "reads and formats session log entries" do
    session_id = "test-session-#{SecureRandom.hex(4)}"
    path = Rails.root.join("tmp", "gl_sessions", "#{session_id}.jsonl")
    FileUtils.mkdir_p(File.dirname(path))

    entries = [
      { ts: "2026-03-27T10:00:00Z", tool: "admin_stats", input: { category: "members" }, duration_ms: 45, result_length: 200 },
      { ts: "2026-03-27T10:00:01Z", tool: "query_database", input: { sql: "SELECT 1" }, duration_ms: 12, result_length: 50 },
    ]
    File.write(path, entries.map(&:to_json).join("\n") + "\n")

    result = @tool.call({ "session_id" => session_id })
    assert_includes result, session_id
    assert_includes result, "admin_stats"
    assert_includes result, "query_database"
    assert_includes result, "2 calls"
  ensure
    FileUtils.rm_f(path)
  end
end
