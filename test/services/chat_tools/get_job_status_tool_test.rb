# frozen_string_literal: true

require "test_helper"

class ChatTools::GetJobStatusToolTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    @tool = ChatTools::GetJobStatusTool.new(user: @admin)
  end

  test "returns not found for unknown job_id" do
    result = @tool.call("job_id" => "nonexistent-job-id")
    assert_includes result, "not found"
  end

  test "returns error for blank job_id" do
    result = @tool.call("job_id" => "")
    assert_includes result, "Error"
  end

  test "handles job lookup gracefully" do
    # SolidQueue tables may not exist in test DB — tool should handle gracefully
    result = @tool.call("job_id" => "test-job-12345")
    assert_includes result, "not found"
  end
end
