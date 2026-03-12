require "test_helper"
require "robot_letter"

class DevEmailControllerTest < ActionDispatch::IntegrationTest
  setup do
    RobotLetter.base_dir = Rails.root.join("tmp/test_robot_letter_#{Process.pid}")

    @result = RobotLetter.store_outbound(
      from: "noreply@garryslist.org",
      to: ["alice@example.com"],
      subject: "Test Preview",
      html: "<p>Hello from Robot Letter</p>"
    )
    @email_id = @result[:id]
  end

  teardown do
    RobotLetter.clear!
    FileUtils.rm_rf(Rails.root.join("tmp/test_robot_letter_#{Process.pid}"))
    RobotLetter.base_dir = nil
  end

  test "renders email preview without authentication" do
    # No sign_in — this route requires no auth
    get dev_email_preview_path(@email_id)
    assert_response :success
    assert_select "iframe" # HTML preview
    assert_includes response.body, "Robot Letter"
    assert_includes response.body, "alice@example.com"
  end

  test "returns 404 for missing email" do
    get dev_email_preview_path("rl_nonexistent")
    assert_response :not_found
  end
end
