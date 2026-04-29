require "test_helper"

class MeetingDocumentIngestionServiceTest < ActiveSupport::TestCase
  setup do
    @office = offices(:sf_board_of_supervisors)
    @office.update!(meeting_ingestion_sources: { "transcript" => { "type" => "granicus", "view_id" => 10, "base_url" => "https://sanfrancisco.granicus.com" } })

    @meeting = Meeting.create!(
      title: "BOS Test Meeting",
      status: "scheduled",
      office: @office,
      agenda_url: "https://sfbos.org/agenda/test.pdf",
      minutes_url: "https://sfbos.org/minutes/test.pdf",
      external_id: "test-meeting-doc-ingestion",
      discovery_source: "granicus",
      metadata: {}
    )
  end

  test "ingest! fetches agenda via UrlContentFetcher" do
    source = ContentSource.create!(
      source_url: @meeting.agenda_url,
      source_type: "pdf_document",
      raw_content: "AGENDA\n1. Housing\n2. Roll Call",
      crawl_status: "crawl_complete"
    )
    UrlContentFetcher.stubs(:fetch).returns(source)
    GranicusTranscriptService.any_instance.stubs(:fetch_transcript).returns({ text: "HELLO", clip_id: "1", char_count: 5, word_count: 1 })
    AgendaIngestionService.any_instance.stubs(:ingest!).returns([])
    ContentIngestionService.any_instance.stubs(:ingest)

    service = MeetingDocumentIngestionService.new(@meeting)
    service.ingest!

    @meeting.reload
    assert_equal source, @meeting.content_source
  end

  test "ingest! skips agenda when content_source already set" do
    existing_source = ContentSource.create!(
      source_url: "https://existing.com",
      source_type: "article",
      crawl_status: "crawl_complete"
    )
    @meeting.update!(content_source: existing_source)

    UrlContentFetcher.expects(:fetch).never

    service = MeetingDocumentIngestionService.new(@meeting)
    # Only stub what will actually be called (minutes, transcript)
    UrlContentFetcher.stubs(:fetch).with(@meeting.minutes_url, verbose: false, newsroom: Newsroom.default).returns(
      ContentSource.create!(source_url: @meeting.minutes_url, source_type: "pdf_document", crawl_status: "crawl_complete")
    )
    GranicusTranscriptService.any_instance.stubs(:fetch_transcript).returns({ text: "HELLO", clip_id: "1", char_count: 5, word_count: 1 })
    AgendaIngestionService.any_instance.stubs(:ingest!).returns([])
    ContentIngestionService.any_instance.stubs(:ingest)

    service.ingest!

    @meeting.reload
    assert_equal existing_source, @meeting.content_source
  end

  test "ingest! fetches minutes via UrlContentFetcher" do
    UrlContentFetcher.stubs(:fetch).returns(
      ContentSource.create!(source_url: "https://test.com/doc", source_type: "pdf_document", crawl_status: "crawl_complete")
    )
    GranicusTranscriptService.any_instance.stubs(:fetch_transcript).returns({ text: "HELLO", clip_id: "1", char_count: 5, word_count: 1 })
    AgendaIngestionService.any_instance.stubs(:ingest!).returns([])
    ContentIngestionService.any_instance.stubs(:ingest)

    service = MeetingDocumentIngestionService.new(@meeting)
    service.ingest!

    @meeting.reload
    assert @meeting.minutes_content_source.present?
  end

  test "ingest! skips minutes when no minutes_url" do
    @meeting.update!(minutes_url: nil)

    UrlContentFetcher.stubs(:fetch).returns(
      ContentSource.create!(source_url: "https://test.com", source_type: "article", crawl_status: "crawl_complete")
    )
    GranicusTranscriptService.any_instance.stubs(:fetch_transcript).returns({ text: "HELLO", clip_id: "1", char_count: 5, word_count: 1 })
    AgendaIngestionService.any_instance.stubs(:ingest!).returns([])
    ContentIngestionService.any_instance.stubs(:ingest)

    service = MeetingDocumentIngestionService.new(@meeting)
    service.ingest!

    @meeting.reload
    assert_nil @meeting.minutes_content_source
  end

  test "ingest! fetches transcript via GranicusTranscriptService when config is granicus type" do
    UrlContentFetcher.stubs(:fetch).returns(
      ContentSource.create!(source_url: "https://test.com", source_type: "article", crawl_status: "crawl_complete")
    )
    GranicusTranscriptService.any_instance.stubs(:fetch_transcript)
      .with(@meeting.external_id)
      .returns({ text: ">> GOOD AFTERNOON. SUPERVISOR CHAN PRESENT.", clip_id: @meeting.external_id, char_count: 42, word_count: 6 })
    AgendaIngestionService.any_instance.stubs(:ingest!).returns([])
    ContentIngestionService.any_instance.stubs(:ingest)

    service = MeetingDocumentIngestionService.new(@meeting)
    service.ingest!

    @meeting.reload
    assert @meeting.transcript_content_source.present?
    assert @meeting.transcript_content_source.raw_content.include?("GOOD AFTERNOON")
  end

  test "ingest! handles agenda fetch failure gracefully" do
    UrlContentFetcher.stubs(:fetch).raises(StandardError.new("Network error"))
    GranicusTranscriptService.any_instance.stubs(:fetch_transcript).returns({ text: "HELLO", clip_id: "1", char_count: 5, word_count: 1 })
    ContentIngestionService.any_instance.stubs(:ingest)

    service = MeetingDocumentIngestionService.new(@meeting)
    # Should not raise
    service.ingest!

    @meeting.reload
    assert_nil @meeting.content_source
  end

  test "ingest! calls AgendaIngestionService after fetching agenda" do
    source = ContentSource.create!(
      source_url: @meeting.agenda_url,
      source_type: "pdf_document",
      raw_content: "AGENDA CONTENT",
      crawl_status: "crawl_complete"
    )
    UrlContentFetcher.stubs(:fetch).returns(source)
    GranicusTranscriptService.any_instance.stubs(:fetch_transcript).returns({ text: "HELLO", clip_id: "1", char_count: 5, word_count: 1 })
    ContentIngestionService.any_instance.stubs(:ingest)

    AgendaIngestionService.any_instance.expects(:ingest!).once

    service = MeetingDocumentIngestionService.new(@meeting)
    service.ingest!
  end

  test "ingest! is idempotent — skips already-populated documents" do
    source = ContentSource.create!(source_url: "https://test.com", source_type: "article", crawl_status: "crawl_complete")
    @meeting.update!(
      content_source: source,
      minutes_content_source: source,
      transcript_content_source: source
    )
    @meeting.meeting_agenda_items.create!(title: "Existing Item", status: "scheduled", number: "1")

    UrlContentFetcher.expects(:fetch).never
    GranicusTranscriptService.any_instance.expects(:fetch_transcript).never
    AgendaIngestionService.any_instance.expects(:ingest!).never
    ContentIngestionService.any_instance.stubs(:ingest) # RAG embed still runs

    service = MeetingDocumentIngestionService.new(@meeting)
    service.ingest!
  end

  test "extract_agenda_pdf_url finds PDF link in thin HTML" do
    html = '[Skip to main content](https://sfmta.com#main) [Agenda PDF](https://sfmta.com/media/44780/download?inline "2026-04-07 MTAB Agenda.pdf")'
    service = MeetingDocumentIngestionService.new(@meeting)
    url = service.send(:extract_agenda_pdf_url, html, "https://sfmta.com/reports/agenda")
    assert_equal "https://sfmta.com/media/44780/download?inline", url
  end

  test "extract_agenda_pdf_url resolves relative URLs" do
    html = '[Agenda PDF](/media/123/download)'
    service = MeetingDocumentIngestionService.new(@meeting)
    url = service.send(:extract_agenda_pdf_url, html, "https://sfmta.com/reports/agenda")
    assert_equal "https://sfmta.com/media/123/download", url
  end

  test "extract_agenda_pdf_url returns nil when no PDF link" do
    html = '[Board Homepage](https://sfbos.org) Some regular text'
    service = MeetingDocumentIngestionService.new(@meeting)
    url = service.send(:extract_agenda_pdf_url, html, "https://sfbos.org")
    assert_nil url
  end

  test "ingest_agenda follows PDF link when content is thin" do
    thin_source = ContentSource.create!(
      source_url: @meeting.agenda_url, source_type: "article",
      raw_content: '[Agenda PDF](https://sfmta.com/media/44780/download?inline "Agenda.pdf")',
      word_count: 10, crawl_status: "crawl_complete"
    )
    pdf_source = ContentSource.create!(
      source_url: "https://sfmta.com/media/44780/download?inline", source_type: "pdf_document",
      raw_content: "AGENDA\n1. Budget\n2. Housing\n3. Transit", word_count: 500,
      crawl_status: "crawl_complete"
    )

    call_count = 0
    UrlContentFetcher.stubs(:fetch).with { |url, **_|
      call_count += 1
      true
    }.returns(thin_source, pdf_source)

    UrlContentFetcher.stubs(:fetch).with(@meeting.minutes_url, verbose: false, newsroom: Newsroom.default).returns(
      ContentSource.create!(source_url: @meeting.minutes_url, source_type: "pdf_document", crawl_status: "crawl_complete")
    )
    GranicusTranscriptService.any_instance.stubs(:fetch_transcript).returns({ text: "HELLO", clip_id: "1", char_count: 5, word_count: 1 })
    AgendaIngestionService.any_instance.stubs(:ingest!).returns([])
    ContentIngestionService.any_instance.stubs(:ingest)

    service = MeetingDocumentIngestionService.new(@meeting)
    service.ingest!

    @meeting.reload
    assert_equal pdf_source, @meeting.content_source
  end
end
