require "test_helper"

class Admin::FeatureFlagsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)
  end

  test "index shows feature flags page" do
    get admin_feature_flags_path
    assert_response :success
    assert_select "h1", /Feature Flags/
  end

  test "index lists existing flags" do
    get admin_feature_flags_path
    assert_response :success
    assert_match "require_payment", response.body
  end

  test "update toggles flag from disabled to enabled" do
    flag = feature_flags(:require_payment)
    assert_equal false, flag.enabled

    patch admin_feature_flag_path(flag), params: { feature_flag: { enabled: true } }

    assert_redirected_to admin_feature_flags_path
    assert_equal true, flag.reload.enabled
  end

  test "update toggles flag from enabled to disabled" do
    flag = feature_flags(:require_payment)
    flag.update!(enabled: true)

    patch admin_feature_flag_path(flag), params: { feature_flag: { enabled: false } }

    assert_redirected_to admin_feature_flags_path
    assert_equal false, flag.reload.enabled
  end

  test "non-admin cannot access feature flags" do
    sign_in_as(users(:regular_user))
    get admin_feature_flags_path
    assert_redirected_to root_path
  end
end
