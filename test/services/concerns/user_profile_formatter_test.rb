require "test_helper"

class UserProfileFormatterTest < ActiveSupport::TestCase
  # Include the concern in a test harness class
  class FormatterHarness
    include UserProfileFormatter
  end

  setup do
    @formatter = FormatterHarness.new
    @user = users(:verified_user)
  end

  test "format_profile_compact returns name and location" do
    result = @formatter.format_profile_compact(@user)
    assert_includes result, @user.name
    assert_includes result, "ID:#{@user.id}"
    assert_includes result, "San Francisco"
  end

  test "format_profile_compact includes admin_summary when present" do
    screening = ApplicantScreening.create!(
      user: @user,
      admin_summary: "Housing advocate from SF",
      affinity_score: 80
    )
    result = @formatter.format_profile_compact(@user.reload)
    assert_includes result, "Housing advocate from SF"
  end

  test "format_profile_compact handles nil screening gracefully" do
    user = users(:regular_user)
    result = @formatter.format_profile_compact(user)
    assert_includes result, user.name
  end

  test "format_profile_full includes civic issues and membership essays" do
    result = @formatter.format_profile_full(@user)
    assert_includes result, @user.name
    # From membership fixture
    assert_includes result, "Housing, Public Safety"
  end

  test "format_profile_full handles user with no associations" do
    user = users(:one)
    result = @formatter.format_profile_full(user)
    # Should include user ID even without name or associations
    assert_includes result, "ID:#{user.id}"
  end
end
