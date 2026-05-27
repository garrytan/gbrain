require "test_helper"

class BallotsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @award = awards(:civic_impact_2026)
    @member = users(:verified_user)
    @non_member = users(:regular_user)
    @admin = users(:admin_user)
    @voice_cat = award_categories(:voice_of_year)
    @org_cat = award_categories(:organizer_of_year)
  end

  # ── Auth gating (mandatory per docs/SECURITY.md) ──

  test "unauthenticated user is redirected" do
    get award_ballot_path(@award.year)
    assert_response :redirect
    assert_not_equal "200", response.code
  end

  test "non-member is redirected to membership" do
    sign_in_as @non_member
    get award_ballot_path(@award.year)
    assert_redirected_to membership_path
  end

  test "approved member can view the ballot" do
    sign_in_as @member
    get award_ballot_path(@award.year)
    assert_response :success
    assert_match "Official Ballot", response.body
    assert_match @voice_cat.name, response.body
  end

  test "admin can view the ballot" do
    sign_in_as @admin
    get award_ballot_path(@award.year)
    assert_response :success
  end

  # ── Voting ──

  test "submitting a complete ballot creates one vote per category" do
    sign_in_as @member
    assert_difference -> { AwardVote.where(user: @member).count }, @award.award_categories.count do
      post award_ballot_path(@award.year), params: {
        selections: {
          @voice_cat.id => award_nominees(:voice_jenkins).id,
          @org_cat.id => award_nominees(:org_hanlon).id
        }
      }
    end
    assert_redirected_to award_ballot_path(@award.year)
  end

  test "partial ballot is rejected" do
    sign_in_as @member
    AwardVote.where(user: @member).destroy_all
    assert_no_difference -> { AwardVote.where(user: @member).count } do
      post award_ballot_path(@award.year), params: {
        selections: { @voice_cat.id => award_nominees(:voice_jenkins).id }
      }
    end
    assert_response :unprocessable_entity
    assert_match(/Missing/i, flash[:alert].to_s)
  end

  test "double-submit is idempotent" do
    sign_in_as @member
    params = {
      selections: {
        @voice_cat.id => award_nominees(:voice_jenkins).id,
        @org_cat.id => award_nominees(:org_hanlon).id
      }
    }
    post award_ballot_path(@award.year), params: params
    assert_difference -> { AwardVote.where(user: @member).count }, 0 do
      post award_ballot_path(@award.year), params: params
    end
  end

  test "voting on a closed award renders closed page" do
    closed = awards(:closed_award)
    sign_in_as @member
    get award_ballot_path(closed.year)
    assert_response :success
    assert_match(/Voting Closed/i, response.body)
  end

  test "completed ballot shows confirmation page" do
    sign_in_as @member
    @award.award_categories.each do |cat|
      AwardVote.create!(user: @member, award_category: cat, award_nominee: cat.award_nominees.first)
    end
    get award_ballot_path(@award.year)
    assert_response :success
    assert_match(/Ballot Received/i, response.body)
  end
end
