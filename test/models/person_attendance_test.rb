require "test_helper"

class PersonAttendanceTest < ActiveSupport::TestCase
  test "meeting_attendance_rate returns nil when no meetings" do
    person = people(:daniel_lurie)
    assert_nil person.meeting_attendance_rate
  end

  test "meeting_attendance_rate calculates correctly" do
    person = people(:daniel_lurie)

    meeting1 = Meeting.create!(title: "M1", status: "adjourned", metadata: {})
    meeting2 = Meeting.create!(title: "M2", status: "adjourned", metadata: {})
    meeting3 = Meeting.create!(title: "M3", status: "adjourned", metadata: {})

    MeetingParticipant.create!(meeting: meeting1, person: person, role: "commissioner", present: true)
    MeetingParticipant.create!(meeting: meeting2, person: person, role: "commissioner", present: true)
    MeetingParticipant.create!(meeting: meeting3, person: person, role: "commissioner", present: false)

    assert_in_delta 0.667, person.meeting_attendance_rate, 0.01
  end
end
