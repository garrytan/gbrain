require "test_helper"

class ApplicantScreeningTest < ActiveSupport::TestCase
  setup do
    @user = users(:regular_user)
  end

  test "valid screening" do
    screening = ApplicantScreening.new(user: @user, screening_status: "pending")
    assert screening.valid?, screening.errors.full_messages.join(", ")
  end

  test "validates status inclusion" do
    screening = ApplicantScreening.new(user: @user, screening_status: "bogus")
    assert_not screening.valid?
  end

  test "validates affinity_score range" do
    screening = ApplicantScreening.new(user: @user, screening_status: "completed", affinity_score: 150)
    assert_not screening.valid?

    screening.affinity_score = -150
    assert_not screening.valid?

    screening.affinity_score = 50
    assert screening.valid?
  end

  test "enforces unique user" do
    ApplicantScreening.create!(user: @user, screening_status: "pending")
    screening = ApplicantScreening.new(user: @user, screening_status: "pending")
    assert_not screening.valid?
  end

  test "recommendation returns approve for score >= 30" do
    screening = ApplicantScreening.new(affinity_score: 50)
    assert_equal "approve", screening.recommendation
  end

  test "recommendation returns flag_for_review for score 0-29" do
    screening = ApplicantScreening.new(affinity_score: 15)
    assert_equal "flag_for_review", screening.recommendation
  end

  test "recommendation returns decline for score < 0" do
    screening = ApplicantScreening.new(affinity_score: -20)
    assert_equal "decline", screening.recommendation
  end

  test "recommendation returns nil without score" do
    screening = ApplicantScreening.new(affinity_score: nil)
    assert_nil screening.recommendation
  end

  test "status helpers" do
    screening = ApplicantScreening.new(screening_status: "pending")
    assert screening.pending?
    assert_not screening.completed?

    screening.screening_status = "completed"
    assert screening.completed?

    screening.screening_status = "failed"
    assert screening.failed?

    screening.screening_status = "scraping"
    assert screening.in_progress?
  end
end
