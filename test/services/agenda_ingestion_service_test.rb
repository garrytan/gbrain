require "test_helper"

class AgendaIngestionServiceTest < ActiveSupport::TestCase
  setup do
    @meeting = meetings(:scheduled_meeting)
    @adapter = mock("adapter")

    @content_source = ContentSource.create!(
      source_url: @meeting.agenda_url,
      source_type: "pdf_document",
      raw_content: "AGENDA\n1. Housing Overlay District\n2. Roll Call\n3. Public Comment",
      crawl_status: "crawl_complete"
    )
    UrlContentFetcher.stubs(:fetch).returns(@content_source)
  end

  test "ingest! parses agenda and creates items" do
    fresh_meeting = Meeting.create!(
      title: "Fresh Meeting",
      status: "scheduled",
      agenda_url: "https://sfgovtv.org/agenda/fresh.pdf",
      metadata: {}
    )

    parse_response = {
      content: [
        { number: "1", title: "Housing Overlay District", description: "Proposal for overlay", is_consent_calendar: false },
        { number: "2", title: "Roll Call", description: "Roll call of commissioners", is_consent_calendar: false }
      ].to_json
    }

    summarize_response = {
      content: [
        { index: 1, summary: "This would fast-track housing projects" },
        { index: 2, summary: "Standard attendance check" }
      ].to_json
    }

    classify_response = {
      content: [
        { index: 1, channel: "housing", confidence: "high", reasoning: "Housing policy" },
        { index: 2, channel: "ignored", confidence: "high", reasoning: "Procedural" }
      ].to_json
    }

    @adapter.stubs(:chat).returns(parse_response, summarize_response, classify_response)

    service = AgendaIngestionService.new(fresh_meeting, adapter: @adapter)

    assert_difference "MeetingAgendaItem.count", 2 do
      service.ingest!
    end

    fresh_meeting.reload
    assert_equal @content_source, fresh_meeting.content_source

    items = fresh_meeting.meeting_agenda_items.order(:id)
    assert_equal "Housing Overlay District", items.first.title
    assert_equal "This would fast-track housing projects", items.first.summary
    assert_equal channels(:housing), items.first.channel
  end

  test "ingest! is idempotent — skips when items exist" do
    service = AgendaIngestionService.new(@meeting, adapter: @adapter)

    assert @meeting.meeting_agenda_items.any?

    assert_no_difference "MeetingAgendaItem.count" do
      service.ingest!
    end
  end

  test "ingest! with force: true re-creates items" do
    parse_response = {
      content: [
        { number: "1", title: "New Item", description: "After re-ingest", is_consent_calendar: false }
      ].to_json
    }
    summarize_response = { content: [{ index: 1, summary: "Re-ingested" }].to_json }
    classify_response = { content: [{ index: 1, channel: "housing", confidence: "high", reasoning: "test" }].to_json }

    @adapter.stubs(:chat).returns(parse_response, summarize_response, classify_response)

    service = AgendaIngestionService.new(@meeting, adapter: @adapter, force: true)
    service.ingest!

    @meeting.reload
    assert_equal 1, @meeting.meeting_agenda_items.count
    assert_equal "New Item", @meeting.meeting_agenda_items.first.title
  end

  test "raises when meeting has no agenda_url" do
    meeting = Meeting.new(title: "Test", status: "scheduled")

    service = AgendaIngestionService.new(meeting, adapter: @adapter)
    assert_raises(ArgumentError) { service.ingest! }
  end
end
