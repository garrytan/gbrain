require "test_helper"

class MeetingDocumentDiscoveryServiceTest < ActiveSupport::TestCase
  setup do
    @office = offices(:sf_board_of_supervisors)
    @office.update!(meeting_ingestion_sources: { "transcript" => { "type" => "granicus", "view_id" => 10, "base_url" => "https://sanfrancisco.granicus.com" } })

    @meeting = Meeting.create!(
      title: "Board of Supervisors — 03/24/26",
      status: "adjourned",
      office: @office,
      starts_at: Time.zone.parse("2026-03-24 14:00"),
      external_id: "discovery-test",
      discovery_source: "granicus",
      metadata: {}
    )

    @exa = mock("exa")
    @adapter = mock("adapter")
  end

  test "discover! searches for and populates agenda_url" do
    exa_results = [
      { title: "BOS Agenda March 24", url: "https://sfbos.org/meeting/agenda/2026/bag032426_agenda", published_date: "2026-03-22" },
      { title: "Unrelated page", url: "https://example.com/other", published_date: "2026-03-20" }
    ]

    @exa.stubs(:search).returns(exa_results)
    @adapter.stubs(:chat).returns({ content: "https://sfbos.org/meeting/agenda/2026/bag032426_agenda" })

    service = MeetingDocumentDiscoveryService.new(@meeting)
    service.instance_variable_set(:@exa, @exa)
    service.instance_variable_set(:@adapter, @adapter)
    # Skip URL validation in test
    service.stubs(:validate_url).returns(true)

    service.discover!

    @meeting.reload
    assert_equal "https://sfbos.org/meeting/agenda/2026/bag032426_agenda", @meeting.agenda_url
  end

  test "discover! searches for and populates minutes_url" do
    exa_results = [
      { title: "BOS Minutes March 24", url: "https://sfbos.org/meeting/minutes/2026/bag032426_minutes", published_date: "2026-03-28" }
    ]

    @exa.stubs(:search).returns(exa_results)
    @adapter.stubs(:chat).returns({ content: "https://sfbos.org/meeting/minutes/2026/bag032426_minutes" })

    service = MeetingDocumentDiscoveryService.new(@meeting)
    service.instance_variable_set(:@exa, @exa)
    service.instance_variable_set(:@adapter, @adapter)
    service.stubs(:validate_url).returns(true)

    service.discover!

    @meeting.reload
    assert_equal "https://sfbos.org/meeting/minutes/2026/bag032426_minutes", @meeting.minutes_url
  end

  test "discover! skips agenda when agenda_url already set" do
    @meeting.update!(agenda_url: "https://existing.com/agenda.pdf")

    @exa.stubs(:search).returns([])

    service = MeetingDocumentDiscoveryService.new(@meeting)
    service.instance_variable_set(:@exa, @exa)

    service.discover!

    @meeting.reload
    assert_equal "https://existing.com/agenda.pdf", @meeting.agenda_url
  end

  test "discover! skips minutes when minutes_url already set" do
    @meeting.update!(minutes_url: "https://existing.com/minutes.pdf")

    @exa.stubs(:search).returns([])

    service = MeetingDocumentDiscoveryService.new(@meeting)
    service.instance_variable_set(:@exa, @exa)

    service.discover!

    @meeting.reload
    assert_equal "https://existing.com/minutes.pdf", @meeting.minutes_url
  end

  test "discover! handles Exa returning no results" do
    @exa.stubs(:search).returns([])

    service = MeetingDocumentDiscoveryService.new(@meeting)
    service.instance_variable_set(:@exa, @exa)

    service.discover!

    @meeting.reload
    assert_nil @meeting.agenda_url
    assert_nil @meeting.minutes_url
  end

  test "discover! handles LLM returning NONE" do
    @exa.stubs(:search).returns([
      { title: "Unrelated", url: "https://example.com/nope", published_date: "2026-03-20" }
    ])
    @adapter.stubs(:chat).returns({ content: "NONE" })

    service = MeetingDocumentDiscoveryService.new(@meeting)
    service.instance_variable_set(:@exa, @exa)
    service.instance_variable_set(:@adapter, @adapter)

    service.discover!

    @meeting.reload
    assert_nil @meeting.agenda_url
  end

  test "discover! handles Exa API error gracefully" do
    @exa.stubs(:search).raises(ExaService::Error.new("Rate limited"))

    service = MeetingDocumentDiscoveryService.new(@meeting)
    service.instance_variable_set(:@exa, @exa)

    # Should not raise
    service.discover!

    @meeting.reload
    assert_nil @meeting.agenda_url
  end

  test "discover! rejects transcript URLs that fail validation" do
    # Agenda/minutes now go through document source adapters; validation
    # only applies to the transcript discovery path (Exa web search).
    @meeting.update!(agenda_url: "https://sfbos.org/agenda", minutes_url: "https://sfbos.org/minutes")

    @exa.stubs(:search).returns([
      { title: "BOS Recording", url: "https://sfbos.org/broken-link", published_date: "2026-03-22" }
    ])
    @adapter.stubs(:chat).returns({ content: "https://sfbos.org/broken-link" })

    # Remove Granicus config so transcript discovery uses Exa
    @office.update!(meeting_ingestion_sources: {})
    @meeting.update!(external_id: nil)

    service = MeetingDocumentDiscoveryService.new(@meeting, exa: @exa, adapter: @adapter)
    service.stubs(:validate_url).returns(false)

    service.discover!

    @meeting.reload
    assert_nil @meeting.transcript_url
  end

  test "discover! cleans up LLM response with extra text around URL" do
    @exa.stubs(:search).returns([
      { title: "BOS Agenda", url: "https://sfbos.org/agenda.pdf", published_date: "2026-03-22" }
    ])
    @adapter.stubs(:chat).returns({ content: 'The URL is: "https://sfbos.org/agenda.pdf"' })

    service = MeetingDocumentDiscoveryService.new(@meeting)
    service.instance_variable_set(:@exa, @exa)
    service.instance_variable_set(:@adapter, @adapter)
    service.stubs(:validate_url).returns(true)

    service.discover!

    @meeting.reload
    assert_equal "https://sfbos.org/agenda.pdf", @meeting.agenda_url
  end

  test "discover! searches for and populates transcript_url when no Granicus config" do
    # Remove Granicus config so transcript discovery uses Exa web search
    @office.update!(meeting_ingestion_sources: {})
    @meeting.update!(external_id: nil, agenda_url: "https://sfbos.org/agenda", minutes_url: "https://sfbos.org/minutes")

    exa_results = [
      { title: "BOS Meeting Mar 24 Recording", url: "https://www.youtube.com/watch?v=abc123", published_date: "2026-03-24" }
    ]

    @exa.stubs(:search).returns(exa_results)
    @adapter.stubs(:chat).returns({ content: "https://www.youtube.com/watch?v=abc123" })

    service = MeetingDocumentDiscoveryService.new(@meeting, exa: @exa, adapter: @adapter)
    service.stubs(:validate_url).returns(true)

    service.discover!

    @meeting.reload
    assert_equal "https://www.youtube.com/watch?v=abc123", @meeting.transcript_url
  end

  test "discover! skips transcript when transcript_url already set" do
    @meeting.update!(transcript_url: "https://existing.com/transcript")

    @exa.stubs(:search).returns([])

    service = MeetingDocumentDiscoveryService.new(@meeting)
    service.instance_variable_set(:@exa, @exa)

    service.discover!

    @meeting.reload
    assert_equal "https://existing.com/transcript", @meeting.transcript_url
  end

  test "search query includes jurisdiction, body name, and date" do
    service = MeetingDocumentDiscoveryService.new(@meeting)
    service.instance_variable_set(:@exa, @exa)
    service.instance_variable_set(:@adapter, @adapter)

    captured_queries = []
    @exa.stubs(:search).with { |kwargs|
      captured_queries << kwargs[:query]
      true
    }.returns([])

    service.discover!

    agenda_query = captured_queries.find { |q| q.include?("agenda") }
    assert agenda_query, "Expected an agenda search query"
    assert agenda_query.include?("Board of Supervisors"), "Query should include body name"
    assert agenda_query.include?("March 24, 2026"), "Query should include date"
  end
end
