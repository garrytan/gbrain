require "test_helper"

class CivicAlertTest < ActiveSupport::TestCase
  setup do
    @meeting = meetings(:scheduled_meeting)
  end

  test "requires headline" do
    alert = CivicAlert.new(meeting: @meeting)
    refute alert.valid?
    assert alert.errors[:headline].present?
  end

  test "creates with valid attributes" do
    alert = CivicAlert.create!(
      meeting: @meeting,
      headline: "Rent control vote Tuesday",
      summary: "Board will vote on expanding rent stabilization to buildings built after 1979",
      score: 85
    )
    assert alert.persisted?
    assert_equal 85, alert.score
  end

  test "belongs to meeting" do
    alert = CivicAlert.create!(meeting: @meeting, headline: "Test")
    assert_equal @meeting, alert.meeting
  end

  test "optionally belongs to meeting_agenda_item" do
    item = @meeting.meeting_agenda_items.first
    if item
      alert = CivicAlert.create!(meeting: @meeting, meeting_agenda_item: item, headline: "Test")
      assert_equal item, alert.meeting_agenda_item
    else
      alert = CivicAlert.create!(meeting: @meeting, headline: "Test")
      assert_nil alert.meeting_agenda_item
    end
  end

  test "optionally belongs to channel" do
    alert = CivicAlert.create!(meeting: @meeting, headline: "Test", channel: channels(:housing))
    assert_equal channels(:housing), alert.channel
  end

  test "visible scope excludes dismissed" do
    CivicAlert.create!(meeting: @meeting, headline: "Visible", dismissed: false)
    CivicAlert.create!(meeting: @meeting, headline: "Dismissed", dismissed: true)

    assert_equal 1, CivicAlert.visible.count
    assert_equal "Visible", CivicAlert.visible.first.headline
  end

  test "by_score orders by score descending" do
    CivicAlert.create!(meeting: @meeting, headline: "Low", score: 30)
    CivicAlert.create!(meeting: @meeting, headline: "High", score: 90)
    CivicAlert.create!(meeting: @meeting, headline: "Mid", score: 60)

    ordered = CivicAlert.by_score.pluck(:headline)
    assert_equal %w[High Mid Low], ordered
  end

  test "upcoming scope returns alerts for scheduled meetings" do
    scheduled = meetings(:scheduled_meeting)
    adjourned = meetings(:adjourned_meeting)

    CivicAlert.create!(meeting: scheduled, headline: "Upcoming")
    CivicAlert.create!(meeting: adjourned, headline: "Past")

    upcoming = CivicAlert.upcoming
    assert_equal 1, upcoming.count
    assert_equal "Upcoming", upcoming.first.headline
  end

  test "destroyed when meeting is destroyed" do
    alert = CivicAlert.create!(meeting: @meeting, headline: "Will be deleted")
    assert_difference "CivicAlert.count", -1 do
      @meeting.destroy!
    end
  end
end
