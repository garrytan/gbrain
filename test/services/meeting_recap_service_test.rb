require "test_helper"

class MeetingRecapServiceTest < ActiveSupport::TestCase
  setup do
    @meeting = meetings(:adjourned_meeting)
    @adapter = mock("adapter")
  end

  test "generate! creates recap from meeting events" do
    person = people(:daniel_lurie)
    @meeting.meeting_events.create!(
      body: "Motion to approve the staffing report",
      entry_type: "motion",
      motion_result: "passed",
      person: person,
      occurred_at: 2.days.ago
    )
    @meeting.meeting_events.create!(
      body: "We need more officers in the Tenderloin",
      entry_type: "speech",
      person: person,
      occurred_at: 2.days.ago + 10.minutes
    )

    @adapter.expects(:chat).with(
      has_entries(system: anything, messages: anything, max_tokens: 1024)
    ).returns({ content: "Supervisors approved the quarterly staffing report, noting persistent gaps in recruitment." })

    service = MeetingRecapService.new(@meeting, adapter: @adapter)
    recap = service.generate!

    assert_equal "Supervisors approved the quarterly staffing report, noting persistent gaps in recruitment.", recap
    assert_equal recap, @meeting.reload.recap
  end

  test "generate! skips when no events" do
    service = MeetingRecapService.new(@meeting, adapter: @adapter)
    result = service.generate!

    assert_nil result
  end
end
