# frozen_string_literal: true

require "test_helper"

class Admin::Odo::WorkbenchControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)
  end

  test "index shows admin users" do
    get admin_odo_root_path
    assert_response :success
    assert_match "Odo Workbench", response.body
    assert_match @admin.display_name, response.body
  end

  test "non-admin cannot access" do
    sign_in_as(users(:regular_user))
    get admin_odo_root_path
    assert_redirected_to root_path
  end
end
