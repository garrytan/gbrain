require "test_helper"

class MeetingTest < ActiveSupport::TestCase
  test "belongs to office optionally" do
    meeting = meetings(:scheduled_meeting)
    assert_nil meeting.office

    meeting_with_office = meetings(:adjourned_meeting)
    assert_equal offices(:sf_board_of_supervisors), meeting_with_office.office
  end

  test "office has many meetings" do
    office = offices(:sf_board_of_supervisors)
    assert_includes office.meetings, meetings(:adjourned_meeting)
  end

  test "agenda items can have channel classification" do
    item = meeting_agenda_items(:housing_item)
    assert_equal channels(:housing), item.channel
  end

  test "agenda item tracks interested users" do
    item = meeting_agenda_items(:housing_item)
    user = users(:verified_user)

    item.meeting_agenda_item_interests.create!(user: user)

    assert_includes item.interested_users.reload, user
  end

  test "populate_participants_from_office! creates participants from incumbents" do
    office = offices(:sf_board_of_supervisors)
    meeting = Meeting.create!(title: "Test", status: "scheduled", office: office, metadata: {})

    expected_count = office.current_incumbents.count
    assert expected_count > 0

    assert_difference "MeetingParticipant.count", expected_count do
      meeting.populate_participants_from_office!
    end

    meeting.meeting_participants.each do |p|
      assert_equal false, p.present
    end
  end

  test "populate_participants_from_office! skips existing participants" do
    office = offices(:sf_board_of_supervisors)
    person = people(:matt_dorsey)

    meeting = Meeting.create!(title: "Test", status: "scheduled", office: office, metadata: {})
    meeting.meeting_participants.create!(person: person, role: "commissioner", present: true)

    expected_new = office.current_incumbents.count - 1

    assert_difference "MeetingParticipant.count", expected_new do
      meeting.populate_participants_from_office!
    end
  end

  test "display_body_name prefers office title" do
    meeting = meetings(:adjourned_meeting)
    assert_equal "Board of Supervisors", meeting.display_body_name

    meeting_no_office = meetings(:scheduled_meeting)
    assert_equal "Planning Commission", meeting_no_office.display_body_name
  end

  test "agenda item share_text generates tweet-ready text" do
    item = meeting_agenda_items(:housing_item)
    text = item.share_text
    assert_includes text, "Affordable Housing Overlay District"
    assert text.length <= 260
  end
end
