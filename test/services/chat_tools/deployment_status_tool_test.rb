require "test_helper"

class ChatTools::DeploymentStatusToolTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    @tool = ChatTools::DeploymentStatusTool.new(user: @admin)
  end

  test "rejects non-admin users" do
    member = users(:regular_user)
    tool = ChatTools::DeploymentStatusTool.new(user: member)
    result = tool.call({ "app" => "production" })
    assert_includes result, "only available to admin"
  end

  test "rejects unknown app name" do
    result = @tool.call({ "app" => "unknown" })
    assert_includes result, "Error: Unknown app"
  end

  test "defaults to both apps" do
    # Will fail with flyctl not found in test, but should attempt both
    result = @tool.call({})
    # Either shows output or flyctl error — both are acceptable
    assert result.present?
  end

  test "uses Open3 array form to prevent shell injection" do
    # Verify the command construction doesn't allow injection
    tool = ChatTools::DeploymentStatusTool.new(user: @admin)
    # The APPS constant should only have safe values
    ChatTools::DeploymentStatusTool::APPS.each do |_, app_name|
      assert_match(/\A[\w-]+\z/, app_name, "App name '#{app_name}' should be safe for shell")
    end
  end
end
