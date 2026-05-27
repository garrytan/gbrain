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

  test "member with empty ballot redirects into wizard at first category" do
    sign_in_as @member
    AwardVote.where(user: @member).destroy_all
    get award_ballot_path(@award.year)
    assert_redirected_to category_award_ballot_path(@award.year, @voice_cat.slug)
  end

  test "admin redirected into wizard" do
    sign_in_as @admin
    AwardVote.where(user: @admin).destroy_all
    get award_ballot_path(@award.year)
    assert_response :redirect
  end

  test "member sees single-category wizard page" do
    sign_in_as @member
    get category_award_ballot_path(@award.year, @voice_cat.slug)
    assert_response :success
    assert_match @voice_cat.name, response.body
    assert_match "Category 1 of", response.body
  end

  test "non-member is blocked from category step" do
    sign_in_as @non_member
    get category_award_ballot_path(@award.year, @voice_cat.slug)
    assert_redirected_to membership_path
  end

  # ── Wizard advancement ──

  test "saving a category creates one vote and advances to next" do
    sign_in_as @member
    AwardVote.where(user: @member).destroy_all
    assert_difference -> { AwardVote.where(user: @member).count }, 1 do
      patch category_award_ballot_path(@award.year, @voice_cat.slug),
            params: { nominee_id: award_nominees(:voice_jenkins).id }
    end
    # With only voice + org seeded in fixtures (plus closed_category on another
    # award), member's next uncompleted category should be org-of-year.
    assert_redirected_to category_award_ballot_path(@award.year, @org_cat.slug)
  end

  # Regression: an admin who is NOT an approved member passes the require_member
  # gate (member? || admin?) but used to fail the AwardVote validation, so
  # vote.save! raised RecordInvalid -> HTTP 422 on "Save & Next".
  test "admin who is not a member can cast a vote" do
    admin_non_member = @non_member
    admin_non_member.update!(admin: true)
    assert_not admin_non_member.member?, "fixture sanity: must be admin but not a member"
    sign_in_as admin_non_member
    AwardVote.where(user: admin_non_member).destroy_all
    assert_difference -> { AwardVote.where(user: admin_non_member).count }, 1 do
      patch category_award_ballot_path(@award.year, @voice_cat.slug),
            params: { nominee_id: award_nominees(:voice_jenkins).id }
    end
    assert_redirected_to category_award_ballot_path(@award.year, @org_cat.slug)
  end

  test "submitting without a selection re-renders with error" do
    sign_in_as @member
    AwardVote.where(user: @member).destroy_all
    assert_no_difference -> { AwardVote.where(user: @member).count } do
      patch category_award_ballot_path(@award.year, @voice_cat.slug), params: {}
    end
    assert_response :unprocessable_entity
  end

  test "completing the last category redirects to confirmation" do
    sign_in_as @member
    @award.award_categories.each do |cat|
      next if cat == @org_cat
      AwardVote.create!(user: @member, award_category: cat, award_nominee: cat.award_nominees.first)
    end
    AwardVote.where(user: @member, award_category: @org_cat).destroy_all
    patch category_award_ballot_path(@award.year, @org_cat.slug),
          params: { nominee_id: award_nominees(:org_hanlon).id }
    assert_redirected_to award_ballot_path(@award.year)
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

  test "voting on a closed award renders closed page" do
    closed = awards(:closed_award)
    sign_in_as @member
    get award_ballot_path(closed.year)
    assert_response :success
    assert_match(/Voting Closed/i, response.body)
  end

  # ── Legacy single-page POST ──

  test "legacy bulk POST with full selections still works" do
    sign_in_as @member
    AwardVote.where(user: @member).destroy_all
    assert_difference -> { AwardVote.where(user: @member).count }, @award.award_categories.count do
      post award_ballot_path(@award.year), params: {
        selections: @award.award_categories.each_with_object({}) { |c, h|
          h[c.id] = c.award_nominees.first.id
        }
      }
    end
    assert_redirected_to award_ballot_path(@award.year)
  end

  test "legacy bulk POST with partial selections redirects to first missing category" do
    sign_in_as @member
    AwardVote.where(user: @member).destroy_all
    post award_ballot_path(@award.year), params: {
      selections: { @org_cat.id => award_nominees(:org_hanlon).id }
    }
    # voice-of-year is first; org was provided so first missing is voice
    assert_redirected_to category_award_ballot_path(@award.year, @voice_cat.slug)
  end
end
