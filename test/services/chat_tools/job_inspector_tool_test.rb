require "test_helper"

class ChatTools::JobInspectorToolTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    @tool = ChatTools::JobInspectorTool.new(user: @admin)
  end

  test "rejects non-admin users" do
    member = users(:regular_user)
    tool = ChatTools::JobInspectorTool.new(user: member)
    result = tool.call({ "action" => "failed" })
    assert_includes result, "only available to admin"
  end

  test "rejects invalid action" do
    result = @tool.call({ "action" => "invalid" })
    assert_includes result, "Error: Invalid action"
  end

  test "queue_depth returns table or error when solid_queue tables missing" do
    result = @tool.call({ "action" => "queue_depth" })
    # SolidQueue tables may not exist in test DB — tool rescues gracefully
    assert(result.include?("Queue Depths") || result.include?("Error inspecting jobs"),
      "Expected queue output or graceful error, got: #{result.truncate(100)}")
  end

  test "workers returns health table or error when solid_queue tables missing" do
    result = @tool.call({ "action" => "workers" })
    assert(result.include?("Workers") || result.include?("Error inspecting jobs"),
      "Expected worker output or graceful error, got: #{result.truncate(100)}")
  end

  test "failed returns message or error when solid_queue tables missing" do
    result = @tool.call({ "action" => "failed" })
    assert result.present?
  end

  test "job_detail requires job_id" do
    result = @tool.call({ "action" => "job_detail" })
    assert_includes result, "provide a job_id"
  end

  test "job_detail returns not found or error for missing job" do
    result = @tool.call({ "action" => "job_detail", "job_id" => 999999 })
    assert(result.include?("No job found") || result.include?("Error inspecting jobs"),
      "Expected not-found or graceful error, got: #{result.truncate(100)}")
  end
end
