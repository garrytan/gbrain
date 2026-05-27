require "test_helper"

class AwardTest < ActiveSupport::TestCase
  setup do
    @award = awards(:civic_impact_2026)
    @member = users(:verified_user)
  end

  test "validates uniqueness of year" do
    dup = Award.new(year: @award.year, name: "Dup", opens_at: Time.current, closes_at: 1.day.from_now)
    assert_not dup.valid?
    assert_includes dup.errors[:year], "has already been taken"
  end

  test "voting_open? returns true within window" do
    assert @award.voting_open?
  end

  test "voting_open? returns false before window" do
    assert_not awards(:future_award).voting_open?
  end

  test "voting_open? returns false after window" do
    assert_not awards(:closed_award).voting_open?
  end

  test "votable_by? requires member" do
    assert @award.votable_by?(@member)
    assert_not @award.votable_by?(users(:regular_user))
    assert_not @award.votable_by?(nil)
  end

  test "votable_by? allows admins without an approved membership" do
    admin = users(:regular_user)
    admin.admin = true
    assert_not admin.member?, "fixture sanity: admin must NOT be an approved member"
    assert @award.votable_by?(admin)
  end

  test "ballot_number_for returns stable 5-digit number" do
    num = @award.ballot_number_for(@member)
    assert_match(/\A\d{5}\z/, num)
    assert_equal num, @award.ballot_number_for(@member)
  end

  test "ballot_number_for differs per user" do
    other_num = @award.ballot_number_for(users(:admin_user))
    assert_not_equal @award.ballot_number_for(@member), other_num
  end

  test "complete_ballot? is false with no votes" do
    AwardVote.where(user: @member).destroy_all
    assert_not @award.complete_ballot?(@member)
  end

  test "complete_ballot? is true when all categories voted" do
    @award.award_categories.each do |cat|
      AwardVote.create!(user: @member, award_category: cat, award_nominee: cat.award_nominees.first)
    end
    assert @award.complete_ballot?(@member)
  end
end
