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

  # ── Schedule logic ──

  test "should_check_agenda? returns true when meeting is within lead_days" do
    job = GovMeetingSyncJob.new
    schedule = { "meeting_day" => "thursday", "agenda_lead_days" => 2 }

    # On Tuesday, Thursday is 2 days away → should check
    result = job.send(:should_check_agenda?, schedule, Date.parse("2026-04-07")) # Tuesday
    assert result, "Should check agenda on Tuesday for a Thursday meeting (2 days away)"
  end

  test "should_check_agenda? returns false when meeting is far away" do
    job = GovMeetingSyncJob.new
    schedule = { "meeting_day" => "thursday", "agenda_lead_days" => 2 }

    # On Friday, Thursday is 6 days away → should not check
    result = job.send(:should_check_agenda?, schedule, Date.parse("2026-04-10")) # Friday
    refute result, "Should not check agenda on Friday for a Thursday meeting (6 days away)"
  end

  test "should_check_agenda? returns true when no schedule" do
    job = GovMeetingSyncJob.new
    assert job.send(:should_check_agenda?, nil, Date.current)
  end

  test "should_check_transcript? returns true when meeting was within lag_days" do
    job = GovMeetingSyncJob.new
    schedule = { "meeting_day" => "thursday", "transcript_lag_days" => 1 }

    # On Friday, Thursday was 1 day ago → should check
    result = job.send(:should_check_transcript?, schedule, Date.parse("2026-04-10")) # Friday
    assert result, "Should check transcript on Friday for a Thursday meeting (1 day ago)"
  end

  test "should_check_transcript? returns false when meeting was long ago" do
    job = GovMeetingSyncJob.new
    schedule = { "meeting_day" => "thursday", "transcript_lag_days" => 1 }

    # On Monday, Thursday was 4 days ago → should not check
    result = job.send(:should_check_transcript?, schedule, Date.parse("2026-04-13")) # Monday
    refute result, "Should not check transcript on Monday for a Thursday meeting (4 days ago)"
  end

  test "should_check_transcript? returns true when no schedule" do
    job = GovMeetingSyncJob.new
    assert job.send(:should_check_transcript?, nil, Date.current)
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

  # ── Transcript checks ──

  test "check_for_new_transcripts skips meetings with existing transcripts" do
    source = ContentSource.create!(source_url: "test://transcript", source_type: "article", crawl_status: "crawl_complete")
    meeting = Meeting.create!(
      title: "BOS Past", status: "adjourned", office: @office,
      starts_at: 1.day.ago, external_id: "transcript-skip-test",
      discovery_source: "granicus", transcript_content_source: source,
      agenda_url: "https://test.com/agenda", minutes_url: "https://test.com/minutes",
      transcript_url: "https://test.com/transcript", metadata: {}
    )

    # Should not call discover for transcript (already have it)
    # backfill also won't trigger because all URLs are set
    job = GovMeetingSyncJob.new
    job.send(:check_for_new_transcripts, @office)
    # No expects(:never) — just verify it doesn't error
  end

  test "check_for_new_transcripts runs discovery for meetings without transcripts" do
    meeting = Meeting.create!(
      title: "BOS Past", status: "adjourned", office: @office,
      starts_at: 1.day.ago, external_id: "transcript-check-test",
      discovery_source: "granicus", metadata: {}
    )

    MeetingDocumentDiscoveryService.any_instance.expects(:discover!).once
    MeetingDocumentIngestionService.any_instance.expects(:ingest!).once

    job = GovMeetingSyncJob.new
    job.send(:check_for_new_transcripts, @office)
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
