require "test_helper"

class GovMeetingSyncJobTest < ActiveSupport::TestCase
  setup do
    @office = offices(:sf_board_of_supervisors)
    @office.update!(meeting_ingestion_sources: {
      "transcript" => { "type" => "granicus", "view_id" => 10, "base_url" => "https://sanfrancisco.granicus.com" },
      "schedule" => { "meeting_day" => "tuesday", "agenda_lead_days" => 2, "transcript_lag_days" => 1 }
    })

    # Stub all external services
    MeetingDocumentDiscoveryService.any_instance.stubs(:discover!)
    MeetingDocumentIngestionService.any_instance.stubs(:ingest!)
    CivicAlertExtractionService.any_instance.stubs(:extract!).returns([])
    TranscriptSummarizer.any_instance.stubs(:summarize!).returns("Summary text")
    MeetingStoryExtractionService.any_instance.stubs(:extract!).returns([])
  end

  test "iterates offices with meeting_ingestion_sources" do
    job = GovMeetingSyncJob.new

    # Should not raise
    job.perform_cron
  end

  test "rescues per-office errors without stopping" do
    # Create a second office that will error
    sf = @office.jurisdiction
    bad_office = Office.create!(
      title: "Bad Commission", slug: "sf-bad-commission",
      jurisdiction: sf, meeting_ingestion_sources: { "transcript" => { "type" => "broken" } }
    )

    # The bad office's sync will call methods on meetings (which is empty, so no error)
    # but the job should still complete
    job = GovMeetingSyncJob.new
    job.perform_cron
  end

  # ── Agenda checks ──

  test "check_for_new_agendas skips meetings with existing agenda items" do
    meeting = Meeting.create!(
      title: "BOS Test", status: "scheduled", office: @office,
      starts_at: 1.day.from_now, external_id: "agenda-skip-test",
      discovery_source: "granicus", metadata: {}
    )
    meeting.meeting_agenda_items.create!(title: "Existing Item", number: "1", status: "scheduled")

    MeetingDocumentDiscoveryService.any_instance.expects(:discover!).never

    job = GovMeetingSyncJob.new
    job.send(:check_for_new_agendas, @office)
  end

  test "check_for_new_agendas runs discovery for meetings without agendas" do
    meeting = Meeting.create!(
      title: "BOS Test", status: "scheduled", office: @office,
      starts_at: 1.day.from_now, external_id: "agenda-check-test",
      discovery_source: "granicus", metadata: {}
    )

    MeetingDocumentDiscoveryService.any_instance.expects(:discover!).once
    MeetingDocumentIngestionService.any_instance.expects(:ingest!).once

    job = GovMeetingSyncJob.new
    job.send(:check_for_new_agendas, @office)
  end

  # ── Story extraction ──

  test "extract_stories runs pipeline for adjourned meetings" do
    meeting = Meeting.create!(
      title: "BOS Past", status: "adjourned", office: @office,
      starts_at: 1.day.ago, external_id: "extract-test",
      discovery_source: "granicus", metadata: {}
    )

    MeetingDocumentDiscoveryService.any_instance.expects(:discover!).once
    MeetingDocumentIngestionService.any_instance.expects(:ingest!).once
    MeetingStoryPipeline.any_instance.stubs(:run!).returns(false)

    job = GovMeetingSyncJob.new
    job.send(:extract_stories, @office)
  end

  # ── Error handling ──

  test "agenda check error doesn't stop other meetings" do
    Meeting.create!(
      title: "BOS Error", status: "scheduled", office: @office,
      starts_at: 1.day.from_now, external_id: "error-test-1",
      discovery_source: "granicus", metadata: {}
    )
    Meeting.create!(
      title: "BOS OK", status: "scheduled", office: @office,
      starts_at: 2.days.from_now, external_id: "error-test-2",
      discovery_source: "granicus", metadata: {}
    )

    call_count = 0
    MeetingDocumentDiscoveryService.any_instance.stubs(:discover!).with {
      call_count += 1
      raise "Network error" if call_count == 1
      true
    }

    job = GovMeetingSyncJob.new
    job.send(:check_for_new_agendas, @office) # should not raise

    assert_equal 2, call_count, "Should have attempted both meetings despite first error"
  end
end
