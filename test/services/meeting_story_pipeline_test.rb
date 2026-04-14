require "test_helper"

class MeetingStoryPipelineTest < ActiveSupport::TestCase
  setup do
    @office = offices(:sf_board_of_supervisors)
    @meeting = meetings(:adjourned_meeting)
  end

  test "skips meetings that already have completed story scans" do
    # Create a completed meeting scan
    NewsScan.create!(status: "complete", meeting: @meeting, started_at: 1.hour.ago, completed_at: Time.current)

    pipeline = MeetingStoryPipeline.new(@meeting)
    assert_not pipeline.run!
  end

  test "skips meetings with no transcript or minutes and no agenda items" do
    @meeting.meeting_agenda_items.destroy_all
    pipeline = MeetingStoryPipeline.new(@meeting)
    assert_not pipeline.run!
  end

  test "extracts from transcript when available" do
    # Create a transcript content source
    source = ContentSource.create!(
      source_url: "transcript://test/123",
      source_type: :article,
      title: "Test Transcript",
      raw_content: "This is a test transcript with enough content to process.",
      crawl_status: :crawl_complete
    )
    @meeting.update!(transcript_content_source: source)

    TranscriptSummarizer.any_instance.stubs(:summarize!).returns("Summarized transcript")
    MeetingStoryExtractionService.any_instance.stubs(:extract!).returns([
      { headline: "Test Story", worthiness_score: 80, angle: "test", why_interesting: "test" }
    ])
    MeetingClusterPersistenceService.any_instance.stubs(:persist!)

    pipeline = MeetingStoryPipeline.new(@meeting)
    assert pipeline.run!
  end

  test "extracts from minutes when no transcript exists" do
    source = ContentSource.create!(
      source_url: "minutes://test/123",
      source_type: :article,
      title: "Test Minutes",
      raw_content: "Board voted 6-5 to approve the budget.",
      crawl_status: :crawl_complete
    )
    @meeting.update!(minutes_content_source: source)

    MeetingStoryExtractionService.any_instance.stubs(:extract!).returns([
      { headline: "Budget Vote", worthiness_score: 75, angle: "budget", why_interesting: "close vote" }
    ])
    MeetingClusterPersistenceService.any_instance.stubs(:persist!)

    pipeline = MeetingStoryPipeline.new(@meeting)
    assert pipeline.run!
  end

  test "prefers transcript over minutes when both exist" do
    transcript_source = ContentSource.create!(
      source_url: "transcript://test/123",
      source_type: :article,
      title: "Test Transcript",
      raw_content: "Full transcript dialogue here.",
      crawl_status: :crawl_complete
    )
    minutes_source = ContentSource.create!(
      source_url: "minutes://test/123",
      source_type: :article,
      title: "Test Minutes",
      raw_content: "Board voted 6-5.",
      crawl_status: :crawl_complete
    )
    @meeting.update!(transcript_content_source: transcript_source, minutes_content_source: minutes_source)

    # Transcript path should be called (includes summarization)
    TranscriptSummarizer.any_instance.expects(:summarize!).returns("Summary").once
    MeetingStoryExtractionService.any_instance.stubs(:extract!).returns([])
    MeetingClusterPersistenceService.any_instance.stubs(:persist!)

    MeetingStoryPipeline.new(@meeting).run!
  end

  test "extracts from agenda items when no transcript or minutes exist" do
    channel = channels(:housing)
    @meeting.meeting_agenda_items.create!(
      number: "1", title: "FY2027 Budget Discussion", description: "Review of proposed budget cuts",
      summary: "Major budget cuts proposed", channel: channel, status: "scheduled"
    )
    @meeting.meeting_agenda_items.create!(
      number: "2", title: "Housing Overlay Zoning", description: "New zoning overlay for transit corridors",
      summary: "Zoning change near transit", channel: channel, status: "scheduled"
    )

    MeetingStoryExtractionService.any_instance.stubs(:extract!).returns([
      { headline: "Budget Cuts", worthiness_score: 85, angle: "budget", why_interesting: "significant cuts" }
    ])
    MeetingClusterPersistenceService.any_instance.stubs(:persist!)

    pipeline = MeetingStoryPipeline.new(@meeting)
    assert pipeline.run!
  end

  test "skips when no transcript, minutes, or agenda items exist" do
    @meeting.meeting_agenda_items.destroy_all
    pipeline = MeetingStoryPipeline.new(@meeting)
    assert_not pipeline.run!
  end
end
