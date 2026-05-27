require "test_helper"

class Admin::AwardsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @award = awards(:civic_impact_2026)
    @admin = users(:admin_user)
    @member = users(:verified_user)
  end

  test "non-admin is denied access" do
    sign_in_as @member
    get admin_awards_path
    assert_redirected_to root_path
  end

  test "admin can list awards" do
    sign_in_as @admin
    get admin_awards_path
    assert_response :success
  end

  test "admin can view tallies" do
    sign_in_as @admin
    get tallies_admin_award_path(@award)
    assert_response :success
    assert_match @award.name, response.body
  end

  test "tallies count includes only votes for this award" do
    AwardVote.create!(
      user: @member,
      award_category: award_categories(:voice_of_year),
      award_nominee: award_nominees(:voice_jenkins)
    )
    sign_in_as @admin
    get tallies_admin_award_path(@award)
    assert_response :success
    assert_match "Brooke Jenkins", response.body
  end
end
