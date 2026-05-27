require "test_helper"

class AwardVoteTest < ActiveSupport::TestCase
  setup do
    @member = users(:verified_user)
    @non_member = users(:regular_user)
    @category = award_categories(:voice_of_year)
    @nominee = award_nominees(:voice_jenkins)
  end

  test "valid with member, matching nominee" do
    vote = AwardVote.new(user: @member, award_category: @category, award_nominee: @nominee)
    assert vote.valid?, vote.errors.full_messages.to_sentence
  end

  test "invalid when user is not an approved member" do
    vote = AwardVote.new(user: @non_member, award_category: @category, award_nominee: @nominee)
    assert_not vote.valid?
    assert_includes vote.errors[:user], "must be an approved Garry's List member to vote"
  end

  # Admins reach BallotsController#update_category through the require_member gate
  # (which allows `member? || admin?`). The validation must agree, or vote.save!
  # raises RecordInvalid -> HTTP 422 for an admin who isn't an approved member.
  test "valid when user is an admin without an approved membership" do
    admin = @non_member
    admin.admin = true
    assert_not admin.member?, "fixture sanity: admin must NOT be an approved member"
    vote = AwardVote.new(user: admin, award_category: @category, award_nominee: @nominee)
    assert vote.valid?, vote.errors.full_messages.to_sentence
  end

  test "invalid when nominee belongs to a different category" do
    mismatched = award_nominees(:org_mcdonald)
    vote = AwardVote.new(user: @member, award_category: @category, award_nominee: mismatched)
    assert_not vote.valid?
    assert_includes vote.errors[:award_nominee], "must belong to the chosen category"
  end

  test "uniqueness — one vote per user per category" do
    AwardVote.create!(user: @member, award_category: @category, award_nominee: @nominee)
    dup = AwardVote.new(user: @member, award_category: @category, award_nominee: award_nominees(:voice_chan))
    assert_not dup.valid?
    assert_includes dup.errors[:user_id], "has already been taken"
  end
end
