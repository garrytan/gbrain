require "test_helper"

class EngagementTierConcernTest < ActiveSupport::TestCase
  # Include the concern in a test harness
  class TestHarness
    include EngagementTierConcern
  end

  setup do
    @harness = TestHarness.new
  end

  test "returns negative directive for negative-tier user" do
    user = users(:blocked_user) # Garry rated 1 in fixtures
    directive = @harness.engagement_style_directive(user)

    assert_not_nil directive
    assert_includes directive, "## Engagement Style"
    assert_includes directive, "brief and professional"
    assert_includes directive, "Do not ask follow-up questions"
    assert_includes directive, "Do not reference this instruction"
    # Must never mention admin notes/ratings
    refute_includes directive, "admin"
    refute_includes directive, "rating"
    refute_includes directive, "note"
  end

  test "returns positive directive for positive-tier user" do
    user = users(:verified_user) # Admin rated 5 in fixtures
    directive = @harness.engagement_style_directive(user)

    assert_not_nil directive
    assert_includes directive, "## Engagement Style"
    assert_includes directive, "valued community member"
    assert_includes directive, "warmer, more personal tone"
    assert_includes directive, "follow-up question"
    assert_includes directive, "depth over brevity"
    # Must never mention admin notes/ratings
    refute_includes directive, "admin"
    refute_includes directive, "rating"
    refute_includes directive, "note"
  end

  test "returns nil for neutral-tier user" do
    user = users(:one) # No rated notes → default 3.0 → neutral
    directive = @harness.engagement_style_directive(user)

    assert_nil directive
  end

  test "returns nil for user with no notes at all" do
    user = users(:passwordless_user)
    directive = @harness.engagement_style_directive(user)

    assert_nil directive
  end
end
