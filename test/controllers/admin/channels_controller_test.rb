require "test_helper"

class Admin::ChannelsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @channel = channels(:housing)
    sign_in_as @admin
  end

  test "index renders successfully" do
    get admin_channels_path
    assert_response :success
  end

  test "index requires admin" do
    sign_out
    sign_in_as users(:regular_user)
    get admin_channels_path
    assert_redirected_to root_path
  end

  test "edit renders form" do
    get edit_admin_channel_path(@channel)
    assert_response :success
  end

  test "update with valid params" do
    patch admin_channel_path(@channel), params: {
      channel: { description: "Updated description" }
    }
    assert_response :redirect
    assert_equal "Updated description", @channel.reload.description
  end

  test "update with invalid params renders form" do
    patch admin_channel_path(@channel), params: {
      channel: { display_name: "" }
    }
    assert_response :unprocessable_entity
  end
end
