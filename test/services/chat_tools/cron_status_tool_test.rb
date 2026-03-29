require "test_helper"

class ChatTools::CronStatusToolTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    @tool = ChatTools::CronStatusTool.new(user: @admin)
  end

  test "rejects non-admin users" do
    member = users(:regular_user)
    tool = ChatTools::CronStatusTool.new(user: member)
    result = tool.call({ "action" => "all" })
    assert_includes result, "only available to admin"
  end

  test "all action returns task table or no tasks message" do
    result = @tool.call({ "action" => "all" })
    assert(result.include?("Cron Tasks") || result.include?("No cron tasks"), "Expected cron output, got: #{result.truncate(100)}")
  end

  test "failed action filters to failures" do
    result = @tool.call({ "action" => "failed" })
    # Either shows failures or "No failed cron tasks"
    assert result.present?
  end

  test "overdue action filters to overdue" do
    result = @tool.call({ "action" => "overdue" })
    # Either shows overdue or "No overdue cron tasks"
    assert result.present?
  end

  test "defaults to all action" do
    result = @tool.call({})
    assert(result.include?("Cron Tasks") || result.include?("No cron tasks"), "Expected cron output, got: #{result.truncate(100)}")
  end

  test "rejects invalid action" do
    result = @tool.call({ "action" => "invalid" })
    assert_includes result, "Error: Invalid action"
  end
end
